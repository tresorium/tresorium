import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  assertNoCategoryOverlap,
  budget,
  computeRolloverCarry,
  resolveBudgetPeriod,
} from "../../packages/core/src/budgets.js";
import { post, split } from "../../packages/core/src/ledger.js";
import type { Quote } from "../../packages/core/src/ports.js";
import { pair } from "../../packages/core/src/reconcile.js";
import { ValidationError } from "../../packages/core/src/types.js";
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
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function plnIdentityQuote(day: string): Quote {
  return {
    instrument: "PLN/PLN",
    currency: "PLN",
    value: { n: 1n, d: 1n },
    at: `${day}T00:00:00.000Z`,
    source: "identity",
    basis: "fixing",
  };
}

describe("M1-18 · Pure budget math, rollover, periods & overlap validation", () => {
  it("alert_once_per_period pure math: exact bigint thresholds and positive-only carry", () => {
    // Exact brief assertion
    expect(budget(10000n, 8800n, 1000n)).toEqual({
      left: 2200n,
      thresholds: [80],
    });

    // At 11000n -> reaches 100% threshold too
    expect(budget(10000n, 11000n, 1000n)).toEqual({
      left: 0n,
      thresholds: [80, 100],
    });

    // Overspent -> negative left, still [80, 100]
    expect(budget(10000n, 12500n, 1000n)).toEqual({
      left: -1500n,
      thresholds: [80, 100],
    });

    // Just below 80% boundary (8799 / 11000 = 79.99%) -> no thresholds
    expect(budget(10000n, 8799n, 1000n)).toEqual({
      left: 2201n,
      thresholds: [],
    });

    // Negative carry is strictly ignored (only positive unused amount rolls over)
    expect(budget(10000n, 8000n, -500n)).toEqual({
      left: 2000n,
      thresholds: [80],
    });

    // Exact precision above Number.MAX_SAFE_INTEGER (zero floating-point drift)
    const hugeLimit = 9_007_199_254_740_993n;
    const huge80 = 7_205_759_403_792_795n; // 7205759403792795 * 100 >= 9007199254740993 * 80
    const hugeJustUnder80 = 7_205_759_403_792_794n;
    expect(budget(hugeLimit, huge80, 0n).thresholds).toEqual([80]);
    expect(budget(hugeLimit, hugeJustUnder80, 0n).thresholds).toEqual([]);

    // Non-positive limit rejected
    expect(() => budget(0n, 0n, 0n)).toThrow(ValidationError);
    expect(() => budget(-100n, 0n, 0n)).toThrow(ValidationError);
  });

  it("carries only positive unused amounts across prior periods and resets after overspending", () => {
    // Period 1: limit 10000, spent 9000 -> unused +1000
    expect(computeRolloverCarry(10000n, [9000n])).toBe(1000n);
    // Period 1 (+1000) -> Period 2: effective 11000, spent 12000 -> overspent -> carry resets to 0n
    expect(computeRolloverCarry(10000n, [9000n, 12000n])).toBe(0n);
    // Period 1 (+2000) -> Period 2: effective 12000, spent 9000 -> carry +3000
    expect(computeRolloverCarry(10000n, [8000n, 9000n])).toBe(3000n);
  });

  it("resolves monthly, quarterly, yearly, and custom half-open periods", () => {
    expect(
      resolveBudgetPeriod("monthly", "2026-01-01", null, "2026-03-15"),
    ).toMatchObject({
      periodKey: "2026-03",
      from: "2026-03-01",
      to: "2026-04-01",
      activeInPeriod: true,
    });
    expect(
      resolveBudgetPeriod("quarterly", "2026-01-01", null, "2026-05-10"),
    ).toMatchObject({
      periodKey: "2026-Q2",
      from: "2026-04-01",
      to: "2026-07-01",
      activeInPeriod: true,
    });
    expect(
      resolveBudgetPeriod("yearly", "2026-01-01", null, "2026-11-20"),
    ).toMatchObject({
      periodKey: "2026",
      from: "2026-01-01",
      to: "2027-01-01",
      activeInPeriod: true,
    });
    expect(
      resolveBudgetPeriod("custom", "2026-06-10", "2026-07-20", "2026-06-25"),
    ).toMatchObject({
      periodKey: "2026-06-10..2026-07-20",
      from: "2026-06-10",
      to: "2026-07-20",
      activeInPeriod: true,
    });
  });

  it("rejects overlapping parent and child categories in the same budget", () => {
    const parentId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    const otherId = crypto.randomUUID();
    const map = new Map([
      [parentId, { id: parentId, parentCategoryId: null }],
      [childId, { id: childId, parentCategoryId: parentId }],
      [otherId, { id: otherId, parentCategoryId: null }],
    ]);

    expect(() =>
      assertNoCategoryOverlap([parentId, otherId], map),
    ).not.toThrow();
    expect(() =>
      assertNoCategoryOverlap([childId, otherId], map),
    ).not.toThrow();
    expect(() =>
      assertNoCategoryOverlap([parentId, childId], map),
    ).toThrow(ValidationError);
  });
});

