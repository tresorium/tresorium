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
  multiplyDecimalsToScaledBigInt,
  opaqueAccountTag,
  parseDecimalToAtoms,
  parseDecimalToScaledBigInt,
} from "./decimal.js";

export const COINBASE_ALLOWED_HOSTS = ["api.coinbase.com"] as const;
export const COINBASE_ALLOWED_PATH_PREFIXES = ["/api/v3/brokerage/"] as const;

interface CoinbaseSession {
  readonly keyName: string;
  readonly signingKey: string;
  portfolioUuid: string;
}

interface CoinbaseKeyPermissions {
  readonly can_view?: boolean;
  readonly can_trade?: boolean;
  readonly can_transfer?: boolean;
  readonly portfolio_uuid?: string;
  readonly portfolio_type?: string;
}

interface CoinbaseFill {
  readonly entry_id?: string;
  readonly trade_id?: string;
  readonly order_id?: string;
  readonly trade_time?: string;
  readonly product_id?: string;
  readonly side?: string;
  readonly size?: string;
  readonly price?: string;
  readonly commission?: string;
}

interface CoinbaseFillsResponse {
  readonly fills?: readonly CoinbaseFill[];
  readonly cursor?: string | null;
}

function quoteCurrencyOf(productId: string): string {
  const parts = productId.split("-");
  return (parts[1] ?? "USD").toUpperCase();
}

/**
 * M3v2-46 · Coinbase Advanced Trade API (v3) read-only connector.
 * Official docs verified 2026-12-22:
 * - https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/data-api/get-api-key-permissions
 *
 * Verifies `can_view === true && can_trade === false && can_transfer === false` and bound portfolio_uuid.
 * Maps individual fills by `entry_id`/`trade_id` across cursor pages so multiple fills of one order stay distinct.
 */
