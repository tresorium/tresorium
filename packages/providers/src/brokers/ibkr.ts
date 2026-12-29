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
import { parseCsvGridSync } from "@tresorium/imports/grid";
import {
  opaqueAccountTag,
  parseDecimalToAtoms,
  parseDecimalToScaledBigInt,
} from "./decimal.js";

export const IBKR_ALLOWED_HOSTS = [
  "ndcdyn.interactivebrokers.com",
  "gdcdyn.interactivebrokers.com",
] as const;

export const IBKR_ALLOWED_PATH_PREFIXES = [
  "/AccountManagement/FlexWebService/",
  "/Universal/servlet/",
] as const;

export interface IbkrProviderOptions {
  readonly selectedAccounts?: readonly string[];
  readonly maxPollAttempts?: number;
  readonly pollDelayMs?: number;
}

interface IbkrSession {
  readonly token: string;
  readonly queryId: string;
  readonly selectedAccounts: readonly string[];
  lastAccounts: readonly string[];
}

const DEFAULT_MAX_POLL_ATTEMPTS = 6;
const DEFAULT_POLL_DELAY_MS = 1000;

function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, "i");
  const m = re.exec(xml);
  return m?.[1]?.trim() ?? null;
}

function parseIbkrDateTime(raw: string): { readonly iso: string; readonly day: Day } {
  const cleaned = raw.trim().replace(";", "T");
  const normalized = cleaned.includes("T")
    ? cleaned.endsWith("Z")
      ? cleaned
      : `${cleaned}Z`
    : `${cleaned}T00:00:00.000Z`;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) {
    const fallbackDay = "2026-01-01" as Day;
    return { iso: `${fallbackDay}T00:00:00.000Z`, day: fallbackDay };
  }
  const iso = new Date(ms).toISOString();
  return { iso, day: iso.slice(0, 10) as Day };
}

function parseFlexCredentials(secret: Uint8Array): {
  readonly token: string;
  readonly queryId: string;
} {
  const text = new TextDecoder().decode(secret).trim();
  const sep = text.indexOf(":");
  if (sep > 0) {
    return {
      token: text.slice(0, sep).trim(),
      queryId: text.slice(sep + 1).trim(),
    };
  }
  return { token: text, queryId: "default" };
}

/**
 * M3v2-43 · Interactive Brokers Flex Web Service (v3) read-only report connector.
 * Official docs verified 2026-12-22:
 * - https://www.interactivebrokers.com/docs/web-api/flex-web-service/client-portal-configuration/enable-and-create-access-token
 * - https://www.interactivebrokers.com/docs/web-api/api-reference/get-statement
 *
 * Uses `parseCsvGridSync` from `@tresorium/imports/grid`, bounded polling on error codes 1019/1003,
 * filters strictly to selected accounts BEFORE mapping events, and never logs tokens or URLs.
 */