describe("M1-18 · Budgets, Rollover, Alert Idempotency & RLS Integration (PostgreSQL 18.7)", () => {
  const baseUrl = "http://localhost:3180";
  let tmpDir = "";
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface TestUser {
    userId: string;
    workspaceId: string;
    jar: Map<string, string>;
    csrfToken: string;
  }

  async function signUpUser(name: string): Promise<TestUser> {
    const email = `budgets-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `Budgets!-${crypto.randomBytes(8).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      payload: { email, password, name },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const signUpBody = signUpRes.json() as { user: { id: string } };

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(
      csrfRes.headers["set-cookie"],
    ).entries()) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(prefsRes.statusCode).toBe(200);
    const { workspaceId } = prefsRes.json() as { workspaceId: string };

    return {
      userId: signUpBody.user.id,
      workspaceId,
      jar,
      csrfToken,
    };
  }

  async function setModules(
    user: TestUser,
    enabledModules: string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `mods-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules },
    });
    expect(res.statusCode).toBe(200);
  }

  async function apiCreateAccount(
    user: TestUser,
    body: {
      name: string;
      kind: string;
      currency: string;
      visibility?: "shared" | "private";
      openingBalanceMinor: string;
      openingBalanceOn: string;
    },
  ): Promise<{ id: string; scopeId: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { account: { id: string; scopeId: string } }).account;
  }

  async function apiCreateCategory(
    user: TestUser,
    body: {
      name: string;
      kind: "expense" | "income" | "transfer";
      visibility?: "shared" | "private";
      parentCategoryId?: string | null;
    },
  ): Promise<{ id: string; name: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `cat-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { category: { id: string; name: string } }).category;
  }

  async function apiCreateTransaction(
    user: TestUser,
    body: {
      accountId: string;
      bookedOn: string;
      amountMinor: string;
      categoryId?: string | null;
      payee?: string;
      title?: string;
    },
  ): Promise<{ id: string; revision: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `tx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { transaction: { id: string; revision: string } })
      .transaction;
  }

  async function apiCreateBudget(
    user: TestUser,
    body: {
      name: string;
      visibility?: "shared" | "private";
      periodKind: "monthly" | "quarterly" | "yearly" | "custom";
      limitMinor: string;
      rollover?: boolean;
      startsOn: string;
      endsOn?: string | null;
      categoryIds: string[];
    },
  ) {
    return app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `bud-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: body,
    });
  }

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m1-18-"));
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool();
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      verifyMigrations: true,
      rateLimit: false,
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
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
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("alert_once_per_period: positive rollover, 80% then 100% emitted strictly once, recalculation after PATCH/void, period change, and module disable/re-enable", async () => {
    const owner = await signUpUser("Budget Owner");
    await setModules(owner, ["budgets"]);

    const acc = await apiCreateAccount(owner, {
      name: "Daily Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-01-01",
    });
    const catGroceries = await apiCreateCategory(owner, {
      name: "Groceries",
      kind: "expense",
      visibility: "shared",
    });

    // Budget: 10000n monthly starting 2026-02-01 with positive-only rollover enabled
    const createRes = await apiCreateBudget(owner, {
      name: "Groceries Envelope",
      visibility: "shared",
      periodKind: "monthly",
      limitMinor: "10000",
      rollover: true,
      startsOn: "2026-02-01",
      categoryIds: [catGroceries.id],
    });
    expect(createRes.statusCode).toBe(201);
    const createdBudget = (createRes.json() as { budget: { id: string; revision: string } }).budget;

    // February 2026: spend 9000n -> unused positive 1000n rolls over into March 2026
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-02-14",
      amountMinor: "-9000",
      categoryId: catGroceries.id,
      payee: "Market",
      title: "Feb groceries",
    });

    // March 2026: spend 8800n -> effective limit = 10000 + 1000 = 11000, left = 2200, threshold [80]
    const marTx1 = await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-10",
      amountMinor: "-8800",
      categoryId: catGroceries.id,
      payee: "Market",
      title: "Mar groceries 1",
    });

    const eval1Res = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-15" },
    });
    expect(eval1Res.statusCode).toBe(200);
    const eval1 = eval1Res.json() as {
      budgets: Array<{
        id: string;
        limitMinor: string;
        carryMinor: string;
        effectiveLimitMinor: string;
        spentMinor: string;
        leftMinor: string;
        thresholds: number[];
        periodKey: string;
      }>;
      alerts: Array<{ id: string; threshold: number; periodKey: string; acknowledgedAt: string | null }>;
      newAlerts: Array<{ id: string; threshold: number; periodKey: string }>;
    };

    const marItem1 = eval1.budgets.find((b) => b.id === createdBudget.id)!;
    expect(marItem1.periodKey).toBe("2026-03");
    expect(marItem1.limitMinor).toBe("10000");
    expect(marItem1.carryMinor).toBe("1000");
    expect(marItem1.effectiveLimitMinor).toBe("11000");
    expect(marItem1.spentMinor).toBe("8800");
    expect(marItem1.leftMinor).toBe("2200");
    expect(marItem1.thresholds).toEqual([80]);
    expect(eval1.newAlerts).toHaveLength(1);
    expect(eval1.newAlerts[0]!.threshold).toBe(80);
    expect(eval1.newAlerts[0]!.periodKey).toBe("2026-03");
    expect(eval1.alerts).toHaveLength(1);

    // Repeat evaluation in same period -> 0 new alerts!
    const eval2Res = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-18" },
    });
    expect(eval2Res.statusCode).toBe(200);
    const eval2 = eval2Res.json() as typeof eval1;
    expect(eval2.newAlerts).toHaveLength(0);
    expect(eval2.alerts).toHaveLength(1);

    // Spend additional 2200n -> spent = 11000n -> left = 0n -> ONLY threshold 100 newly emitted!
    const marTx2 = await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-20",
      amountMinor: "-2200",
      categoryId: catGroceries.id,
      payee: "Market",
      title: "Mar groceries 2",
    });

    const eval3Res = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-21" },
    });
    expect(eval3Res.statusCode).toBe(200);
    const eval3 = eval3Res.json() as typeof eval1;
    const marItem3 = eval3.budgets.find((b) => b.id === createdBudget.id)!;
    expect(marItem3.spentMinor).toBe("11000");
    expect(marItem3.leftMinor).toBe("0");
    expect(marItem3.thresholds).toEqual([80, 100]);
    expect(eval3.newAlerts).toHaveLength(1);
    expect(eval3.newAlerts[0]!.threshold).toBe(100);
    expect(eval3.alerts).toHaveLength(2);

    // Repeat again -> 0 new alerts!
    const eval4Res = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-22",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(eval4Res.statusCode).toBe(200);
    const eval4 = eval4Res.json() as typeof eval1;
    expect(eval4.newAlerts).toHaveLength(0);
    expect(eval4.alerts).toHaveLength(2);

    // Acknowledge the 80% alert
    const alert80 = eval4.alerts.find((a) => a.threshold === 80)!;
    const ackRes = await app.inject({
      method: "POST",
      url: `/api/v1/budgets/alerts/${alert80.id}/ack`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `ack-${crypto.randomUUID()}`,
      },
    });
    expect(ackRes.statusCode).toBe(200);
    const acked = (ackRes.json() as { alert: { acknowledgedAt: string | null } }).alert;
    expect(acked.acknowledgedAt).not.toBeNull();

    // Overspend March by 2000n (spent = 13000n > 11000n) -> April carry MUST be 0n (negative deficit never carries!)
    const marTx3 = await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-25",
      amountMinor: "-2000",
      categoryId: catGroceries.id,
      payee: "Market",
      title: "Mar overspend",
    });

    const aprOverspentRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-04-10",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(aprOverspentRes.statusCode).toBe(200);
    const aprOverspent = aprOverspentRes.json() as typeof eval1;
    const aprItem1 = aprOverspent.budgets.find((b) => b.id === createdBudget.id)!;
    expect(aprItem1.periodKey).toBe("2026-04");
    expect(aprItem1.carryMinor).toBe("0");
    expect(aprItem1.effectiveLimitMinor).toBe("10000");
    expect(aprItem1.spentMinor).toBe("0");
    expect(aprItem1.leftMinor).toBe("10000");
    expect(aprOverspent.alerts).toHaveLength(0);

    // Transaction correction: PATCH marTx1 from -8800 to -5000 & void marTx3 -> Mar spent = 5000 + 2200 = 7200, left = 3800
    const patchTxRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${marTx1.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `patch-tx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: marTx1.revision,
        amountMinor: "-5000",
      },
    });
    expect(patchTxRes.statusCode).toBe(200);

    const voidTxRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${marTx3.id}/void`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `void-tx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: marTx3.revision },
    });
    expect(voidTxRes.statusCode).toBe(200);

    // Recalculates immediately for March AND propagates positive unused 3800n into April!
    const marCorrectedRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-22",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(marCorrectedRes.statusCode).toBe(200);
    const marCorrected = (marCorrectedRes.json() as typeof eval1).budgets.find(
      (b) => b.id === createdBudget.id,
    )!;
    expect(marCorrected.spentMinor).toBe("7200");
    expect(marCorrected.leftMinor).toBe("3800");
    expect(marCorrected.thresholds).toEqual([]);

    const aprCorrectedRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-04-10",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(aprCorrectedRes.statusCode).toBe(200);
    const aprCorrected = (aprCorrectedRes.json() as typeof eval1).budgets.find(
      (b) => b.id === createdBudget.id,
    )!;
    expect(aprCorrected.carryMinor).toBe("3800");
    expect(aprCorrected.effectiveLimitMinor).toBe("13800");
    expect(aprCorrected.leftMinor).toBe("13800");

    // Disable budgets module -> blocked (403 MODULE_DISABLED) without erasing data; spend while disabled -> re-enable recalculates cleanly!
    // First hit 80% in April (80% of 13800 = 11040)
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-04-12",
      amountMinor: "-11500",
      categoryId: catGroceries.id,
      payee: "Market",
      title: "Apr groceries 1",
    });
    const aprAlert1Res = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-apr1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-04-15" },
    });
    expect(aprAlert1Res.statusCode).toBe(200);
    expect((aprAlert1Res.json() as typeof eval1).newAlerts.map((a) => a.threshold)).toEqual([80]);

    // Disable budgets module
    await setModules(owner, []);
    const blockedGet = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-04-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(blockedGet.statusCode).toBe(403);
    expect((blockedGet.json() as { code: string }).code).toBe("MODULE_DISABLED");

    // Post another 3000n expense while module is disabled -> total April spent = 14500 > 13800!
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-04-18",
      amountMinor: "-3000",
      categoryId: catGroceries.id,
      payee: "Market",
      title: "Apr groceries while disabled",
    });

    // Re-enable budgets module -> recalculates, keeps existing 80% alert without duplicating it, emits ONLY new 100% alert!
    await setModules(owner, ["budgets"]);
    const reenabledRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-reenabled-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-04-20" },
    });
    expect(reenabledRes.statusCode).toBe(200);
    const reenabled = reenabledRes.json() as typeof eval1;
    const aprAfter = reenabled.budgets.find((b) => b.id === createdBudget.id)!;
    expect(aprAfter.spentMinor).toBe("14500");
    expect(aprAfter.leftMinor).toBe("-700");
    expect(aprAfter.thresholds).toEqual([80, 100]);
    expect(reenabled.newAlerts.map((a) => a.threshold)).toEqual([100]);
    expect(reenabled.alerts.map((a) => a.threshold).sort((a, b) => a - b)).toEqual([80, 100]);

    // Ensure marTx2 exists (prevent unused var warning)
    expect(marTx2.id).toBeTruthy();
  }, 30_000);

  it("prevents parent+child overlap, aggregates root+splits without double-counting or transfers, and supports yearly & custom budgets", async () => {
    const owner = await signUpUser("Hierarchy & Periods Owner");
    await setModules(owner, ["budgets"]);

    const checking = await apiCreateAccount(owner, {
      name: "Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "500000",
      openingBalanceOn: "2026-01-01",
    });
    const savings = await apiCreateAccount(owner, {
      name: "Savings",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-01-01",
    });

    const catFood = await apiCreateCategory(owner, {
      name: "Food",
      kind: "expense",
      visibility: "shared",
    });
    const catDining = await apiCreateCategory(owner, {
      name: "Dining",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: catFood.id,
    });
    const catTransport = await apiCreateCategory(owner, {
      name: "Transport",
      kind: "expense",
      visibility: "shared",
    });
    const catIncome = await apiCreateCategory(owner, {
      name: "Salary",
      kind: "income",
      visibility: "shared",
    });

    // Reject parent + child overlap on creation
    const overlapCreateRes = await apiCreateBudget(owner, {
      name: "Invalid Overlap",
      periodKind: "monthly",
      limitMinor: "20000",
      startsOn: "2026-01-01",
      categoryIds: [catFood.id, catDining.id],
    });
    expect(overlapCreateRes.statusCode).toBe(422);
    expect((overlapCreateRes.json() as { code: string }).code).toBe(
      "BUDGET_CATEGORY_OVERLAP",
    );

    // Reject income category in expense budget
    const incomeCatRes = await apiCreateBudget(owner, {
      name: "Invalid Income Budget",
      periodKind: "monthly",
      limitMinor: "20000",
      startsOn: "2026-01-01",
      categoryIds: [catIncome.id],
    });
    expect(incomeCatRes.statusCode).toBe(422);
    expect((incomeCatRes.json() as { code: string }).code).toBe(
      "INVALID_BUDGET_CATEGORY_KIND",
    );

    // Root Food yearly budget (captures Food direct + Dining child + splits, excludes transfers)
    const yearlyRes = await apiCreateBudget(owner, {
      name: "Annual Food",
      periodKind: "yearly",
      limitMinor: "10000",
      rollover: false,
      startsOn: "2026-01-01",
      categoryIds: [catFood.id],
    });
    expect(yearlyRes.statusCode).toBe(201);
    const yearlyBudget = (yearlyRes.json() as { budget: { id: string; revision: string } }).budget;

    // Non-overlapping group custom budget: [Dining, Transport]
    const customRes = await apiCreateBudget(owner, {
      name: "Summer Trip",
      periodKind: "custom",
      limitMinor: "5000",
      rollover: false,
      startsOn: "2026-06-10",
      endsOn: "2026-07-20",
      categoryIds: [catDining.id, catTransport.id],
    });
    expect(customRes.statusCode).toBe(201);
    const customBudget = (customRes.json() as { budget: { id: string; revision: string } }).budget;

    // Reject overlap via PATCH too
    const overlapPatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/budgets/${yearlyBudget.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `patch-ov-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: yearlyBudget.revision,
        categoryIds: [catFood.id, catDining.id],
      },
    });
    expect(overlapPatchRes.statusCode).toBe(422);
    expect((overlapPatchRes.json() as { code: string }).code).toBe(
      "BUDGET_CATEGORY_OVERLAP",
    );

    // Stale revision conflict on PATCH -> 409 REVISION_CONFLICT
    const stalePatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/budgets/${yearlyBudget.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `patch-stale-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: "999",
        name: "Stale rename",
      },
    });
    expect(stalePatchRes.statusCode).toBe(409);
    expect((stalePatchRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // Seed ledger entries:
    // 1) Direct Food expense in Jan: -2000
    // 2) Split transaction in Jun (-6000 total: -2500 Dining + -2000 Transport + -1500 Food direct)
    // 3) Confirmed internal transfer in Jun (-9000 checking -> +9000 savings, even if tagged Food) -> EXCLUDED!
    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };
    await withScope(
      ctx,
      async (tx) => {
        await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2026-01-15",
            amount: { minor: -2000n, currency: "PLN" },
            payee: "Bakery",
            title: "Jan bread",
          },
          plnIdentityQuote("2026-01-15"),
          { categoryId: catFood.id },
        );

        const splitTxId = await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2026-06-20",
            amount: { minor: -6000n, currency: "PLN" },
            payee: "Trip hub",
            title: "Combined receipt",
          },
          plnIdentityQuote("2026-06-20"),
        );
        await split(tx, splitTxId, [
          { category: catDining.id, minor: -2500n },
          { category: catTransport.id, minor: -2000n },
          { category: catFood.id, minor: -1500n },
        ]);

        const trOut = await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2026-06-21",
            amount: { minor: -9000n, currency: "PLN" },
            payee: "Internal",
            title: "Move to savings",
          },
          plnIdentityQuote("2026-06-21"),
          { categoryId: catFood.id },
        );
        const trIn = await post(
          tx,
          savings.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2026-06-21",
            amount: { minor: 9000n, currency: "PLN" },
            payee: "Internal",
            title: "Move from checking",
          },
          plnIdentityQuote("2026-06-21"),
        );
        await pair(tx, trOut, trIn);
      },
      { pool: appPool },
    );

    const evalRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-hier-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-06-25" },
    });
    expect(evalRes.statusCode).toBe(200);
    const data = evalRes.json() as {
      budgets: Array<{
        id: string;
        periodKey: string;
        spentMinor: string;
        leftMinor: string;
        thresholds: number[];
      }>;
      newAlerts: Array<{ budgetId: string; threshold: number; periodKey: string }>;
    };

    // Annual Food: 2000 (Jan direct) + 2500 (Jun Dining split) + 1500 (Jun Food direct split) = 6000 (transfer excluded!)
    const yearlyEval = data.budgets.find((b) => b.id === yearlyBudget.id)!;
    expect(yearlyEval.periodKey).toBe("2026");
    expect(yearlyEval.spentMinor).toBe("6000");
    expect(yearlyEval.leftMinor).toBe("4000");
    expect(yearlyEval.thresholds).toEqual([]);

    // Summer Trip [Dining, Transport]: 2500 (Dining) + 2000 (Transport) = 4500 / 5000 = 90% -> [80] alert!
    // Excludes direct Food (1500) and Jan spending!
    const customEval = data.budgets.find((b) => b.id === customBudget.id)!;
    expect(customEval.periodKey).toBe("2026-06-10..2026-07-20");
    expect(customEval.spentMinor).toBe("4500");
    expect(customEval.leftMinor).toBe("500");
    expect(customEval.thresholds).toEqual([80]);
    expect(
      data.newAlerts.filter((a) => a.budgetId === customBudget.id).map((a) => a.threshold),
    ).toEqual([80]);

    // Re-evaluating on another date inside the same custom period emits 0 new alerts
    const customRepeat = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eval-hier2-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-07-05" },
    });
    expect(customRepeat.statusCode).toBe(200);
    expect((customRepeat.json() as typeof data).newAlerts).toHaveLength(0);
  }, 30_000);

  it("enforces strict RLS cross-workspace isolation (404) and viewer read-only access (200 GET, 403 writes)", async () => {
    const ownerA = await signUpUser("Isolation Owner A");
    const ownerB = await signUpUser("Isolation Owner B");
    const viewerA = await signUpUser("Viewer A");

    await setModules(ownerA, ["budgets"]);
    await setModules(ownerB, ["budgets"]);

    // Add viewerA as active viewer in Workspace A and switch default membership
    await adminPool.query(
      `UPDATE public.memberships SET status = 'revoked' WHERE user_id = $1::uuid`,
      [viewerA.userId],
    );
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'viewer', 'active')`,
      [ownerA.workspaceId, viewerA.userId],
    );

    const accA = await apiCreateAccount(ownerA, {
      name: "Shared A",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2026-01-01",
    });
    const catSharedA = await apiCreateCategory(ownerA, {
      name: "Shared Bills",
      kind: "expense",
      visibility: "shared",
    });
    const catPrivateA = await apiCreateCategory(ownerA, {
      name: "Owner Secret",
      kind: "expense",
      visibility: "private",
    });

    const sharedBudRes = await apiCreateBudget(ownerA, {
      name: "Shared Bills Cap",
      visibility: "shared",
      periodKind: "monthly",
      limitMinor: "10000",
      startsOn: "2026-03-01",
      categoryIds: [catSharedA.id],
    });
    expect(sharedBudRes.statusCode).toBe(201);
    const sharedBud = (sharedBudRes.json() as { budget: { id: string; revision: string } }).budget;

    const privBudRes = await apiCreateBudget(ownerA, {
      name: "Owner Private Cap",
      visibility: "private",
      periodKind: "monthly",
      limitMinor: "5000",
      startsOn: "2026-03-01",
      categoryIds: [catPrivateA.id],
    });
    expect(privBudRes.statusCode).toBe(201);
    const privBud = (privBudRes.json() as { budget: { id: string; revision: string } }).budget;

    // Spend 8500 on Shared Bills so alert threshold 80 exists
    await apiCreateTransaction(ownerA, {
      accountId: accA.id,
      bookedOn: "2026-03-05",
      amountMinor: "-8500",
      categoryId: catSharedA.id,
      payee: "Utility",
      title: "Power bill",
    });

    const ownerEval = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(ownerA.jar),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `owner-eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-10" },
    });
    expect(ownerEval.statusCode).toBe(200);
    const ownerAlerts = (ownerEval.json() as { alerts: Array<{ id: string }> }).alerts;
    expect(ownerAlerts).toHaveLength(1);
    const sharedAlertId = ownerAlerts[0]!.id;

    // Cross-workspace Owner B sees 0 of Workspace A's budgets and gets 404 on PATCH/DELETE/ack
    const bList = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-10",
      headers: { cookie: toCookieHeader(ownerB.jar) },
    });
    expect(bList.statusCode).toBe(200);
    expect((bList.json() as { budgets: unknown[] }).budgets).toHaveLength(0);

    const bPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/budgets/${sharedBud.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(ownerB.jar),
        "x-csrf-token": ownerB.csrfToken,
        "idempotency-key": `b-patch-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: sharedBud.revision, name: "Hijack" },
    });
    expect(bPatch.statusCode).toBe(404);

    const bDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/budgets/${sharedBud.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(ownerB.jar),
        "x-csrf-token": ownerB.csrfToken,
        "idempotency-key": `b-del-${crypto.randomUUID()}`,
      },
    });
    expect(bDelete.statusCode).toBe(404);

    const bAck = await app.inject({
      method: "POST",
      url: `/api/v1/budgets/alerts/${sharedAlertId}/ack`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(ownerB.jar),
        "x-csrf-token": ownerB.csrfToken,
        "idempotency-key": `b-ack-${crypto.randomUUID()}`,
      },
    });
    expect(bAck.statusCode).toBe(404);

    // Viewer A gets 200 on GET /api/v1/budgets (sees ONLY shared budget, NEVER Owner A's private budget!)
    // and does NOT crash trying to write alerts!
    const viewerGet = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-10",
      headers: { cookie: toCookieHeader(viewerA.jar) },
    });
    expect(viewerGet.statusCode).toBe(200);
    const viewerData = viewerGet.json() as {
      budgets: Array<{ id: string; spentMinor: string }>;
      alerts: Array<{ id: string }>;
      newAlerts: unknown[];
    };
    expect(viewerData.budgets.map((b) => b.id)).toEqual([sharedBud.id]);
    expect(viewerData.budgets[0]!.spentMinor).toBe("8500");
    expect(viewerData.budgets.find((b) => b.id === privBud.id)).toBeUndefined();
    expect(viewerData.alerts.map((a) => a.id)).toEqual([sharedAlertId]);
    expect(viewerData.newAlerts).toHaveLength(0);

    // Viewer A gets 200 on GET /api/v1/budgets/alerts
    const viewerAlertsRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets/alerts",
      headers: { cookie: toCookieHeader(viewerA.jar) },
    });
    expect(viewerAlertsRes.statusCode).toBe(200);

    // Viewer A gets 403 on all mutating budget endpoints
    const viewerCreate = await apiCreateBudget(viewerA, {
      name: "Viewer Budget",
      periodKind: "monthly",
      limitMinor: "1000",
      startsOn: "2026-03-01",
      categoryIds: [catSharedA.id],
    });
    expect(viewerCreate.statusCode).toBe(403);

    const viewerEval = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(viewerA.jar),
        "x-csrf-token": viewerA.csrfToken,
        "idempotency-key": `v-eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-10" },
    });
    expect(viewerEval.statusCode).toBe(403);

    const viewerAck = await app.inject({
      method: "POST",
      url: `/api/v1/budgets/alerts/${sharedAlertId}/ack`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(viewerA.jar),
        "x-csrf-token": viewerA.csrfToken,
        "idempotency-key": `v-ack-${crypto.randomUUID()}`,
      },
    });
    expect(viewerAck.statusCode).toBe(403);

    // Owner A can delete own budget (204)
    const ownerDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/budgets/${privBud.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(ownerA.jar),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `del-${crypto.randomUUID()}`,
      },
    });
    expect(ownerDel.statusCode).toBe(204);

    // Owner A can also delete sharedBud that has both budget_categories AND budget_alerts under ON DELETE RESTRICT
    const ownerDelShared = await app.inject({
      method: "DELETE",
      url: `/api/v1/budgets/${sharedBud.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(ownerA.jar),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `del-shared-${crypto.randomUUID()}`,
      },
    });
    expect(ownerDelShared.statusCode).toBe(204);
  }, 30_000);

  it("regressions: read-only GET & read:budgets PAT never mutate alerts, RESTRICT FKs, mid-period bounds, category invariant guards, archived-category PATCH, and >24-month rollover", async () => {
    const owner = await signUpUser("Regressions Owner");
    await setModules(owner, ["budgets"]);

    // 1. Finding 2: Verify budget_categories_budget_fk and budget_alerts_budget_fk are ON DELETE RESTRICT ('r'), never CASCADE ('c')
    const fkRes = await adminPool.query<{ conname: string; confdeltype: string }>(
      `SELECT conname, confdeltype::text AS confdeltype
       FROM pg_catalog.pg_constraint
       WHERE conname IN ('budget_categories_budget_fk', 'budget_alerts_budget_fk')
       ORDER BY conname ASC`,
    );
    expect(fkRes.rows).toEqual([
      { conname: "budget_alerts_budget_fk", confdeltype: "r" },
      { conname: "budget_categories_budget_fk", confdeltype: "r" },
    ]);

    const acc = await apiCreateAccount(owner, {
      name: "Regression Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "500000",
      openingBalanceOn: "2023-12-01",
    });

    const catA = await apiCreateCategory(owner, {
      name: "Cat Alpha",
      kind: "expense",
      visibility: "shared",
    });
    const catB = await apiCreateCategory(owner, {
      name: "Cat Beta",
      kind: "expense",
      visibility: "shared",
    });
    const catMid = await apiCreateCategory(owner, {
      name: "Mid Period",
      kind: "expense",
      visibility: "shared",
    });
    const catLong = await apiCreateCategory(owner, {
      name: "Long Rollover",
      kind: "expense",
      visibility: "shared",
    });

    // 2. Finding 1: GET /api/v1/budgets (both owner session AND read:budgets-only PAT) NEVER writes public.budget_alerts
    const groupBudRes = await apiCreateBudget(owner, {
      name: "Alpha + Beta",
      periodKind: "monthly",
      limitMinor: "10000",
      startsOn: "2026-03-01",
      categoryIds: [catA.id, catB.id],
    });
    expect(groupBudRes.statusCode).toBe(201);
    const groupBud = (groupBudRes.json() as { budget: { id: string; revision: string } }).budget;

    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-10",
      amountMinor: "-8500",
      categoryId: catA.id,
      payee: "Shop",
      title: "Over 80%",
    });

    // Mint a read:budgets-only PAT
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        name: "Read-only budgets PAT",
        scopes: ["read:budgets"],
      },
    });
    expect(patRes.statusCode).toBe(201);
    const readPat = (patRes.json() as { token: string }).token;

    // Owner GET -> computes thresholds [80] live, emits 0 DB alerts!
    const ownerGet = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(ownerGet.statusCode).toBe(200);
    const ownerGetBody = ownerGet.json() as {
      budgets: Array<{ id: string; spentMinor: string; thresholds: number[] }>;
      alerts: unknown[];
      newAlerts: unknown[];
    };
    expect(ownerGetBody.budgets.find((b) => b.id === groupBud.id)?.thresholds).toEqual([80]);
    expect(ownerGetBody.newAlerts).toHaveLength(0);
    expect(ownerGetBody.alerts).toHaveLength(0);

    // Read-only PAT GET -> 200 OK, 0 rows written!
    const patGet = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-15",
      headers: { authorization: `Bearer ${readPat}` },
    });
    expect(patGet.statusCode).toBe(200);
    expect((patGet.json() as typeof ownerGetBody).newAlerts).toHaveLength(0);

    const dbAlertsAfterGet = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.budget_alerts WHERE budget_id = $1::uuid",
      [groupBud.id],
    );
    expect(Number(dbAlertsAfterGet.rows[0]?.cnt)).toBe(0);

    // Read-only PAT cannot invoke POST /api/v1/budgets/evaluate -> 403
    const patEval = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        authorization: `Bearer ${readPat}`,
        "idempotency-key": `pat-eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-15" },
    });
    expect(patEval.statusCode).toBe(403);

    // Owner POST /api/v1/budgets/evaluate persists alert 80 once
    const ownerEval = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `reg-eval-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", date: "2026-03-15" },
    });
    expect(ownerEval.statusCode).toBe(200);
    expect((ownerEval.json() as typeof ownerGetBody).newAlerts).toHaveLength(1);

    // 3. Finding 4: Category reparenting / kind mutation cannot violate budget invariants
    const catsListRes = await app.inject({
      method: "GET",
      url: "/api/v1/categories",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    const catBFull = (
      catsListRes.json() as { categories: Array<{ id: string; revision: string }> }
    ).categories.find((c) => c.id === catB.id)!;

    // Reparenting catB under catA while both are in groupBud -> 422 BUDGET_CATEGORY_OVERLAP
    const reparentRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/categories/${catB.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `reparent-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: catBFull.revision, parentCategoryId: catA.id },
    });
    expect(reparentRes.statusCode).toBe(422);
    expect((reparentRes.json() as { code: string }).code).toBe(
      "BUDGET_CATEGORY_OVERLAP",
    );

    // Changing catB kind from expense to income while budgeted -> 422 INVALID_BUDGET_CATEGORY_KIND
    const changeKindRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/categories/${catB.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `kind-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: catBFull.revision, kind: "income" },
    });
    expect(changeKindRes.statusCode).toBe(422);
    expect((changeKindRes.json() as { code: string }).code).toBe(
      "INVALID_BUDGET_CATEGORY_KIND",
    );

    // Finding 6: Archive catB, then PATCH groupBud limit without resending categoryIds -> succeeds cleanly!
    const archiveCatB = await app.inject({
      method: "PATCH",
      url: `/api/v1/categories/${catB.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `arch-catb-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: catBFull.revision, archived: true },
    });
    expect(archiveCatB.statusCode).toBe(200);

    const patchWithArchivedCat = await app.inject({
      method: "PATCH",
      url: `/api/v1/budgets/${groupBud.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `patch-arch-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: groupBud.revision, limitMinor: "12000" },
    });
    expect(patchWithArchivedCat.statusCode).toBe(200);

    // 4. Finding 3: Mid-period startsOn / endsOn bounds clipping & inactive budget zeroing
    const midBudRes = await apiCreateBudget(owner, {
      name: "Mid-March Bounded",
      periodKind: "monthly",
      limitMinor: "10000",
      startsOn: "2026-03-15",
      endsOn: "2026-03-25",
      categoryIds: [catMid.id],
    });
    expect(midBudRes.statusCode).toBe(201);
    const midBud = (midBudRes.json() as { budget: { id: string } }).budget;

    // Expenses: before startsOn (Mar 5: 4000), inside [Mar 15, Mar 25) (Mar 18: 3000), after endsOn (Mar 28: 5000)
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-05",
      amountMinor: "-4000",
      categoryId: catMid.id,
      payee: "Before",
      title: "Too early",
    });
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-18",
      amountMinor: "-3000",
      categoryId: catMid.id,
      payee: "Inside",
      title: "In bounds",
    });
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2026-03-28",
      amountMinor: "-5000",
      categoryId: catMid.id,
      payee: "After",
      title: "Too late",
    });

    // Inside bounds (Mar 20): clips window to [2026-03-15, 2026-03-25), spent = 3000 ONLY!
    const midActiveRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-20",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(midActiveRes.statusCode).toBe(200);
    const midActive = (
      midActiveRes.json() as {
        budgets: Array<{
          id: string;
          activeInPeriod: boolean;
          periodFrom: string;
          periodTo: string;
          spentMinor: string;
          leftMinor: string;
          thresholds: number[];
        }>;
      }
    ).budgets.find((b) => b.id === midBud.id)!;
    expect(midActive.activeInPeriod).toBe(true);
    expect(midActive.periodFrom).toBe("2026-03-15");
    expect(midActive.periodTo).toBe("2026-03-25");
    expect(midActive.spentMinor).toBe("3000");
    expect(midActive.leftMinor).toBe("7000");
    expect(midActive.thresholds).toEqual([]);

    // Outside bounds (Mar 10 before startsOn, and Mar 25 at endsOn): activeInPeriod = false, spent = 0, thresholds = []
    for (const inactiveDate of ["2026-03-10", "2026-03-25"]) {
      const midInactiveRes = await app.inject({
        method: "GET",
        url: `/api/v1/budgets?view=all&date=${inactiveDate}`,
        headers: { cookie: toCookieHeader(owner.jar) },
      });
      expect(midInactiveRes.statusCode).toBe(200);
      const midInactive = (
        midInactiveRes.json() as {
          budgets: Array<{
            id: string;
            activeInPeriod: boolean;
            spentMinor: string;
            carryMinor: string;
            leftMinor: string;
            thresholds: number[];
          }>;
        }
      ).budgets.find((b) => b.id === midBud.id)!;
      expect(midInactive.activeInPeriod).toBe(false);
      expect(midInactive.spentMinor).toBe("0");
      expect(midInactive.carryMinor).toBe("0");
      expect(midInactive.leftMinor).toBe("10000");
      expect(midInactive.thresholds).toEqual([]);
    }

    // 5. Finding 7: Rollover across >24 prior periods (26 months: 2024-01 .. 2026-02 -> 2026-03) without truncation!
    // Limit 1000/mo starting 2024-01-01 (26 prior months -> max possible carry = 26 * 1000 = 26000).
    // Spend 400 in 2024-01 (26 months ago!) and 600 in 2025-06 -> total prior spent = 1000 -> expected carry in 2026-03 = 25000!
    const longBudRes = await apiCreateBudget(owner, {
      name: "26-Month Rollover",
      periodKind: "monthly",
      limitMinor: "1000",
      rollover: true,
      startsOn: "2024-01-01",
      categoryIds: [catLong.id],
    });
    expect(longBudRes.statusCode).toBe(201);
    const longBud = (longBudRes.json() as { budget: { id: string } }).budget;

    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2024-01-15",
      amountMinor: "-400",
      categoryId: catLong.id,
      payee: "Old Shop",
      title: "26 months ago",
    });
    await apiCreateTransaction(owner, {
      accountId: acc.id,
      bookedOn: "2025-06-10",
      amountMinor: "-600",
      categoryId: catLong.id,
      payee: "Mid Shop",
      title: "9 months ago",
    });

    const longRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=all&date=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(longRes.statusCode).toBe(200);
    const longEval = (
      longRes.json() as {
        budgets: Array<{
          id: string;
          carryMinor: string;
          effectiveLimitMinor: string;
        }>;
      }
    ).budgets.find((b) => b.id === longBud.id)!;
    // 26 prior months * 1000 - 400 (2024-01) - 600 (2025-06) = 25000 (if truncated at 24 months it would be 23400!)
    expect(longEval.carryMinor).toBe("25000");
    expect(longEval.effectiveLimitMinor).toBe("26000");
  }, 30_000);
});
