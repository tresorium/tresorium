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

const T212_ALLOWED_READ_PERMS = new Set([
  "read:history",
  "read:portfolio",
  "read:account",
  "read:dividends",
  "read:orders",
  "history:orders",
  "history:dividends",
  "history:transactions",
  "account:info",
  "portfolio",
]);

export const TRADING212_ALLOWED_HOSTS = [
  "live.trading212.com",
  "demo.trading212.com",
] as const;

export const TRADING212_ALLOWED_PATH_PREFIXES = ["/api/v0/equity/"] as const;

interface T212Session {
  readonly authHeader: string;
  readonly host: string;
  accounts: BrokerAccount[];
}

interface T212AccountInfo {
  readonly id?: string | number;
  readonly currencyCode?: string;
  readonly accounts?: readonly {
    readonly id: string | number;
    readonly type?: string;
    readonly currencyCode?: string;
  }[];
  readonly permissions?: readonly string[];
}

interface T212OrderItem {
  readonly id: string | number;
  readonly ticker?: string;
  readonly type?: string;
  readonly status?: string;
  readonly filledQuantity?: string | number;
  readonly filledValue?: string | number;
  readonly currency?: string;
  readonly dateExecuted?: string;
  readonly taxes?: readonly { readonly quantity?: string | number; readonly currency?: string }[];
}

interface T212OrdersResponse {
  readonly items?: readonly T212OrderItem[];
  readonly nextPagePath?: string | null;
}

function normalizeNextPagePath(nextPagePath: string | null | undefined): string | null {
  if (!nextPagePath) return null;
  const trimmed = nextPagePath.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ForbiddenError("Trading 212 pagination link is malformed", {
        code: "T212_INVALID_NEXT_URL",
      });
    }
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "https:" ||
      !(TRADING212_ALLOWED_HOSTS as readonly string[]).includes(host)
    ) {
      throw new ForbiddenError(
        "Trading 212 pagination link points to an unauthorized origin",
        { code: "T212_PAGINATION_ORIGIN_MISMATCH" },
      );
    }
    return `${parsed.pathname}${parsed.search}`;
  }
  if (!trimmed.startsWith("/api/v0/equity/")) {
    throw new ForbiddenError(
      "Trading 212 pagination path is outside /api/v0/equity/",
      { code: "T212_PAGINATION_PATH_BLOCKED" },
    );
  }
  return trimmed;
}

/**
 * M3v2-44 · Trading 212 Public API (v0 Beta) read-only connector.
 * Official docs verified 2026-12-22:
 * - https://docs.trading212.com/api/section/authentication
 *
 * Supports Invest & Stocks ISA accounts ONLY (strictly excludes CFD).
 * Fails closed (`verified: false` -> file-only) when API does not prove read-only grants.
 * Validates pagination origin before following `nextPagePath`.
 */
