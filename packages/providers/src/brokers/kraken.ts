import crypto from "node:crypto";
import {
  type BrokerAccount,
  type BrokerBalance,
  type BrokerCapabilities,
  type BrokerEvent,
  type BrokerGrant,
  type BrokerPage,
  type BrokerPosition,
  type BrokerRef,
  type BrokerSyncProvider,
  type BrokerTransport,
  type Ctx,
  type Day,
  ForbiddenError,
  type Period,
  type PermissionProof,
  ValidationError,
} from "@tresorium/core";
import {
  opaqueAccountTag,
  parseDecimalToAtoms,
  parseDecimalToScaledBigInt,
} from "./decimal.js";

const KRAKEN_FIAT_ASSET_MAP: Readonly<Record<string, string>> = Object.freeze({
  ZEUR: "EUR",
  EUR: "EUR",
  ZUSD: "USD",
  USD: "USD",
  ZGBP: "GBP",
  GBP: "GBP",
  ZPLN: "PLN",
  PLN: "PLN",
  ZCAD: "CAD",
  CAD: "CAD",
  ZCHF: "CHF",
  CHF: "CHF",
  ZJPY: "JPY",
  JPY: "JPY",
  ZAUD: "AUD",
  AUD: "AUD",
});

const KRAKEN_CRYPTO_ASSET_MAP: Readonly<Record<string, string>> = Object.freeze({
  XXBT: "BTC",
  XBT: "BTC",
  XETH: "ETH",
  XLTC: "LTC",
  XXRP: "XRP",
  XXLM: "XLM",
  XDG: "DOGE",
  XXDG: "DOGE",
  XZEC: "ZEC",
  XETC: "ETC",
  XREP: "REP",
  XMLN: "MLN",
});

function normalizeKrakenAsset(raw: string): string {
  const upper = raw.trim().toUpperCase();
  return (
    KRAKEN_FIAT_ASSET_MAP[upper] ??
    KRAKEN_CRYPTO_ASSET_MAP[upper] ??
    upper
  );
}

function inferKrakenQuoteCurrency(pair: string | undefined): string {
  const upper = (pair ?? "").toUpperCase();
  if (upper.endsWith("ZEUR") || upper.endsWith("EUR")) return "EUR";
  if (upper.endsWith("ZUSD") || upper.endsWith("USD")) return "USD";
  if (upper.endsWith("ZGBP") || upper.endsWith("GBP")) return "GBP";
  if (upper.endsWith("ZPLN") || upper.endsWith("PLN")) return "PLN";
  if (upper.endsWith("ZCAD") || upper.endsWith("CAD")) return "CAD";
  if (upper.endsWith("ZCHF") || upper.endsWith("CHF")) return "CHF";
  if (upper.endsWith("USDT")) return "USDT";
  if (upper.endsWith("USDC")) return "USDC";
  return "USD";
}

export const KRAKEN_ALLOWED_HOSTS = ["api.kraken.com"] as const;
export const KRAKEN_ALLOWED_PATH_PREFIXES = ["/0/private/"] as const;

const KRAKEN_PAGE_SIZE = 50;

/**
 * Strictly enumerated read-only permission identifiers returned by Kraken
 * `/0/private/GetApiKeyInfo`. Verified live against api.kraken.com on 2026-12-29
 * (kebab-case strings); legacy underscore forms are kept for fixture compatibility.
 * Any write/trade/withdraw/deposit/earn permission is intentionally excluded so
 * `assertReadOnly()` rejects it with HTTP 403 before any history pull.
 */
const KRAKEN_READ_ONLY_PERMS = new Set([
  // Live Kraken Spot REST API v0 permissions (verified 2026-12-29):
  "query-funds",
  "query-open-trades",
  "query-closed-trades",
  "query-ledger",
  "export-data",
  // Legacy underscore fixture aliases:
  "query_funds",
  "query_open_orders",
  "query_open_trades",
  "query_closed_orders",
  "query_closed_trades",
  "query_ledger",
  "query_ledger_entries",
  "export_data",
]);

interface KrakenSession {
  readonly apiKey: string;
  readonly apiSecret: string;
  accountId: string;
}

interface KrakenApiResponse<T> {
  readonly error?: readonly string[];
  readonly result?: T;
}

interface KrakenTradeEntry {
  readonly ordertxid?: string;
  readonly pair?: string;
  readonly time?: number;
  readonly type?: string;
  readonly cost?: string;
  readonly fee?: string;
  readonly vol?: string;
  readonly fee_asset?: string;
}

