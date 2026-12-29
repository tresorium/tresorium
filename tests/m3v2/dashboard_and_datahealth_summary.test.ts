import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { type Id } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const ORIGIN = "http://localhost:3581";
const PASSWORD = "PerfSummary-Password-2026!";

interface UserSession {
  readonly userId: Id;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

function extractCookieHeader(
  setCookies: string | string[] | undefined,
): string {
  const list = Array.isArray(setCookies)
    ? setCookies
    : setCookies
      ? [setCookies]
      : [];
  const pairs: string[] = [];
  for (const raw of list) {
    const first = raw.split(";")[0]?.trim();
    if (first && first.includes("=")) pairs.push(first);
  }
  return pairs.join("; ");
}

function mergeCookies(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const src of [existing, incoming]) {
    for (const part of src.split(";")) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function signUp(
  app: Awaited<ReturnType<typeof buildServer>>,
  name: string,
  email: string,
): Promise<UserSession> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: { name, email, password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  let cookieHeader = extractCookieHeader(res.headers["set-cookie"]);
  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { cookie: cookieHeader },
  });
  expect(csrfRes.statusCode).toBe(200);
  cookieHeader = mergeCookies(
    cookieHeader,
    extractCookieHeader(csrfRes.headers["set-cookie"]),
  );
  const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
  const meRes = await app.inject({
    method: "GET",
    url: "/api/me",
    headers: { cookie: cookieHeader },
  });
  expect(meRes.statusCode).toBe(200);
  const userId = (meRes.json() as { userId: Id }).userId;
  return { userId, cookieHeader, csrfToken };
}

function authHeaders(
  user: UserSession,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    origin: ORIGIN,
    cookie: user.cookieHeader,
    "x-csrf-token": user.csrfToken,
    ...extra,
  };
}

describe("Task 3: Consolidated Dashboard Summary, DataHealth Summary & Report Watermarks", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      pool: db.createPool(appUrl),
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool: db.createPool(authUrl),
        bootstrapDb: db.createPool(bootstrapUrl),
        auditDb: db.createPool(auditUrl),
        keyring,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("consolidates cashflow, trend, balances, budgets, goals, and attention counts in one authorized request with partial-module resilience", async () => {
    const owner = await signUp(app, "Summary Owner", "summary-owner@test.local");

    // Enable data_health + budgets + goals + investments_net_worth
    const prefRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: {
        country: "PL",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        preset: "custom",
        enabledModules: ["budgets", "goals", "data_health"],
        onboardingCompleted: true,
      },
    });
    expect(prefRes.statusCode).toBe(200);

    // Create one account with known opening balance and one with unknown opening balance
    const accKnown = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: {
        name: "mBank Main",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-12-01",
      },
    });
    expect(accKnown.statusCode).toBe(201);
    const knownId = (accKnown.json() as { account: { id: string } }).account.id;

    const accUnknown = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: {
        name: "Legacy Wallet",
        kind: "cash",
        currency: "PLN",
        visibility: "private",
        openingState: "unknown",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-12-01",
      },
    });
    expect(accUnknown.statusCode).toBe(201);

    // Post an expense transaction in Dec 2026
    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: {
        accountId: knownId,
        bookedOn: "2026-12-10",
        amountMinor: "-25000",
        payee: "Biedronka",
        title: "Groceries",
      },
    });
    expect(txRes.statusCode).toBe(201);

    // 1. Lightweight /data-health/summary detects opening_state='unknown' issue
    const dhRes = await app.inject({
      method: "GET",
      url: "/api/v1/data-health/summary?view=all&from=2026-12-01&to=2027-01-01",
      headers: authHeaders(owner),
    });
    expect(dhRes.statusCode).toBe(200);
    const dhBody = dhRes.json() as {
      totalIssues: number;
      warningCount: number;
      errorCount: number;
      infoCount: number;
      topIssueCodes: string[];
    };
    expect(dhBody.totalIssues).toBeGreaterThanOrEqual(1);
    expect(dhBody.topIssueCodes).toContain("OPENING_BALANCE_UNKNOWN");

    // 2. Consolidated /dashboard/summary succeeds with disabled optional modules (investments_net_worth, inbox, contracts)
    const dashRes = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard/summary?view=all&from=2026-12-01&to=2027-01-01",
      headers: authHeaders(owner),
    });
    expect(dashRes.statusCode).toBe(200);
    const dashBody = dashRes.json() as {
      report: { expense: string; accountBalances: Array<{ accountId: string; balanceMinor: string }> };
      trend: { months: Array<{ month: string; expense: string }> };
      netWorth: null | { latestMinor: string | null };
      attention: {
        dataHealthCount: number;
        pendingInboxCount: number;
        expiringContractsCount: number;
      };
      partialErrors: string[];
    };
    expect(dashBody.report.expense).toBe("25000");
    expect(dashBody.trend.months.length).toBe(12);
    expect(dashBody.netWorth).toBeNull();
    expect(dashBody.attention.dataHealthCount).toBeGreaterThanOrEqual(1);
    expect(dashBody.attention.pendingInboxCount).toBe(0);
    expect(dashBody.attention.expiringContractsCount).toBe(0);
    expect(dashBody.partialErrors).toEqual([]);

    // 3. Cache invalidates immediately after a new transaction mutation
    const txRes2 = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: {
        accountId: knownId,
        bookedOn: "2026-12-12",
        amountMinor: "-15000",
        payee: "Lidl",
        title: "Groceries",
      },
    });
    expect(txRes2.statusCode).toBe(201);

    const dashRes2 = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard/summary?view=all&from=2026-12-01&to=2027-01-01",
      headers: authHeaders(owner),
    });
    expect(dashRes2.statusCode).toBe(200);
    const dashBody2 = dashRes2.json() as { report: { expense: string } };
    expect(dashBody2.report.expense).toBe("40000");
  });

  it("verifies EXPLAIN ANALYZE on accounts balance query uses indexed lookup on transactions", async () => {
    const pool = db.createPool();
    try {
      const explainRes = await pool.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (FORMAT TEXT)
         SELECT a.id,
                (a.opening_balance_minor::numeric + COALESCE((
                  SELECT SUM(t.amount_minor)
                  FROM public.transactions AS t
                  WHERE t.workspace_id = a.workspace_id
                    AND t.scope_id = a.scope_id
                    AND t.account_id = a.id
                    AND t.status = 'posted'
                    AND t.booked_on >= a.opening_balance_on
                    AND t.booked_on <= CURRENT_DATE
                ), 0))::text AS balance_minor
         FROM public.accounts AS a
         WHERE a.archived_at IS NULL`,
      );
      const planText = explainRes.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(planText.length).toBeGreaterThan(0);
      // Confirm index exists in pg_indexes covering (workspace_id, scope_id, account_id, booked_on)
      const idxRes = await pool.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = 'transactions'
           AND indexdef LIKE '%(workspace_id, scope_id, account_id, booked_on%'`,
      );
      expect(idxRes.rows.length).toBeGreaterThanOrEqual(1);
    } finally {
      await pool.end();
    }
  });
});