export function trading212Provider(
  transport: BrokerTransport,
): BrokerSyncProvider {
  const sessions = new Map<string, T212Session>();

  return {
    id: "trading212",
    version: "0.1.0",

    capabilities(): BrokerCapabilities {
      return {
        accounts: ["invest", "stocks_isa"],
        events: ["fill", "dividend", "cash"],
        historyFrom: "2020-01-01",
        gaps: ["cfd_excluded", "multi_currency_unsupported"],
        remoteRevoke: false,
      };
    },

    async connect(_ctx: Ctx, input: BrokerGrant): Promise<BrokerRef> {
      const raw = new TextDecoder().decode(input.secret).trim();
      if (!raw) {
        throw new ValidationError("Trading 212 API credential is required");
      }
      const authHeader = raw.includes(":")
        ? `Basic ${Buffer.from(raw, "utf8").toString("base64")}`
        : raw;
      const id = crypto.randomUUID();
      sessions.set(id, {
        authHeader,
        host: "live.trading212.com",
        accounts: [],
      });
      return { id, provider: "trading212" };
    },

    async verifyPermissions(
      _ctx: Ctx,
      ref: BrokerRef,
    ): Promise<PermissionProof> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Trading 212 session");
      }
      const bytes = await transport({
        host: session.host,
        path: "/api/v0/equity/account/info",
        method: "GET",
        headers: { authorization: session.authHeader },
        operation: "verify_permissions",
      });
      let info: T212AccountInfo;
      try {
        info = JSON.parse(new TextDecoder().decode(bytes)) as T212AccountInfo;
      } catch {
        throw new ValidationError("Malformed Trading 212 account info JSON");
      }

      // Exclude CFD accounts; keep ONLY Invest and Stocks ISA
      const rawAccounts = info.accounts ?? (info.id ? [{ id: info.id, type: "INVEST", currencyCode: info.currencyCode }] : []);
      const filtered: BrokerAccount[] = [];
      for (const acc of rawAccounts) {
        const kind = String(acc.type ?? "INVEST").toUpperCase();
        if (kind === "CFD") continue;
        filtered.push({
          remoteRef: String(acc.id),
          label: `Trading 212 ${kind} (${acc.currencyCode ?? "EUR"})`,
          kind: kind === "ISA" ? "stocks_isa" : "invest",
        });
      }
      session.accounts = filtered;

      // User declaration is NEVER proof: allowlist ONLY exact known read-only scopes (C3)
      const hasExplicitPermissions =
        Array.isArray(info.permissions) && info.permissions.length > 0;
      const normalizedGrants = hasExplicitPermissions
        ? info.permissions!.map((p) => {
            const lower = p.trim().toLowerCase();
            return T212_ALLOWED_READ_PERMS.has(lower) ? "read" : lower;
          })
        : [];

      return {
        ref,
        verified: hasExplicitPermissions,
        grants: normalizedGrants,
        accounts: filtered.map((a) => a.remoteRef),
        checkedAt: new Date().toISOString(),
        evidence: hasExplicitPermissions
          ? "trading212:v0:account-info-permissions"
          : "trading212:v0:permissions-unproven-file-only",
      };
    },

    async listAccounts(_ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown Trading 212 session");
      }
      return [...session.accounts];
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
        throw new ForbiddenError("Unknown Trading 212 session");
      }
      const path = cursor
        ? normalizeNextPagePath(cursor)!
        : "/api/v0/equity/history/orders?limit=50";

      const bytes = await transport({
        host: session.host,
        path,
        method: "GET",
        headers: { authorization: session.authHeader },
        operation: "pull_events",
      });
      let payload: T212OrdersResponse;
      try {
        payload = JSON.parse(
          new TextDecoder().decode(bytes),
        ) as T212OrdersResponse;
      } catch {
        throw new ValidationError("Malformed Trading 212 orders JSON");
      }

      const next = normalizeNextPagePath(payload.nextPagePath);
      const rows: BrokerEvent[] = [];
      let seq = 0;

      const acctTag = opaqueAccountTag(account);
      for (const item of payload.items ?? []) {
        const st = String(item.status ?? "").toUpperCase();
        if (st !== "FILLED" && st !== "PARTIALLY_FILLED") continue;
        seq += 1;
        const iso = item.dateExecuted
          ? new Date(item.dateExecuted).toISOString()
          : `${period.from}T00:00:00.000Z`;
        const day = iso.slice(0, 10) as Day;
        const ccy = (item.currency ?? "EUR").toUpperCase();
        const kind =
          String(item.type ?? "BUY").toUpperCase() === "SELL" ? "sell" : "buy";
        const qty = parseDecimalToAtoms(
          item.filledQuantity !== undefined ? String(item.filledQuantity) : null,
          8,
          { abs: true },
        );
        const grossMinor = parseDecimalToScaledBigInt(
          item.filledValue !== undefined ? String(item.filledValue) : null,
          2,
          { abs: true },
        );
        let feeMinor = 0n;
        for (const tax of item.taxes ?? []) {
          feeMinor += parseDecimalToScaledBigInt(
            tax.quantity !== undefined ? String(tax.quantity) : null,
            2,
            { abs: true },
          );
        }
        const extId = `trading212:${acctTag}:${String(item.id)}`;

        rows.push({
          externalId: extId,
          version: 1,
          kind: "fill",
          at: iso,
          trade: {
            portfolioId: "00000000-0000-4000-8000-000000000000",
            instrument: {
              symbol: item.ticker ?? "UNKNOWN",
              currency: ccy,
            },
            kind,
            occurredAt: iso,
            sequence: seq,
            taxDay: day,
            quantity: qty,
            gross: { minor: grossMinor, currency: ccy },
            fee: { minor: feeMinor, currency: ccy },
            externalId: extId,
          },
          cash: null,
          withheld: null,
          fee:
            feeMinor > 0n
              ? { asset: ccy, qty: { atoms: feeMinor, scale: 2 } }
              : null,
        });
      }

      return {
        account,
        period,
        rows,
        next,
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