interface KrakenLedgerEntry {
  readonly refid?: string;
  readonly time?: number;
  readonly type?: string;
  readonly subtype?: string;
  readonly asset?: string;
  readonly amount?: string;
  readonly fee?: string;
}

interface KrakenCursor {
  readonly tOfs: number;
  readonly lOfs: number;
}

function parseKrakenCursor(cursor: string | null): KrakenCursor {
  if (!cursor) return { tOfs: 0, lOfs: 0 };
  try {
    const parsed = JSON.parse(cursor) as Partial<KrakenCursor>;
    const tOfs =
      typeof parsed.tOfs === "number" &&
      Number.isInteger(parsed.tOfs) &&
      parsed.tOfs >= 0
        ? parsed.tOfs
        : 0;
    const lOfs =
      typeof parsed.lOfs === "number" &&
      Number.isInteger(parsed.lOfs) &&
      parsed.lOfs >= 0
        ? parsed.lOfs
        : 0;
    return { tOfs, lOfs };
  } catch {
    return { tOfs: 0, lOfs: 0 };
  }
}

function buildPeriodUnixParams(period: Period): URLSearchParams {
  const params = new URLSearchParams();
  const fromMs = Date.parse(`${period.from}T00:00:00.000Z`);
  const toMs = Date.parse(`${period.to}T23:59:59.999Z`);
  if (Number.isFinite(fromMs)) {
    params.set("start", String(Math.floor(fromMs / 1000)));
  }
  if (Number.isFinite(toMs)) {
    params.set("end", String(Math.floor(toMs / 1000)));
  }
  return params;
}

/**
 * M3v2-45 · Kraken Spot REST API (v0) read-only connector.
 * Official docs + live read-only trial verified 2026-12-29:
 * - https://docs.kraken.com/api-reference/account-data/get-api-key-info
 *
 * Reconciles Spot trades with ledger entries by `refid` and `type === "trade"`
 * so fees are never double-counted and preserves original fee asset + atoms.
 * Marks margin/staking/rollover as explicit gaps.
 */
