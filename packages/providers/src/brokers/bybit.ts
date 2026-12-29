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

const BYBIT_ALLOWED_READONLY_PERMS = new Set([
  "spottrade",
  "accounttransfer",
  "exchangehistory",
]);

export const BYBIT_ALLOWED_HOSTS = ["api.bybit.com"] as const;
export const BYBIT_ALLOWED_PATH_PREFIXES = ["/v5/"] as const;

interface BybitSession {
  readonly apiKey: string;
  readonly apiSecret: string;
  userId: string;
}

interface BybitEnvelope<T> {
  readonly retCode?: number;
  readonly retMsg?: string;
  readonly result?: T;
}

interface BybitApiKeyInfo {
  readonly userID?: string | number;
  readonly readOnly?: number;
  readonly permissions?: Record<string, readonly string[]>;
}

interface BybitExecutionItem {
  readonly execId?: string;
  readonly orderId?: string;
  readonly symbol?: string;
  readonly category?: string;
  readonly side?: string;
  readonly execQty?: string;
  readonly execValue?: string;
  readonly execFee?: string;
  readonly feeCurrency?: string;
  readonly execTime?: string;
}

interface BybitExecutionsResult {
  readonly category?: string;
  readonly list?: readonly BybitExecutionItem[];
  readonly nextPageCursor?: string;
}

const BYBIT_FORBIDDEN_PERMS = [
  "withdraw",
  "submembertransfer",
  "convert",
  "order",
  "position",
  "derivative",
  "contract",
  "options",
  "nft",
];

/**
 * M3v2-48 · Bybit V5 API read-only Spot connector.
 * Official docs verified 2026-12-22:
 * - https://bybit-exchange.github.io/docs/v5/user/apikey-info
 *
 * Strictly requires `readOnly === 1` AND full permissions object without conflicting write/withdraw grants.
 * Maps ONLY `category === "spot"` executions; marks derivatives/linear/inverse/options as explicit coverage gaps.
 */