export function coinbaseProvider(
  transport: BrokerTransport,
): BrokerSyncProvider {
  const sessions = new Map<string, CoinbaseSession>();

  const buildAuthHeaders = (
    session: CoinbaseSession,
    _method: string,
    _path: string,
  ): Record<string, string> => {
    // Official Coinbase CDP Advanced Trade API uses Authorization: Bearer <JWT> (I4)
    return {
      authorization: `Bearer ${session.signingKey}`,
    };
  };

  return {
    id: "coinbase",
    version: "3.0.0",

    capabilities(): BrokerCapabilities {
      return {
        accounts: ["portfolio"],
        events: ["fill", "fee"],
        historyFrom: "2020-01-01",
        gaps: ["staking_rewards_separate"],
        remoteRevoke: false,
      };
    },

    async connect(_ctx: Ctx, input: BrokerGrant): Promise<BrokerRef> {
      const raw = new TextDecoder().decode(input.secret).trim();
      if (!raw) {
        throw new ValidationError("Coinbase CDP signing secret is required");
      }
      const sep = raw.indexOf(":");
      const keyName = sep > 0 ? raw.slice(0, sep) : "cdp-key";
      const signingKey = sep > 0 ? raw.slice(sep + 1) : raw;
      const id = crypto.randomUUID();
      sessions.set(id, { keyName, signingKey, portfolioUuid: "default" });
      return { id, provider: "coinbase" };
    },

    async verifyPermissions(
      _ctx: Ctx,
      ref: BrokerRef,
    ): Promise<PermissionProof> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Coinbase session");
      }
      const path = "/api/v3/brokerage/key_permissions";
      const bytes = await transport({
        host: "api.coinbase.com",
        path,
        method: "GET",
        headers: buildAuthHeaders(session, "GET", path),
        operation: "verify_permissions",
      });
      let perms: CoinbaseKeyPermissions;
      try {
        perms = JSON.parse(
          new TextDecoder().decode(bytes),
        ) as CoinbaseKeyPermissions;
      } catch {
        throw new ValidationError("Malformed Coinbase key_permissions JSON");
      }

      // Fail-closed (C3): require explicit can_view===true, can_trade===false, can_transfer===false, and non-empty portfolio_uuid!
      const portfolioUuid = perms.portfolio_uuid?.trim() ?? "";
      const explicitReadOnly =
        perms.can_view === true &&
        perms.can_trade === false &&
        perms.can_transfer === false &&
        portfolioUuid.length > 0;

      if (portfolioUuid.length > 0) {
        session.portfolioUuid = portfolioUuid;
      }

      const grants: string[] = [];
      if (perms.can_view === true) grants.push("read");
      if (perms.can_trade !== false) grants.push("trade");
      if (perms.can_transfer !== false) grants.push("transfer");

      return {
        ref,
        verified: explicitReadOnly,
        grants,
        accounts: portfolioUuid.length > 0 ? [portfolioUuid] : [],
        checkedAt: new Date().toISOString(),
        evidence: "coinbase:v3:key_permissions",
      };
    },

    async listAccounts(_ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Coinbase session");
      }
      return [
        {
          remoteRef: session.portfolioUuid,
          label: `Coinbase Advanced (${session.portfolioUuid})`,
          kind: "portfolio",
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
        throw new ForbiddenError("Unknown Coinbase session");
      }
      const query = cursor
        ? `?cursor=${encodeURIComponent(cursor)}&limit=100`
        : "?limit=100";
      const path = `/api/v3/brokerage/orders/historical/fills${query}`;
      const bytes = await transport({
        host: "api.coinbase.com",
        path,
        method: "GET",
        headers: buildAuthHeaders(session, "GET", path),
        operation: "pull_events",
      });
      let payload: CoinbaseFillsResponse;
      try {
        payload = JSON.parse(
          new TextDecoder().decode(bytes),
        ) as CoinbaseFillsResponse;
      } catch {
        throw new ValidationError("Malformed Coinbase fills JSON");
      }

      const rows: BrokerEvent[] = [];
      let seq = 0;

      const acctTag = opaqueAccountTag(account);
      for (const fill of payload.fills ?? []) {
        seq += 1;
        const fillId = fill.entry_id || fill.trade_id || `fill-${seq}`;
        const iso = fill.trade_time
          ? new Date(fill.trade_time).toISOString()
          : `${period.from}T00:00:00.000Z`;
        const day = iso.slice(0, 10) as Day;
        const product = fill.product_id ?? "BTC-USD";
        const quoteCcy = quoteCurrencyOf(product);
        const kind =
          String(fill.side ?? "BUY").toUpperCase() === "SELL" ? "sell" : "buy";
        const qty = parseDecimalToAtoms(fill.size, 8, { abs: true });
        // Full-precision bigint multiplication before converting to minor currency units (I8)
        const grossMinor = multiplyDecimalsToScaledBigInt(
          fill.size,
          fill.price,
          2,
        );
        const feeMinor = parseDecimalToScaledBigInt(fill.commission, 2, {
          abs: true,
        });
        const extId = `coinbase:${acctTag}:${fillId}`;

        rows.push({
          externalId: extId,
          version: 1,
          kind: "fill",
          at: iso,
          trade: {
            portfolioId: "00000000-0000-4000-8000-000000000000",
            instrument: {
              symbol: product,
              currency: quoteCcy,
            },
            kind,
            occurredAt: iso,
            sequence: seq,
            taxDay: day,
            quantity: qty,
            gross: { minor: grossMinor, currency: quoteCcy },
            fee: { minor: feeMinor, currency: quoteCcy },
            externalId: extId,
          },
          cash: null,
          withheld: null,
          fee:
            feeMinor > 0n
              ? { asset: quoteCcy, qty: { atoms: feeMinor, scale: 2 } }
              : null,
        });
      }

      const nextCursor =
        payload.cursor && payload.cursor.trim().length > 0
          ? payload.cursor.trim()
          : null;

      return {
        account,
        period,
        rows,
        next: nextCursor,
        gaps: [],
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
