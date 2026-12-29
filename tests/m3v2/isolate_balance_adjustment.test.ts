import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adjustBalance,
  createBalanceAdjustmentApi,
} from "../../apps/api/src/adjustments.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { report } from "../../packages/core/src/analytics.js";
import { evaluateBudgets } from "../../packages/core/src/budgets.js";
import {
  POSTING_KINDS,
  type PostingKind,
  isPostingKind,
  post,
  split,
} from "../../packages/core/src/ledger.js";
import { balance } from "../../packages/core/src/money.js";
import {
  pairDetailed,
  summarizeCashflow,
} from "../../packages/core/src/reconcile.js";
import {
  type WealthExternalCashFlow,
  evaluateWealthPerformance,
} from "../../packages/core/src/wealth/performance.js";
import { linkTradeCash } from "../../packages/core/src/wealth/trades.js";
import { registerPlCountryPack } from "../../packages/country-packs/pl/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces, loadWebLocaleNamespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function makeDailyWealthSeries(
  fromDay: string,
  toDay: string,
  valueForDay: (day: string) => { totalMinor: bigint; isComplete?: boolean },
): Array<{ day: string; totalMinor: bigint; isComplete: boolean }> {
  const out: Array<{ day: string; totalMinor: bigint; isComplete: boolean }> =
    [];
  const cur = new Date(`${fromDay}T00:00:00Z`);
  const end = new Date(`${toDay}T00:00:00Z`);
  while (cur <= end) {
    const day = cur.toISOString().slice(0, 10);
    const entry = valueForDay(day);
    out.push({
      day,
      totalMinor: entry.totalMinor,
      isComplete: entry.isComplete ?? true,
    });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function resolveNestedKey(
  obj: Record<string, unknown>,
  dottedKey: string,
): unknown {
  let current: unknown = obj;
  for (const part of dottedKey.split(".")) {
    if (
      typeof current !== "object" ||
      current === null ||
      !Object.hasOwn(current, part)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

describe("M3v2-06 · PostingKind contract & pure TWR/XIRR boundary neutralization", () => {
  it("exports PostingKind = 'ordinary' | 'balance_adjustment' and type guard", () => {
    const kinds: readonly PostingKind[] = POSTING_KINDS;
    expect(kinds).toEqual(["ordinary", "balance_adjustment"]);
    expect(isPostingKind("ordinary")).toBe(true);
    expect(isPostingKind("balance_adjustment")).toBe(true);
    expect(isPostingKind("transfer")).toBe(false);
  });

  it("neutralizes a -1500n balance adjustment from 450000n -> 448500n so TWR and XIRR stay 0n bps", () => {
    const days = makeDailyWealthSeries("2026-03-01", "2026-03-31", (day) => ({
      totalMinor: day < "2026-03-10" ? 450000n : 448500n,
    }));
    const cashFlows: WealthExternalCashFlow[] = [
      {
        day: "2026-03-10",
        minor: -1500n,
        isTransfer: false,
        kind: "balance_adjustment",
      },
    ];

    const perf = evaluateWealthPerformance({
      days,
      cashFlows,
      from: "2026-03-01",
      to: "2026-03-31",
    });

    expect(perf.twr.warning).toBeNull();
    expect(perf.twr.bps).toBe(0n);
    expect(perf.xirr.warning).toBeNull();
    expect(perf.xirr.bps).toBe(0n);
  });

  it("emits MISSING_BOUNDARY_VALUATION warning in both TWR and XIRR when adjustment boundary day valuation is missing or incomplete", () => {
    const incompleteDays = makeDailyWealthSeries(
      "2026-03-01",
      "2026-03-31",
      (day) => ({
        totalMinor: day < "2026-03-10" ? 450000n : 448500n,
        isComplete: day !== "2026-03-10",
      }),
    );
    const cashFlows: WealthExternalCashFlow[] = [
      {
        day: "2026-03-10",
        minor: -1500n,
        isTransfer: false,
        kind: "balance_adjustment",
      },
    ];

    const perfIncomplete = evaluateWealthPerformance({
      days: incompleteDays,
      cashFlows,
      from: "2026-03-01",
      to: "2026-03-31",
    });

    expect(perfIncomplete.twr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(perfIncomplete.twr.bps).toBeNull();
    expect(perfIncomplete.xirr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(perfIncomplete.xirr.bps).toBeNull();

    // Even if an ordinary external flow cancels the adjustment net delta on the same day,
    // an incomplete boundary valuation on the adjustment day must still warn.
    const cancelingFlows: WealthExternalCashFlow[] = [
      {
        day: "2026-03-10",
        minor: 1500n,
        isTransfer: false,
        kind: "external",
      },
      {
        day: "2026-03-10",
        minor: -1500n,
        isTransfer: false,
        kind: "balance_adjustment",
      },
    ];
    const perfCanceled = evaluateWealthPerformance({
      days: incompleteDays,
      cashFlows: cancelingFlows,
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(perfCanceled.twr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(perfCanceled.xirr.warning).toBe("MISSING_BOUNDARY_VALUATION");
  });
});

describe("M3v2-06 · End-to-end balance adjustment isolation, guards, wealth recalculation & export/restore", () => {
  const baseUrl = "http://localhost:3000";
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface AuthedUser {
    readonly userId: string;
    readonly workspaceId: string;
    readonly jar: Map<string, string>;
    csrfToken: string;
  }

  let owner: AuthedUser;

  async function signUpUser(name: string): Promise<AuthedUser> {
    const email = `${name.toLowerCase().replace(/[^a-z0-9]/g, "")}-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: baseUrl, "content-type": "application/json" },
      payload: { email, password: "Str0ng!Password123", name },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const sessionRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(sessionRes.statusCode).toBe(200);
    const workspaceId = (sessionRes.json() as { workspaceId: string })
      .workspaceId;

    return { userId, workspaceId, jar, csrfToken };
  }

  function authedHeaders(
    user: AuthedUser = owner,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return {
      origin: baseUrl,
      cookie: toCookieHeader(user.jar),
      "x-csrf-token": user.csrfToken,
      "content-type": "application/json",
      ...extra,
    };
  }

  function idempHeaders(
    user: AuthedUser = owner,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return authedHeaders(user, {
      "idempotency-key": crypto.randomUUID(),
      ...extra,
    });
  }

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    const expectedVersions = await getExpectedMigrationVersions();
    const migrated = await migrate({ connectionString: db.connectionString });
    expect(migrated.appliedVersions).toEqual(expectedVersions);
    expect(migrated.appliedVersions).toContain(32);

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool();
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
        rpID: "localhost",
        rpName: "Tresorium Test",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      },
    });
    await app.ready();

    owner = await signUpUser("M3v206Owner");

    // Enable optional modules needed to verify M3 wealth, budgets, goals, forecast, and subscriptions isolation
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: idempHeaders(),
      payload: {
        enabledModules: [
          "investments_net_worth",
          "country_packs",
          "budgets",
          "goals",
          "subscriptions_cards",
        ],
      },
    });
    expect(modRes.statusCode).toBe(200);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("isolates -1500n adjustment from 450000n: balance & M3 wealth = 448500n while [income,consumption,cashflow,budget,twrBps] === [0n,0n,0n,0n,0n], and rejects zero/wrong-currency with 422", async () => {
    // 1. Create account with opening balance 450000n on 2026-03-01
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(),
      payload: {
        name: "Main Checking PLN",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "450000",
        openingBalanceOn: "2026-03-01",
        openingState: "known",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const account = (
      accRes.json() as {
        account: {
          id: string;
          scopeId: string;
          ownerUserId: string;
          visibility: "private" | "shared";
          revision: string;
        };
      }
    ).account;

    // Create an expense category & budget for 2026-03 so we verify budget spend stays 0n
    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: idempHeaders(),
      payload: { name: "Living", kind: "expense" },
    });
    expect(catRes.statusCode).toBe(201);
    const livingCatId = (catRes.json() as { category: { id: string } })
      .category.id;

    const budgetRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: idempHeaders(),
      payload: {
        name: "Monthly Living",
        categoryIds: [livingCatId],
        periodKind: "monthly",
        limitMinor: "100000",
        rollover: true,
        startsOn: "2026-03-01",
      },
    });
    expect(budgetRes.statusCode).toBe(201);

    // 2. Backfill & publish initial M3 wealth history [2026-03-01..2026-03-31] at 450000n
    const ctx = {
      user_id: owner.userId,
      workspace_id: owner.workspaceId,
      role: "owner" as const,
    };
    const scope = {
      workspace_id: owner.workspaceId,
      scope_id: account.scopeId,
      owner_user_id: account.ownerUserId,
      visibility: account.visibility,
    };
    const initialRunId = await backfill(ctx, scope, "2026-03-01", "2026-03-31", {
      pool: appPool,
    });
    await publish(initialRunId, { ctx, pool: appPool });

    // 3. Reject zero delta (422), wrong currency (422), missing confirmation (422), and date before opening (422)
    const zeroPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments/preview`,
      headers: authedHeaders(),
      payload: {
        day: "2026-03-10",
        deltaMinor: "0",
        currency: "PLN",
      },
    });
    expect(zeroPreviewRes.statusCode).toBe(422);

    const zeroCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: account.revision,
        day: "2026-03-10",
        deltaMinor: "0",
        currency: "PLN",
        reason: "Should fail because zero",
        confirm: true,
      },
    });
    expect(zeroCommitRes.statusCode).toBe(422);

    const wrongCurrencyRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: account.revision,
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "EUR",
        reason: "Wrong currency",
        confirm: true,
      },
    });
    expect(wrongCurrencyRes.statusCode).toBe(422);

    const noConsentRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: account.revision,
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Missing explicit confirmation",
        confirm: false,
      },
    });
    expect(noConsentRes.statusCode).toBe(422);

    const beforeOpeningRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: account.revision,
        day: "2026-02-28",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Before opening balance date",
        confirm: true,
      },
    });
    expect(beforeOpeningRes.statusCode).toBe(422);

    // 4. Preview adjustment: 450000n -> 448500n
    const previewRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments/preview`,
      headers: authedHeaders(),
      payload: {
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Bank statement fee reconciliation",
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      preview: {
        accountId: string;
        accountRevision: string;
        day: string;
        currency: string;
        beforeMinor: string;
        deltaMinor: string;
        afterMinor: string;
      };
    };
    expect(previewBody.preview).toEqual({
      accountId: account.id,
      accountRevision: "1",
      day: "2026-03-10",
      currency: "PLN",
      beforeMinor: "450000",
      deltaMinor: "-1500",
      afterMinor: "448500",
    });

    // 5. Commit adjustment with explicit consent
    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: previewBody.preview.accountRevision,
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Bank statement reconciliation",
        confirm: true,
      },
    });
    expect(commitRes.statusCode).toBe(201);
    const commitBody = commitRes.json() as {
      preview: { beforeMinor: string; deltaMinor: string; afterMinor: string };
      transaction: {
        id: string;
        postingKind: PostingKind;
        adjustmentReason: string | null;
        amountMinor: string;
        categoryId: string | null;
        payee: string;
        title: string;
        revision: string;
      };
      account: { id: string; balanceMinor: string | null; revision: string };
    };
    expect(commitBody.preview.beforeMinor).toBe("450000");
    expect(commitBody.preview.deltaMinor).toBe("-1500");
    expect(commitBody.preview.afterMinor).toBe("448500");
    expect(commitBody.transaction.postingKind).toBe("balance_adjustment");
    expect(commitBody.transaction.adjustmentReason).toBe(
      "Bank statement reconciliation",
    );
    expect(commitBody.transaction.amountMinor).toBe("-1500");
    expect(commitBody.transaction.categoryId).toBeNull();
    expect(commitBody.transaction.payee).toBe("");
    expect(commitBody.transaction.title).toBe("");
    expect(commitBody.account.revision).toBe("2");
    expect(commitBody.account.balanceMinor).toBe("448500");

    // Stale revision must fail with 409
    const staleRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${account.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: "1",
        day: "2026-03-11",
        deltaMinor: "-100",
        currency: "PLN",
        reason: "Stale revision retry",
        confirm: true,
      },
    });
    expect(staleRes.statusCode).toBe(409);

    // 6. Verify audit log recorded account.balance_adjustment
    const auditRes = await adminPool.query<{ action: string; result: string }>(
      `SELECT action, result
       FROM public.audit_events
       WHERE action = 'account.balance_adjustment'
       ORDER BY seq DESC
       LIMIT 1`,
    );
    expect(auditRes.rows[0]).toEqual({
      action: "account.balance_adjustment",
      result: "success",
    });

    // 7. Verify account balance = 448500n (both HTTP and core balance())
    const balHttpRes = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${account.id}/balance?day=2026-03-31`,
      headers: authedHeaders(),
    });
    expect(balHttpRes.statusCode).toBe(200);
    expect((balHttpRes.json() as { minor: string }).minor).toBe("448500");

    const coreChecks = await withScope(
      ctx,
      async (tx) => {
        const acctBal = await balance(tx, account.id, "2026-03-31");
        const rep = await report(tx, "all", "2026-03-01", "2026-04-01");
        const cf = await summarizeCashflow(tx, {
          from: "2026-03-01",
          to: "2026-03-31",
        });
        const budgetsEval = await evaluateBudgets(tx, "all", "2026-03-20");
        return { acctBal, rep, cf, budgetsEval };
      },
      { pool: appPool },
    );
    expect(coreChecks.acctBal.minor).toBe(448500n);

    // 8. Verify M3 wealth history was automatically recalculated from 2026-03-10
    const historyRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?from=2026-03-01&to=2026-03-31&view=all",
      headers: authedHeaders(),
    });
    expect(historyRes.statusCode).toBe(200);
    const historyBody = historyRes.json() as {
      days: Array<{
        day: string;
        cashMinor: string;
        totalMinor: string;
        isComplete: boolean;
      }>;
    };
    const dayBefore = historyBody.days.find((d) => d.day === "2026-03-09");
    const dayOf = historyBody.days.find((d) => d.day === "2026-03-10");
    const dayEnd = historyBody.days.find((d) => d.day === "2026-03-31");
    expect(dayBefore?.totalMinor).toBe("450000");
    expect(dayOf?.totalMinor).toBe("448500");
    expect(dayOf?.cashMinor).toBe("448500");
    expect(dayEnd?.totalMinor).toBe("448500");
    expect(dayEnd?.isComplete).toBe(true);

    // 9. Verify HTTP cashflow report, Sankey, budgets, and performance (TWR & XIRR)
    const cashflowHttpRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&view=all",
      headers: authedHeaders(),
    });
    expect(cashflowHttpRes.statusCode).toBe(200);
    const cashflowBody = cashflowHttpRes.json() as {
      report: {
        income: string;
        expense: string;
        net: string;
        flows: unknown[];
        accountBalances: Array<{ accountId: string; balanceMinor: string | null }>;
      };
    };
    expect(cashflowBody.report.flows).toEqual([]);
    const acctBalEntry = cashflowBody.report.accountBalances.find(
      (a) => a.accountId === account.id,
    );
    expect(acctBalEntry?.balanceMinor).toBe("448500");

    const perfHttpRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?from=2026-03-01&to=2026-03-31&view=all",
      headers: authedHeaders(),
    });
    expect(perfHttpRes.statusCode).toBe(200);
    const perfBody = perfHttpRes.json() as {
      twr: { bps: string | null; warning: string | null };
      xirr: { bps: string | null; warning: string | null };
    };
    expect(perfBody.twr.warning).toBeNull();
    expect(perfBody.xirr.warning).toBeNull();
    expect(BigInt(perfBody.xirr.bps!)).toBe(0n);

    const income = coreChecks.rep.income;
    const consumption = coreChecks.rep.expense;
    const cashflow = coreChecks.cf.net;
    const budget = coreChecks.budgetsEval.budgets.reduce(
      (sum, item) => sum + item.spentMinor,
      0n,
    );
    const twrBps = BigInt(perfBody.twr.bps!);

    expect([income, consumption, cashflow, budget, twrBps]).toEqual([
      0n,
      0n,
      0n,
      0n,
      0n,
    ]);
    expect(BigInt(cashflowBody.report.income)).toBe(0n);
    expect(BigInt(cashflowBody.report.expense)).toBe(0n);
    expect(BigInt(cashflowBody.report.net)).toBe(0n);
  });

  it("enforces server-only posting_kind, rejects PATCH/split/pair/reconcile/rules/uncategorized/forecast/subscriptions/goals pollution, and supports direct 6-arg adjustBalance", async () => {
    const ctx = {
      user_id: owner.userId,
      workspace_id: owner.workspaceId,
      role: "owner" as const,
    };

    const accARes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(),
      payload: {
        name: "Isolation Account A",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "200000",
        openingBalanceOn: "2026-01-01",
        openingState: "known",
      },
    });
    expect(accARes.statusCode).toBe(201);
    const accA = (
      accARes.json() as { account: { id: string; revision: string } }
    ).account;

    const accBRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(),
      payload: {
        name: "Isolation Account B",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
        openingState: "known",
      },
    });
    expect(accBRes.statusCode).toBe(201);
    const accB = (
      accBRes.json() as { account: { id: string; revision: string } }
    ).account;

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: idempHeaders(),
      payload: { name: "Groceries", kind: "expense" },
    });
    expect(catRes.statusCode).toBe(201);
    const catId = (catRes.json() as { category: { id: string } }).category.id;

    // 1. Server-only posting_kind: POST /transactions rejects postingKind and source='balance_adjustment'
    const spoofKindRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: idempHeaders(),
      payload: {
        accountId: accA.id,
        bookedOn: "2026-02-01",
        amountMinor: "-500",
        postingKind: "balance_adjustment",
      },
    });
    expect(spoofKindRes.statusCode).toBe(422);

    const spoofSourceRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: idempHeaders(),
      payload: {
        accountId: accA.id,
        bookedOn: "2026-02-01",
        amountMinor: "-500",
        source: "balance_adjustment",
      },
    });
    expect(spoofSourceRes.statusCode).toBe(422);

    // Ordinary transaction on accB (+1500 on 2026-02-10)
    const ordTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: idempHeaders(),
      payload: {
        accountId: accB.id,
        bookedOn: "2026-02-10",
        amountMinor: "1500",
        payee: "Ordinary Counterparty",
        title: "Ordinary Transfer Candidate",
      },
    });
    expect(ordTxRes.statusCode).toBe(201);
    const ordTx = (
      ordTxRes.json() as {
        transaction: { id: string; revision: string; postingKind: PostingKind };
      }
    ).transaction;
    expect(ordTx.postingKind).toBe("ordinary");

    // Ordinary PATCH cannot change posting_kind
    const patchOrdinaryKindRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${ordTx.id}`,
      headers: idempHeaders(),
      payload: {
        revision: ordTx.revision,
        postingKind: "balance_adjustment",
      },
    });
    expect(patchOrdinaryKindRes.statusCode).toBe(422);

    // Catch-all auto rule on accA (matches any negative tx on accA)
    const ruleRes = await app.inject({
      method: "POST",
      url: "/api/v1/rules",
      headers: idempHeaders(),
      payload: {
        name: "Catch-all AccA Rule",
        categoryId: catId,
        filters: { accountId: accA.id, maxAmountMinor: "0" },
      },
    });
    expect(ruleRes.statusCode).toBe(201);

    // 2. Call exact 6-arg domain signature adjustBalance(tx, accountId, day, delta, fx, revision)
    const adjId = await withScope(
      ctx,
      async (tx) => {
        const sameFx = {
          instrument: "PLN/PLN",
          currency: "PLN" as const,
          value: { n: 1n, d: 1n },
          at: "2026-02-10T00:00:00.000Z",
          source: "identity",
          basis: "fixing" as const,
        };
        await expect(
          adjustBalance(
            tx,
            accA.id,
            "2026-02-10",
            { minor: 0n, currency: "PLN" },
            sameFx,
            1n,
          ),
        ).rejects.toMatchObject({ statusCode: 422 });
        await expect(
          adjustBalance(
            tx,
            accA.id,
            "2026-02-10",
            { minor: -1500n, currency: "EUR" },
            sameFx,
            1n,
          ),
        ).rejects.toMatchObject({ statusCode: 422 });

        return adjustBalance(
          tx,
          accA.id,
          "2026-02-10",
          { minor: -1500n, currency: "PLN" },
          sameFx,
          1n,
        );
      },
      { pool: appPool },
    );

    // Excluded from uncategorized=true
    const uncatRes = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${accA.id}&uncategorized=true`,
      headers: authedHeaders(),
    });
    expect(uncatRes.statusCode).toBe(200);
    const uncatIds = (
      uncatRes.json() as { transactions: Array<{ id: string }> }
    ).transactions.map((t) => t.id);
    expect(uncatIds).not.toContain(adjId);

    // 3. Ordinary PATCH on balance_adjustment cannot categorize or mutate amount
    const patchAdjCatRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${adjId}`,
      headers: idempHeaders(),
      payload: {
        revision: "1",
        categoryId: catId,
      },
    });
    expect(patchAdjCatRes.statusCode).toBe(422);

    const patchAdjAmtRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${adjId}`,
      headers: idempHeaders(),
      payload: {
        revision: "1",
        amountMinor: "-2000",
      },
    });
    expect(patchAdjAmtRes.statusCode).toBe(422);

    // 4. Cannot split a balance_adjustment (HTTP & core)
    const splitHttpRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${adjId}/split`,
      headers: idempHeaders(),
      payload: {
        revision: "1",
        parts: [{ categoryId: catId, amountMinor: "-1500" }],
      },
    });
    expect(splitHttpRes.statusCode).toBe(422);

    await withScope(
      ctx,
      async (tx) => {
        await expect(
          split(tx, adjId, [{ category: catId, minor: -1500n }]),
        ).rejects.toMatchObject({ statusCode: 422 });
      },
      { pool: appPool },
    );

    // 5. Cannot pair a balance_adjustment as transfer (HTTP & core)
    const pairHttpRes = await app.inject({
      method: "POST",
      url: "/api/v1/transfers/pair",
      headers: idempHeaders(),
      payload: {
        leftTransactionId: adjId,
        rightTransactionId: ordTx.id,
      },
    });
    expect(pairHttpRes.statusCode).toBe(422);

    await withScope(
      ctx,
      async (tx) => {
        await expect(pairDetailed(tx, adjId, ordTx.id)).rejects.toMatchObject({
          statusCode: 422,
        });
      },
      { pool: appPool },
    );

    // 6. Bank reconciliation never matches/deduplicates against a balance_adjustment
    const reconcilePreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/reconcile/preview",
      headers: authedHeaders(),
      payload: {
        accountId: accA.id,
        rows: [
          {
            bookedOn: "2026-02-10",
            amountMinor: "-1500",
            currency: "PLN",
            payee: "",
            title: "",
          },
        ],
      },
    });
    expect(reconcilePreviewRes.statusCode).toBe(200);
    const previewRec = reconcilePreviewRes.json() as {
      decisions: Array<{ decision: string }>;
    };
    expect(previewRec.decisions[0]?.decision).toBe("import");

    // 7. Subscriptions suggestions ignore repeated monthly balance adjustments
    const subAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(),
      payload: {
        name: "Sub Isolation Account",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
        openingState: "known",
      },
    });
    expect(subAccRes.statusCode).toBe(201);
    let subAccRev = (
      subAccRes.json() as { account: { id: string; revision: string } }
    ).account.revision;
    const subAccId = (subAccRes.json() as { account: { id: string } }).account
      .id;
    for (const day of ["2026-01-15", "2026-02-15", "2026-03-15"]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/accounts/${subAccId}/adjustments`,
        headers: idempHeaders(),
        payload: {
          revision: subAccRev,
          day,
          deltaMinor: "-4999",
          currency: "PLN",
          reason: "Monthly reconciliation adjustment",
          confirm: true,
        },
      });
      expect(r.statusCode).toBe(201);
      subAccRev = (r.json() as { account: { revision: string } }).account
        .revision;
    }
    const subSuggestionsRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/suggestions",
      headers: authedHeaders(),
    });
    expect(subSuggestionsRes.statusCode).toBe(200);
    const proposals = (
      subSuggestionsRes.json() as { proposals: Array<{ accountId?: string }> }
    ).proposals;
    expect(proposals).toHaveLength(0);

    // 8. Goals dedicated-account trailing monthly pace ignores balance adjustments
    const goalAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(),
      payload: {
        name: "Dedicated Goal Savings",
        kind: "savings",
        currency: "PLN",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2025-10-01",
        openingState: "known",
      },
    });
    expect(goalAccRes.statusCode).toBe(201);
    const goalAcc = (
      goalAccRes.json() as { account: { id: string; revision: string } }
    ).account;

    // Post adjustment in previous completed calendar month so it falls inside trailing 3-month pace window
    const nowUtc = new Date();
    const prevMonthDate = new Date(
      Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth() - 1, 15),
    );
    const prevMonthDay = prevMonthDate.toISOString().slice(0, 10);
    const goalAdjRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${goalAcc.id}/adjustments`,
      headers: idempHeaders(),
      payload: {
        revision: goalAcc.revision,
        day: prevMonthDay,
        deltaMinor: "90000",
        currency: "PLN",
        reason: "Historical reconciliation adjustment",
        confirm: true,
      },
    });
    expect(goalAdjRes.statusCode).toBe(201);

    const goalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: idempHeaders(),
      payload: {
        name: "Emergency Cushion",
        targetMinor: "500000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: goalAcc.id,
      },
    });
    expect(goalRes.statusCode).toBe(201);
    const goal = (
      goalRes.json() as {
        goal: { savedBaseMinor: string; paceMonthlyBaseMinor: string };
      }
    ).goal;
    expect(goal.savedBaseMinor).toBe("190000");
    expect(goal.paceMonthlyBaseMinor).toBe("0");

    // 9. Forecast variable expense baseline excludes balance adjustments
    const forecastRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=all",
      headers: authedHeaders(),
    });
    expect(forecastRes.statusCode).toBe(200);
    const forecastBody = forecastRes.json() as {
      points: Array<{ variableExpenseMinor: string }>;
    };
    expect(forecastBody.points.length).toBe(3);
    for (const pt of forecastBody.points) {
      expect(BigInt(pt.variableExpenseMinor)).toBe(0n);
    }

    // 10. Direct core post() rejects balance_adjustment unless source='balance_adjustment'
    await withScope(
      ctx,
      async (tx) => {
        const sameFx = {
          instrument: "PLN/PLN",
          currency: "PLN" as const,
          value: { n: 1n, d: 1n },
          at: "2026-02-12T00:00:00.000Z",
          source: "identity",
          basis: "fixing" as const,
        };
        await expect(
          post(
            tx,
            accA.id,
            {
              sourceId: null,
              booked: "2026-02-12",
              occurred: null,
              amount: { minor: -100n, currency: "PLN" },
              payee: "",
              title: "",
            },
            sameFx,
            {
              source: "manual",
              postingKind: "balance_adjustment",
              adjustmentReason: "Wrong source",
            },
          ),
        ).rejects.toMatchObject({ statusCode: 422 });
      },
      { pool: appPool },
    );
  });

  it("round-trips posting_kind and adjustment_reason through exportAll & restoreArchive", async () => {
    const ctx = {
      user_id: owner.userId,
      workspace_id: owner.workspaceId,
      role: "owner" as const,
    };

    const exportedBytes = await collectAsyncIterable(
      exportAll(ctx, { pool: appPool, view: "all" }),
    );

    const restoreOwner = await signUpUser("M3v206Restore");
    const restoreCtx = {
      user_id: restoreOwner.userId,
      workspace_id: restoreOwner.workspaceId,
      role: "owner" as const,
    };

    const plan = await planRestore(restoreCtx, exportedBytes, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    expect(plan.counts.transactions).toBeGreaterThan(0);

    await withScope(
      restoreCtx,
      (tx) =>
        restoreArchive(tx, restoreCtx, exportedBytes, plan.digest, {
          includePrivate: true,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredRows = await withScope(
      restoreCtx,
      async (tx) => {
        const res = await tx.client.query<{
          posting_kind: PostingKind;
          adjustment_reason: string | null;
          amount_minor: string;
        }>(
          `SELECT posting_kind, adjustment_reason, amount_minor::text AS amount_minor
           FROM public.transactions
           WHERE posting_kind = 'balance_adjustment'
           ORDER BY amount_minor ASC`,
        );
        return res.rows;
      },
      { pool: appPool },
    );

    expect(
      restoredRows.some(
        (r) =>
          r.posting_kind === "balance_adjustment" &&
          r.adjustment_reason === "Bank statement reconciliation" &&
          r.amount_minor === "-1500",
      ),
    ).toBe(true);
  });

  it("defers audit emission until commit, derives post-lock preview consistently, and keeps rule-packs & document matcher/linker isolated from balance adjustments", async () => {
    const isolatedUser = await signUpUser("M3v206FixReview");
    const isolatedCtx = {
      user_id: isolatedUser.userId,
      workspace_id: isolatedUser.workspaceId,
      role: "owner" as const,
    };

    // Enable country_packs + receipts_invoices on the isolated workspace
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: idempHeaders(isolatedUser),
      payload: {
        enabledModules: ["country_packs", "receipts_invoices"],
      },
    });
    expect(modRes.statusCode).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(isolatedUser),
      payload: {
        name: "Review Fix Account",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-03-01",
        openingState: "known",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const acc = (
      accRes.json() as {
        account: {
          id: string;
          scopeId: string;
          ownerUserId: string;
          visibility: "private" | "shared";
          revision: string;
        };
      }
    ).account;

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: idempHeaders(isolatedUser),
      payload: { name: "Review Expense", kind: "expense" },
    });
    expect(catRes.statusCode).toBe(201);
    const catId = (catRes.json() as { category: { id: string } }).category.id;

    // 1. Audit deferral: a rolled-back transaction must NOT emit a false success audit row
    const countAuditRows = async (): Promise<number> => {
      const r = await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM public.audit_events
         WHERE action = 'account.balance_adjustment'
           AND actor_user_id = $1::uuid`,
        [isolatedUser.userId],
      );
      return r.rows[0]!.cnt;
    };

    const auditCountBeforeRollback = await countAuditRows();
    const sameFx = {
      instrument: "PLN/PLN",
      currency: "PLN" as const,
      value: { n: 1n, d: 1n },
      at: "2026-03-10T00:00:00.000Z",
      source: "identity",
      basis: "fixing" as const,
    };

    await expect(
      withScope(
        isolatedCtx,
        async (tx) => {
          await adjustBalance(
            tx,
            acc.id,
            "2026-03-10",
            { minor: -1500n, currency: "PLN" },
            sameFx,
            BigInt(acc.revision),
            {
              reason: "Rolled back adjustment",
              callerCtx: isolatedCtx,
              audit: { auditDb: auditPool, auditEnabled: true },
            },
          );
          throw new Error("forced-rollback-for-audit-test");
        },
        { pool: appPool },
      ),
    ).rejects.toThrow("forced-rollback-for-audit-test");

    expect(await countAuditRows()).toBe(auditCountBeforeRollback);

    // 2. Post-lock preview derivation: even if an ordinary tx lands between an external preview
    //    and commit (without changing accounts.revision), createBalanceAdjustmentApi returns
    //    exact post-lock before/after matching account.balanceMinor
    const interveningTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: idempHeaders(isolatedUser),
      payload: {
        accountId: acc.id,
        bookedOn: "2026-03-05",
        amountMinor: "2500",
        payee: "Concurrent Bonus",
        title: "Same day inflow",
        categoryId: catId,
      },
    });
    expect(interveningTxRes.statusCode).toBe(201);

    // Account revision is still "1", balance on 2026-03-10 is now 102500n -> after -1500n is 101000n
    const committed = await withScope(
      isolatedCtx,
      (tx) =>
        createBalanceAdjustmentApi(
          tx,
          isolatedCtx,
          acc.id,
          {
            revision: acc.revision,
            day: "2026-03-10",
            deltaMinor: "-1500",
            currency: "PLN",
            reason: "Post-lock preview & rule/doc isolation test",
            confirm: true,
          },
          undefined,
          { auditDb: auditPool, auditEnabled: true },
        ),
      { pool: appPool },
    );

    expect(committed.account.balanceMinor).toBe("101000");
    expect(committed.preview.beforeMinor).toBe("102500");
    expect(committed.preview.deltaMinor).toBe("-1500");
    expect(committed.preview.afterMinor).toBe("101000");
    expect(committed.preview.accountRevision).toBe(committed.account.revision);
    expect(await countAuditRows()).toBe(auditCountBeforeRollback + 1);

    const adjId = committed.transaction.id;

    // 3a. Rule packs: custom account+amount rule (no payee/title) + applyToUncategorized:true
    //     must NOT count or categorize the balance_adjustment (no 500 trigger crash)
    const catchAllRuleRes = await app.inject({
      method: "POST",
      url: "/api/v1/rules",
      headers: idempHeaders(isolatedUser),
      payload: {
        name: "Catch-all amount rule",
        categoryId: catId,
        filters: { accountId: acc.id, maxAmountMinor: "0" },
      },
    });
    expect(catchAllRuleRes.statusCode).toBe(201);

    const packPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/rule-packs/pl-merchants/preview",
      headers: authedHeaders(isolatedUser),
      payload: {
        visibility: acc.visibility,
        createMissingCategories: true,
      },
    });
    expect(packPreviewRes.statusCode).toBe(200);
    const packPreview = packPreviewRes.json() as {
      trial: { eligible: number; matched: number; remaining: number };
    };
    expect(packPreview.trial.eligible).toBe(0);

    const packApplyRes = await app.inject({
      method: "POST",
      url: "/api/v1/rule-packs/pl-merchants/apply",
      headers: idempHeaders(isolatedUser),
      payload: {
        mode: "install",
        visibility: acc.visibility,
        createMissingCategories: true,
        applyToUncategorized: true,
      },
    });
    expect(packApplyRes.statusCode).toBe(200);
    const packApply = packApplyRes.json() as { categorized: number };
    expect(packApply.categorized).toBe(0);

    // Confirm balance adjustment still has category_id = NULL
    const adjCheck = await withScope(
      isolatedCtx,
      async (tx) => {
        const r = await tx.client.query<{ category_id: string | null }>(
          `SELECT category_id FROM public.transactions WHERE id = $1::uuid`,
          [adjId],
        );
        return r.rows[0];
      },
      { pool: appPool },
    );
    expect(adjCheck?.category_id).toBeNull();

    // 3b. Documents: match suggestions must exclude balance_adjustment, and PUT /documents/:id/links
    //     targeting the balance_adjustment must fail cleanly with 422 BALANCE_ADJUSTMENT_FORBIDDEN
    const docId = await withScope(
      isolatedCtx,
      async (tx) => {
        const r = await tx.client.query<{ id: string }>(
          `INSERT INTO public.documents (
             workspace_id, scope_id, owner_user_id, visibility,
             doc_type, original_filename, mime_type, plain_size_bytes,
             captured_on, currency, total_minor, uploaded_by_user_id,
             status, storage_backend, storage_key,
             cipher_size_bytes, plain_sha256, wrapped_file_key,
             wrap_nonce, wrap_tag, content_nonce, content_tag
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             'receipt', 'test-receipt.webp', 'image/webp', 1024,
             '2026-03-10', 'PLN', 1500, $5::uuid,
             'ready', 'disk', 'docs/test-m3v2-06-receipt-0001.bin',
             1040, $6::bytea, $7::bytea,
             $8::bytea, $9::bytea, $10::bytea, $11::bytea
           )
           RETURNING id`,
          [
            isolatedUser.workspaceId,
            acc.scopeId,
            acc.ownerUserId,
            acc.visibility,
            isolatedUser.userId,
            crypto.randomBytes(32),
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        return r.rows[0]!.id;
      },
      { pool: appPool },
    );

    const suggestionsRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${docId}/suggestions`,
      headers: authedHeaders(isolatedUser),
    });
    expect(suggestionsRes.statusCode).toBe(200);
    const suggestionsBody = suggestionsRes.json() as {
      candidates: Array<{ transactionId: string }>;
    };
    expect(
      suggestionsBody.candidates.map((s) => s.transactionId),
    ).not.toContain(adjId);

    const linkAdjRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/links`,
      headers: idempHeaders(isolatedUser),
      payload: {
        links: [{ transactionId: adjId, allocatedMinor: "1500" }],
      },
    });
    expect(linkAdjRes.statusCode).toBe(422);
    expect((linkAdjRes.json() as { code: string }).code).toBe(
      "BALANCE_ADJUSTMENT_FORBIDDEN",
    );
  });

  it("recalculates published wealth_days on adjustment voiding (C2), forbids linking balance adjustments to trades/installments (I4), and rejects concurrent balance drift via expectedBeforeMinor (I6)", async () => {
    const u = await signUpUser("M3v2HardeningAdj");
    const uCtx = {
      user_id: u.userId,
      workspace_id: u.workspaceId,
      role: "owner" as const,
    };

    // Enable investments_net_worth
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: idempHeaders(u),
      payload: {
        enabledModules: ["investments_net_worth"],
      },
    });
    expect(modRes.statusCode).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: idempHeaders(u),
      payload: {
        name: "Hardening Checking",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "450000",
        openingBalanceOn: "2026-03-01",
        openingState: "known",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const acc = (
      accRes.json() as {
        account: {
          id: string;
          scopeId: string;
          ownerUserId: string;
          visibility: "private" | "shared";
          revision: string;
        };
      }
    ).account;
    const scope = {
      workspace_id: u.workspaceId,
      scope_id: acc.scopeId,
      owner_user_id: acc.ownerUserId,
      visibility: acc.visibility,
    };

    // Publish initial wealth history 2026-03-01..2026-03-15
    const run0 = await backfill(uCtx, scope, "2026-03-01", "2026-03-15", {
      pool: appPool,
      baseCurrency: "PLN",
    });
    await publish(run0, { ctx: uCtx, pool: appPool });

    // I6: Preview adjustment -> post ordinary tx in between -> confirm with stale expectedBeforeMinor -> 409 BALANCE_DRIFT_CONFLICT
    const driftPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${acc.id}/adjustments/preview`,
      headers: authedHeaders(u),
      payload: {
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Check drift",
      },
    });
    expect(driftPreviewRes.statusCode).toBe(200);
    const driftPreview = (
      driftPreviewRes.json() as {
        preview: { accountRevision: string; beforeMinor: string };
      }
    ).preview;
    expect(driftPreview.beforeMinor).toBe("450000");

    // Post ordinary transaction on 2026-03-09 (changes balance to 447500 without bumping accounts.revision)
    const driftTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: idempHeaders(u),
      payload: {
        accountId: acc.id,
        bookedOn: "2026-03-09",
        amountMinor: "-2500",
        payee: "Cafe",
        title: "Concurrent spend",
      },
    });
    expect(driftTxRes.statusCode).toBe(201);

    const driftedCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${acc.id}/adjustments`,
      headers: idempHeaders(u),
      payload: {
        revision: driftPreview.accountRevision,
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Check drift",
        expectedBeforeMinor: driftPreview.beforeMinor,
        confirm: true,
      },
    });
    expect(driftedCommitRes.statusCode).toBe(409);
    expect((driftedCommitRes.json() as { code: string }).code).toBe(
      "BALANCE_DRIFT_CONFLICT",
    );

    // Refresh preview and commit cleanly with updated expectedBeforeMinor = 447500
    const freshPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${acc.id}/adjustments/preview`,
      headers: authedHeaders(u),
      payload: {
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Reconciled after cafe",
      },
    });
    expect(freshPreviewRes.statusCode).toBe(200);
    const freshPreview = (
      freshPreviewRes.json() as {
        preview: { accountRevision: string; beforeMinor: string };
      }
    ).preview;
    expect(freshPreview.beforeMinor).toBe("447500");

    // Republish wealth after the ordinary tx on 2026-03-09 so baseline is exact before testing adjustment + void
    const run1 = await backfill(uCtx, scope, "2026-03-01", "2026-03-15", {
      pool: appPool,
      baseCurrency: "PLN",
    });
    await publish(run1, { ctx: uCtx, pool: appPool });

    const adjCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${acc.id}/adjustments`,
      headers: idempHeaders(u),
      payload: {
        revision: freshPreview.accountRevision,
        day: "2026-03-10",
        deltaMinor: "-1500",
        currency: "PLN",
        reason: "Reconciled after cafe",
        expectedBeforeMinor: freshPreview.beforeMinor,
        confirm: true,
      },
    });
    expect(adjCommitRes.statusCode).toBe(201);
    const adjTx = (
      adjCommitRes.json() as {
        transaction: { id: string; revision: string };
      }
    ).transaction;

    // Verify published wealth_days dropped by 1500 on 2026-03-10..15 while TWR remains 0
    const histAfterAdj = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?from=2026-03-09&to=2026-03-12",
      headers: authedHeaders(u),
    });
    expect(histAfterAdj.statusCode).toBe(200);
    const daysAfterAdj = (
      histAfterAdj.json() as { days: Array<{ day: string; totalMinor: string }> }
    ).days;
    expect(daysAfterAdj.find((d) => d.day === "2026-03-09")?.totalMinor).toBe("447500");
    expect(daysAfterAdj.find((d) => d.day === "2026-03-10")?.totalMinor).toBe("446000");

    const perfAfterAdj = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?from=2026-03-09&to=2026-03-12",
      headers: authedHeaders(u),
    });
    expect(perfAfterAdj.statusCode).toBe(200);
    expect(
      (perfAfterAdj.json() as { twr: { bps: string | null } }).twr.bps,
    ).toBe("0");

    // I4: Reject linking balance_adjustment during trade creation, linkTradeToTransaction, and loan installment creation -> 422 BALANCE_ADJUSTMENT_FORBIDDEN
    const instRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES (NULL, 'XWAR', $1::text, 'I4 Guard Equity', 'equity', 'PLN', 4)
       RETURNING id`,
      [`I4EQ${crypto.randomBytes(3).toString("hex").toUpperCase()}`],
    );
    const instId = instRes.rows[0]!.id;

    const portRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: idempHeaders(u),
      payload: {
        name: "I4 Broker",
        brokerName: "XTB",
        currency: "PLN",
        taxWrapper: "taxable",
        visibility: acc.visibility,
      },
    });
    expect(portRes.statusCode).toBe(201);
    const portfolioId = (portRes.json() as { portfolio: { id: string } })
      .portfolio.id;

    const badTradeCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: idempHeaders(u),
      payload: {
        portfolioId,
        instrumentId: instId,
        kind: "buy",
        occurredAt: "2026-03-10T10:00:00Z",
        taxDay: "2026-03-10",
        quantity: { atoms: "10000", scale: 4 },
        gross: { minor: "1500", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
        settlementAccountId: acc.id,
        linkedTransactionId: adjTx.id,
      },
    });
    expect(badTradeCreateRes.statusCode).toBe(422);
    expect((badTradeCreateRes.json() as { code: string }).code).toBe(
      "BALANCE_ADJUSTMENT_FORBIDDEN",
    );

    const goodTradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: idempHeaders(u),
      payload: {
        portfolioId,
        instrumentId: instId,
        kind: "buy",
        occurredAt: "2026-03-10T10:00:00Z",
        taxDay: "2026-03-10",
        quantity: { atoms: "10000", scale: 4 },
        gross: { minor: "1500", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
      },
    });
    expect(goodTradeRes.statusCode).toBe(201);
    const tradeId = (goodTradeRes.json() as { trade: { id: string } }).trade.id;

    await expect(
      withScope(
        uCtx,
        (tx) => linkTradeCash(tx, tradeId, adjTx.id),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "BALANCE_ADJUSTMENT_FORBIDDEN",
    });

    const loanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: idempHeaders(u),
      payload: {
        name: "I4 Guard Loan",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 500,
        termMonths: 12,
        startedOn: "2026-03-01",
        visibility: acc.visibility,
      },
    });
    expect(loanRes.statusCode).toBe(201);
    const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;

    const badInstallmentRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${loanId}/installments`,
      headers: idempHeaders(u),
      payload: {
        paidOn: "2026-03-10",
        paymentMinor: "1500",
        linkedTransactionId: adjTx.id,
      },
    });
    expect(badInstallmentRes.statusCode).toBe(422);
    expect((badInstallmentRes.json() as { code: string }).code).toBe(
      "BALANCE_ADJUSTMENT_FORBIDDEN",
    );

    // C2: Void the balance_adjustment -> published wealth_days recalculates back to 447500 and twrBps stays 0!
    // (Note: delete the dummy trade & loan first so we isolate pure cash net worth on 2026-03-09..2026-03-12)
    await adminPool.query(
      "DELETE FROM public.trades WHERE workspace_id = $1::uuid",
      [u.workspaceId],
    );
    await adminPool.query(
      "DELETE FROM public.loans WHERE workspace_id = $1::uuid",
      [u.workspaceId],
    );

    const voidRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${adjTx.id}/void`,
      headers: idempHeaders(u),
      payload: {
        revision: adjTx.revision,
      },
    });
    expect(voidRes.statusCode).toBe(200);

    const histAfterVoid = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?from=2026-03-09&to=2026-03-12",
      headers: authedHeaders(u),
    });
    expect(histAfterVoid.statusCode).toBe(200);
    const daysAfterVoid = (
      histAfterVoid.json() as { days: Array<{ day: string; totalMinor: string }> }
    ).days;
    expect(daysAfterVoid.find((d) => d.day === "2026-03-09")?.totalMinor).toBe("447500");
    expect(daysAfterVoid.find((d) => d.day === "2026-03-10")?.totalMinor).toBe("447500");
    expect(daysAfterVoid.find((d) => d.day === "2026-03-12")?.totalMinor).toBe("447500");

    const perfAfterVoid = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?from=2026-03-09&to=2026-03-12",
      headers: authedHeaders(u),
    });
    expect(perfAfterVoid.statusCode).toBe(200);
    expect(
      (perfAfterVoid.json() as { twr: { bps: string | null } }).twr.bps,
    ).toBe("0");
  });
});

describe("M3v2-06 · UI hygiene & EN/PL day0 locale parity", () => {
  it("verifies EN/PL day0.json adjustment keys, interpolation parity, and Accounts.tsx UI hygiene", () => {
    assertM3v2Namespaces();
    const enDay0 = loadWebLocaleNamespaces("en").day0 as Record<string, unknown>;
    const plDay0 = loadWebLocaleNamespaces("pl").day0 as Record<string, unknown>;
    expect((enDay0.day0 as Record<string, unknown>).adjustment).toBeDefined();
    expect((plDay0.day0 as Record<string, unknown>).adjustment).toBeDefined();

    const accountsPath = path.resolve(
      import.meta.dirname,
      "../../apps/web/src/features/Accounts.tsx",
    );
    const source = fs.readFileSync(accountsPath, "utf8");
    expect(source).not.toMatch(/\bstyle=\{\{/);
    expect(source).not.toMatch(
      /\b(text-muted-foreground|text-destructive|bg-destructive|text-primary|text-foreground)\b/,
    );
    expect(source).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);
    expect(source).toContain("/adjustments/preview");
    expect(source).toContain("/adjustments");

    // Verify every t("day0....") key referenced in Accounts.tsx resolves in both EN and PL day0.json
    const day0Keys = [
      ...new Set(
        [...source.matchAll(/t\("(day0\.[^"]+)"/g)].map((m) => m[1]!),
      ),
    ];
    expect(day0Keys.length).toBeGreaterThan(10);
    for (const key of day0Keys) {
      expect(typeof resolveNestedKey(enDay0, key)).toBe("string");
      expect(typeof resolveNestedKey(plDay0, key)).toBe("string");
    }
  });
});
