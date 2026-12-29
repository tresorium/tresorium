import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../../apps/api/src/audit.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  computeVariableExpenseBaseline,
  filterScenarioForHorizon,
  type Flow,
  type ForecastHorizon,
  forecast,
  projectScheduledFlowsToHorizon,
  projectSubscriptionsToHorizon,
  scheduledFlowHasOccurrenceInHorizon,
} from "../../packages/core/src/forecast.js";
import { type PriceProvider } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { upsertMarketQuote } from "../../packages/providers/src/fx.js";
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

describe("M2-09 · Forecast pure BigInt engine & what-if isolation (unit)", () => {
  it("matches the exact brief vector ([1350n, 1500n, 1850n]) and isolates what-if (-100n monthly -> 1550n) without mutating base", () => {
    const opening = 1000n;
    const flows: readonly Flow[] = Object.freeze([
      Object.freeze({ month: 1, minor: 500n, recurring: true }),
      Object.freeze({ month: 1, minor: -100n, recurring: true }),
      Object.freeze({ month: 1, minor: -50n, recurring: true }),
      Object.freeze({ month: 2, minor: -200n, recurring: false }),
    ]);
    const scenario: readonly Flow[] = Object.freeze([
      Object.freeze({ month: 1, minor: -100n, recurring: true }),
    ]);

    const base = forecast(opening, 3, flows, []);
    expect(base).toEqual([1350n, 1500n, 1850n]);

    const whatIf = forecast(opening, 3, flows, scenario);
    expect(whatIf).toEqual([1250n, 1300n, 1550n]);
    expect(whatIf[whatIf.length - 1]).toBe(1550n);

    // Base trajectory and inputs must remain completely untouched
    expect(base).toEqual([1350n, 1500n, 1850n]);
    expect(forecast(opening, 3, flows)).toEqual([1350n, 1500n, 1850n]);
  });

  it("supports all 4 forecast horizons (1, 3, 6, 12) with delayed recurring starts and out-of-horizon one-offs", () => {
    const flows: Flow[] = [
      { month: 1, minor: 1000n, recurring: true },
      { month: 3, minor: -200n, recurring: true },
      { month: 6, minor: -500n, recurring: false },
      { month: 12, minor: -1000n, recurring: false },
    ];
    const scenario: Flow[] = [
      { month: 2, minor: 300n, recurring: true },
    ];

    const horizons: ForecastHorizon[] = [1, 3, 6, 12];
    const results = new Map<ForecastHorizon, { base: bigint[]; whatIf: bigint[] }>();
    for (const h of horizons) {
      results.set(h, {
        base: forecast(0n, h, flows, []),
        whatIf: forecast(0n, h, flows, scenario),
      });
    }

    expect(results.get(1)!.base).toEqual([1000n]);
    expect(results.get(1)!.whatIf).toEqual([1000n]);

    expect(results.get(3)!.base).toEqual([1000n, 2000n, 2800n]);
    expect(results.get(3)!.whatIf).toEqual([1000n, 2300n, 3400n]);

    expect(results.get(6)!.base).toHaveLength(6);
    expect(results.get(6)!.base[5]).toBe(4700n); // 2800 + 800 + 800 + 800 - 500
    expect(results.get(6)!.whatIf[5]).toBe(6200n); // 4700 + 5 * 300

    expect(results.get(12)!.base).toHaveLength(12);
    expect(results.get(12)!.base[11]).toBe(8500n); // 4700 + 6 * 800 - 1000
    expect(results.get(12)!.whatIf[11]).toBe(11800n); // 8500 + 11 * 300
  });

  it("computes variable-expense baseline for 3 full months, partial 1-2 months, and insufficient 0 months while excluding transfers and recurring charges", () => {
    const scopeId = "11111111-1111-4111-8111-111111111111";

    // 3 full months before 2026-04-15 -> 2026-01, 2026-02, 2026-03
    const full = computeVariableExpenseBaseline(
      "2026-04-15",
      [
        {
          id: "t1",
          scopeId,
          bookedOn: "2026-01-12",
          baseAmountMinor: -6000n,
          currency: "PLN",
          payee: "Biedronka",
          isTransfer: false,
        },
        {
          id: "t2",
          scopeId,
          bookedOn: "2026-02-14",
          baseAmountMinor: -4000n,
          currency: "PLN",
          payee: "Lidl",
          isTransfer: false,
        },
        {
          id: "t3",
          scopeId,
          bookedOn: "2026-03-20",
          baseAmountMinor: -5000n,
          currency: "PLN",
          payee: "Apteka",
          isTransfer: false,
        },
        // Must be excluded: active subscription charge
        {
          id: "t-sub",
          scopeId,
          bookedOn: "2026-02-10",
          baseAmountMinor: -4900n,
          currency: "PLN",
          payee: "  NETFLIX  ",
          isTransfer: false,
        },
        // Must be excluded: transfer
        {
          id: "t-xfer",
          scopeId,
          bookedOn: "2026-02-11",
          baseAmountMinor: -90000n,
          currency: "PLN",
          payee: "Own Savings",
          isTransfer: true,
        },
        // Must be excluded: current in-progress month (2026-04)
        {
          id: "t-cur",
          scopeId,
          bookedOn: "2026-04-02",
          baseAmountMinor: -80000n,
          currency: "PLN",
          payee: "April Expense",
          isTransfer: false,
        },
      ],
      {
        activeSubscriptions: [
          { scopeId, payee: "Netflix", currency: "PLN" },
        ],
      },
    );
    expect(full.kind).toBe("full_3_months");
    expect(full.fullMonthsCount).toBe(3);
    expect(full.from).toBe("2026-01-01");
    expect(full.to).toBe("2026-04-01");
    expect(full.months).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(full.totalVariableExpenseMinor).toBe(15000n);
    expect(full.monthlyVariableExpenseMinor).toBe(5000n);
    expect(full.excludedRecurringCount).toBe(1);
    expect(full.excludedTransferCount).toBe(1);

    // Partial: only 2 completed months (Feb + Mar)
    const partial2 = computeVariableExpenseBaseline("2026-04-15", [
      {
        id: "p1",
        scopeId,
        bookedOn: "2026-02-05",
        baseAmountMinor: -4000n,
        currency: "PLN",
        payee: "Groceries",
        isTransfer: false,
      },
      {
        id: "p2",
        scopeId,
        bookedOn: "2026-03-05",
        baseAmountMinor: -6000n,
        currency: "PLN",
        payee: "Groceries",
        isTransfer: false,
      },
    ]);
    expect(partial2.kind).toBe("partial");
    expect(partial2.fullMonthsCount).toBe(2);
    expect(partial2.from).toBe("2026-02-01");
    expect(partial2.to).toBe("2026-04-01");
    expect(partial2.monthlyVariableExpenseMinor).toBe(5000n);

    // Partial: only 1 completed month (Mar)
    const partial1 = computeVariableExpenseBaseline("2026-04-15", [
      {
        id: "p3",
        scopeId,
        bookedOn: "2026-03-19",
        baseAmountMinor: -7500n,
        currency: "PLN",
        payee: "Groceries",
        isTransfer: false,
      },
    ]);
    expect(partial1.kind).toBe("partial");
    expect(partial1.fullMonthsCount).toBe(1);
    expect(partial1.from).toBe("2026-03-01");
    expect(partial1.to).toBe("2026-04-01");
    expect(partial1.monthlyVariableExpenseMinor).toBe(7500n);

    // Insufficient: 0 completed months (only current-month activity)
    const none = computeVariableExpenseBaseline("2026-04-15", [
      {
        id: "c1",
        scopeId,
        bookedOn: "2026-04-05",
        baseAmountMinor: -12000n,
        currency: "PLN",
        payee: "Coffee",
        isTransfer: false,
      },
    ]);
    expect(none.kind).toBe("insufficient");
    expect(none.fullMonthsCount).toBe(0);
    expect(none.from).toBeNull();
    expect(none.to).toBeNull();
    expect(none.months).toEqual([]);
    expect(none.monthlyVariableExpenseMinor).toBeNull();
  });

  it("projects anchored subscriptions and scheduled flows accurately across short months, cadences, and end dates", () => {
    const subFlows = projectSubscriptionsToHorizon("2026-01-31", 3, [
      {
        id: "s1",
        cadence: "monthly",
        anchorDay: 31,
        anchorMonth: null,
        nextDueOn: "2026-01-31",
        baseAmountMinor: 1000n,
      },
      {
        id: "s2",
        cadence: "yearly",
        anchorDay: 15,
        anchorMonth: 3,
        nextDueOn: "2026-03-15",
        baseAmountMinor: 12000n,
      },
    ]);
    // Window 1: [2026-01-31, 2026-02-28) -> s1 (2026-01-31)
    // Window 2: [2026-02-28, 2026-03-31) -> s1 (2026-02-28) + s2 (2026-03-15)
    // Window 3: [2026-03-31, 2026-04-30) -> s1 (2026-03-31)
    expect(forecast(0n, 3, subFlows)).toEqual([-1000n, -14000n, -15000n]);

    const schedFlows = projectScheduledFlowsToHorizon("2026-04-01", 3, [
      {
        id: "f1",
        kind: "income",
        cadence: "monthly",
        anchorDay: 10,
        startOn: "2026-01-10",
        endOn: "2026-05-31",
        baseAmountMinor: 50000n,
      },
      {
        id: "f2",
        kind: "expense",
        cadence: "once",
        anchorDay: null,
        startOn: "2026-05-20",
        endOn: null,
        baseAmountMinor: 20000n,
      },
    ]);
    // Month 1 (Apr): +50000
    // Month 2 (May): +50000 - 20000 = +30000 (cumulative 80000)
    // Month 3 (Jun): f1 ended on 2026-05-31 -> 0 (cumulative 80000)
    expect(forecast(0n, 3, schedFlows)).toEqual([50000n, 80000n, 80000n]);

    // scheduledFlowHasOccurrenceInHorizon accurately excludes elapsed & out-of-horizon flows
    expect(
      scheduledFlowHasOccurrenceInHorizon("2026-04-15", 3, {
        cadence: "once",
        anchorDay: null,
        startOn: "2026-03-01",
        endOn: null,
      }),
    ).toBe(false);
    expect(
      scheduledFlowHasOccurrenceInHorizon("2026-04-15", 3, {
        cadence: "once",
        anchorDay: null,
        startOn: "2026-10-01",
        endOn: null,
      }),
    ).toBe(false);
    expect(
      scheduledFlowHasOccurrenceInHorizon("2026-04-15", 3, {
        cadence: "monthly",
        anchorDay: 5,
        startOn: "2026-01-05",
        endOn: "2026-03-31",
      }),
    ).toBe(false);
    expect(
      scheduledFlowHasOccurrenceInHorizon("2026-04-15", 3, {
        cadence: "once",
        anchorDay: null,
        startOn: "2026-06-01",
        endOn: null,
      }),
    ).toBe(true);

    // filterScenarioForHorizon omits out-of-horizon items on shrink without mutating source
    const fullScenario = [
      { label: "Salary", month: 1, minor: "50000", recurring: true },
      { label: "Month 5 laptop", month: 5, minor: "-400000", recurring: false },
    ] as const;
    expect(filterScenarioForHorizon(fullScenario, 3)).toEqual([
      fullScenario[0],
    ]);
    expect(filterScenarioForHorizon(fullScenario, 6)).toEqual([
      fullScenario[0],
      fullScenario[1],
    ]);
    expect(fullScenario[1].month).toBe(5);
  });
});