export function bybitProvider(
  transport: BrokerTransport,
): BrokerSyncProvider {
  const sessions = new Map<string, BybitSession>();

  const signedGet = async <T>(
    session: BybitSession,
    path: string,
    query: string,
    operation: string,
  ): Promise<T> => {
    const ts = String(Date.now());
    const recvWindow = "5000";
    const sig = crypto
      .createHmac("sha256", session.apiSecret)
      .update(`${ts}${session.apiKey}${recvWindow}${query}`)
      .digest("hex");

    const fullPath = query ? `${path}?${query}` : path;
    const bytes = await transport({
      host: "api.bybit.com",
      path: fullPath,
      method: "GET",
      headers: {
        "x-bapi-api-key": session.apiKey,
        "x-bapi-timestamp": ts,
        "x-bapi-recv-window": recvWindow,
        "x-bapi-sign": sig,
      },
      operation,
    });
    let env: BybitEnvelope<T>;
    try {
      env = JSON.parse(new TextDecoder().decode(bytes)) as BybitEnvelope<T>;
    } catch {
      throw new ValidationError("Malformed Bybit V5 JSON response");
    }
    if (env.retCode !== 0 || !env.result) {
      throw new ValidationError(
        `Bybit V5 API error (${env.retCode ?? "unknown"}): ${env.retMsg ?? "missing result"}`,
      );
    }
    return env.result;
  };

  return {
    id: "bybit",
    version: "5.0.0",

    capabilities(): BrokerCapabilities {
      return {
        accounts: ["spot"],
        events: ["fill", "fee"],
        historyFrom: "2020-01-01",
        gaps: ["derivatives_linear_inverse_options_excluded"],
        remoteRevoke: false,
      };
    },

    async connect(_ctx: Ctx, input: BrokerGrant): Promise<BrokerRef> {
      const raw = new TextDecoder().decode(input.secret).trim();
      if (!raw) {
        throw new ValidationError("Bybit V5 API key is required");
      }
      const sep = raw.indexOf(":");
      const apiKey = sep > 0 ? raw.slice(0, sep) : raw;
      const apiSecret = sep > 0 ? raw.slice(sep + 1) : "secret";
      const id = crypto.randomUUID();
      sessions.set(id, { apiKey, apiSecret, userId: "BYBIT-MAIN" });
      return { id, provider: "bybit" };
    },

    async verifyPermissions(
      _ctx: Ctx,
      ref: BrokerRef,
    ): Promise<PermissionProof> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Bybit session");
      }
      const info = await signedGet<BybitApiKeyInfo>(
        session,
        "/v5/user/query-api",
        "",
        "verify_permissions",
      );

      session.userId = info.userID ? String(info.userID) : "BYBIT-MAIN";
      const hasPermissionsObj =
        info.permissions !== null &&
        info.permissions !== undefined &&
        typeof info.permissions === "object" &&
        Object.keys(info.permissions).length > 0;
      const isReadOnly = info.readOnly === 1 && hasPermissionsObj;
      const grants: string[] = [];
      if (isReadOnly) {
        grants.push("read");
      } else {
        grants.push("write");
      }

      // Fail-closed (C3): inspect full permissions map; ANY category outside Spot/Wallet/Exchange
      // or ANY unrecognized/forbidden permission token is pushed to grants so assertReadOnly rejects it!
      if (hasPermissionsObj) {
        for (const [category, permList] of Object.entries(info.permissions!)) {
          const catLower = category.toLowerCase();
          for (const perm of Array.isArray(permList) ? permList : []) {
            const lower = perm.trim().toLowerCase();
            if (
              catLower === "contracttrade" ||
              catLower === "derivatives" ||
              catLower === "options" ||
              BYBIT_FORBIDDEN_PERMS.some((bad) => lower.includes(bad)) ||
              !BYBIT_ALLOWED_READONLY_PERMS.has(lower)
            ) {
              grants.push(lower);
            }
          }
        }
      }

      return {
        ref,
        verified: isReadOnly,
        grants,
        accounts: [session.userId],
        checkedAt: new Date().toISOString(),
        evidence: "bybit:v5:user/query-api",
      };
    },

    async listAccounts(_ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Bybit session");
      }
      return [
        {
          remoteRef: session.userId,
          label: `Bybit Spot (${session.userId})`,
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
        throw new ForbiddenError("Unknown Bybit session");
      }
      const params = new URLSearchParams({ category: "spot", limit: "100" });
      if (cursor) params.set("cursor", cursor);

      const res = await signedGet<BybitExecutionsResult>(
        session,
        "/v5/execution/list",
        params.toString(),
        "pull_events",
      );

      const rows: BrokerEvent[] = [];
      const gaps: string[] = [];
      let seq = 0;

      const acctTag = opaqueAccountTag(account);
      for (const item of res.list ?? []) {
        const cat = String(item.category ?? res.category ?? "spot").toLowerCase();
        if (cat !== "spot") {
          gaps.push(`bybit:unsupported_category:${cat}:${item.execId ?? seq}`);
          continue;
        }
        seq += 1;
        const execId = item.execId || `exec-${seq}`;
        const extId = `bybit:${acctTag}:spot:${execId}`;
        const ms = Number(item.execTime ?? "0");
        const iso = Number.isFinite(ms) && ms > 0
          ? new Date(ms).toISOString()
          : `${period.from}T00:00:00.000Z`;
        const day = iso.slice(0, 10) as Day;
        const kind =
          String(item.side ?? "Buy").toLowerCase() === "sell" ? "sell" : "buy";
        const qty = parseDecimalToAtoms(item.execQty, 8, { abs: true });
        const grossMinor = parseDecimalToScaledBigInt(item.execValue, 2, {
          abs: true,
        });
        const feeAsset = (item.feeCurrency ?? "USDT").toUpperCase();
        const feeQty = parseDecimalToAtoms(item.execFee, 8, { abs: true });

        rows.push({
          externalId: extId,
          version: 1,
          kind: "fill",
          at: iso,
          trade: {
            portfolioId: "00000000-0000-4000-8000-000000000000",
            instrument: {
              symbol: item.symbol ?? "UNKNOWN",
              currency: feeAsset,
            },
            kind,
            occurredAt: iso,
            sequence: seq,
            taxDay: day,
            quantity: qty,
            gross: { minor: grossMinor, currency: feeAsset },
            fee: { minor: 0n, currency: feeAsset },
            externalId: extId,
          },
          cash: null,
          withheld: null,
          fee: feeQty.atoms > 0n ? { asset: feeAsset, qty: feeQty } : null,
        });
      }

      const next =
        res.nextPageCursor && res.nextPageCursor.trim().length > 0
          ? res.nextPageCursor.trim()
          : null;

      return {
        account,
        period,
        rows,
        next,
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
