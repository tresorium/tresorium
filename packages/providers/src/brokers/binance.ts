import crypto from "node:crypto";
import {
  type BrokerAccount,
  type BrokerCapabilities,
  type BrokerEvent,
  type BrokerGrant,
  type BrokerPage,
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

function inferBinanceQuoteCurrency(symbol: string): string {
  const upper = symbol.toUpperCase();
  for (const suffix of ["USDT", "USDC", "EUR", "PLN", "GBP", "BTC", "ETH", "BNB", "USD"]) {
    if (upper.endsWith(suffix) && upper.length > suffix.length) {
      return suffix;
    }
  }
  return "USD";
}

export const BINANCE_ALLOWED_HOSTS = ["api.binance.com"] as const;
export const BINANCE_ALLOWED_PATH_PREFIXES = [
  "/sapi/v1/account/",
  "/api/v3/",
] as const;

export interface BinanceProviderOptions {
  readonly symbols?: readonly string[];
}

interface BinanceSession {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly symbols: readonly string[];
}

interface BinanceApiRestrictions {
  readonly ipRestrict?: boolean;
  readonly enableReading?: boolean;
  readonly enableWithdrawals?: boolean;
  readonly enableInternalTransfer?: boolean;
  readonly enableMargin?: boolean;
  readonly enableFutures?: boolean;
  readonly permitsUniversalTransfer?: boolean;
  readonly enableVanillaOptions?: boolean;
  readonly enableSpotAndMarginTrading?: boolean;
  readonly enablePortfolioMarginTrading?: boolean;
  readonly portfolioMarginTrading?: boolean;
  readonly enableFixApiTrade?: boolean;
  readonly [key: string]: unknown;
}

interface BinanceTrade {
  readonly symbol?: string;
  readonly id?: number | string;
  readonly orderId?: number | string;
  readonly price?: string;
  readonly qty?: string;
  readonly quoteQty?: string;
  readonly commission?: string;
  readonly commissionAsset?: string;
  readonly time?: number;
  readonly isBuyer?: boolean;
}

const BINANCE_SAFE_BOOLEAN_KEYS = new Set([
  "ipRestrict",
  "enableReading",
  "enableFixReadOnly",
]);

const FORBIDDEN_RESTRICTION_FLAGS: ReadonlyArray<
  readonly [string, string]
> = [
  ["enableWithdrawals", "withdraw"],
  ["enableInternalTransfer", "transfer"],
  ["enableMargin", "margin"],
  ["enableFutures", "futures"],
  ["permitsUniversalTransfer", "transfer"],
  ["enableVanillaOptions", "options"],
  ["enableSpotAndMarginTrading", "trade"],
  ["enablePortfolioMarginTrading", "margin"],
  ["portfolioMarginTrading", "margin"],
  ["enableFixApiTrade", "trade"],
];

/**
 * M3v2-47 · Binance Spot API (v3 + SAPI v1) read-only connector.
 * Official docs verified 2026-12-22:
 * - https://developers.binance.com/en/docs/catalog/core-trading-wallet/api/rest-api/account
 *
 * Verifies FULL key scope via `GET /sapi/v1/account/apiRestrictions` (including non-Spot permissions).
 * Event key includes account + market + symbol + trade.id so two symbols with the same numeric ID never collide.
 * Preserves third-asset fees (e.g. BNB 1n atom) in their original asset.
 */
export function binanceProvider(
  transport: BrokerTransport,
  options: BinanceProviderOptions = {},
): BrokerSyncProvider {
  const sessions = new Map<string, BinanceSession>();

  const signedGet = async <T>(
    session: BinanceSession,
    pathPrefix: string,
    params: Record<string, string>,
    operation: string,
  ): Promise<T> => {
    const qs = new URLSearchParams({
      ...params,
      timestamp: String(Date.now()),
    }).toString();
    const sig = crypto
      .createHmac("sha256", session.apiSecret)
      .update(qs)
      .digest("hex");
    const bytes = await transport({
      host: "api.binance.com",
      path: `${pathPrefix}?${qs}&signature=${sig}`,
      method: "GET",
      headers: { "x-mbx-apikey": session.apiKey },
      operation,
    });
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch {
      throw new ValidationError("Malformed Binance JSON response");
    }
  };

  return {
    id: "binance",
    version: "3.0.0",

    capabilities(): BrokerCapabilities {
      return {
        accounts: ["spot"],
        events: ["fill", "fee"],
        historyFrom: "2020-01-01",
        gaps: ["unqueried_symbols_require_symbol_list", "non_spot_excluded"],
        remoteRevoke: false,
      };
    },

    async connect(_ctx: Ctx, input: BrokerGrant): Promise<BrokerRef> {
      const raw = new TextDecoder().decode(input.secret).trim();
      if (!raw) {
        throw new ValidationError("Binance API key is required");
      }
      const sep = raw.indexOf(":");
      const apiKey = sep > 0 ? raw.slice(0, sep) : raw;
      const apiSecret = sep > 0 ? raw.slice(sep + 1) : "secret";
      const id = crypto.randomUUID();
      sessions.set(id, {
        apiKey,
        apiSecret,
        symbols: options.symbols ?? [],
      });
      return { id, provider: "binance" };
    },

    async verifyPermissions(
      _ctx: Ctx,
      ref: BrokerRef,
    ): Promise<PermissionProof> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Binance session");
      }
      const res = await signedGet<BinanceApiRestrictions>(
        session,
        "/sapi/v1/account/apiRestrictions",
        {},
        "verify_permissions",
      );

      const grants: string[] = [];
      if (res.enableReading === true) {
        grants.push("read");
      }
      for (const [flag, label] of FORBIDDEN_RESTRICTION_FLAGS) {
        if (res[flag] === true) {
          grants.push(label);
        }
      }
      // Fail-closed (C3): ANY unknown boolean `true` flag on apiRestrictions is treated as an unrecognized grant
      for (const [k, v] of Object.entries(res)) {
        if (
          v === true &&
          !BINANCE_SAFE_BOOLEAN_KEYS.has(k) &&
          !FORBIDDEN_RESTRICTION_FLAGS.some(([f]) => f === k)
        ) {
          grants.push(k.toLowerCase());
        }
      }

      return {
        ref,
        verified: res.enableReading === true,
        grants,
        accounts: ["BINANCE-SPOT"],
        checkedAt: new Date().toISOString(),
        evidence: "binance:sapi-v1:apiRestrictions",
      };
    },

    async listAccounts(_ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]> {
      if (!sessions.has(ref.id)) {
        throw new ForbiddenError("Unknown Binance session");
      }
      return [
        {
          remoteRef: "BINANCE-SPOT",
          label: "Binance Spot",
          kind: "spot",
        },
      ];
    },

    async pullEvents(
      _ctx: Ctx,
      ref: BrokerRef,
      account: string,
      period: Period,
      _cursor: string | null,
    ): Promise<BrokerPage> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Binance session");
      }

      const rows: BrokerEvent[] = [];
      const gaps: string[] = [];
      let seq = 0;

      if (session.symbols.length === 0) {
        gaps.push("binance:no_symbols_configured");
      }

      const acctTag = opaqueAccountTag(account);
      for (const sym of session.symbols) {
        const trades = await signedGet<BinanceTrade[]>(
          session,
          "/api/v3/myTrades",
          { symbol: sym, limit: "1000" },
          "pull_events",
        );
        for (const tr of Array.isArray(trades) ? trades : []) {
          seq += 1;
          const symbol = (tr.symbol ?? sym).toUpperCase();
          const quoteCcy = inferBinanceQuoteCurrency(symbol);
          const localId = String(tr.id ?? seq);
          // Composite key includes opaque account tag + market + symbol + localId (C5)
          const extId = `binance:${acctTag}:spot:${symbol}:${localId}`;
          const iso = new Date(tr.time ?? 0).toISOString();
          const day = iso.slice(0, 10) as Day;
          const kind = tr.isBuyer === false ? "sell" : "buy";
          const qty = parseDecimalToAtoms(tr.qty, 8, { abs: true });
          const grossMinor = parseDecimalToScaledBigInt(tr.quoteQty, 2, {
            abs: true,
          });
          const feeAsset = (tr.commissionAsset ?? quoteCcy).toUpperCase();
          const feeQty = parseDecimalToAtoms(tr.commission, 8, { abs: true });

          rows.push({
            externalId: extId,
            version: 1,
            kind: "fill",
            at: iso,
            trade: {
              portfolioId: "00000000-0000-4000-8000-000000000000",
              instrument: {
                symbol,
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
      }

      return {
        account,
        period,
        rows,
        next: null,
        gaps,
      };
    },

    async pullPositions(_ctx: Ctx, _ref: BrokerRef, _account: string) {
      return [];
    },

    async pullBalances(_ctx: Ctx, _ref: BrokerRef, _account: string) {
      return [];
    },

    async revoke(_ctx: Ctx, ref: BrokerRef): Promise<void> {
      sessions.delete(ref.id);
    },
  };
}
