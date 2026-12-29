import crypto from "node:crypto";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  changeRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  assertAllowedScopeSelection,
  buildScopedCacheKey,
  parseViewParam,
  rejectForeignScopeOverride,
  ScopedViewCache,
  visibleScopes,
} from "../../apps/api/src/visibility.js";
import {
  extractTransactionsView,
  replaceViewInTransactionsSearch,
  resolveQuickEntryView,
  stripViewFromTransactionsSearch,
} from "../../apps/web/src/features/viewSync.js";
import { report } from "../../packages/core/src/analytics.js";
import {
  type Ctx,
  ForbiddenError,
  type Id,
  ValidationError,
  type View,
} from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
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

async function unzipAllEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, string>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, string>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      out.set(entry.filename, await entry.getData(new TextWriter()));
    }
    return out;
  } finally {
    await reader.close();
  }
}

describe("M2-02 · Zakres widoku (hide_private_totals)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  const origin = "http://localhost:3202";

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;

  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let scopeSharedId: Id;
  let scopeAPrivId: Id;
  let scopeBPrivId: Id;

  let sharedAccId: Id;
  let ownerPrivAccId: Id;
  let memberPrivAccId: Id;

  let sharedIncomeCatId: Id;
  let ownerPrivIncomeCatId: Id;
  let memberPrivIncomeCatId: Id;

  let sharedExpCatId: Id;
  let ownerPrivExpCatId: Id;
  let memberPrivExpCatId: Id;

  let sharedIncomeTxId: Id;
  let ownerPrivIncomeTxId: Id;
  let memberPrivIncomeTxId: Id;

  let sharedExpTxId: Id;
  let ownerPrivExpTxId: Id;
  let memberPrivExpTxId: Id;

  let sharedRuleId: Id;
  let ownerPrivRuleId: Id;
  let memberPrivRuleId: Id;

  let sharedBudgetId: Id;
  let ownerPrivBudgetId: Id;
  let memberPrivBudgetId: Id;

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `vis-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `VisPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  function writeHeaders(user: TestUser, keySuffix: string) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m202-${keySuffix}-${crypto.randomBytes(4).toString("hex")}`,
      "content-type": "application/json",
    };
  }

  function readHeaders(user: TestUser) {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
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
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });

    ownerA = await signUpVerifiedUser("Owner A");
    memberB = await signUpVerifiedUser("Member B");
    viewerC = await signUpVerifiedUser("Viewer C");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household View Scope Test",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ctxA = hh.ctx;

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const acceptedB = await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = {
      workspace_id: acceptedB.workspaceId,
      user_id: memberB.userId,
      role: acceptedB.role,
    };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const acceptedC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = {
      workspace_id: acceptedC.workspaceId,
      user_id: viewerC.userId,
      role: acceptedC.role,
    };

    // Enable both household & budgets modules so we can verify budgets, alerts & disabling household
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, "enable-modules"),
      payload: { enabledModules: ["household", "budgets"] },
    });
    expect(modRes.statusCode).toBe(200);

    // Fetch exact scope IDs for assertions
    const scopeRows = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    scopeSharedId = scopeRows.rows.find((r) => r.visibility === "shared")!.id;
    scopeAPrivId = scopeRows.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === ownerA.userId,
    )!.id;
    scopeBPrivId = scopeRows.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === memberB.userId,
    )!.id;

    // Seed accounts via HTTP:
    // Shared = 50, Owner A private = 100, Member B private = 900 (in period 2026-03)
    const createAcc = async (
      user: TestUser,
      name: string,
      visibility: "shared" | "private",
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: writeHeaders(user, `acc-${name}`),
        payload: {
          name,
          kind: "checking",
          currency: "PLN",
          visibility,
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { account: { id: Id } }).account.id;
    };

    sharedAccId = await createAcc(ownerA, "Shared Household Account", "shared");
    ownerPrivAccId = await createAcc(ownerA, "Owner A Private Vault", "private");
    memberPrivAccId = await createAcc(
      memberB,
      "Member B Secret Vault",
      "private",
    );

    const createCat = async (
      user: TestUser,
      name: string,
      kind: "income" | "expense",
      visibility: "shared" | "private",
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/categories",
        headers: writeHeaders(user, `cat-${name}`),
        payload: { name, kind, visibility },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { category: { id: Id } }).category.id;
    };

    sharedIncomeCatId = await createCat(
      ownerA,
      "Shared Income",
      "income",
      "shared",
    );
    ownerPrivIncomeCatId = await createCat(
      ownerA,
      "Owner A Private Income",
      "income",
      "private",
    );
    memberPrivIncomeCatId = await createCat(
      memberB,
      "Member B Private Income",
      "income",
      "private",
    );

    sharedExpCatId = await createCat(
      ownerA,
      "Shared Groceries",
      "expense",
      "shared",
    );
    ownerPrivExpCatId = await createCat(
      ownerA,
      "Owner A Private Coffee",
      "expense",
      "private",
    );
    memberPrivExpCatId = await createCat(
      memberB,
      "Member B Secret Luxury",
      "expense",
      "private",
    );

    const createTx = async (
      user: TestUser,
      payload: {
        accountId: Id;
        bookedOn: string;
        amountMinor: string;
        payee: string;
        title: string;
        categoryId: Id;
      },
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: writeHeaders(user, `tx-${payload.payee}`),
        payload,
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { transaction: { id: Id } }).transaction.id;
    };

    // Period 2026-03-01..2026-04-01:
    // Income totals: A private = 100n, B private = 900n, Shared = 50n!
    sharedIncomeTxId = await createTx(ownerA, {
      accountId: sharedAccId,
      bookedOn: "2026-03-05",
      amountMinor: "50",
      payee: "SharedEmployer",
      title: "Shared Bonus",
      categoryId: sharedIncomeCatId,
    });
    ownerPrivIncomeTxId = await createTx(ownerA, {
      accountId: ownerPrivAccId,
      bookedOn: "2026-03-06",
      amountMinor: "100",
      payee: "AlphaSecretPayee",
      title: "Owner A Private Freelance",
      categoryId: ownerPrivIncomeCatId,
    });
    memberPrivIncomeTxId = await createTx(memberB, {
      accountId: memberPrivAccId,
      bookedOn: "2026-03-07",
      amountMinor: "900",
      payee: "BetaSecretDiamond",
      title: "Member B Private Bonus",
      categoryId: memberPrivIncomeCatId,
    });

    // Period 2026-04-01..2026-05-01 (separate period for budget alert + search + rule suggestions isolation,
    // keeping 2026-03 income/net exact at [100n, 50n, 150n] and 950n!):
    // Also intentionally use overlapping payee "CommonCoffeeRoasters" across shared and B-private
    // to prove rule learn preview NEVER counts B's private transactions for A!
    sharedExpTxId = await createTx(ownerA, {
      accountId: sharedAccId,
      bookedOn: "2026-04-10",
      amountMinor: "-500",
      payee: "CommonCoffeeRoasters",
      title: "Shared Pantry Supplies",
      categoryId: sharedExpCatId,
    });
    ownerPrivExpTxId = await createTx(ownerA, {
      accountId: ownerPrivAccId,
      bookedOn: "2026-04-11",
      amountMinor: "-1000",
      payee: "AlphaSecretRoaster",
      title: "Owner Private Espresso",
      categoryId: ownerPrivExpCatId,
    });
    memberPrivExpTxId = await createTx(memberB, {
      accountId: memberPrivAccId,
      bookedOn: "2026-04-12",
      amountMinor: "-9000",
      payee: "CommonCoffeeRoasters",
      title: "BetaSecretDiamond Watch",
      categoryId: memberPrivExpCatId,
    });

    // Rules in each scope
    const createRule = async (
      user: TestUser,
      name: string,
      payee: string,
      categoryId: Id,
      visibility: "shared" | "private",
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/rules",
        headers: writeHeaders(user, `rule-${name}`),
        payload: {
          name,
          priority: 10,
          filters: { payee },
          categoryId,
          visibility,
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { rule: { id: Id } }).rule.id;
    };

    sharedRuleId = await createRule(
      ownerA,
      "Shared Coffee Rule",
      "CommonCoffee",
      sharedExpCatId,
      "shared",
    );
    ownerPrivRuleId = await createRule(
      ownerA,
      "Owner Private Rule",
      "AlphaSecret",
      ownerPrivExpCatId,
      "private",
    );
    memberPrivRuleId = await createRule(
      memberB,
      "Member B Secret Rule",
      "BetaSecret",
      memberPrivExpCatId,
      "private",
    );

    // Budgets in each scope (all crossed 100% in 2026-04 so alerts persist)
    const createBudget = async (
      user: TestUser,
      name: string,
      limitMinor: string,
      categoryId: Id,
      visibility: "shared" | "private",
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/budgets",
        headers: writeHeaders(user, `budget-${name}`),
        payload: {
          name,
          visibility,
          periodKind: "monthly",
          limitMinor,
          rollover: false,
          startsOn: "2026-04-01",
          thresholds: [80, 100],
          categoryIds: [categoryId],
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { budget: { id: Id } }).budget.id;
    };

    sharedBudgetId = await createBudget(
      ownerA,
      "Shared April Budget",
      "400",
      sharedExpCatId,
      "shared",
    );
    ownerPrivBudgetId = await createBudget(
      ownerA,
      "Owner A Private April Budget",
      "800",
      ownerPrivExpCatId,
      "private",
    );
    memberPrivBudgetId = await createBudget(
      memberB,
      "Member B Secret April Budget",
      "5000",
      memberPrivExpCatId,
      "private",
    );

    // Trigger alert persistence for both A (shared + A-private) and B (B-private)
    const evalA = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: writeHeaders(ownerA, "eval-a"),
      payload: { view: "all", date: "2026-04-15" },
    });
    expect(evalA.statusCode).toBe(200);

    const evalB = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: writeHeaders(memberB, "eval-b"),
      payload: { view: "mine", date: "2026-04-15" },
    });
    expect(evalB.statusCode).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("hides private totals across Mine/Ours/All: Owner A gets [100n, 50n, 150n], Member B gets 950n in All, and default view is All", async () => {
    // 1. Core visibleScopes + report() verification
    const totalsA = await withScope(
      ctxA,
      async (tx) => {
        const scopesMine = await visibleScopes(tx, "mine");
        const scopesOurs = await visibleScopes(tx, "ours");
        const scopesAll = await visibleScopes(tx, "all");

        expect(scopesMine).toEqual([scopeAPrivId]);
        expect(scopesOurs).toEqual([scopeSharedId]);
        expect(new Set(scopesAll)).toEqual(
          new Set([scopeAPrivId, scopeSharedId]),
        );
        expect(scopesAll).not.toContain(scopeBPrivId);

        const rMine = await report(tx, "mine", "2026-03-01", "2026-04-01", {
          balanceAsOf: "2026-03-31",
        });
        const rOurs = await report(tx, "ours", "2026-03-01", "2026-04-01", {
          balanceAsOf: "2026-03-31",
        });
        const rAll = await report(tx, "all", "2026-03-01", "2026-04-01", {
          balanceAsOf: "2026-03-31",
        });

        expect([rMine.net, rOurs.net, rAll.net]).toEqual([100n, 50n, 150n]);
        expect([
          rMine.balancesByCurrency[0]!.totalMinor,
          rOurs.balancesByCurrency[0]!.totalMinor,
          rAll.balancesByCurrency[0]!.totalMinor,
        ]).toEqual([100n, 50n, 150n]);

        return [rMine.income, rOurs.income, rAll.income] as const;
      },
      { pool: appPool },
    );

    expect(totalsA).toEqual([100n, 50n, 150n]);

    // 2. Member B: Mine = 900n, Ours = 50n, All = 950n
    const totalsB = await withScope(
      ctxB,
      async (tx) => {
        const rMine = await report(tx, "mine", "2026-03-01", "2026-04-01", {
          balanceAsOf: "2026-03-31",
        });
        const rOurs = await report(tx, "ours", "2026-03-01", "2026-04-01", {
          balanceAsOf: "2026-03-31",
        });
        const rAll = await report(tx, "all", "2026-03-01", "2026-04-01", {
          balanceAsOf: "2026-03-31",
        });
        return [rMine.income, rOurs.income, rAll.income] as const;
      },
      { pool: appPool },
    );
    expect(totalsB).toEqual([900n, 50n, 950n]);

    // 3. HTTP /api/v1/reports/cashflow (including default view = "all" when omitted)
    const fetchCashflowIncome = async (
      user: TestUser,
      view?: View,
    ): Promise<{ income: bigint; balance: bigint; view: View }> => {
      const qs = new URLSearchParams({
        from: "2026-03-01",
        to: "2026-04-01",
        balanceAsOf: "2026-03-31",
      });
      if (view) qs.set("view", view);
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/reports/cashflow?${qs.toString()}`,
        headers: readHeaders(user),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        report: {
          view: View;
          income: string;
          balancesByCurrency: Array<{ totalMinor: string }>;
        };
      };
      return {
        view: body.report.view,
        income: BigInt(body.report.income),
        balance: BigInt(body.report.balancesByCurrency[0]?.totalMinor ?? "0"),
      };
    };

    const httpAMine = await fetchCashflowIncome(ownerA, "mine");
    const httpAOurs = await fetchCashflowIncome(ownerA, "ours");
    const httpAAll = await fetchCashflowIncome(ownerA, "all");
    const httpADefault = await fetchCashflowIncome(ownerA);

    expect([httpAMine.income, httpAOurs.income, httpAAll.income]).toEqual([
      100n,
      50n,
      150n,
    ]);
    expect([httpAMine.balance, httpAOurs.balance, httpAAll.balance]).toEqual([
      100n,
      50n,
      150n,
    ]);
    expect(httpADefault).toEqual({ view: "all", income: 150n, balance: 150n });

    const httpBAll = await fetchCashflowIncome(memberB, "all");
    const httpBDefault = await fetchCashflowIncome(memberB);
    expect(httpBAll).toEqual({ view: "all", income: 950n, balance: 950n });
    expect(httpBDefault).toEqual({ view: "all", income: 950n, balance: 950n });

    // 4. HTTP /api/v1/reports/compare and /api/v1/reports/trend honor view strictly
    const trendA = await app.inject({
      method: "GET",
      url: "/api/v1/reports/trend?view=all&from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-31",
      headers: readHeaders(ownerA),
    });
    expect(trendA.statusCode).toBe(200);
    expect(BigInt(trendA.json().trend.summary.income)).toBe(150n);

    const compareB = await app.inject({
      method: "GET",
      url: "/api/v1/reports/compare?view=all&fromA=2026-02-01&toA=2026-03-01&fromB=2026-03-01&toB=2026-04-01&balanceAsOf=2026-03-31",
      headers: readHeaders(memberB),
    });
    expect(compareB.statusCode).toBe(200);
    expect(BigInt(compareB.json().comparison.reportB.income)).toBe(950n);

    // 5. HTTP /api/v1/accounts narrows by view (default "all")
    const accAMine = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?view=mine&day=2026-03-31",
      headers: readHeaders(ownerA),
    });
    expect(accAMine.statusCode).toBe(200);
    expect(
      (accAMine.json().accounts as Array<{ id: Id }>).map((a) => a.id),
    ).toEqual([ownerPrivAccId]);

    const accAOurs = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?view=ours&day=2026-03-31",
      headers: readHeaders(ownerA),
    });
    expect(accAOurs.statusCode).toBe(200);
    expect(
      (accAOurs.json().accounts as Array<{ id: Id }>).map((a) => a.id),
    ).toEqual([sharedAccId]);

    const accADefault = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?day=2026-03-31",
      headers: readHeaders(ownerA),
    });
    expect(accADefault.statusCode).toBe(200);
    const defaultAccIds = (
      accADefault.json().accounts as Array<{ id: Id }>
    ).map((a) => a.id);
    expect(new Set(defaultAccIds)).toEqual(
      new Set([sharedAccId, ownerPrivAccId]),
    );
    expect(defaultAccIds).not.toContain(memberPrivAccId);
  });

  it("blocks Viewer C from writing even via crafted HTTP requests across all domain endpoints while allowing shared reads", async () => {
    // Viewer C can read shared cashflow (50n) and never sees A's 100n or B's 900n
    const viewerReport = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-31",
      headers: readHeaders(viewerC),
    });
    expect(viewerReport.statusCode).toBe(200);
    expect(BigInt(viewerReport.json().report.income)).toBe(50n);

    const viewerMine = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-31",
      headers: readHeaders(viewerC),
    });
    expect(viewerMine.statusCode).toBe(200);
    expect(BigInt(viewerMine.json().report.income)).toBe(0n);

    // Crafted write attempts with valid CSRF + Idempotency-Key + spoofed role headers -> ALL 403!
    const craftedHeaders = (suffix: string) => ({
      ...writeHeaders(viewerC, suffix),
      "x-role": "owner",
      "x-user-role": "owner",
    });

    const attempts: Array<{
      readonly method: "POST" | "PATCH" | "PUT" | "DELETE";
      readonly url: string;
      readonly payload?: Record<string, unknown>;
    }> = [
      {
        method: "POST",
        url: "/api/v1/accounts",
        payload: {
          name: "Viewer Crafted Account",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
        },
      },
      {
        method: "POST",
        url: "/api/v1/accounts",
        payload: {
          name: "Viewer Crafted Private Account",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
        },
      },
      {
        method: "PATCH",
        url: `/api/v1/accounts/${sharedAccId}`,
        payload: { revision: "1", name: "Hijacked Shared" },
      },
      {
        method: "POST",
        url: "/api/v1/transactions",
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-03-15",
          amountMinor: "5000",
          payee: "Viewer Crafted",
          title: "Unauthorized Write",
        },
      },
      {
        method: "PATCH",
        url: `/api/v1/transactions/${sharedIncomeTxId}`,
        payload: { revision: "1", title: "Hijacked" },
      },
      {
        method: "POST",
        url: "/api/v1/categories",
        payload: { name: "Viewer Cat", kind: "expense", visibility: "shared" },
      },
      {
        method: "POST",
        url: "/api/v1/tags",
        payload: { name: "viewer-tag", visibility: "shared" },
      },
      {
        method: "POST",
        url: "/api/v1/rules",
        payload: {
          name: "Viewer Rule",
          filters: { payee: "Hack" },
          categoryId: sharedExpCatId,
          visibility: "shared",
        },
      },
      {
        method: "POST",
        url: "/api/v1/rules/learn/preview",
        payload: {
          transactionId: sharedExpTxId,
          categoryId: sharedExpCatId,
        },
      },
      {
        method: "POST",
        url: "/api/v1/rules/learn",
        payload: {
          transactionId: sharedExpTxId,
          categoryId: sharedExpCatId,
        },
      },
      {
        method: "POST",
        url: "/api/v1/budgets",
        payload: {
          name: "Viewer Budget",
          visibility: "shared",
          periodKind: "monthly",
          limitMinor: "1000",
          startsOn: "2026-04-01",
          categoryIds: [sharedExpCatId],
        },
      },
      {
        method: "POST",
        url: "/api/v1/budgets/evaluate",
        payload: { view: "ours", date: "2026-04-15" },
      },
      {
        method: "PUT",
        url: "/api/v1/modules",
        payload: { enabledModules: [] },
      },
    ];

    for (let i = 0; i < attempts.length; i++) {
      const req = attempts[i]!;
      const res = await app.inject({
        method: req.method,
        url: req.url,
        headers: craftedHeaders(`viewer-write-${i}`),
        ...(req.payload ? { payload: req.payload } : {}),
      });
      expect(
        res.statusCode,
        `Expected 403 for viewer ${req.method} ${req.url}, got ${res.statusCode}`,
      ).toBe(403);
    }

    // Direct DB RLS check for Viewer C
    await expect(
      withScope(
        ctxC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, source)
             VALUES ($1, $2, $3, 'shared', $4, '2026-03-15', 100, 'PLN', 100, 'PLN', 'Viewer', 'Direct', 'manual')`,
            [workspaceId, scopeSharedId, ownerA.userId, sharedAccId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("rejects foreign scopeId/scope_id/ownerUserId URL and query overrides fail-closed with zero leakage", async () => {
    expect(() => parseViewParam("invalid")).toThrow(ValidationError);
    expect(parseViewParam(undefined)).toBe("all");
    expect(() =>
      rejectForeignScopeOverride({ scopeId: scopeBPrivId }),
    ).toThrow(ForbiddenError);
    expect(() =>
      rejectForeignScopeOverride({ scope_id: scopeBPrivId }),
    ).toThrow(ForbiddenError);
    expect(() =>
      rejectForeignScopeOverride({ ownerUserId: memberB.userId }),
    ).toThrow(ForbiddenError);

    const foreignOverrideUrls = [
      `/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&scopeId=${scopeBPrivId}`,
      `/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&scope_id=${scopeBPrivId}`,
      `/api/v1/reports/trend?year=2026&scopeId=${scopeBPrivId}`,
      `/api/v1/accounts?scopeId=${scopeBPrivId}`,
      `/api/v1/transactions?scope_id=${scopeBPrivId}`,
      `/api/v1/budgets?scopeId=${scopeBPrivId}`,
      `/api/v1/budgets/alerts?ownerUserId=${memberB.userId}`,
      `/api/v1/rules?scopeId=${scopeBPrivId}`,
      `/api/v1/categories?scope_id=${scopeBPrivId}`,
      `/api/v1/tags?scopeId=${scopeBPrivId}`,
      `/api/v1/export?scopeId=${scopeBPrivId}`,
      `/api/v1/export?scope_id=${scopeBPrivId}`,
    ];

    for (const url of foreignOverrideUrls) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: readHeaders(ownerA),
      });
      expect(
        res.statusCode,
        `Expected 403 or 422 on foreign scope override ${url}, got ${res.statusCode}`,
      ).toBe(403);
      expect(res.body).not.toContain("BetaSecretDiamond");
      expect(res.body).not.toContain("Member B Secret");
    }

    // Invalid view parameter fails closed with 422
    const badViewRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&view=member_b",
      headers: readHeaders(ownerA),
    });
    expect(badViewRes.statusCode).toBe(422);

    // Direct assertAllowedScopeSelection helper rejects foreign scope & out-of-view scope
    await withScope(
      ctxA,
      async (tx) => {
        await expect(
          assertAllowedScopeSelection(tx, scopeBPrivId, "all"),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          assertAllowedScopeSelection(tx, scopeAPrivId, "ours"),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          assertAllowedScopeSelection(tx, scopeSharedId, "mine"),
        ).rejects.toBeInstanceOf(ForbiddenError);
        const ok = await assertAllowedScopeSelection(tx, scopeAPrivId, "mine");
        expect(ok).toEqual([scopeAPrivId]);
      },
      { pool: appPool },
    );
  });

  it("defaults export to All regardless of prior UI views, narrows cleanly on explicit view, and never exposes B's private rows", async () => {
    // Simulate Owner A browsing "mine" and "ours" tabs right before export
    const tabMine = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2026-03-01&to=2026-04-01",
      headers: readHeaders(ownerA),
    });
    expect(tabMine.statusCode).toBe(200);

    const tabOurs = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?view=ours",
      headers: readHeaders(ownerA),
    });
    expect(tabOurs.statusCode).toBe(200);

    // Default GET /api/v1/export MUST export "all" visible scopes (A private + shared), NEVER B private
    const defaultExportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: readHeaders(ownerA),
    });
    expect(defaultExportRes.statusCode).toBe(200);
    const defaultEntries = await unzipAllEntries(
      new Uint8Array(defaultExportRes.rawPayload),
    );
    const defaultManifest = JSON.parse(defaultEntries.get("manifest.json")!) as {
      view: View;
    };
    expect(defaultManifest.view).toBe("all");
    const defaultTxJson = JSON.parse(
      defaultEntries.get("transactions.json")!,
    ) as Array<{ id: Id }>;
    const defaultTxIds = defaultTxJson.map((r) => r.id);
    expect(defaultTxIds).toContain(ownerPrivIncomeTxId);
    expect(defaultTxIds).toContain(sharedIncomeTxId);
    expect(defaultTxIds).not.toContain(memberPrivIncomeTxId);
    expect(defaultTxIds).not.toContain(memberPrivExpTxId);

    const fullDefaultText = [...defaultEntries.values()].join("\n");
    expect(fullDefaultText).not.toContain("BetaSecretDiamond");
    expect(fullDefaultText).not.toContain("Member B Secret");

    // Explicit view=mine narrows to ONLY Owner A's private rows
    const mineExportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export?view=mine",
      headers: readHeaders(ownerA),
    });
    expect(mineExportRes.statusCode).toBe(200);
    const mineEntries = await unzipAllEntries(
      new Uint8Array(mineExportRes.rawPayload),
    );
    expect(JSON.parse(mineEntries.get("manifest.json")!).view).toBe("mine");
    const mineTxIds = (
      JSON.parse(mineEntries.get("transactions.json")!) as Array<{ id: Id }>
    ).map((r) => r.id);
    expect(mineTxIds).toContain(ownerPrivIncomeTxId);
    expect(mineTxIds).not.toContain(sharedIncomeTxId);
    expect(mineTxIds).not.toContain(memberPrivIncomeTxId);

    // Explicit view=ours narrows to ONLY shared rows
    const oursExportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export?view=ours",
      headers: readHeaders(ownerA),
    });
    expect(oursExportRes.statusCode).toBe(200);
    const oursEntries = await unzipAllEntries(
      new Uint8Array(oursExportRes.rawPayload),
    );
    expect(JSON.parse(oursEntries.get("manifest.json")!).view).toBe("ours");
    const oursTxIds = (
      JSON.parse(oursEntries.get("transactions.json")!) as Array<{ id: Id }>
    ).map((r) => r.id);
    expect(oursTxIds).toContain(sharedIncomeTxId);
    expect(oursTxIds).not.toContain(ownerPrivIncomeTxId);
    expect(oursTxIds).not.toContain(memberPrivIncomeTxId);

    // Direct programmatic exportAll(ctxA) defaults to "all"
    const directBytes = await collectAsyncIterable(
      exportAll(ctxA, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
      }),
    );
    const directEntries = await unzipAllEntries(directBytes);
    expect(JSON.parse(directEntries.get("manifest.json")!).view).toBe("all");
    const directTxIds = (
      JSON.parse(directEntries.get("transactions.json")!) as Array<{ id: Id }>
    ).map((r) => r.id);
    expect(directTxIds).toContain(ownerPrivIncomeTxId);
    expect(directTxIds).toContain(sharedIncomeTxId);
    expect(directTxIds).not.toContain(memberPrivIncomeTxId);
  });

  it("applies visibleScopes strictly to transaction search, budget alerts, rules list, and rule learn suggestions", async () => {
    // 1. Transaction search (?q=...&view=...)
    const searchAllA = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?q=Secret&view=all",
      headers: readHeaders(ownerA),
    });
    expect(searchAllA.statusCode).toBe(200);
    const searchAllIds = (
      searchAllA.json().transactions as Array<{ id: Id }>
    ).map((t) => t.id);
    expect(searchAllIds).toContain(ownerPrivIncomeTxId);
    expect(searchAllIds).toContain(ownerPrivExpTxId);
    expect(searchAllIds).not.toContain(memberPrivIncomeTxId);
    expect(searchAllIds).not.toContain(memberPrivExpTxId);

    // Searching A's private text in view=ours returns 0 rows
    const searchOursA = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?q=AlphaSecret&view=ours",
      headers: readHeaders(ownerA),
    });
    expect(searchOursA.statusCode).toBe(200);
    expect(searchOursA.json().transactions).toEqual([]);

    // Searching shared text in view=mine returns 0 rows, in view=ours returns shared row
    const searchSharedInMine = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?q=CommonCoffeeRoasters&view=mine",
      headers: readHeaders(ownerA),
    });
    expect(searchSharedInMine.statusCode).toBe(200);
    expect(searchSharedInMine.json().transactions).toEqual([]);

    const searchSharedInOurs = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?q=CommonCoffeeRoasters&view=ours",
      headers: readHeaders(ownerA),
    });
    expect(searchSharedInOurs.statusCode).toBe(200);
    expect(
      (searchSharedInOurs.json().transactions as Array<{ id: Id }>).map(
        (t) => t.id,
      ),
    ).toEqual([sharedExpTxId]);

    // 2. Budget alerts strictly narrowed by view and isolated across members
    const alertsMineA = await app.inject({
      method: "GET",
      url: "/api/v1/budgets/alerts?view=mine",
      headers: readHeaders(ownerA),
    });
    expect(alertsMineA.statusCode).toBe(200);
    const alertBudgetIdsMineA = new Set(
      (alertsMineA.json().alerts as Array<{ budgetId: Id }>).map(
        (a) => a.budgetId,
      ),
    );
    expect(alertBudgetIdsMineA).toEqual(new Set([ownerPrivBudgetId]));

    const alertsOursA = await app.inject({
      method: "GET",
      url: "/api/v1/budgets/alerts?view=ours",
      headers: readHeaders(ownerA),
    });
    expect(alertsOursA.statusCode).toBe(200);
    const alertBudgetIdsOursA = new Set(
      (alertsOursA.json().alerts as Array<{ budgetId: Id }>).map(
        (a) => a.budgetId,
      ),
    );
    expect(alertBudgetIdsOursA).toEqual(new Set([sharedBudgetId]));

    const alertsAllA = await app.inject({
      method: "GET",
      url: "/api/v1/budgets/alerts?view=all",
      headers: readHeaders(ownerA),
    });
    expect(alertsAllA.statusCode).toBe(200);
    const alertBudgetIdsAllA = new Set(
      (alertsAllA.json().alerts as Array<{ budgetId: Id }>).map(
        (a) => a.budgetId,
      ),
    );
    expect(alertBudgetIdsAllA).toEqual(
      new Set([sharedBudgetId, ownerPrivBudgetId]),
    );
    expect(alertBudgetIdsAllA.has(memberPrivBudgetId)).toBe(false);

    // 3. Rules list strictly narrowed by view and never exposing B's private rule
    const rulesMineA = await app.inject({
      method: "GET",
      url: "/api/v1/rules?view=mine",
      headers: readHeaders(ownerA),
    });
    expect(rulesMineA.statusCode).toBe(200);
    expect((rulesMineA.json().rules as Array<{ id: Id }>).map((r) => r.id)).toEqual([
      ownerPrivRuleId,
    ]);

    const rulesOursA = await app.inject({
      method: "GET",
      url: "/api/v1/rules?view=ours",
      headers: readHeaders(ownerA),
    });
    expect(rulesOursA.statusCode).toBe(200);
    expect((rulesOursA.json().rules as Array<{ id: Id }>).map((r) => r.id)).toEqual([
      sharedRuleId,
    ]);

    const rulesAllA = await app.inject({
      method: "GET",
      url: "/api/v1/rules?view=all",
      headers: readHeaders(ownerA),
    });
    expect(rulesAllA.statusCode).toBe(200);
    const ruleIdsAllA = (rulesAllA.json().rules as Array<{ id: Id }>).map(
      (r) => r.id,
    );
    expect(new Set(ruleIdsAllA)).toEqual(new Set([sharedRuleId, ownerPrivRuleId]));
    expect(ruleIdsAllA).not.toContain(memberPrivRuleId);

    // 4. Rule learn preview suggestions NEVER count Member B's matching private transaction
    //    (both sharedExpTxId and memberPrivExpTxId share payee "CommonCoffeeRoasters"!)
    const learnPreviewShared = await app.inject({
      method: "POST",
      url: "/api/v1/rules/learn/preview",
      headers: writeHeaders(ownerA, "learn-preview-shared"),
      payload: {
        transactionId: sharedExpTxId,
        categoryId: sharedExpCatId,
        view: "ours",
      },
    });
    expect(learnPreviewShared.statusCode).toBe(200);
    expect(learnPreviewShared.json().preview.matchingTransactionCount).toBe(1);

    // Targeting Member B's private transaction in learn preview -> 404 (zero existence leak)
    const learnPreviewForeign = await app.inject({
      method: "POST",
      url: "/api/v1/rules/learn/preview",
      headers: writeHeaders(ownerA, "learn-preview-foreign"),
      payload: {
        transactionId: memberPrivExpTxId,
        categoryId: sharedExpCatId,
      },
    });
    expect(learnPreviewForeign.statusCode).toBe(404);

    // Targeting Owner A's private transaction while view="ours" fails closed
    const learnPreviewWrongView = await app.inject({
      method: "POST",
      url: "/api/v1/rules/learn/preview",
      headers: writeHeaders(ownerA, "learn-preview-wrong-view"),
      payload: {
        transactionId: ownerPrivExpTxId,
        categoryId: ownerPrivExpCatId,
        view: "ours",
      },
    });
    expect(learnPreviewWrongView.statusCode).toBe(404);
  });

  it("binds cache keys to (workspace_id, user_id, role, epoch, view) and clears stale state on view or epoch change", async () => {
    const keyAMineE1 = buildScopedCacheKey(
      ctxA,
      1n,
      "mine",
      "reports:cashflow",
      "2026-03-01..2026-04-01",
    );
    const keyAOursE1 = buildScopedCacheKey(
      ctxA,
      1n,
      "ours",
      "reports:cashflow",
      "2026-03-01..2026-04-01",
    );
    const keyAAllE1 = buildScopedCacheKey(
      ctxA,
      1n,
      "all",
      "reports:cashflow",
      "2026-03-01..2026-04-01",
    );
    const keyAMineE2 = buildScopedCacheKey(
      ctxA,
      2n,
      "mine",
      "reports:cashflow",
      "2026-03-01..2026-04-01",
    );
    const keyBAllE1 = buildScopedCacheKey(
      ctxB,
      1n,
      "all",
      "reports:cashflow",
      "2026-03-01..2026-04-01",
    );
    const keyARoleMember = buildScopedCacheKey(
      { ...ctxA, role: "member" },
      1n,
      "mine",
      "reports:cashflow",
      "2026-03-01..2026-04-01",
    );

    const uniqueKeys = new Set([
      keyAMineE1,
      keyAOursE1,
      keyAAllE1,
      keyAMineE2,
      keyBAllE1,
      keyARoleMember,
    ]);
    expect(uniqueKeys.size).toBe(6);

    // Verify all 5 binding components appear deterministically in the cache key
    expect(keyAMineE1).toContain(ctxA.workspace_id.toLowerCase());
    expect(keyAMineE1).toContain(ctxA.user_id.toLowerCase());
    expect(keyAMineE1).toContain(ctxA.role);
    expect(keyAMineE1).toContain("1");
    expect(keyAMineE1).toContain("mine");

    // ScopedViewCache isolates A vs B and wipes stale entries on view/epoch change
    const cache = new ScopedViewCache<bigint>({ evictOnViewChange: true });
    cache.set(ctxA, 1n, "mine", "reports:total", 100n, "2026-03");
    cache.set(ctxB, 1n, "all", "reports:total", 950n, "2026-03");

    expect(cache.get(ctxA, 1n, "mine", "reports:total", "2026-03")).toBe(100n);
    expect(cache.get(ctxB, 1n, "all", "reports:total", "2026-03")).toBe(950n);

    // Switching A's view to "ours" wipes A's previous "mine" state immediately without touching B
    cache.set(ctxA, 1n, "ours", "reports:total", 50n, "2026-03");
    expect(cache.get(ctxA, 1n, "mine", "reports:total", "2026-03")).toBeUndefined();
    expect(cache.get(ctxA, 1n, "ours", "reports:total", "2026-03")).toBe(50n);
    expect(cache.get(ctxB, 1n, "all", "reports:total", "2026-03")).toBe(950n);

    // Epoch change for A (1n -> 2n) wipes all epoch-1 entries for A
    cache.set(ctxA, 2n, "all", "reports:total", 150n, "2026-03");
    expect(cache.get(ctxA, 1n, "ours", "reports:total", "2026-03")).toBeUndefined();
    expect(cache.get(ctxA, 2n, "all", "reports:total", "2026-03")).toBe(150n);

    // End-to-end check: changing Member B's role bumps epoch and keeps report cache strictly isolated
    await changeRole(ctxA, memberB.userId, "viewer", {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    try {
      const bAsViewerRes = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-31",
        headers: readHeaders(memberB),
      });
      expect(bAsViewerRes.statusCode).toBe(200);
      expect(BigInt(bAsViewerRes.json().report.income)).toBe(950n);

      // Member B demoted to viewer can no longer write
      const bWriteDenied = await app.inject({
        method: "POST",
        url: "/api/v1/categories",
        headers: writeHeaders(memberB, "b-viewer-denied"),
        payload: { name: "Blocked", kind: "expense", visibility: "private" },
      });
      expect(bWriteDenied.statusCode).toBe(403);
    } finally {
      await changeRole(ctxA, memberB.userId, "member", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
    }
  });

  it("disabling the household module never expands Owner A's visibility over B's private data or Viewer C's write permissions", async () => {
    // Owner A disables 'household' module (keeps 'budgets' enabled)
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, "disable-household"),
      payload: { enabledModules: ["budgets"] },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().enabledModules).not.toContain("household");

    try {
      // Owner A STILL sees ONLY [100n, 50n, 150n] (NEVER B's 900n!)
      const views: readonly View[] = ["mine", "ours", "all"];
      const totalsAfterDisable: bigint[] = [];
      for (const view of views) {
        const res = await app.inject({
          method: "GET",
          url: `/api/v1/reports/cashflow?view=${view}&from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-31`,
          headers: readHeaders(ownerA),
        });
        expect(res.statusCode).toBe(200);
        totalsAfterDisable.push(BigInt(res.json().report.income));
      }
      expect(totalsAfterDisable).toEqual([100n, 50n, 150n]);

      // Owner A's export still excludes B's private rows
      const expRes = await app.inject({
        method: "GET",
        url: "/api/v1/export",
        headers: readHeaders(ownerA),
      });
      expect(expRes.statusCode).toBe(200);
      const expEntries = await unzipAllEntries(new Uint8Array(expRes.rawPayload));
      expect([...expEntries.values()].join("\n")).not.toContain(
        "BetaSecretDiamond",
      );

      // Member B still sees B's 950n in All and 0 of A's private data
      const repB = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-31",
        headers: readHeaders(memberB),
      });
      expect(repB.statusCode).toBe(200);
      expect(BigInt(repB.json().report.income)).toBe(950n);

      // Viewer C STILL cannot write
      const viewerWriteRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: writeHeaders(viewerC, "viewer-after-disable"),
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-03-20",
          amountMinor: "123",
          payee: "Blocked",
          title: "Blocked",
        },
      });
      expect(viewerWriteRes.statusCode).toBe(403);
    } finally {
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(ownerA, "reenable-household"),
        payload: { enabledModules: ["household", "budgets"] },
      });
    }
  });

  it("invalidates report cache immediately on non-max-revision transaction updates/voids and split replacements", async () => {
    // Dedicated June 2026 private categories & transactions so March 2026 fixtures stay untouched
    const cat1Res = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: writeHeaders(ownerA, "wm-cat-1"),
      payload: { name: "WM Cat Alpha", kind: "expense", visibility: "private" },
    });
    expect(cat1Res.statusCode).toBe(201);
    const cat1Id = cat1Res.json().category.id as Id;

    const cat2Res = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: writeHeaders(ownerA, "wm-cat-2"),
      payload: { name: "WM Cat Beta", kind: "expense", visibility: "private" },
    });
    expect(cat2Res.statusCode).toBe(201);
    const cat2Id = cat2Res.json().category.id as Id;

    const tx1Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, "wm-tx-1"),
      payload: {
        accountId: ownerPrivAccId,
        bookedOn: "2026-06-10",
        amountMinor: "-100",
        payee: "WM HighRev",
        title: "Bump rev to 3",
        categoryId: cat1Id,
      },
    });
    expect(tx1Res.statusCode).toBe(201);
    const tx1 = tx1Res.json().transaction as { id: Id; revision: string };

    // Bump tx1 revision from 1 -> 2 -> 3 so max(revision) = 3
    const bump1 = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${tx1.id}`,
      headers: writeHeaders(ownerA, "wm-tx-1-bump1"),
      payload: { revision: tx1.revision, title: "Rev 2" },
    });
    expect(bump1.statusCode).toBe(200);
    const bump2 = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${tx1.id}`,
      headers: writeHeaders(ownerA, "wm-tx-1-bump2"),
      payload: { revision: bump1.json().transaction.revision, title: "Rev 3" },
    });
    expect(bump2.statusCode).toBe(200);
    expect(bump2.json().transaction.revision).toBe("3");

    // Create tx2 with revision = 1 (< max(revision) = 3)
    const tx2Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, "wm-tx-2"),
      payload: {
        accountId: ownerPrivAccId,
        bookedOn: "2026-06-11",
        amountMinor: "-40",
        payee: "WM LowRev",
        title: "Starts rev 1",
        categoryId: cat1Id,
      },
    });
    expect(tx2Res.statusCode).toBe(201);
    const tx2 = tx2Res.json().transaction as { id: Id; revision: string };
    expect(tx2.revision).toBe("1");

    // Warm report cache for June 2026
    const warm1 = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01&balanceAsOf=2026-06-30",
      headers: readHeaders(ownerA),
    });
    expect(warm1.statusCode).toBe(200);
    expect(warm1.json().report.expense).toBe("140");

    // Void tx2 (revision 1 -> 2, while count(*) and max(revision)=3 remain unchanged!)
    const voidTx2 = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${tx2.id}/void`,
      headers: writeHeaders(ownerA, "wm-tx-2-void"),
      payload: { revision: tx2.revision },
    });
    expect(voidTx2.statusCode).toBe(200);
    expect(voidTx2.json().transaction.revision).toBe("2");

    // Report cache MUST immediately reflect voided tx2 (expense 140 -> 100)
    const afterVoid = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01&balanceAsOf=2026-06-30",
      headers: readHeaders(ownerA),
    });
    expect(afterVoid.statusCode).toBe(200);
    expect(afterVoid.json().report.expense).toBe("100");

    // Now create 2 splits on tx1 (-70 in cat1, -30 in cat2) and warm cache
    const split1 = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${tx1.id}/split`,
      headers: writeHeaders(ownerA, "wm-splits-1"),
      payload: {
        revision: bump2.json().transaction.revision,
        parts: [
          { categoryId: cat1Id, amountMinor: "-70", note: "part 1" },
          { categoryId: cat2Id, amountMinor: "-30", note: "part 2" },
        ],
      },
    });
    expect(split1.statusCode).toBe(200);

    const warmSplits = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01&balanceAsOf=2026-06-30",
      headers: readHeaders(ownerA),
    });
    expect(warmSplits.statusCode).toBe(200);
    const groupsBefore = warmSplits.json().report.groups as Array<{
      categoryId: string | null;
      amountMinor: string;
    }>;
    expect(groupsBefore.find((g) => g.categoryId === cat1Id)?.amountMinor).toBe("70");
    expect(groupsBefore.find((g) => g.categoryId === cat2Id)?.amountMinor).toBe("30");

    // Replace splits (DELETE + INSERT keeps count(*)=2 and sum(revision)=2 on public.splits; row IDs change!)
    const split2 = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${tx1.id}/split`,
      headers: writeHeaders(ownerA, "wm-splits-2"),
      payload: {
        revision: split1.json().transaction.revision,
        parts: [
          { categoryId: cat1Id, amountMinor: "-20", note: "replaced 1" },
          { categoryId: cat2Id, amountMinor: "-80", note: "replaced 2" },
        ],
      },
    });
    expect(split2.statusCode).toBe(200);

    // Report cache MUST immediately reflect replaced splits (cat1: 20, cat2: 80)
    const afterReplaceSplits = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01&balanceAsOf=2026-06-30",
      headers: readHeaders(ownerA),
    });
    expect(afterReplaceSplits.statusCode).toBe(200);
    const groupsAfter = afterReplaceSplits.json().report.groups as Array<{
      categoryId: string | null;
      amountMinor: string;
    }>;
    expect(groupsAfter.find((g) => g.categoryId === cat1Id)?.amountMinor).toBe("20");
    expect(groupsAfter.find((g) => g.categoryId === cat2Id)?.amountMinor).toBe("80");
  });

  it("includes resolved workspace-timezone balanceAsOf in report cache key across midnight rollover", async () => {
    // Dedicated account in Owner A's private scope with booked transactions on 2026-07-15 and 2026-07-16
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, "midnight-acc"),
      payload: {
        name: "Midnight Rollover Account",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-07-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const midnightAccId = accRes.json().account.id as Id;

    const txDay1 = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, "midnight-tx-1"),
      payload: {
        accountId: midnightAccId,
        bookedOn: "2026-07-15",
        amountMinor: "100",
        payee: "Day1",
        title: "Before midnight",
      },
    });
    expect(txDay1.statusCode).toBe(201);

    const txDay2 = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, "midnight-tx-2"),
      payload: {
        accountId: midnightAccId,
        bookedOn: "2026-07-16",
        amountMinor: "250",
        payee: "Day2",
        title: "After midnight",
      },
    });
    expect(txDay2.statusCode).toBe(201);

    // Workspace timezone is Europe/Warsaw (UTC+2 in July).
    // 2026-07-15T21:59:50Z == 2026-07-15 23:59:50 CEST; +15s == 2026-07-16 00:00:05 CEST (well inside 30s TTL!)
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-07-15T21:59:50Z"));
      const beforeMidnight = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-07-01&to=2026-08-01",
        headers: readHeaders(ownerA),
      });
      expect(beforeMidnight.statusCode).toBe(200);
      const repBefore = beforeMidnight.json().report as {
        balanceAsOf: string;
        accountBalances: Array<{ accountId: string; balanceMinor: string }>;
      };
      expect(repBefore.balanceAsOf).toBe("2026-07-15");
      expect(
        repBefore.accountBalances.find((a) => a.accountId === midnightAccId)
          ?.balanceMinor,
      ).toBe("100");

      // Advance clock 15 seconds across Europe/Warsaw midnight (still within 30s TTL!)
      vi.setSystemTime(new Date("2026-07-15T22:00:05Z"));
      const afterMidnight = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-07-01&to=2026-08-01",
        headers: readHeaders(ownerA),
      });
      expect(afterMidnight.statusCode).toBe(200);
      const repAfter = afterMidnight.json().report as {
        balanceAsOf: string;
        accountBalances: Array<{ accountId: string; balanceMinor: string }>;
      };
      expect(repAfter.balanceAsOf).toBe("2026-07-16");
      expect(
        repAfter.accountBalances.find((a) => a.accountId === midnightAccId)
          ?.balanceMinor,
      ).toBe("350");
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates ScopedViewCache via cloning, true LRU eviction, and pre-compute eviction on failed view switch", async () => {
    // 1. Cloning prevents caller mutations from poisoning cached entries
    const dtoCache = new ScopedViewCache<{ items: string[]; total: bigint }>({
      evictOnViewChange: true,
    });
    const inputDto = { items: ["alpha"], total: 100n };
    dtoCache.set(ctxA, 1n, "mine", "reports:dto", inputDto);
    inputDto.items.push("mutated-after-set");
    inputDto.total = 999n;

    const firstRead = dtoCache.get(ctxA, 1n, "mine", "reports:dto");
    expect(firstRead).toEqual({ items: ["alpha"], total: 100n });
    firstRead!.items.push("mutated-after-get");
    firstRead!.total = 777n;

    const secondRead = dtoCache.get(ctxA, 1n, "mine", "reports:dto");
    expect(secondRead).toEqual({ items: ["alpha"], total: 100n });

    // 2. Failed getOrCompute on a new view still evicts prior-view entries BEFORE compute throws
    await expect(
      dtoCache.getOrCompute(ctxA, 1n, "ours", "reports:dto", async () => {
        throw new Error("simulated compute failure");
      }),
    ).rejects.toThrow("simulated compute failure");
    expect(dtoCache.get(ctxA, 1n, "mine", "reports:dto")).toBeUndefined();
    expect(dtoCache.size).toBe(0);

    // 3. True LRU eviction refreshes entry order on get()
    const lruCache = new ScopedViewCache<number>({
      maxEntries: 2,
      evictOnViewChange: false,
    });
    lruCache.set(ctxA, 1n, "mine", "ns", 1, "k1");
    lruCache.set(ctxA, 1n, "mine", "ns", 2, "k2");
    // Touch k1 so k2 becomes least-recently-used
    expect(lruCache.get(ctxA, 1n, "mine", "ns", "k1")).toBe(1);
    lruCache.set(ctxA, 1n, "mine", "ns", 3, "k3");

    expect(lruCache.get(ctxA, 1n, "mine", "ns", "k1")).toBe(1);
    expect(lruCache.get(ctxA, 1n, "mine", "ns", "k2")).toBeUndefined();
    expect(lruCache.get(ctxA, 1n, "mine", "ns", "k3")).toBe(3);
  });

  it("narrows GET /api/v1/imports/templates by visibleScopes(tx, view) and rejects foreign scope overrides", async () => {
    const sampleConfig = {
      delimiter: ";",
      headerRowIndex: 0,
      dateFormat: "auto",
      amountMode: "signed",
      decimalSeparator: "auto",
      signConvention: "normal",
      columns: { booked: 0, amount: 1 },
      defaultCurrency: "PLN",
    };

    const tplAPriv = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: writeHeaders(ownerA, "tpl-a-priv"),
      payload: {
        name: "OwnerPrivateTemplate",
        format: "csv",
        visibility: "private",
        config: sampleConfig,
      },
    });
    expect(tplAPriv.statusCode).toBe(201);

    const tplShared = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: writeHeaders(ownerA, "tpl-shared"),
      payload: {
        name: "SharedHouseholdTemplate",
        format: "csv",
        visibility: "shared",
        config: sampleConfig,
      },
    });
    expect(tplShared.statusCode).toBe(201);

    const tplBPriv = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: writeHeaders(memberB, "tpl-b-priv"),
      payload: {
        name: "MemberBPrivateTemplate",
        format: "csv",
        visibility: "private",
        config: sampleConfig,
      },
    });
    expect(tplBPriv.statusCode).toBe(201);

    // Owner A view=mine -> ONLY OwnerPrivateTemplate
    const listMine = await app.inject({
      method: "GET",
      url: "/api/v1/imports/templates?view=mine",
      headers: readHeaders(ownerA),
    });
    expect(listMine.statusCode).toBe(200);
    expect(
      (listMine.json().templates as Array<{ name: string }>).map((t) => t.name),
    ).toEqual(["OwnerPrivateTemplate"]);

    // Owner A view=ours -> ONLY SharedHouseholdTemplate
    const listOurs = await app.inject({
      method: "GET",
      url: "/api/v1/imports/templates?view=ours",
      headers: readHeaders(ownerA),
    });
    expect(listOurs.statusCode).toBe(200);
    expect(
      (listOurs.json().templates as Array<{ name: string }>).map((t) => t.name),
    ).toEqual(["SharedHouseholdTemplate"]);

    // Owner A default (all) -> OwnerPrivateTemplate + SharedHouseholdTemplate (NEVER MemberBPrivateTemplate!)
    const listAll = await app.inject({
      method: "GET",
      url: "/api/v1/imports/templates",
      headers: readHeaders(ownerA),
    });
    expect(listAll.statusCode).toBe(200);
    const allNames = (listAll.json().templates as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(allNames).toContain("OwnerPrivateTemplate");
    expect(allNames).toContain("SharedHouseholdTemplate");
    expect(allNames).not.toContain("MemberBPrivateTemplate");

    // Foreign scopeId URL override fails closed with 403
    const listForeign = await app.inject({
      method: "GET",
      url: `/api/v1/imports/templates?scopeId=${scopeBPrivId}`,
      headers: readHeaders(ownerA),
    });
    expect(listForeign.statusCode).toBe(403);
    expect(listForeign.json().code).toBe("FORBIDDEN_SCOPE_OVERRIDE");
  });

  it("keeps header ViewSwitcher, URL ?view=, and QuickEntry synchronized across auth/reset/navigation transitions", () => {
    // Valid extraction only on /transactions
    expect(extractTransactionsView("/transactions", "?view=mine&from=2026-03-01")).toBe("mine");
    expect(extractTransactionsView("/transactions", "?view=ours")).toBe("ours");
    expect(extractTransactionsView("/transactions", "?view=all")).toBe("all");
    expect(extractTransactionsView("/transactions", "?view=invalid")).toBeNull();
    expect(extractTransactionsView("/transactions", "?from=2026-03-01")).toBeNull();
    expect(extractTransactionsView("/dashboard", "?view=mine")).toBeNull();

    // Resetting session/workspace strips ?view= from /transactions while keeping other params clean
    expect(
      stripViewFromTransactionsSearch("/transactions", "?view=mine"),
    ).toEqual({ search: "", changed: true });
    expect(
      stripViewFromTransactionsSearch(
        "/transactions",
        "?view=mine&from=2026-03-01&to=2026-04-01",
      ),
    ).toEqual({
      search: "?from=2026-03-01&to=2026-04-01",
      changed: true,
    });
    expect(
      stripViewFromTransactionsSearch("/transactions", "?from=2026-03-01"),
    ).toEqual({ search: "?from=2026-03-01", changed: false });
    expect(
      stripViewFromTransactionsSearch("/dashboard", "?view=mine"),
    ).toEqual({ search: "?view=mine", changed: false });

    // Header ViewSwitcher click updates existing ?view= cleanly
    expect(
      replaceViewInTransactionsSearch(
        "/transactions",
        "?view=mine&from=2026-03-01",
        "all",
      ),
    ).toEqual({
      search: "?view=all&from=2026-03-01",
      changed: true,
    });
    expect(
      replaceViewInTransactionsSearch("/transactions", "?view=all", "all"),
    ).toEqual({ search: "?view=all", changed: false });
    expect(
      replaceViewInTransactionsSearch("/transactions", "?from=2026-03-01", "ours"),
    ).toEqual({ search: "?from=2026-03-01", changed: false });

    // Controlled scopeView from App is ALWAYS single source of truth for QuickEntry
    expect(resolveQuickEntryView("all", "mine")).toBe("all");
    expect(resolveQuickEntryView("ours", "mine")).toBe("ours");
    expect(resolveQuickEntryView("mine", null)).toBe("mine");
    expect(resolveQuickEntryView(undefined, "mine")).toBe("mine");
    expect(resolveQuickEntryView(undefined, null)).toBe("all");
  });
});