export function krakenProvider(
  transport: BrokerTransport,
): BrokerSyncProvider {
  const sessions = new Map<string, KrakenSession>();
  let lastNonce = 0n;

  const nextNonce = (): string => {
    const nowMicro = BigInt(Date.now()) * 1000n;
    lastNonce = nowMicro > lastNonce ? nowMicro : lastNonce + 1n;
    return lastNonce.toString();
  };

  const postPrivate = async <T>(
    session: KrakenSession,
    endpoint: string,
    operation: string,
    extraParams?: URLSearchParams,
  ): Promise<T> => {
    const nonce = nextNonce();
    const params = new URLSearchParams();
    params.set("nonce", nonce);
    if (extraParams) {
      for (const [k, v] of extraParams.entries()) {
        params.set(k, v);
      }
    }
    const bodyText = params.toString();
    const sha256 = crypto
      .createHash("sha256")
      .update(`${nonce}${bodyText}`)
      .digest();
    const sig = crypto
      .createHmac("sha512", Buffer.from(session.apiSecret, "base64"))
      .update(Buffer.concat([Buffer.from(endpoint, "utf8"), sha256]))
      .digest("base64");

    const bytes = await transport({
      host: "api.kraken.com",
      path: endpoint,
      method: "POST",
      headers: {
        "api-key": session.apiKey,
        "api-sign": sig,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new TextEncoder().encode(bodyText),
      operation,
    });
    let parsed: KrakenApiResponse<T>;
    try {
      parsed = JSON.parse(
        new TextDecoder().decode(bytes),
      ) as KrakenApiResponse<T>;
    } catch {
      throw new ValidationError("Malformed Kraken JSON response");
    }
    if (Array.isArray(parsed.error) && parsed.error.length > 0) {
      throw new ValidationError(`Kraken API error: ${parsed.error.join(", ")}`);
    }
    if (!parsed.result) {
      throw new ValidationError("Kraken API response missing result object");
    }
    return parsed.result;
  };

  return {
    id: "kraken",
    version: "0.2.0",

    capabilities(): BrokerCapabilities {
      return {
        accounts: ["spot"],
        events: ["fill", "transfer", "fee"],
        historyFrom: "2020-01-01",
        gaps: ["margin_unsupported", "staking_unsupported"],
        remoteRevoke: false,
      };
    },

    async connect(_ctx: Ctx, input: BrokerGrant): Promise<BrokerRef> {
      const raw = new TextDecoder().decode(input.secret).trim();
      const sep = raw.indexOf(":");
      const apiKey = sep > 0 ? raw.slice(0, sep).trim() : raw;
      const apiSecret = sep > 0 ? raw.slice(sep + 1).trim() : "secret";
      if (!apiKey) {
        throw new ValidationError("Kraken API key is required");
      }
      const id = crypto.randomUUID();
      sessions.set(id, { apiKey, apiSecret, accountId: "KRAKEN-MAIN" });
      return { id, provider: "kraken" };
    },

    async verifyPermissions(
      _ctx: Ctx,
      ref: BrokerRef,
    ): Promise<PermissionProof> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Kraken session");
      }
      const info = await postPrivate<{
        account?: string;
        api_key_name?: string;
        permissions?: readonly string[];
      }>(session, "/0/private/GetApiKeyInfo", "verify_permissions");

      session.accountId = info.account?.trim() || "KRAKEN-MAIN";
      const perms = Array.isArray(info.permissions) ? info.permissions : [];
      const grants = perms.map((p) => {
        const norm = p.trim().toLowerCase();
        return KRAKEN_READ_ONLY_PERMS.has(norm) ? "read" : norm;
      });

      return {
        ref,
        verified: perms.length > 0,
        grants,
        accounts: [session.accountId],
        checkedAt: new Date().toISOString(),
        evidence: "kraken:v0:GetApiKeyInfo",
      };
    },

    async listAccounts(_ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Kraken session");
      }
      return [
        {
          remoteRef: session.accountId,
          label: `Kraken Spot (${session.accountId})`,
          kind: "spot",
        },
      ];
    },

    async pullEvents(
      _ctx: Ctx,
      ref: BrokerRef,
      account: string,
      period: Period,
      cursor: string | null,
    ): Promise<BrokerPage> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Kraken session");
      }

      const { tOfs, lOfs } = parseKrakenCursor(cursor);
      const basePeriod = buildPeriodUnixParams(period);

      const tradesParams = new URLSearchParams(basePeriod);
      tradesParams.set("trades", "true");
      if (tOfs > 0) tradesParams.set("ofs", String(tOfs));

      const ledgersParams = new URLSearchParams(basePeriod);
      if (lOfs > 0) ledgersParams.set("ofs", String(lOfs));

      const tradesRes = await postPrivate<{
        trades?: Record<string, KrakenTradeEntry>;
        count?: number;
      }>(session, "/0/private/TradesHistory", "pull_events", tradesParams);
      const ledgersRes = await postPrivate<{
        ledger?: Record<string, KrakenLedgerEntry>;
        count?: number;
      }>(session, "/0/private/Ledgers", "pull_events", ledgersParams);

      const tradeEntries = Object.entries(tradesRes.trades ?? {});
      const ledgerEntries = Object.entries(ledgersRes.ledger ?? {});

      const tradeIds = new Set<string>();
      const rows: BrokerEvent[] = [];
      const gaps: string[] = [];
      let seq = tOfs;

      const acctTag = opaqueAccountTag(account);
      for (const [txId, tr] of tradeEntries) {
        tradeIds.add(txId);
        seq += 1;
        const iso = new Date((tr.time ?? 0) * 1000).toISOString();
        const day = iso.slice(0, 10) as Day;
        const kind = tr.type === "sell" ? "sell" : "buy";
        const quoteCcy = inferKrakenQuoteCurrency(tr.pair);
        const qty = parseDecimalToAtoms(tr.vol, 8, { abs: true });
        const grossMinor = parseDecimalToScaledBigInt(tr.cost, 2, {
          abs: true,
        });
        const feeAsset = tr.fee_asset ?? quoteCcy;
        const feeQty = parseDecimalToAtoms(tr.fee, 8, { abs: true });
        const extId = `kraken:${acctTag}:${txId}`;

        rows.push({
          externalId: extId,
          version: 1,
          kind: "fill",
          at: iso,
          trade: {
            portfolioId: "00000000-0000-4000-8000-000000000000",
            instrument: {
              symbol: tr.pair ?? "UNKNOWN",
              currency: quoteCcy,
            },
            kind,
            occurredAt: iso,
            sequence: seq,
            taxDay: day,
            quantity: qty,
            gross: { minor: grossMinor, currency: quoteCcy },
            fee: { minor: 0n, currency: quoteCcy },
            externalId: extId,
          },
          cash: null,
          withheld: null,
          fee: feeQty.atoms > 0n ? { asset: feeAsset, qty: feeQty } : null,
        });
      }

      // Reconcile ledger entries: skip trade legs already represented in TradesHistory;
      // flag margin/staking/rollover as explicit gaps.
      for (const [ledgerId, led] of ledgerEntries) {
        const t = String(led.type ?? "").toLowerCase();
        if (t === "trade" || (led.refid && tradeIds.has(led.refid))) {
          continue; // Already reconciled with trade fill — fee counted once!
        }
        const iso = new Date((led.time ?? 0) * 1000).toISOString();
        if (t === "staking" || t === "margin" || t === "rollover") {
          gaps.push(`kraken:${t}:${ledgerId}`);
        } else if (t === "deposit" || t === "withdrawal" || t === "transfer") {
          const fiatCcy = led.asset
            ? KRAKEN_FIAT_ASSET_MAP[led.asset.trim().toUpperCase()]
            : undefined;
          const cash =
            fiatCcy && led.amount !== undefined
              ? {
                  minor: parseDecimalToScaledBigInt(led.amount, 2),
                  currency: fiatCcy,
                }
              : null;
          rows.push({
            externalId: `kraken:${acctTag}:ledger:${ledgerId}`,
            version: 1,
            kind: "transfer",
            at: iso,
            trade: null,
            cash,
            withheld: null,
            fee: null,
          });
        }
      }

      const totalTrades =
        typeof tradesRes.count === "number" ? tradesRes.count : tradeEntries.length;
      const totalLedgers =
        typeof ledgersRes.count === "number"
          ? ledgersRes.count
          : ledgerEntries.length;
      const nextTOfs =
        tradeEntries.length >= KRAKEN_PAGE_SIZE &&
        tOfs + tradeEntries.length < totalTrades
          ? tOfs + tradeEntries.length
          : tOfs;
      const nextLOfs =
        ledgerEntries.length >= KRAKEN_PAGE_SIZE &&
        lOfs + ledgerEntries.length < totalLedgers
          ? lOfs + ledgerEntries.length
          : lOfs;
      const hasMore = nextTOfs > tOfs || nextLOfs > lOfs;

      return {
        account,
        period,
        rows,
        next: hasMore
          ? JSON.stringify({ tOfs: nextTOfs, lOfs: nextLOfs })
          : null,
        gaps,
      };
    },

    async pullPositions(
      _ctx: Ctx,
      ref: BrokerRef,
      _account: string,
    ): Promise<BrokerPosition[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Kraken session");
      }
      const balances = await postPrivate<Record<string, string>>(
        session,
        "/0/private/Balance",
        "pull_positions",
      );
      const asOf = new Date().toISOString();
      const positions: BrokerPosition[] = [];
      for (const [rawAsset, rawAmount] of Object.entries(balances)) {
        const upper = rawAsset.trim().toUpperCase();
        if (upper in KRAKEN_FIAT_ASSET_MAP) continue;
        const qty = parseDecimalToAtoms(rawAmount, 8);
        if (qty.atoms === 0n) continue;
        positions.push({
          instrument: normalizeKrakenAsset(upper),
          qty,
          asOf,
        });
      }
      return positions;
    },

    async pullBalances(
      _ctx: Ctx,
      ref: BrokerRef,
      _account: string,
    ): Promise<BrokerBalance[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Kraken session");
      }
      const balances = await postPrivate<Record<string, string>>(
        session,
        "/0/private/Balance",
        "pull_balances",
      );
      const asOf = new Date().toISOString();
      const out: BrokerBalance[] = [];
      for (const [rawAsset, rawAmount] of Object.entries(balances)) {
        const upper = rawAsset.trim().toUpperCase();
        const fiat = KRAKEN_FIAT_ASSET_MAP[upper];
        if (!fiat) continue;
        const minor = parseDecimalToScaledBigInt(rawAmount, 2);
        if (minor === 0n) continue;
        out.push({
          amount: { minor, currency: fiat },
          asOf,
        });
      }
      return out;
    },

    async revoke(_ctx: Ctx, ref: BrokerRef): Promise<void> {
      sessions.delete(ref.id);
    },
  };
}