describe("M2-09 · Forecast & Scheduled Flows HTTP + DB + RLS + Zero-Write Isolation", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const origin = "http://localhost:3209";

  const mockFxProvider: PriceProvider = {
    async spot(instrument, currency) {
      if ((instrument === "EUR" || instrument === "EUR/PLN") && currency === "PLN") {
        return {
          instrument: "EUR/PLN",
          currency: "PLN",
          value: { n: 4n, d: 1n },
          at: "2026-04-01T12:00:00.000Z",
          source: "nbp_table_a",
          basis: "fixing",
        };
      }
      throw new Error(`No mock FX spot quote for ${instrument}/${currency}`);
    },
    async history(instrument, currency, _from, to) {
      if ((instrument === "EUR" || instrument === "EUR/PLN") && currency === "PLN") {
        return [
          {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 4n, d: 1n },
            at: `${to}T12:00:00.000Z`,
            source: "nbp_table_a",
            basis: "fixing",
          },
        ];
      }
      return [];
    },
  };

  async function signUp(name: string): Promise<{
    userId: string;
    email: string;
    cookie: string;
    csrfToken: string;
  }> {
    const email = `m209-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `Forecast!-${crypto.randomBytes(6).toString("hex")}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await authPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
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
    return { userId, email, cookie: toCookieHeader(jar), csrfToken };
  }

  function mutatingHeaders(
    user: { cookie: string; csrfToken: string },
    workspaceId: string,
    idempotencyKey?: string,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    };
  }

  async function countTableRows(tableName: string): Promise<number> {
    const res = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.${tableName}`,
    );
    return Number(res.rows[0]?.cnt ?? "0");
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      rateLimit: false,
      scopePool: appPool,
      keyring,
      fxOptions: {
        nbpProvider: mockFxProvider,
        ecbProvider: mockFxProvider,
      },
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("combines opening balance (multi-currency FX), active subscriptions, scheduled flows, and 3-full-month variable average excluding transfers & active subscriptions, while leaving ZERO DB writes on what-if simulation", async () => {
    const owner = await signUp("Forecast Owner");
    const member = await signUp("Forecast Member");
    const viewer = await signUp("Forecast Viewer");

    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "M2-09 Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = hh.workspace.id;

    // Invite Member B & Viewer C
    const invB = await invite(hh.ctx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    const invC = await invite(hh.ctx, viewer.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewer.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    // Enable subscriptions_cards & household modules
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `mod-${crypto.randomUUID()}`),
      payload: { enabledModules: ["subscriptions_cards", "household"] },
    });
    expect(modRes.statusCode).toBe(200);

    // Seed EUR/PLN 4/1 fixing quote on 2026-04-01
    await upsertMarketQuote(adminPool, {
      instrument: "EUR/PLN",
      currency: "PLN",
      effectiveDay: "2026-04-01",
      value: { n: 4n, d: 1n },
      at: "2026-04-01T12:00:00.000Z",
      source: "nbp_table_a",
      basis: "fixing",
      tableNumber: null,
    });

    // Create shared accounts:
    // 1. Shared PLN Checking: opening 150000 on 2026-01-01
    // 2. Shared PLN Savings: opening 50000 on 2026-01-01 (for confirmed transfer)
    // 3. Shared EUR Account: opening 10000 EUR on 2026-01-01 (-> 40000 PLN at 4:1)
    const createAcc = async (
      actor: typeof owner,
      name: string,
      currency: string,
      openingBalanceMinor: string,
      visibility: "shared" | "private",
    ): Promise<string> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: mutatingHeaders(actor, wsId, `acc-${crypto.randomUUID()}`),
        payload: {
          name,
          kind: "checking",
          currency,
          openingBalanceMinor,
          openingBalanceOn: "2026-01-01",
          visibility,
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { account: { id: string } }).account.id;
    };

    const sharedCheckingId = await createAcc(
      owner,
      "Shared Checking",
      "PLN",
      "150000",
      "shared",
    );
    const sharedSavingsId = await createAcc(
      owner,
      "Shared Savings",
      "PLN",
      "50000",
      "shared",
    );
    const sharedEurId = await createAcc(
      owner,
      "Shared EUR",
      "EUR",
      "10000",
      "shared",
    );
    expect(sharedEurId).toBeTruthy();

    // Create shared payment method + active monthly subscription (-10000 PLN, Netflix)
    // + active yearly subscription (-12000 PLN, due 2026-05-15 -> Month 2)
    // + paused subscription (-99999 PLN, must be ignored)
    const pmRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: mutatingHeaders(owner, wsId, `pm-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedCheckingId,
        label: "Shared Visa",
        kind: "virtual",
        last4: "0042",
      },
    });
    expect(pmRes.statusCode).toBe(201);
    const sharedMethodId = (pmRes.json() as { paymentMethod: { id: string } })
      .paymentMethod.id;

    const createSub = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: mutatingHeaders(owner, wsId, `sub-${crypto.randomUUID()}`),
        payload,
      });
      expect(res.statusCode).toBe(201);
    };

    await createSub({
      paymentMethodId: sharedMethodId,
      payee: "Netflix",
      label: "Netflix 4K",
      amountMinor: "10000",
      currency: "PLN",
      cadence: "monthly",
      anchorDay: 10,
      nextDueOn: "2026-04-10",
      status: "active",
    });
    await createSub({
      paymentMethodId: sharedMethodId,
      payee: "Annual Cloud",
      label: "Annual Cloud Backup",
      amountMinor: "12000",
      currency: "PLN",
      cadence: "yearly",
      anchorDay: 15,
      anchorMonth: 5,
      nextDueOn: "2026-05-15",
      status: "active",
    });
    await createSub({
      paymentMethodId: sharedMethodId,
      payee: "Paused Gym",
      label: "Paused Gym",
      amountMinor: "99999",
      currency: "PLN",
      cadence: "monthly",
      anchorDay: 1,
      nextDueOn: "2026-04-01",
      status: "paused",
    });

    // Historical transactions in 2026-01, 2026-02, 2026-03:
    // - Variable expenses: -6000 (Jan), -4000 (Feb), -5000 (Mar) => sum 15000, avg 5000/mo
    // - Historical Netflix subscription charges: -10000 in Jan, Feb, Mar => sum -30000 (excluded from variable avg!)
    // - Confirmed internal transfer: -25000 out of checking, +25000 into savings in Feb => net balance 0, excluded from variable avg!
    // - Voided expense: -77777 in Mar => excluded from balance & variable avg!
    const postTx = async (
      accountId: string,
      bookedOn: string,
      amountMinor: string,
      payee: string,
    ): Promise<string> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(owner, wsId, `tx-${crypto.randomUUID()}`),
        payload: {
          accountId,
          bookedOn,
          amountMinor,
          payee,
          title: payee,
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { transaction: { id: string } }).transaction.id;
    };

    // Variable expenses
    await postTx(sharedCheckingId, "2026-01-12", "-6000", "Biedronka");
    await postTx(sharedCheckingId, "2026-02-14", "-4000", "Lidl");
    await postTx(sharedCheckingId, "2026-03-18", "-5000", "Carrefour");

    // Recurring Netflix charges (must NOT be double-counted in variable avg)
    await postTx(sharedCheckingId, "2026-01-10", "-10000", "Netflix");
    await postTx(sharedCheckingId, "2026-02-10", "-10000", "NETFLIX");
    await postTx(sharedCheckingId, "2026-03-10", "-10000", "Netflix");

    // Confirmed internal transfer (must NOT pollute variable avg)
    const xferLeftId = await postTx(
      sharedCheckingId,
      "2026-02-20",
      "-25000",
      "Transfer to savings",
    );
    const xferRightId = await postTx(
      sharedSavingsId,
      "2026-02-20",
      "25000",
      "Transfer from checking",
    );
    const pairRes = await app.inject({
      method: "POST",
      url: "/api/v1/transfers/pair",
      headers: mutatingHeaders(owner, wsId, `pair-${crypto.randomUUID()}`),
      payload: {
        leftTransactionId: xferLeftId,
        rightTransactionId: xferRightId,
      },
    });
    expect([200, 201]).toContain(pairRes.statusCode);
    const pairBody = pairRes.json() as {
      transfer: { id: string; status: string; revision: string };
    };
    if (pairBody.transfer.status !== "confirmed") {
      const confirmRes = await app.inject({
        method: "POST",
        url: `/api/v1/transfers/${pairBody.transfer.id}/confirm`,
        headers: mutatingHeaders(owner, wsId, `conf-${crypto.randomUUID()}`),
        payload: { revision: pairBody.transfer.revision },
      });
      expect(confirmRes.statusCode).toBe(200);
    }

    // Soft-voided expense (must be ignored by both balance and variable avg)
    const voidTxId = await postTx(
      sharedCheckingId,
      "2026-03-25",
      "-77777",
      "Accidental Charge",
    );
    const voidRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${voidTxId}/void`,
      headers: mutatingHeaders(owner, wsId, `void-${crypto.randomUUID()}`),
      payload: { revision: "1" },
    });
    expect(voidRes.statusCode).toBe(200);

    // Create scheduled flows:
    // 1. Recurring salary: +50000 PLN/month starting 2026-04-05
    // 2. Planned one-time expense: -20000 PLN on 2026-05-20 (Month 2)
    // 3. Paused scheduled expense: -88888 PLN (must be ignored)
    const sf1Res = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf1-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedCheckingId,
        label: "Monthly Salary",
        kind: "income",
        amountMinor: "50000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 5,
        startOn: "2026-04-05",
      },
    });
    expect(sf1Res.statusCode).toBe(201);
    const salaryFlowId = (sf1Res.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    const sf2Res = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf2-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        label: "Car Insurance",
        kind: "expense",
        amountMinor: "20000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-05-20",
      },
    });
    expect(sf2Res.statusCode).toBe(201);

    const sf3Res = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf3-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        label: "Paused Expense",
        kind: "expense",
        amountMinor: "88888",
        currency: "PLN",
        cadence: "monthly",
        startOn: "2026-04-01",
        status: "paused",
      },
    });
    expect(sf3Res.statusCode).toBe(201);

    // Expected opening balance on 2026-04-01 (view=ours):
    // - Shared Checking: 150000 - 15000 (var) - 30000 (Netflix) - 25000 (transfer out) = 80000 PLN
    // - Shared Savings: 50000 + 25000 (transfer in) = 75000 PLN
    // - Shared EUR: 10000 EUR * 4 = 40000 PLN
    // Total opening = 195000 PLN
    //
    // Expected monthly base flows (asOf = 2026-04-01, months = 3):
    // Month 1 (2026-04): +50000 (salary) - 10000 (Netflix) - 5000 (var avg) = +35000 -> 230000
    // Month 2 (2026-05): +50000 (salary) - 10000 (Netflix) - 12000 (Annual Cloud) - 20000 (Car Insurance) - 5000 (var avg) = +3000 -> 233000
    // Month 3 (2026-06): +50000 (salary) - 10000 (Netflix) - 5000 (var avg) = +35000 -> 268000
    //
    // What-if scenario (-10000 recurring from month 1):
    // Month 1: 220000, Month 2: 213000, Month 3: 238000 (deltaFinal = -30000)

    const countsBefore = {
      transactions: await countTableRows("transactions"),
      accounts: await countTableRows("accounts"),
      scheduled_flows: await countTableRows("scheduled_flows"),
      subscriptions: await countTableRows("subscriptions"),
      idempotency_keys: await countTableRows("idempotency_keys"),
    };

    const simRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/simulate",
      headers: mutatingHeaders(owner, wsId),
      payload: {
        months: 3,
        view: "ours",
        asOf: "2026-04-01",
        scenario: [
          {
            label: "New fixed commitment",
            month: 1,
            minor: "-10000",
            recurring: true,
          },
        ],
      },
    });
    expect(simRes.statusCode, simRes.body).toBe(200);
    const simBody = simRes.json() as {
      persisted: boolean;
      baseCurrency: string;
      valuationDate: string;
      openingBalanceMinor: string;
      base: string[];
      whatIf: string[];
      deltaFinalMinor: string;
      historyBasis: {
        kind: string;
        fullMonthsCount: number;
        from: string | null;
        to: string | null;
        monthlyVariableExpenseMinor: string | null;
        excludedTransferCount: number;
        excludedRecurringCount: number;
      };
    };

    expect(simBody.persisted).toBe(false);
    expect(simBody.baseCurrency).toBe("PLN");
    expect(simBody.valuationDate).toBe("2026-04-01");
    expect(simBody.openingBalanceMinor).toBe("195000");
    expect(simBody.historyBasis.kind).toBe("full_3_months");
    expect(simBody.historyBasis.fullMonthsCount).toBe(3);
    expect(simBody.historyBasis.from).toBe("2026-01-01");
    expect(simBody.historyBasis.to).toBe("2026-04-01");
    expect(simBody.historyBasis.monthlyVariableExpenseMinor).toBe("5000");
    expect(simBody.historyBasis.excludedTransferCount).toBeGreaterThanOrEqual(1);
    expect(simBody.historyBasis.excludedRecurringCount).toBe(3);
    expect(simBody.base).toEqual(["230000", "233000", "268000"]);
    expect(simBody.whatIf).toEqual(["220000", "213000", "238000"]);
    expect(simBody.deltaFinalMinor).toBe("-30000");

    // ZERO DB writes after what-if simulation!
    const countsAfter = {
      transactions: await countTableRows("transactions"),
      accounts: await countTableRows("accounts"),
      scheduled_flows: await countTableRows("scheduled_flows"),
      subscriptions: await countTableRows("subscriptions"),
      idempotency_keys: await countTableRows("idempotency_keys"),
    };
    expect(countsAfter).toEqual(countsBefore);

    // All 4 horizons via GET /api/v1/forecast
    for (const h of [1, 3, 6, 12] as const) {
      const getRes = await app.inject({
        method: "GET",
        url: `/api/v1/forecast?months=${h}&view=ours&asOf=2026-04-01`,
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      });
      expect(getRes.statusCode).toBe(200);
      const body = getRes.json() as {
        months: number;
        base: string[];
        whatIf: string[];
        points: unknown[];
      };
      expect(body.months).toBe(h);
      expect(body.base).toHaveLength(h);
      expect(body.whatIf).toEqual(body.base);
      expect(body.points).toHaveLength(h);
    }

    // Multi-member view isolation:
    // Member B creates private account (900000), private scheduled income (+800000),
    // and private card + subscription (-111000).
    // Owner A creates private account (25000) and private scheduled income (+10000).
    const memberPrivAccId = await createAcc(
      member,
      "Member B Secret",
      "PLN",
      "900000",
      "private",
    );
    const memberPmRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: mutatingHeaders(member, wsId, `mpm-${crypto.randomUUID()}`),
      payload: {
        accountId: memberPrivAccId,
        label: "Member B Card",
        kind: "virtual",
        last4: "0077",
      },
    });
    expect(memberPmRes.statusCode).toBe(201);
    const memberPmId = (memberPmRes.json() as { paymentMethod: { id: string } })
      .paymentMethod.id;
    const memberSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: mutatingHeaders(member, wsId, `msub-${crypto.randomUUID()}`),
      payload: {
        paymentMethodId: memberPmId,
        payee: "Member Secret Sub",
        amountMinor: "111000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 10,
        nextDueOn: "2026-04-10",
      },
    });
    expect(memberSubRes.statusCode).toBe(201);
    const memberSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(member, wsId, `msf-${crypto.randomUUID()}`),
      payload: {
        accountId: memberPrivAccId,
        label: "Member Bonus",
        kind: "income",
        amountMinor: "800000",
        currency: "PLN",
        cadence: "monthly",
        startOn: "2026-04-05",
      },
    });
    expect(memberSfRes.statusCode).toBe(201);

    const ownerPrivAccId = await createAcc(
      owner,
      "Owner A Private",
      "PLN",
      "25000",
      "private",
    );
    const ownerPrivSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `osf-${crypto.randomUUID()}`),
      payload: {
        accountId: ownerPrivAccId,
        label: "Owner Side Gig",
        kind: "income",
        amountMinor: "10000",
        currency: "PLN",
        cadence: "monthly",
        startOn: "2026-04-05",
      },
    });
    expect(ownerPrivSfRes.statusCode).toBe(201);

    // Owner A view=mine -> ONLY Owner A's private account (25000) + private flow (+10000/mo), ZERO Member B leakage!
    const mineRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=mine&asOf=2026-04-01",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(mineRes.statusCode).toBe(200);
    const mineBody = mineRes.json() as {
      openingBalanceMinor: string;
      base: string[];
      historyBasis: { kind: string; fullMonthsCount: number };
    };
    expect(mineBody.openingBalanceMinor).toBe("25000");
    expect(mineBody.historyBasis.kind).toBe("insufficient");
    expect(mineBody.historyBasis.fullMonthsCount).toBe(0);
    expect(mineBody.base).toEqual(["35000", "45000", "55000"]);

    // Owner A view=all -> Shared (195000 + [35000, 3000, 35000]) + Owner Private (25000 + [10000, 10000, 10000]), NEVER Member B!
    const allRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=all&asOf=2026-04-01",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(allRes.statusCode).toBe(200);
    const allBody = allRes.json() as {
      openingBalanceMinor: string;
      base: string[];
    };
    expect(allBody.openingBalanceMinor).toBe("220000");
    expect(allBody.base).toEqual(["265000", "278000", "323000"]);

    // Viewer C CAN read forecast and run read-only simulation, CANNOT write scheduled_flows (403)
    const viewerSimRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/simulate",
      headers: mutatingHeaders(viewer, wsId),
      payload: {
        months: 3,
        view: "ours",
        asOf: "2026-04-01",
        scenario: [{ month: 1, minor: "-5000", recurring: true }],
      },
    });
    expect(viewerSimRes.statusCode).toBe(200);

    const viewerCreateSf = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(viewer, wsId, `vsf-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        label: "Viewer Attempt",
        kind: "expense",
        amountMinor: "1000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-15",
      },
    });
    expect(viewerCreateSf.statusCode).toBe(403);

    // Card secret in scheduled flow label or notes -> 422 CARD_SECRET_FORBIDDEN
    const panSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `pansf-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        label: "Pay card 4111-1111-1111-1111",
        kind: "expense",
        amountMinor: "1000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-15",
      },
    });
    expect(panSfRes.statusCode).toBe(422);
    expect((panSfRes.json() as { code: string }).code).toBe(
      "CARD_SECRET_FORBIDDEN",
    );

    // Update & delete scheduled flow lifecycle + anchorDay tracking + audit chain
    // 1. Editing startOn without explicit anchorDay updates anchorDay from new startOn (5 -> 20)
    const patchStartOn = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${salaryFlowId}`,
      headers: mutatingHeaders(owner, wsId, `patch-start-${crypto.randomUUID()}`),
      payload: {
        revision: "1",
        startOn: "2026-04-20",
      },
    });
    expect(patchStartOn.statusCode).toBe(200);
    expect(
      (
        patchStartOn.json() as {
          scheduledFlow: { startOn: string; anchorDay: number | null; revision: string };
        }
      ).scheduledFlow,
    ).toMatchObject({ startOn: "2026-04-20", anchorDay: 20, revision: "2" });

    // 2. Explicit anchorDay override still works when editing startOn (20 -> 31)
    const patchExplicitAnchor = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${salaryFlowId}`,
      headers: mutatingHeaders(owner, wsId, `patch-anc-${crypto.randomUUID()}`),
      payload: {
        revision: "2",
        startOn: "2026-04-22",
        anchorDay: 31,
      },
    });
    expect(patchExplicitAnchor.statusCode).toBe(200);
    expect(
      (
        patchExplicitAnchor.json() as {
          scheduledFlow: { startOn: string; anchorDay: number | null; revision: string };
        }
      ).scheduledFlow,
    ).toMatchObject({ startOn: "2026-04-22", anchorDay: 31, revision: "3" });

    // 3. Editing amountMinor without changing startOn preserves explicit anchorDay (31)
    const patchSf = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${salaryFlowId}`,
      headers: mutatingHeaders(owner, wsId, `patch-${crypto.randomUUID()}`),
      payload: {
        revision: "3",
        amountMinor: "55000",
      },
    });
    expect(patchSf.statusCode).toBe(200);
    expect(
      (
        patchSf.json() as {
          scheduledFlow: {
            amountMinor: string;
            anchorDay: number | null;
            revision: string;
          };
        }
      ).scheduledFlow,
    ).toMatchObject({ amountMinor: "55000", anchorDay: 31, revision: "4" });

    // Disable subscriptions_cards module -> writes blocked with 403 MODULE_DISABLED, data preserved!
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `dis-${crypto.randomUUID()}`),
      payload: { enabledModules: ["household"] },
    });
    expect(disableRes.statusCode).toBe(200);

    const blockedWrite = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `blk-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        label: "Blocked Flow",
        kind: "income",
        amountMinor: "1000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-20",
      },
    });
    expect(blockedWrite.statusCode).toBe(403);
    expect((blockedWrite.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Existing scheduled flows remain readable when module is disabled (no data erasure)
    const listWhenDisabled = await app.inject({
      method: "GET",
      url: "/api/v1/scheduled-flows?view=ours",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(listWhenDisabled.statusCode).toBe(200);
    const disabledBody = listWhenDisabled.json() as {
      moduleEnabled: boolean;
      scheduledFlows: Array<{ id: string }>;
    };
    expect(disabledBody.moduleEnabled).toBe(false);
    expect(disabledBody.scheduledFlows.length).toBeGreaterThanOrEqual(3);

    // Re-enable and delete one scheduled flow
    await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `reen-${crypto.randomUUID()}`),
      payload: { enabledModules: ["subscriptions_cards", "household"] },
    });
    const delSf = await app.inject({
      method: "DELETE",
      url: `/api/v1/scheduled-flows/${salaryFlowId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `del-${crypto.randomUUID()}`,
      },
    });
    expect(delSf.statusCode).toBe(204);

    // Cross-scope accountId mismatch on scheduled flow create -> 422 SCOPE_MISMATCH
    const crossScopeSf = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `xsf-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        accountId: ownerPrivAccId,
        label: "Cross Scope Attempt",
        kind: "income",
        amountMinor: "5000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-20",
      },
    });
    expect(crossScopeSf.statusCode).toBe(422);
    expect((crossScopeSf.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // Verify audit chain & scheduled_flow events
    const sfAuditRes = await adminPool.query<{ action: string }>(
      `SELECT action FROM public.audit_events
       WHERE action LIKE 'scheduled_flow.%'
       ORDER BY seq ASC`,
    );
    const sfActions = sfAuditRes.rows.map((r) => r.action);
    expect(sfActions).toContain("scheduled_flow.create");
    expect(sfActions).toContain("scheduled_flow.update");
    expect(sfActions).toContain("scheduled_flow.delete");

    const auditCheck = await verifyAuditChain({ db: auditPool });
    expect(auditCheck.ok).toBe(true);
  }, 60_000);

  it("reports historyBasis accurately across 0 (insufficient), 1 (partial), 2 (partial), and 3 (full_3_months) completed months", async () => {
    const user = await signUp("History Basis User");
    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: user.cookie },
    });
    expect(prefsRes.statusCode).toBe(200);
    const wsId = (prefsRes.json() as { workspaceId: string }).workspaceId;

    // Enable subscriptions_cards (forecasting requires subscriptions_cards per M3v2-11)
    const modEnableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(user, wsId, `hmod-${crypto.randomUUID()}`),
      payload: { enabledModules: ["subscriptions_cards"] },
    });
    expect(modEnableRes.statusCode).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(user, wsId, `hacc-${crypto.randomUUID()}`),
      payload: {
        name: "Main PLN",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    const getBasis = async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=all&asOf=2026-04-15",
        headers: { cookie: user.cookie, "x-workspace-id": wsId },
      });
      expect(res.statusCode).toBe(200);
      return (
        res.json() as {
          historyBasis: {
            kind: string;
            fullMonthsCount: number;
            from: string | null;
            to: string | null;
            monthlyVariableExpenseMinor: string | null;
          };
        }
      ).historyBasis;
    };

    const addExpense = async (bookedOn: string, amountMinor: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(user, wsId, `htx-${crypto.randomUUID()}`),
        payload: {
          accountId: accId,
          bookedOn,
          amountMinor,
          payee: "Shop",
          title: "Groceries",
        },
      });
      expect(res.statusCode).toBe(201);
    };

    // 0 full months (only current-month tx on 2026-04-05)
    await addExpense("2026-04-05", "-10000");
    expect(await getBasis()).toMatchObject({
      kind: "insufficient",
      fullMonthsCount: 0,
      from: null,
      to: null,
      monthlyVariableExpenseMinor: null,
    });

    // 1 full month (2026-03)
    await addExpense("2026-03-10", "-30000");
    expect(await getBasis()).toMatchObject({
      kind: "partial",
      fullMonthsCount: 1,
      from: "2026-03-01",
      to: "2026-04-01",
      monthlyVariableExpenseMinor: "30000",
    });

    // 2 full months (2026-02 + 2026-03)
    await addExpense("2026-02-10", "-50000");
    expect(await getBasis()).toMatchObject({
      kind: "partial",
      fullMonthsCount: 2,
      from: "2026-02-01",
      to: "2026-04-01",
      monthlyVariableExpenseMinor: "40000",
    });

    // 3 full months (2026-01 + 2026-02 + 2026-03)
    await addExpense("2026-01-10", "-40000");
    expect(await getBasis()).toMatchObject({
      kind: "full_3_months",
      fullMonthsCount: 3,
      from: "2026-01-01",
      to: "2026-04-01",
      monthlyVariableExpenseMinor: "40000",
    });

    // Out-of-horizon active recurring expense flows (e.g. yearly bill paid in Feb,
    // quarterly bill paid in Mar) MUST still be excluded from the trailing 3-month
    // variable expense baseline on shorter horizons (1M/3M/6M) so historyBasis is
    // strictly horizon-invariant for the same valuationDate.
    for (const [bookedOn, amountMinor, payee, title] of [
      ["2026-02-15", "-90000", "Annual Home Insurance", "Polisa roczna"],
      ["2026-03-15", "-30000", "Quarterly Condo Fee", "Czynsz kwartalny"],
    ] as const) {
      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(user, wsId, `hrec-${crypto.randomUUID()}`),
        payload: { accountId: accId, bookedOn, amountMinor, payee, title },
      });
      expect(txRes.statusCode).toBe(201);
    }

    for (const recPayload of [
      {
        label: "Annual Home Insurance",
        kind: "expense",
        amountMinor: "90000",
        currency: "PLN",
        cadence: "yearly",
        startOn: "2026-02-15",
      },
      {
        label: "Quarterly Condo Fee",
        kind: "expense",
        amountMinor: "30000",
        currency: "PLN",
        cadence: "quarterly",
        startOn: "2026-03-15",
      },
    ]) {
      const sfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: mutatingHeaders(user, wsId, `hrecsf-${crypto.randomUUID()}`),
        payload: recPayload,
      });
      expect(sfRes.statusCode).toBe(201);
    }

    const horizonSnapshots = new Map<
      number,
      {
        historyBasis: {
          kind: string;
          monthlyVariableExpenseMinor: string | null;
          excludedRecurringCount: number;
        };
        points: Array<{ month: number; scheduledExpenseMinor: string }>;
      }
    >();
    for (const m of [1, 3, 6, 12] as const) {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/forecast?months=${m}&view=all&asOf=2026-04-15`,
        headers: { cookie: user.cookie, "x-workspace-id": wsId },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        historyBasis: {
          kind: string;
          monthlyVariableExpenseMinor: string | null;
          excludedRecurringCount: number;
        };
        points: Array<{ month: number; scheduledExpenseMinor: string }>;
      };
      horizonSnapshots.set(m, body);
      expect(body.historyBasis).toMatchObject({
        kind: "full_3_months",
        monthlyVariableExpenseMinor: "40000",
        excludedRecurringCount: 2,
      });
    }
    // Verify projection timing: neither hits 1M, quarterly hits M3, annual hits M11 (2027-02-15)
    expect(horizonSnapshots.get(1)!.points[0]!.scheduledExpenseMinor).toBe("0");
    expect(horizonSnapshots.get(3)!.points[2]!.scheduledExpenseMinor).toBe(
      "-30000",
    );
    expect(horizonSnapshots.get(12)!.points[10]!.scheduledExpenseMinor).toBe(
      "-90000",
    );

    // Zero-balance unquoted foreign account (USD = 0) + elapsed/out-of-horizon unquoted
    // active scheduled flows (CAD past once, GBP future out-of-horizon once, SEK elapsed recurring)
    // MUST NOT trigger 422 MISSING_FIX!
    const zeroUsdAcc = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(user, wsId, `zusd-${crypto.randomUUID()}`),
      payload: {
        name: "Empty USD Wallet",
        kind: "checking",
        currency: "USD",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(zeroUsdAcc.statusCode).toBe(201);

    for (const sfPayload of [
      {
        label: "Elapsed CAD Once",
        kind: "expense",
        amountMinor: "5000",
        currency: "CAD",
        cadence: "once",
        startOn: "2026-03-01",
      },
      {
        label: "Future Out-Of-Horizon GBP Once",
        kind: "expense",
        amountMinor: "5000",
        currency: "GBP",
        cadence: "once",
        startOn: "2026-10-01",
      },
      {
        label: "Elapsed SEK Monthly",
        kind: "expense",
        amountMinor: "5000",
        currency: "SEK",
        cadence: "monthly",
        startOn: "2026-01-05",
        endOn: "2026-03-31",
      },
    ]) {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: mutatingHeaders(user, wsId, `ignorefx-${crypto.randomUUID()}`),
        payload: sfPayload,
      });
      expect(r.statusCode).toBe(201);
    }

    // Both GET /forecast and POST /forecast/simulate succeed on 3M horizon!
    expect(await getBasis()).toMatchObject({
      kind: "full_3_months",
      fullMonthsCount: 3,
    });
    const simWithIgnoredRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/simulate",
      headers: mutatingHeaders(user, wsId),
      payload: {
        months: 3,
        view: "all",
        asOf: "2026-04-15",
        scenario: [{ month: 1, minor: "-1000", recurring: true }],
      },
    });
    expect(simWithIgnoredRes.statusCode).toBe(200);

    // POST /api/v1/forecast/simulate with unquoted CHF scenario fails closed with 422 MISSING_FIX
    // AND MUST NOT write to public.market_gaps (strict zero-DB-write invariant)!
    const gapsBeforeSim = await countTableRows("market_gaps");
    const missingSimFxRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/simulate",
      headers: mutatingHeaders(user, wsId),
      payload: {
        months: 3,
        view: "all",
        asOf: "2026-04-15",
        scenario: [
          {
            label: "Unquoted CHF cost",
            month: 1,
            minor: "-10000",
            recurring: false,
            currency: "CHF",
          },
        ],
      },
    });
    expect(missingSimFxRes.statusCode).toBe(422);
    expect((missingSimFxRes.json() as { code: string }).code).toBe(
      "MISSING_FIX",
    );
    expect(await countTableRows("market_gaps")).toBe(gapsBeforeSim);

    // Persisted non-zero CHF account queried via GET /api/v1/forecast fails closed with 422 MISSING_FIX
    // AND DOES record the gap in public.market_gaps for durable backfill!
    const chfAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(user, wsId, `chfacc-${crypto.randomUUID()}`),
      payload: {
        name: "Funded CHF Account",
        kind: "checking",
        currency: "CHF",
        openingBalanceMinor: "10000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(chfAccRes.statusCode).toBe(201);

    const missingGetFxRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=all&asOf=2026-04-15",
      headers: { cookie: user.cookie, "x-workspace-id": wsId },
    });
    expect(missingGetFxRes.statusCode).toBe(422);
    expect((missingGetFxRes.json() as { code: string }).code).toBe(
      "MISSING_FIX",
    );

    const gapRes = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.market_gaps
       WHERE from_currency = 'CHF'
         AND to_currency = 'PLN'
         AND requested_day = '2026-04-15'::date`,
    );
    expect(Number(gapRes.rows[0]?.cnt ?? "0")).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