export function ibkrProvider(
  transport: BrokerTransport,
  options: IbkrProviderOptions = {},
): BrokerSyncProvider {
  const maxPollAttempts = options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const pollDelayMs = options.pollDelayMs ?? DEFAULT_POLL_DELAY_MS;
  const sessions = new Map<string, IbkrSession>();

  const fetchStatementCsv = async (
    session: IbkrSession,
    period?: Period,
  ): Promise<string> => {
    const fdParam = period ? `&fd=${period.from.replaceAll("-", "")}` : "";
    const tdParam = period ? `&td=${period.to.replaceAll("-", "")}` : "";
    const sendBytes = await transport({
      host: "ndcdyn.interactivebrokers.com",
      path: `/AccountManagement/FlexWebService/SendRequest?t=${encodeURIComponent(session.token)}&q=${encodeURIComponent(session.queryId)}&v=3${fdParam}${tdParam}`,
      method: "GET",
      headers: { "user-agent": "Tresorium/1.0" },
      operation: "poll_statement",
    });
    const sendXml = new TextDecoder().decode(sendBytes);
    const status = extractXmlTag(sendXml, "Status");
    const refCode = extractXmlTag(sendXml, "ReferenceCode");
    if (status !== "Success" || !refCode) {
      throw new ValidationError(
        "IBKR Flex SendRequest did not return a valid ReferenceCode",
        { code: "IBKR_FLEX_SEND_FAILED" },
      );
    }

    for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
      const stmtBytes = await transport({
        host: "ndcdyn.interactivebrokers.com",
        path: `/AccountManagement/FlexWebService/GetStatement?t=${encodeURIComponent(session.token)}&q=${encodeURIComponent(refCode)}&v=3`,
        method: "GET",
        headers: { "user-agent": "Tresorium/1.0" },
        operation: "pull_events",
      });
      const text = new TextDecoder().decode(stmtBytes);
      const trimmed = text.trim();
      if (trimmed.startsWith("<FlexStatementResponse")) {
        const errCode = extractXmlTag(trimmed, "ErrorCode");
        if (errCode === "1019" || errCode === "1003") {
          if (pollDelayMs > 0) {
            await new Promise((r) => setTimeout(r, pollDelayMs));
          }
          continue;
        }
        throw new ValidationError(
          `IBKR Flex GetStatement returned error code ${errCode ?? "unknown"}`,
          { code: "IBKR_FLEX_STATEMENT_ERROR" },
        );
      }
      if (!trimmed.includes(",")) {
        throw new ValidationError("IBKR Flex GetStatement returned non-CSV payload", {
          code: "IBKR_FLEX_INVALID_PAYLOAD",
        });
      }
      return text;
    }

    throw new ValidationError("IBKR Flex statement polling exceeded attempt budget", {
      code: "IBKR_FLEX_POLL_TIMEOUT",
    });
  };

  return {
    id: "ibkr",
    version: "3.0.0",

    capabilities(): BrokerCapabilities {
      return {
        accounts: ["individual", "joint", "ira"],
        events: ["fill", "dividend", "cash", "fee"],
        historyFrom: "2020-01-01",
        gaps: ["real_time_intraday_quotes"],
        remoteRevoke: false,
      };
    },

    async connect(_ctx: Ctx, input: BrokerGrant): Promise<BrokerRef> {
      // IBKR Flex Web Service tokens are strictly reporting-only (`method: "report"`)
      if (input.method !== "report") {
        throw new ForbiddenError(
          "IBKR Flex requires a dedicated reporting-only Flex token (method: 'report'); file-only fallback applies otherwise",
          { code: "IBKR_REPORT_TOKEN_REQUIRED" },
        );
      }
      const { token, queryId } = parseFlexCredentials(input.secret);
      if (!token) {
        throw new ValidationError("IBKR Flex token is required");
      }
      const id = crypto.randomUUID();
      sessions.set(id, {
        token,
        queryId,
        selectedAccounts: options.selectedAccounts ?? [],
        lastAccounts: [],
      });
      return { id, provider: "ibkr" };
    },

    async verifyPermissions(
      _ctx: Ctx,
      ref: BrokerRef,
    ): Promise<PermissionProof> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown IBKR Flex session");
      }
      // Verify report-only Flex token by executing SendRequest + GetStatement and parsing CSV accounts
      const csv = await fetchStatementCsv(session);
      const grid = parseCsvGridSync(csv);
      if (grid.length < 1) {
        throw new ValidationError("Empty IBKR Flex CSV statement");
      }
      const headers = grid[0]!.map((h) => h.trim());
      const acctIdx = headers.indexOf("ClientAccountID");
      if (acctIdx < 0) {
        throw new ValidationError("IBKR Flex CSV missing ClientAccountID column");
      }
      const foundAccounts = new Set<string>();
      for (let i = 1; i < grid.length; i++) {
        const val = grid[i]?.[acctIdx]?.trim();
        if (val) foundAccounts.add(val);
      }
      const allowed =
        session.selectedAccounts.length > 0
          ? [...foundAccounts].filter((a) =>
              session.selectedAccounts.includes(a),
            )
          : [...foundAccounts];
      session.lastAccounts = allowed.sort();

      return {
        ref,
        verified: true,
        grants: ["read"],
        accounts: session.lastAccounts,
        checkedAt: new Date().toISOString(),
        evidence: "ibkr:flex-web-service-v3:report-only",
      };
    },

    async listAccounts(_ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]> {
      const session = sessions.get(ref.id);
      if (!session) {
        throw new ForbiddenError("Unknown IBKR Flex session");
      }
      return session.lastAccounts.map((acct) => ({
        remoteRef: acct,
        label: `IBKR ${acct}`,
        kind: "brokerage",
      }));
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
        throw new ForbiddenError("Unknown IBKR Flex session");
      }
      if (
        session.selectedAccounts.length > 0 &&
        !session.selectedAccounts.includes(account)
      ) {
        throw new ForbiddenError(
          `Account '${account}' is not in the selected IBKR Flex account subset`,
          { code: "IBKR_ACCOUNT_NOT_SELECTED" },
        );
      }

      const csv = await fetchStatementCsv(session, period);
      const grid = parseCsvGridSync(csv);
      if (grid.length < 2) {
        return { account, period, rows: [], next: null, gaps: [] };
      }

      const headers = grid[0]!.map((h) => h.trim());
      const idx = (name: string): number => headers.indexOf(name);
      const colAcct = idx("ClientAccountID");
      const colType = idx("RecordType");
      const colTradeId = idx("TradeID");
      const colDt = idx("DateTime");
      const colSymbol = idx("Symbol");
      const colSide = idx("Buy/Sell");
      const colQty = idx("Quantity");
      const colMoney = idx("TradeMoney");
      const colComm = idx("IBCommission");
      const colCommCcy = idx("IBCommissionCurrency");
      const colCcy = idx("CurrencyPrimary");
      const colAmount = idx("Amount");
      const colTax = idx("Tax");

      const rows: BrokerEvent[] = [];
      let seq = 0;

      for (let i = 1; i < grid.length; i++) {
        const row = grid[i];
        if (!row || row.length === 0) continue;
        const rowAcct = row[colAcct]?.trim() ?? "";
        // Filter strictly to selected account BEFORE any mapping
        if (rowAcct !== account) continue;

        const recType = (row[colType]?.trim() ?? "TRADE").toUpperCase();
        const extRaw = row[colTradeId]?.trim() || `row-${i}`;
        const { iso, day } = parseIbkrDateTime(row[colDt] ?? "");
        const symbol = row[colSymbol]?.trim() || "UNKNOWN";
        const ccy = (row[colCcy]?.trim() || "USD").toUpperCase();
        seq += 1;

        const acctTag = opaqueAccountTag(account);
        if (recType === "TRADE") {
          const sideRaw = (row[colSide]?.trim() ?? "BUY").toUpperCase();
          const kind = sideRaw === "SELL" ? "sell" : "buy";
          const qty = parseDecimalToAtoms(row[colQty], 8, { abs: true });
          const grossMinor = parseDecimalToScaledBigInt(row[colMoney], 2, {
            abs: true,
          });
          const feeMinor = parseDecimalToScaledBigInt(row[colComm], 2, {
            abs: true,
          });
          const feeCcy = (row[colCommCcy]?.trim() || ccy).toUpperCase();
          const extId = `ibkr:${acctTag}:${extRaw}`;

          rows.push({
            externalId: extId,
            version: 1,
            kind: "fill",
            at: iso,
            trade: {
              portfolioId: "00000000-0000-4000-8000-000000000000",
              instrument: {
                symbol,
                currency: ccy,
              },
              kind,
              occurredAt: iso,
              sequence: seq,
              taxDay: day,
              quantity: qty,
              gross: { minor: grossMinor, currency: ccy },
              fee: { minor: feeMinor, currency: feeCcy },
              externalId: extId,
            },
            cash: null,
            withheld: null,
            fee:
              feeMinor > 0n
                ? { asset: feeCcy, qty: { atoms: feeMinor, scale: 2 } }
                : null,
          });
        } else if (recType === "DIVIDEND") {
          const amountMinor = parseDecimalToScaledBigInt(row[colAmount], 2, {
            abs: true,
          });
          const taxMinor = parseDecimalToScaledBigInt(row[colTax], 2, {
            abs: true,
          });
          const extId = `ibkr:${acctTag}:${extRaw}`;
          rows.push({
            externalId: extId,
            version: 1,
            kind: "dividend",
            at: iso,
            trade: {
              portfolioId: "00000000-0000-4000-8000-000000000000",
              instrument: {
                symbol,
                currency: ccy,
              },
              kind: "dividend",
              occurredAt: iso,
              sequence: seq,
              taxDay: day,
              quantity: null,
              gross: { minor: amountMinor, currency: ccy },
              fee: null,
              externalId: extId,
            },
            cash: { minor: amountMinor, currency: ccy },
            withheld:
              taxMinor > 0n ? { minor: taxMinor, currency: ccy } : null,
            fee: null,
          });
        } else {
          rows.push({
            externalId: `ibkr:${acctTag}:${extRaw}`,
            version: 1,
            kind: "unsupported",
            at: iso,
            trade: null,
            cash: null,
            withheld: null,
            fee: null,
          });
        }
      }

      return {
        account,
        period,
        rows,
        next: null,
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
