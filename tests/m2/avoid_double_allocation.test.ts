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
  __setPlBundleLoaderForTest,
  changeUiLocale,
  ensureLocaleLoaded,
  i18n as webI18n,
} from "../../apps/web/src/i18n.js";
import {
  computeGoalProgressBps,
  computeGoalTrailingPace,
  goal,
  monthsUntilTarget,
  resolveGoalStatus,
} from "../../packages/core/src/goals.js";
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

describe("M2-10 · Goals pure BigInt engine (unit)", () => {
  it("matches exact brief vector: goal(1000n, 0n, 3, 0n) -> { monthly: 334n, etaMonths: null }", () => {
    expect(goal(1000n, 0n, 3, 0n)).toEqual({ monthly: 334n, etaMonths: null });
  });

  it("handles exact division, ceiling rounding, completed goals, overdue/no-deadline, negative pace, and BigInt > MAX_SAFE_INTEGER", () => {
    // Exact division
    expect(goal(900n, 0n, 3, 300n)).toEqual({ monthly: 300n, etaMonths: 3 });

    // Ceiling ETA
    expect(goal(1000n, 0n, 4, 300n)).toEqual({ monthly: 250n, etaMonths: 4 });
    expect(goal(1000n, 1n, 3, 400n)).toEqual({ monthly: 333n, etaMonths: 3 });

    // Completed goal (exact & overfunded) always yields monthly: 0n, etaMonths: 0
    expect(goal(1000n, 1000n, 3, 0n)).toEqual({ monthly: 0n, etaMonths: 0 });
    expect(goal(1000n, 1500n, 0, -500n)).toEqual({ monthly: 0n, etaMonths: 0 });

    // Overdue / no deadline (months <= 0) with shortfall -> monthly: null
    expect(goal(1000n, 400n, 0, 200n)).toEqual({ monthly: null, etaMonths: 3 });
    expect(goal(1000n, 400n, -2, 0n)).toEqual({
      monthly: null,
      etaMonths: null,
    });

    // Negative pace -> etaMonths: null
    expect(goal(1000n, 200n, 4, -100n)).toEqual({
      monthly: 200n,
      etaMonths: null,
    });

    // Negative saved clamped safely to 0n (requires full target)
    expect(goal(1000n, -250n, 3, 500n)).toEqual({
      monthly: 334n,
      etaMonths: 2,
    });

    // Large BigInt precision beyond Number.MAX_SAFE_INTEGER (9007199254740991)
    const hugeTarget = 900719925474099301n;
    const hugeResult = goal(hugeTarget, 0n, 3, 300239975158033100n);
    expect(hugeResult.monthly).toBe(300239975158033101n);
    expect(hugeResult.etaMonths).toBe(4);

    // Invalid inputs rejected
    expect(() => goal(0n, 0n, 3, 0n)).toThrow();
    expect(() => goal(-100n, 0n, 3, 0n)).toThrow();
    expect(() => goal(1000n, 0n, 1.5, 0n)).toThrow();
    expect(() => goal(1000n, 0n, Number.NaN, 0n)).toThrow();
  });

  it("computes monthsUntilTarget, 3-month trailing pace, progressBps, and goal statuses accurately", () => {
    expect(monthsUntilTarget("2026-04-15", "2026-04-14")).toBe(0);
    // Same-day deadline (targetOn === asOf): due today, NOT yet overdue -> 1 month remaining
    expect(monthsUntilTarget("2026-04-15", "2026-04-15")).toBe(1);
    expect(monthsUntilTarget("2026-04-15", "2026-04-20")).toBe(1);
    expect(monthsUntilTarget("2026-04-15", "2026-05-15")).toBe(1);
    expect(monthsUntilTarget("2026-04-15", "2026-07-15")).toBe(3);
    expect(monthsUntilTarget("2026-04-15", "2026-07-10")).toBe(2);
    expect(monthsUntilTarget("2026-01-31", "2026-02-28")).toBe(1);

    // Same-day boundary consistency between monthsUntilTarget, goal(), and resolveGoalStatus
    const sameDayMonths = monthsUntilTarget("2026-04-15", "2026-04-15");
    expect(sameDayMonths).toBe(1);
    const sameDayBehind = goal(1000n, 400n, sameDayMonths, 200n);
    expect(sameDayBehind).toEqual({ monthly: 600n, etaMonths: 3 });
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 400n,
        asOf: "2026-04-15",
        targetOn: "2026-04-15",
        paceMonthlyMinor: 200n,
        requiredMonthlyMinor: sameDayBehind.monthly,
      }),
    ).toBe("behind");
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 400n,
        asOf: "2026-04-15",
        targetOn: "2026-04-15",
        paceMonthlyMinor: 600n,
        requiredMonthlyMinor: sameDayBehind.monthly,
      }),
    ).toBe("on_track");
    const sameDayCompleted = goal(1000n, 1000n, sameDayMonths, 0n);
    expect(sameDayCompleted).toEqual({ monthly: 0n, etaMonths: 0 });
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 1000n,
        asOf: "2026-04-15",
        targetOn: "2026-04-15",
        paceMonthlyMinor: 0n,
        requiredMonthlyMinor: sameDayCompleted.monthly,
      }),
    ).toBe("completed");

    expect(computeGoalTrailingPace([300n, 300n, 300n])).toBe(300n);
    expect(computeGoalTrailingPace([0n, 0n, 100n])).toBe(33n);
    expect(computeGoalTrailingPace([0n, 0n, 200n])).toBe(67n);
    expect(computeGoalTrailingPace([100n, -400n, 0n])).toBe(-100n);
    expect(computeGoalTrailingPace([])).toBe(0n);

    expect(computeGoalProgressBps(0n, 1000n)).toBe(0);
    expect(computeGoalProgressBps(500n, 1000n)).toBe(5000);
    expect(computeGoalProgressBps(1000n, 1000n)).toBe(10000);
    expect(computeGoalProgressBps(1250n, 1000n)).toBe(12500);

    // Completed
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 1000n,
        asOf: "2026-04-15",
        targetOn: "2026-04-01",
        paceMonthlyMinor: 0n,
        requiredMonthlyMinor: 0n,
      }),
    ).toBe("completed");

    // Overdue (past due without coverage)
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 400n,
        asOf: "2026-04-15",
        targetOn: "2026-04-14",
        paceMonthlyMinor: 200n,
        requiredMonthlyMinor: null,
      }),
    ).toBe("overdue");

    // On track vs behind
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 0n,
        asOf: "2026-04-15",
        targetOn: "2026-07-15",
        paceMonthlyMinor: 334n,
        requiredMonthlyMinor: 334n,
      }),
    ).toBe("on_track");

    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 0n,
        asOf: "2026-04-15",
        targetOn: "2026-07-15",
        paceMonthlyMinor: 200n,
        requiredMonthlyMinor: 334n,
      }),
    ).toBe("behind");

    // No deadline
    expect(
      resolveGoalStatus({
        targetMinor: 1000n,
        savedMinor: 400n,
        asOf: "2026-04-15",
        targetOn: null,
        paceMonthlyMinor: 200n,
        requiredMonthlyMinor: null,
      }),
    ).toBe("no_deadline");
  });
});

describe("M2-10 · Lazy i18n locale loader & race protection (unit)", () => {
  it("retries after chunk load failure and prevents rapid en -> pl (slow) -> en race", async () => {
    const resetPl = () => {
      if (webI18n.hasResourceBundle("pl", "translation")) {
        webI18n.removeResourceBundle("pl", "translation");
      }
    };

    try {
      // 1. Retry on transient chunk load failure
      resetPl();
      await webI18n.changeLanguage("en");
      let attempts = 0;
      __setPlBundleLoaderForTest(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("Simulated chunk network failure");
        }
        return { default: { nav: { goals: "Cele i koperty" } } };
      });

      await expect(ensureLocaleLoaded("pl")).rejects.toThrow(
        "Simulated chunk network failure",
      );
      expect(webI18n.hasResourceBundle("pl", "translation")).toBe(false);

      // Retry succeeds cleanly because plLoadPromise was cleared on error
      await expect(ensureLocaleLoaded("pl")).resolves.toBeUndefined();
      expect(attempts).toBe(2);
      expect(webI18n.hasResourceBundle("pl", "translation")).toBe(true);

      // 2. Rapid en -> pl (slow in-flight) -> en must NOT let stale pl overwrite en
      resetPl();
      await webI18n.changeLanguage("en");
      let resolveSlowPl!: (mod: { default: Record<string, unknown> }) => void;
      __setPlBundleLoaderForTest(
        () =>
          new Promise((resolve) => {
            resolveSlowPl = resolve;
          }),
      );

      const stalePlPromise = changeUiLocale("pl");
      const latestEnApplied = await changeUiLocale("en");
      expect(latestEnApplied).toBe(true);
      expect(webI18n.language).toBe("en");

      resolveSlowPl({ default: { nav: { goals: "Cele i koperty" } } });
      const stalePlApplied = await stalePlPromise;
      expect(stalePlApplied).toBe(false);
      expect(webI18n.language).toBe("en");

      // 3. isStillCurrent guard cancels apply even without a competing changeUiLocale call
      resetPl();
      let resolveGuardedPl!: (mod: {
        default: Record<string, unknown>;
      }) => void;
      __setPlBundleLoaderForTest(
        () =>
          new Promise((resolve) => {
            resolveGuardedPl = resolve;
          }),
      );
      let stillCurrent = true;
      const guardedPromise = changeUiLocale("pl", () => stillCurrent);
      stillCurrent = false;
      resolveGuardedPl({ default: { nav: { goals: "Cele i koperty" } } });
      expect(await guardedPromise).toBe(false);
      expect(webI18n.language).toBe("en");

      // 4. Stale failed load does not throw once superseded by newer choice
      resetPl();
      let rejectStalePl!: (err: Error) => void;
      __setPlBundleLoaderForTest(
        () =>
          new Promise((_resolve, reject) => {
            rejectStalePl = reject;
          }),
      );
      const failingPlPromise = changeUiLocale("pl");
      expect(await changeUiLocale("en")).toBe(true);
      rejectStalePl(new Error("Stale chunk timeout"));
      expect(await failingPlPromise).toBe(false);
      expect(webI18n.language).toBe("en");
    } finally {
      __setPlBundleLoaderForTest(null);
      resetPl();
      await webI18n.changeLanguage("en");
    }
  });
});

describe("M2-10 · Goals & Envelopes HTTP API, Concurrency Lock, FX, Isolation & Audit", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  const origin = "http://localhost:3210";

  const fxCalls: string[] = [];

  const staticFxProvider: PriceProvider = {
    async spot(instrument, currency) {
      fxCalls.push(`spot:${instrument}/${currency}`);
      if (
        (instrument === "EUR" || instrument === "EUR/PLN") &&
        currency === "PLN"
      ) {
        return {
          instrument: "EUR/PLN",
          currency: "PLN",
          value: { n: 425n, d: 100n },
          at: "2026-04-15T12:00:00.000Z",
          source: "test-fx",
          basis: "fixing",
        };
      }
      throw new Error(`No mock FX spot quote for ${instrument}/${currency}`);
    },
    async history(instrument, currency, _from, to) {
      fxCalls.push(`history:${instrument}/${currency}`);
      if (
        (instrument === "EUR" || instrument === "EUR/PLN") &&
        currency === "PLN"
      ) {
        return [
          {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 425n, d: 100n },
            at: `${to}T12:00:00.000Z`,
            source: "test-fx",
            basis: "fixing",
          },
        ];
      }
      return [];
    },
  };

  interface SessionHelper {
    readonly userId: string;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
    readonly personalWorkspaceId: string;
  }

  async function signUpSession(name: string): Promise<SessionHelper> {
    const email = `m210-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `GoalsPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const body = signUpRes.json() as { user: { id: string } };
    await authPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [body.user.id],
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
    const cookie = toCookieHeader(jar);

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie },
    });
    expect(prefsRes.statusCode).toBe(200);
    const personalWorkspaceId = (prefsRes.json() as { workspaceId: string })
      .workspaceId;

    return {
      userId: body.user.id,
      email,
      cookie,
      csrfToken,
      personalWorkspaceId,
    };
  }

  async function enableModules(
    session: SessionHelper,
    workspaceId: string,
    modules: string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: session.cookie,
        "x-csrf-token": session.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: modules },
    });
    expect(res.statusCode).toBe(200);
  }

  async function createAccountViaApi(
    session: SessionHelper,
    workspaceId: string,
    payload: {
      name: string;
      kind: string;
      currency: string;
      visibility: "private" | "shared";
      openingBalanceMinor: string;
      openingBalanceOn: string;
    },
  ): Promise<{ id: string; scopeId: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: session.cookie,
        "x-csrf-token": session.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload,
    });
    expect(res.statusCode).toBe(201);
    const acc = res.json().account as { id: string; scopeId: string };
    return acc;
  }

  async function createTxViaApi(
    session: SessionHelper,
    workspaceId: string,
    payload: {
      accountId: string;
      bookedOn: string;
      amountMinor: string;
      payee: string;
      title?: string;
    },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: session.cookie,
        "x-csrf-token": session.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `tx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: payload.accountId,
        bookedOn: payload.bookedOn,
        amountMinor: payload.amountMinor,
        payee: payload.payee,
        title: payload.title ?? payload.payee,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json().transaction as { id: string }).id;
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

    await upsertMarketQuote(adminPool, {
      instrument: "EUR/PLN",
      currency: "PLN",
      value: { n: 425n, d: 100n },
      at: "2026-04-15T12:00:00.000Z",
      effectiveDay: "2026-04-15",
      tableNumber: null,
      source: "nbp-test",
      basis: "fixing",
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      fxOptions: {
        nbpProvider: staticFxProvider,
        ecbProvider: staticFxProvider,
        liveProvider: staticFxProvider,
      },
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("prevents double allocation under parallel concurrency (70 + 70 from 100 -> 1 succeeds 201, 1 fails 409) and allows release/reallocation", async () => {
    const owner = await signUpSession("Concurrency Owner");
    const wsId = owner.personalWorkspaceId;
    await enableModules(owner, wsId, ["goals"]);

    // Account with exactly 100.00 PLN (10000 minor)
    const acc = await createAccountViaApi(owner, wsId, {
      name: "Shared Checking 100",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2026-01-01",
    });

    // Two envelope goals competing for the same 100.00 PLN account
    const g1Res = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `g1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Emergency Fund",
        targetMinor: "100000",
        currency: "PLN",
        targetOn: "2026-07-15",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(g1Res.statusCode).toBe(201);
    const goal1Id = g1Res.json().goal.id as string;

    const g2Res = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `g2-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Vacation Envelope",
        targetMinor: "50000",
        currency: "PLN",
        targetOn: "2026-09-15",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(g2Res.statusCode).toBe(201);
    const goal2Id = g2Res.json().goal.id as string;

    // Fire 2 truly parallel allocations of 70.00 PLN (7000) from the 100.00 PLN account!
    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/goals/${goal1Id}/allocations`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": wsId,
          "idempotency-key": `race-1-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: acc.id,
          amountMinor: "7000",
          allocatedOn: "2026-04-10",
          notes: "Race allocation 1",
        },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/goals/${goal2Id}/allocations`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": wsId,
          "idempotency-key": `race-2-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: acc.id,
          amountMinor: "7000",
          allocatedOn: "2026-04-10",
          notes: "Race allocation 2",
        },
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const winner = r1.statusCode === 201 ? r1 : r2;
    const loser = r1.statusCode === 409 ? r1 : r2;
    expect(loser.json().code).toBe("INSUFFICIENT_UNALLOCATED_BALANCE");
    const winnerGoalId = winner.json().goal.id as string;
    const loserGoalId = winnerGoalId === goal1Id ? goal2Id : goal1Id;

    // Verify DB total allocated on account is strictly 7000 (<= 10000), NEVER 14000!
    const sumRes = await adminPool.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
       FROM public.allocations
       WHERE account_id = $1::uuid`,
      [acc.id],
    );
    expect(sumRes.rows[0]?.total).toBe("7000");

    // Allocating remaining 3000 to loser goal succeeds -> total 10000, unallocated 0
    const fillRes = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${loserGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `fill-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc.id,
        amountMinor: "3000",
        allocatedOn: "2026-04-10",
      },
    });
    expect(fillRes.statusCode).toBe(201);
    expect(fillRes.json().account.allocatedMinor).toBe("10000");
    expect(fillRes.json().account.unallocatedMinor).toBe("0");

    // 1 extra grosz -> rejected 409
    const overflowRes = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${loserGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `ovf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc.id,
        amountMinor: "1",
        allocatedOn: "2026-04-10",
      },
    });
    expect(overflowRes.statusCode).toBe(409);
    expect(overflowRes.json().code).toBe("INSUFFICIENT_UNALLOCATED_BALANCE");

    // Over-release rejected 409
    const badRelease = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${winnerGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `badrel-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc.id,
        amountMinor: "-7001",
        allocatedOn: "2026-04-11",
      },
    });
    expect(badRelease.statusCode).toBe(409);
    expect(badRelease.json().code).toBe("INSUFFICIENT_GOAL_ALLOCATION");

    // Valid partial release (-4000) frees capacity for the other goal!
    const releaseKey = `rel-${crypto.randomUUID()}`;
    const releaseRes = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${winnerGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": releaseKey,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc.id,
        amountMinor: "-4000",
        allocatedOn: "2026-04-11",
        notes: "Partial release",
      },
    });
    expect(releaseRes.statusCode).toBe(201);
    expect(releaseRes.json().account.allocatedMinor).toBe("6000");
    expect(releaseRes.json().account.unallocatedMinor).toBe("4000");

    // Idempotent replay does NOT double-release
    const releaseReplay = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${winnerGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": releaseKey,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc.id,
        amountMinor: "-4000",
        allocatedOn: "2026-04-11",
        notes: "Partial release",
      },
    });
    expect(releaseReplay.statusCode).toBe(201);
    expect(releaseReplay.headers["idempotency-replayed"]).toBe("true");
    expect(releaseReplay.json().allocation.id).toBe(
      releaseRes.json().allocation.id,
    );

    // Re-allocating freed 4000 to loser goal now succeeds
    const reallocRes = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${loserGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `realloc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc.id,
        amountMinor: "4000",
        allocatedOn: "2026-04-11",
      },
    });
    expect(reallocRes.statusCode).toBe(201);
    expect(reallocRes.json().goal.savedBaseMinor).toBe("7000");

    // Archiving winnerGoal automatically releases its remaining 3000 via balancing row
    const archRes = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${winnerGoalId}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `arch-${crypto.randomUUID()}`,
      },
    });
    expect(archRes.statusCode).toBe(200);
    expect(archRes.json().goal.archivedAt).not.toBeNull();

    const listAfterArchive = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-04-15",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(listAfterArchive.statusCode).toBe(200);
    const accAvail = (
      listAfterArchive.json().accounts as Array<{
        accountId: string;
        allocatedMinor: string;
        unallocatedMinor: string;
      }>
    ).find((a) => a.accountId === acc.id)!;
    expect(accAvail.allocatedMinor).toBe("7000");
    expect(accAvail.unallocatedMinor).toBe("3000");
  });

  it("enforces dedicated account exclusivity, prevents double-counting as a 2nd asset across reports/accounts/forecast, and computes base-currency FX progress + 3m trailing pace ETA + overdue/completed", async () => {
    const owner = await signUpSession("Dedicated & FX Owner");
    const wsId = owner.personalWorkspaceId;
    await enableModules(owner, wsId, ["goals", "subscriptions_cards"]);

    const plnChecking = await createAccountViaApi(owner, wsId, {
      name: "Main Checking PLN",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2025-12-01",
    });

    const eurEnvelopeAcc = await createAccountViaApi(owner, wsId, {
      name: "Travel Wallet EUR",
      kind: "savings",
      currency: "EUR",
      visibility: "shared",
      openingBalanceMinor: "20000", // 200 EUR = 850 PLN @ 4.25
      openingBalanceOn: "2025-12-01",
    });

    const dedicatedSavings = await createAccountViaApi(owner, wsId, {
      name: "Dedicated House Fund",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2025-12-01",
    });

    // Trailing 3 completed months (Jan/Feb/Mar 2026) deposits into dedicatedSavings: +30000 each -> total +90000 -> pace = 30000/mo, balance = 100000
    await createTxViaApi(owner, wsId, {
      accountId: dedicatedSavings.id,
      bookedOn: "2026-01-15",
      amountMinor: "30000",
      payee: "Savings Deposit Jan",
    });
    await createTxViaApi(owner, wsId, {
      accountId: dedicatedSavings.id,
      bookedOn: "2026-02-15",
      amountMinor: "30000",
      payee: "Savings Deposit Feb",
    });
    await createTxViaApi(owner, wsId, {
      accountId: dedicatedSavings.id,
      bookedOn: "2026-03-15",
      amountMinor: "30000",
      payee: "Savings Deposit Mar",
    });

    // Snapshot reports/accounts/forecast BEFORE creating any goals
    const [reportBefore, accountsBefore, forecastBefore] = await Promise.all([
      app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?from=2026-01-01&to=2026-04-01&balanceAsOf=2026-04-15",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      }),
      app.inject({
        method: "GET",
        url: "/api/v1/accounts?day=2026-04-15",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      }),
      app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&asOf=2026-04-15",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      }),
    ]);
    expect(reportBefore.statusCode).toBe(200);
    expect(accountsBefore.statusCode).toBe(200);
    expect(forecastBefore.statusCode).toBe(200);

    // 1. Dedicated account goal: target 200000 PLN, saved 100000 PLN, remaining 100000, 3 months (2026-04-15 -> 2026-07-15) -> monthly ceil(100000/3) = 33334, pace = 30000 -> etaMonths = ceil(100000/30000) = 4, status = "behind"
    const dedGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `ded1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "House Downpayment",
        targetMinor: "200000",
        currency: "PLN",
        targetOn: "2026-07-15",
        fundingMode: "dedicated_account",
        dedicatedAccountId: dedicatedSavings.id,
      },
    });
    expect(dedGoalRes.statusCode).toBe(201);
    const dedGoalId = dedGoalRes.json().goal.id as string;

    // Duplicate dedicated account claim -> 409 ACCOUNT_ALREADY_DEDICATED
    const dupDedRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `ded2-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Second Goal Same Account",
        targetMinor: "50000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: dedicatedSavings.id,
      },
    });
    expect(dupDedRes.statusCode).toBe(409);
    expect(dupDedRes.json().code).toBe("ACCOUNT_ALREADY_DEDICATED");

    // Manual allocation onto dedicated_account goal -> 409 GOAL_NOT_ENVELOPE
    const allocOnDedGoal = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${dedGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `alloc-ded-goal-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: plnChecking.id,
        amountMinor: "1000",
      },
    });
    expect(allocOnDedGoal.statusCode).toBe(409);
    expect(allocOnDedGoal.json().code).toBe("GOAL_NOT_ENVELOPE");

    // 2. Foreign-currency EUR envelope goal: target 1000.00 EUR (100000 EUR -> 425000 PLN @ 4.25)
    // Funded in trailing 3 completed months: 10000 EUR (= 42500 PLN) in Jan, 10000 PLN in Feb, 10000 PLN in Mar -> total saved = 62500 PLN, pace = roundRatio(62500, 3) = 20833 PLN
    const eurGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `eur-g-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Italy Trip EUR",
        targetMinor: "100000",
        currency: "EUR",
        targetOn: "2026-07-15",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(eurGoalRes.statusCode).toBe(201);
    const eurGoalId = eurGoalRes.json().goal.id as string;

    // Envelope allocation from dedicatedSavings MUST be rejected (409 ACCOUNT_DEDICATED_TO_GOAL)
    const allocFromDedAcc = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${eurGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `from-ded-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: dedicatedSavings.id,
        amountMinor: "5000",
      },
    });
    expect(allocFromDedAcc.statusCode).toBe(409);
    expect(allocFromDedAcc.json().code).toBe("ACCOUNT_DEDICATED_TO_GOAL");

    // Allocate from EUR account + PLN checking in Jan/Feb/Mar
    for (const entry of [
      { accountId: eurEnvelopeAcc.id, amountMinor: "10000", allocatedOn: "2026-01-10" },
      { accountId: plnChecking.id, amountMinor: "10000", allocatedOn: "2026-02-10" },
      { accountId: plnChecking.id, amountMinor: "10000", allocatedOn: "2026-03-10" },
    ]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/goals/${eurGoalId}/allocations`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": wsId,
          "idempotency-key": `eur-a-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: entry,
      });
      expect(r.statusCode).toBe(201);
    }

    // Cannot dedicate plnChecking now because it has active envelope allocations (409 ACCOUNT_HAS_ENVELOPE_ALLOCATIONS)
    const dedBusyAcc = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `ded-busy-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Try Dedicate Busy Account",
        targetMinor: "10000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: plnChecking.id,
      },
    });
    expect(dedBusyAcc.statusCode).toBe(409);
    expect(dedBusyAcc.json().code).toBe("ACCOUNT_HAS_ENVELOPE_ALLOCATIONS");

    // 3. Completed goal (target 10000, saved 10000) -> requiredMonthly "0", etaMonths 0, status "completed"
    const doneGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `done-g-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "New Laptop",
        targetMinor: "10000",
        currency: "PLN",
        targetOn: "2026-04-01",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(doneGoalRes.statusCode).toBe(201);
    const doneGoalId = doneGoalRes.json().goal.id as string;
    const fundDone = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${doneGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `done-a-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: plnChecking.id,
        amountMinor: "10000",
        allocatedOn: "2026-03-20",
      },
    });
    expect(fundDone.statusCode).toBe(201);

    // 4. Overdue goal (targetOn 2026-03-31 < asOf 2026-04-15, target 20000, saved 5000) -> status "overdue", requiredMonthly null
    const overdueGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `ovd-g-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Car Tax Reserve",
        targetMinor: "20000",
        currency: "PLN",
        targetOn: "2026-03-31",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(overdueGoalRes.statusCode).toBe(201);
    const overdueGoalId = overdueGoalRes.json().goal.id as string;
    await app.inject({
      method: "POST",
      url: `/api/v1/goals/${overdueGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `ovd-a-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: plnChecking.id,
        amountMinor: "5000",
        allocatedOn: "2026-03-01",
      },
    });

    // Verify GET /api/v1/goals?asOf=2026-04-15 returns exact base-currency calculations
    const listRes = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-04-15",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.baseCurrency).toBe("PLN");
    expect(listBody.summary.earmarkedInExistingAccounts).toBe(true);
    expect(listBody.summary.completedGoalsCount).toBe(1);
    expect(listBody.summary.overdueGoalsCount).toBe(1);

    const byId = new Map<string, Record<string, unknown>>(
      (listBody.goals as Array<Record<string, unknown>>).map((g) => [
        String(g.id),
        g,
      ]),
    );

    const ded = byId.get(dedGoalId)!;
    expect(ded.targetBaseMinor).toBe("200000");
    expect(ded.savedBaseMinor).toBe("100000");
    expect(ded.remainingBaseMinor).toBe("100000");
    expect(ded.remainingMonths).toBe(3);
    expect(ded.requiredMonthlyBaseMinor).toBe("33334"); // ceil(100000/3)
    expect(ded.paceMonthlyBaseMinor).toBe("30000");
    expect(ded.etaMonths).toBe(4); // ceil(100000/30000)
    expect(ded.status).toBe("behind");

    const eur = byId.get(eurGoalId)!;
    expect(eur.targetBaseMinor).toBe("425000"); // 100000 EUR * 4.25
    expect(eur.savedBaseMinor).toBe("62500"); // 42500 + 20000
    expect(eur.remainingBaseMinor).toBe("362500");
    expect(eur.remainingMonths).toBe(3);
    expect(eur.requiredMonthlyBaseMinor).toBe("120834"); // ceil(362500/3)
    expect(eur.paceMonthlyBaseMinor).toBe("20833"); // roundRatio(62500, 3)
    expect(eur.etaMonths).toBe(18); // ceil(362500/20833) = 18
    expect(eur.status).toBe("behind");

    const done = byId.get(doneGoalId)!;
    expect(done.savedBaseMinor).toBe("10000");
    expect(done.remainingBaseMinor).toBe("0");
    expect(done.requiredMonthlyBaseMinor).toBe("0");
    expect(done.etaMonths).toBe(0);
    expect(done.status).toBe("completed");

    const ovd = byId.get(overdueGoalId)!;
    expect(ovd.savedBaseMinor).toBe("5000");
    expect(ovd.remainingBaseMinor).toBe("15000");
    expect(ovd.remainingMonths).toBe(0);
    expect(ovd.requiredMonthlyBaseMinor).toBeNull();
    expect(ovd.status).toBe("overdue");

    // CRITICAL: Verify ZERO double-counting as a 2nd asset across reports, accounts, and forecast!
    const [reportAfter, accountsAfter, forecastAfter] = await Promise.all([
      app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?from=2026-01-01&to=2026-04-01&balanceAsOf=2026-04-15",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      }),
      app.inject({
        method: "GET",
        url: "/api/v1/accounts?day=2026-04-15",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      }),
      app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&asOf=2026-04-15",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      }),
    ]);

    expect(reportAfter.json()).toEqual(reportBefore.json());
    expect(accountsAfter.json()).toEqual(accountsBefore.json());
    expect(forecastAfter.json().openingBalanceMinor).toBe(
      forecastBefore.json().openingBalanceMinor,
    );

    // Inspect GET /api/v1/goals/:id allocation history
    const eurDetail = await app.inject({
      method: "GET",
      url: `/api/v1/goals/${eurGoalId}?asOf=2026-04-15`,
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(eurDetail.statusCode).toBe(200);
    expect(eurDetail.json().history).toHaveLength(3);

    // Unquoted foreign currency (CHF) fails closed with 422 MISSING_FIX and records market_gaps on GET /api/v1/goals
    await adminPool.query(
      `INSERT INTO public.goals (
         workspace_id, scope_id, owner_user_id, visibility,
         name, target_minor, currency, funding_mode
       )
       SELECT workspace_id, scope_id, owner_user_id, visibility,
              'Unquoted CHF Goal', 10000, 'CHF', 'envelope'
       FROM public.goals
       WHERE id = $1::uuid`,
      [eurGoalId],
    );
    const missingFxRes = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-04-15",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(missingFxRes.statusCode).toBe(422);
    expect(missingFxRes.json().code).toBe("MISSING_FIX");

    const gapCheck = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.market_gaps
       WHERE from_currency = 'CHF' AND to_currency = 'PLN'`,
    );
    expect(Number(gapCheck.rows[0]?.cnt ?? "0")).toBeGreaterThanOrEqual(1);
  });

  it("enforces household scope isolation (mine/ours/all), viewer 403, module gating, card-secret 422 rejection, and tamper-evident audit chain", async () => {
    const owner = await signUpSession("Household Goal Owner");
    const member = await signUpSession("Household Goal Member");
    const viewer = await signUpSession("Household Goal Viewer");

    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "Goal Family",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const hhId = hh.workspace.id;

    // Invite member & viewer
    const invM = await invite(hh.ctx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member.userId, invM, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const invV = await invite(hh.ctx, viewer.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewer.userId, invV, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    await enableModules(owner, hhId, ["goals", "household"]);

    const sharedAcc = await createAccountViaApi(owner, hhId, {
      name: "Family Shared Account",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2026-01-01",
    });

    const ownerPrivAcc = await createAccountViaApi(owner, hhId, {
      name: "Owner Private Account",
      kind: "savings",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "30000",
      openingBalanceOn: "2026-01-01",
    });

    // Card secret in goal name/notes -> 422 CARD_SECRET_FORBIDDEN
    const panGoal = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `pan-g-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Card 4532 1488 0343 6467",
        targetMinor: "10000",
        currency: "PLN",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(panGoal.statusCode).toBe(422);
    expect(panGoal.json().code).toBe("CARD_SECRET_FORBIDDEN");

    // Create shared goal + owner private goal
    const sharedGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `hh-sh-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Family Roof Fund",
        targetMinor: "40000",
        currency: "PLN",
        fundingMode: "envelope",
        visibility: "shared",
      },
    });
    expect(sharedGoalRes.statusCode).toBe(201);
    const sharedGoalId = sharedGoalRes.json().goal.id as string;
    const sharedGoalRev = sharedGoalRes.json().goal.revision as string;

    const privGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `hh-pr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Owner Secret Gift",
        targetMinor: "15000",
        currency: "PLN",
        fundingMode: "envelope",
        visibility: "private",
      },
    });
    expect(privGoalRes.statusCode).toBe(201);
    const privGoalId = privGoalRes.json().goal.id as string;

    // Cross-scope allocation (private account -> shared goal) -> 422 SCOPE_MISMATCH
    const crossScopeAlloc = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${sharedGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `cross-a-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: ownerPrivAcc.id,
        amountMinor: "5000",
      },
    });
    expect(crossScopeAlloc.statusCode).toBe(422);
    expect(crossScopeAlloc.json().code).toBe("SCOPE_MISMATCH");

    // Card secret in allocation notes -> 422 CARD_SECRET_FORBIDDEN
    const cvvAlloc = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${sharedGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `cvv-a-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: sharedAcc.id,
        amountMinor: "5000",
        notes: "CVV 739 reserve",
      },
    });
    expect(cvvAlloc.statusCode).toBe(422);
    expect(cvvAlloc.json().code).toBe("CARD_SECRET_FORBIDDEN");

    // Owner view=mine sees only private goal; view=ours sees only shared goal
    const ownerMine = await app.inject({
      method: "GET",
      url: "/api/v1/goals?view=mine",
      headers: { cookie: owner.cookie, "x-workspace-id": hhId },
    });
    expect(ownerMine.statusCode).toBe(200);
    expect(
      (ownerMine.json().goals as Array<{ id: string }>).map((g) => g.id),
    ).toEqual([privGoalId]);

    const ownerOurs = await app.inject({
      method: "GET",
      url: "/api/v1/goals?view=ours",
      headers: { cookie: owner.cookie, "x-workspace-id": hhId },
    });
    expect(ownerOurs.statusCode).toBe(200);
    expect(
      (ownerOurs.json().goals as Array<{ id: string }>).map((g) => g.id),
    ).toEqual([sharedGoalId]);

    // Member sees shared goal ONLY, never Owner's private goal (even by direct GET)
    const memberAll = await app.inject({
      method: "GET",
      url: "/api/v1/goals?view=all",
      headers: { cookie: member.cookie, "x-workspace-id": hhId },
    });
    expect(memberAll.statusCode).toBe(200);
    expect(
      (memberAll.json().goals as Array<{ id: string }>).map((g) => g.id),
    ).toEqual([sharedGoalId]);

    const memberPrivateGet = await app.inject({
      method: "GET",
      url: `/api/v1/goals/${privGoalId}`,
      headers: { cookie: member.cookie, "x-workspace-id": hhId },
    });
    expect(memberPrivateGet.statusCode).toBe(404);

    // Viewer can GET shared goals (canWrite: false) and gets 403 on every mutation!
    const viewerGet = await app.inject({
      method: "GET",
      url: "/api/v1/goals?view=all",
      headers: { cookie: viewer.cookie, "x-workspace-id": hhId },
    });
    expect(viewerGet.statusCode).toBe(200);
    expect(viewerGet.json().canWrite).toBe(false);
    expect(
      (viewerGet.json().goals as Array<{ id: string }>).map((g) => g.id),
    ).toEqual([sharedGoalId]);

    const viewerPost = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `v-post-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Viewer Goal",
        targetMinor: "1000",
        currency: "PLN",
        fundingMode: "envelope",
      },
    });
    expect(viewerPost.statusCode).toBe(403);

    const viewerPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${sharedGoalId}`,
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `v-patch-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: sharedGoalRev, name: "Hacked" },
    });
    expect(viewerPatch.statusCode).toBe(403);

    const viewerAlloc = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${sharedGoalId}/allocations`,
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `v-alloc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { accountId: sharedAcc.id, amountMinor: "1000" },
    });
    expect(viewerAlloc.statusCode).toBe(403);

    const viewerDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/goals/${sharedGoalId}`,
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `v-del-${crypto.randomUUID()}`,
      },
    });
    expect(viewerDelete.statusCode).toBe(403);

    // Update, archive, unarchive, delete lifecycle (for audit coverage)
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${sharedGoalId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `o-patch-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: sharedGoalRev, targetMinor: "45000" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().goal.targetMinor).toBe("45000");

    // Disabling goals module keeps GET readable (moduleEnabled: false) and blocks mutations with 403 MODULE_DISABLED
    await enableModules(owner, hhId, ["household"]);
    const disabledGet = await app.inject({
      method: "GET",
      url: "/api/v1/goals",
      headers: { cookie: owner.cookie, "x-workspace-id": hhId },
    });
    expect(disabledGet.statusCode).toBe(200);
    expect(disabledGet.json().moduleEnabled).toBe(false);
    expect(disabledGet.json().goals.length).toBeGreaterThanOrEqual(2);

    const disabledPost = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `dis-post-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Blocked While Disabled",
        targetMinor: "1000",
        currency: "PLN",
        fundingMode: "envelope",
      },
    });
    expect(disabledPost.statusCode).toBe(403);
    expect(disabledPost.json().code).toBe("MODULE_DISABLED");

    // Re-enable goals module & test archive, unarchive, delete
    await enableModules(owner, hhId, ["goals", "household"]);
    const archPriv = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${privGoalId}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `o-arch-${crypto.randomUUID()}`,
      },
    });
    expect(archPriv.statusCode).toBe(200);
    const unarchPriv = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${privGoalId}/unarchive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `o-unarch-${crypto.randomUUID()}`,
      },
    });
    expect(unarchPriv.statusCode).toBe(200);
    expect(unarchPriv.json().goal.archivedAt).toBeNull();

    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/goals/${privGoalId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": `o-del-${crypto.randomUUID()}`,
      },
    });
    expect(delRes.statusCode).toBe(204);

    // Tamper-evident audit chain intact with goal actions recorded
    const chain = await verifyAuditChain({ db: auditPool, keyring });
    expect(chain.ok).toBe(true);

    const actionsRes = await adminPool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_events WHERE action LIKE 'goal.%' ORDER BY action ASC`,
    );
    const actions = actionsRes.rows.map((r) => r.action);
    expect(actions).toContain("goal.create");
    expect(actions).toContain("goal.update");
    expect(actions).toContain("goal.archive");
    expect(actions).toContain("goal.unarchive");
    expect(actions).toContain("goal.delete");
    expect(actions).toContain("goal.allocation_create");
    expect(actions).toContain("goal.allocation_release");
  });

  it("prevents AB-BA deadlock (40P01) between concurrent archiveGoal and allocateToGoal on a newly used account", async () => {
    const owner = await signUpSession("Deadlock Safety Owner");
    const wsId = owner.personalWorkspaceId;
    await enableModules(owner, wsId, ["goals"]);

    const accA = await createAccountViaApi(owner, wsId, {
      name: "Initial Envelope Account",
      kind: "checking",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-01-01",
    });
    const accB = await createAccountViaApi(owner, wsId, {
      name: "Newly Used Envelope Account",
      kind: "savings",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-01-01",
    });

    // Run multiple concurrent rounds where goal initially only has allocations on accA
    // while two concurrent allocateToGoal requests target brand-new accB alongside archiveGoal.
    for (let round = 0; round < 3; round += 1) {
      const gRes = await app.inject({
        method: "POST",
        url: "/api/v1/goals",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": wsId,
          "idempotency-key": `dl-g-${round}-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          name: `Concurrent Archive Goal ${round}`,
          targetMinor: "50000",
          currency: "PLN",
          fundingMode: "envelope",
          visibility: "private",
        },
      });
      expect(gRes.statusCode).toBe(201);
      const goalId = gRes.json().goal.id as string;

      // Seed an allocation on accA ONLY (accB has zero prior rows in public.allocations for goalId)
      const seedRes = await app.inject({
        method: "POST",
        url: `/api/v1/goals/${goalId}/allocations`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": wsId,
          "idempotency-key": `dl-seed-${round}-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: accA.id, amountMinor: "10000" },
      });
      expect(seedRes.statusCode).toBe(201);

      const [archRes, allocNew1, allocNew2] = await Promise.all([
        app.inject({
          method: "POST",
          url: `/api/v1/goals/${goalId}/archive`,
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": wsId,
            "idempotency-key": `dl-arch-${round}-${crypto.randomUUID()}`,
          },
        }),
        app.inject({
          method: "POST",
          url: `/api/v1/goals/${goalId}/allocations`,
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": wsId,
            "idempotency-key": `dl-b1-${round}-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { accountId: accB.id, amountMinor: "5000" },
        }),
        app.inject({
          method: "POST",
          url: `/api/v1/goals/${goalId}/allocations`,
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": wsId,
            "idempotency-key": `dl-b2-${round}-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { accountId: accB.id, amountMinor: "2000" },
        }),
      ]);

      // Zero 500/40P01 deadlocks: archive succeeds 200, allocations either ran before (201) or after (409 GOAL_ARCHIVED)
      expect(archRes.statusCode).toBe(200);
      for (const aRes of [allocNew1, allocNew2]) {
        expect([201, 409]).toContain(aRes.statusCode);
        if (aRes.statusCode === 409) {
          expect(aRes.json().code).toBe("GOAL_ARCHIVED");
        }
      }

      // After archive finishes, net allocation on this goal across BOTH accA and accB MUST be 0
      const netCheck = await adminPool.query<{ net_minor: string }>(
        `SELECT COALESCE(SUM(amount_minor), 0)::text AS net_minor
         FROM public.allocations
         WHERE goal_id = $1::uuid`,
        [goalId],
      );
      expect(BigInt(netCheck.rows[0]!.net_minor)).toBe(0n);
    }
  });

  it("handles zero-balance foreign dedicated accounts, PATCH remediation of unquoted foreign goals, and module-disabled 403 without FX leaks", async () => {
    const owner = await signUpSession("FX Edge Case Owner");
    const wsId = owner.personalWorkspaceId;
    await enableModules(owner, wsId, ["goals"]);

    const zeroChfAcc = await createAccountViaApi(owner, wsId, {
      name: "Zero CHF Dedicated",
      kind: "savings",
      currency: "CHF",
      visibility: "private",
      openingBalanceMinor: "0",
      openingBalanceOn: "2026-01-01",
    });

    const fundedChfAcc = await createAccountViaApi(owner, wsId, {
      name: "Funded CHF Dedicated",
      kind: "savings",
      currency: "CHF",
      visibility: "private",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2026-01-01",
    });

    // 1. Creating a PLN goal linked to a 0-balance unquoted CHF dedicated account succeeds with ZERO FX calls
    const fxBeforeZeroCreate = fxCalls.length;
    const zeroDedRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `fx-zded-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Zero CHF Goal",
        targetMinor: "50000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: zeroChfAcc.id,
        visibility: "private",
      },
    });
    expect(zeroDedRes.statusCode).toBe(201);
    expect(zeroDedRes.json().goal.savedBaseMinor).toBe("0");
    expect(fxCalls.slice(fxBeforeZeroCreate)).toEqual([]);

    // 2. PATCHing an unquoted CHF goal to PLN remediates cleanly with ZERO FX calls
    const scopeRow = await adminPool.query<{
      scope_id: string;
      owner_user_id: string;
    }>(
      `SELECT scope_id, owner_user_id FROM public.accounts WHERE id = $1::uuid`,
      [zeroChfAcc.id],
    );
    const { scope_id: scopeId, owner_user_id: ownerUid } = scopeRow.rows[0]!;

    const unquotedGoalInsert = await adminPool.query<{
      id: string;
      revision: string;
    }>(
      `INSERT INTO public.goals (
         workspace_id, scope_id, owner_user_id, visibility,
         name, target_minor, currency, funding_mode
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Broken CHF Goal', 20000, 'CHF', 'envelope')
       RETURNING id, revision::text AS revision`,
      [wsId, scopeId, ownerUid],
    );
    const brokenChfGoalId = unquotedGoalInsert.rows[0]!.id;
    const brokenChfRev = unquotedGoalInsert.rows[0]!.revision;

    const fxBeforePatchCcy = fxCalls.length;
    const remediateCcy = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${brokenChfGoalId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `fx-rem-ccy-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: brokenChfRev, currency: "PLN" },
    });
    expect(remediateCcy.statusCode).toBe(200);
    expect(remediateCcy.json().goal.currency).toBe("PLN");
    expect(fxCalls.slice(fxBeforePatchCcy)).toEqual([]);

    // 3. PATCHing a PLN goal away from a non-zero unquoted CHF dedicated account to envelope succeeds with ZERO FX calls
    const unquotedDedInsert = await adminPool.query<{
      id: string;
      revision: string;
    }>(
      `INSERT INTO public.goals (
         workspace_id, scope_id, owner_user_id, visibility,
         name, target_minor, currency, funding_mode, dedicated_account_id
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Broken CHF Ded Goal', 20000, 'PLN', 'dedicated_account', $4::uuid)
       RETURNING id, revision::text AS revision`,
      [wsId, scopeId, ownerUid, fundedChfAcc.id],
    );
    const brokenDedGoalId = unquotedDedInsert.rows[0]!.id;
    const brokenDedRev = unquotedDedInsert.rows[0]!.revision;

    const fxBeforePatchMode = fxCalls.length;
    const remediateDed = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${brokenDedGoalId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `fx-rem-ded-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: brokenDedRev,
        fundingMode: "envelope",
        dedicatedAccountId: null,
      },
    });
    expect(remediateDed.statusCode).toBe(200);
    expect(remediateDed.json().goal.fundingMode).toBe("envelope");
    expect(remediateDed.json().goal.dedicatedAccountId).toBeNull();
    expect(fxCalls.slice(fxBeforePatchMode)).toEqual([]);

    // 4. Disabling goals module returns 403 MODULE_DISABLED on foreign mutations with ZERO FX provider calls
    await enableModules(owner, wsId, []);
    const fxBeforeDisabled = fxCalls.length;

    const disabledChfCreate = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `fx-dis-post-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Disabled Foreign Goal",
        targetMinor: "10000",
        currency: "CHF",
        fundingMode: "envelope",
        visibility: "private",
      },
    });
    expect(disabledChfCreate.statusCode).toBe(403);
    expect(disabledChfCreate.json().code).toBe("MODULE_DISABLED");

    const disabledChfAlloc = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${brokenChfGoalId}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `fx-dis-alloc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { accountId: fundedChfAcc.id, amountMinor: "1000" },
    });
    expect(disabledChfAlloc.statusCode).toBe(403);
    expect(disabledChfAlloc.json().code).toBe("MODULE_DISABLED");

    expect(fxCalls.slice(fxBeforeDisabled)).toEqual([]);
  });

  it("enforces funding-mode transitions, unarchive dedicated conflicts, future allocationDate 422, and historical asOf account availability", async () => {
    const owner = await signUpSession("Lifecycle & Temporal Owner");
    const wsId = owner.personalWorkspaceId;
    await enableModules(owner, wsId, ["goals"]);

    const accMain = await createAccountViaApi(owner, wsId, {
      name: "Main Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2026-01-01",
    });
    const accDed = await createAccountViaApi(owner, wsId, {
      name: "Savings Vault",
      kind: "savings",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "25000",
      openingBalanceOn: "2026-01-01",
    });
    const accChf = await createAccountViaApi(owner, wsId, {
      name: "CHF Account",
      kind: "checking",
      currency: "CHF",
      visibility: "private",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2026-01-01",
    });

    // Create envelope goal
    const g1Res = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-g1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Transition Goal",
        targetMinor: "30000",
        currency: "PLN",
        fundingMode: "envelope",
        visibility: "private",
      },
    });
    expect(g1Res.statusCode).toBe(201);
    const g1Id = g1Res.json().goal.id as string;
    let g1Rev = g1Res.json().goal.revision as string;

    // 1. Future allocatedOn > today rejected with 422 INVALID_ALLOCATION_DATE (without triggering FX on foreign account)
    const fxBeforeFuture = fxCalls.length;
    const futureAlloc = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-fut-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: accChf.id,
        amountMinor: "1000",
        allocatedOn: "2099-01-01",
      },
    });
    expect(futureAlloc.statusCode).toBe(422);
    expect(futureAlloc.json().code).toBe("INVALID_ALLOCATION_DATE");
    expect(fxCalls.slice(fxBeforeFuture)).toEqual([]);

    // 2. Historical GET /goals?asOf=<past> aligns accounts[].allocatedMinor with goals[].allocations
    const aFeb = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-feb-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: accMain.id,
        amountMinor: "4000",
        allocatedOn: "2026-02-01",
      },
    });
    expect(aFeb.statusCode).toBe(201);

    const aMar = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-mar-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: accMain.id,
        amountMinor: "3000",
        allocatedOn: "2026-03-01",
      },
    });
    expect(aMar.statusCode).toBe(201);
    g1Rev = aMar.json().goal.revision as string;

    const histFeb = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-02-15",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(histFeb.statusCode).toBe(200);
    const febGoal = (
      histFeb.json().goals as Array<{ id: string; savedBaseMinor: string }>
    ).find((g) => g.id === g1Id)!;
    const febMainAcc = (
      histFeb.json().accounts as Array<{
        accountId: string;
        allocatedMinor: string;
        unallocatedMinor: string;
      }>
    ).find((a) => a.accountId === accMain.id)!;
    expect(febGoal.savedBaseMinor).toBe("4000");
    expect(febMainAcc.allocatedMinor).toBe("4000");
    expect(febMainAcc.unallocatedMinor).toBe("6000");

    const histMar = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-03-15",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(histMar.statusCode).toBe(200);
    const marMainAcc = (
      histMar.json().accounts as Array<{
        accountId: string;
        allocatedMinor: string;
        unallocatedMinor: string;
      }>
    ).find((a) => a.accountId === accMain.id)!;
    expect(marMainAcc.allocatedMinor).toBe("7000");
    expect(marMainAcc.unallocatedMinor).toBe("3000");

    // 3. PATCH envelope + non-null dedicatedAccountId -> 422 (contract VALIDATION_ERROR when explicit, INVALID_FUNDING_MODE when implicit on envelope goal)
    const invalidEnvPatchExplicit = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${g1Id}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-inv-exp-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: g1Rev,
        fundingMode: "envelope",
        dedicatedAccountId: accDed.id,
      },
    });
    expect(invalidEnvPatchExplicit.statusCode).toBe(422);
    expect(invalidEnvPatchExplicit.json().code).toBe("VALIDATION_ERROR");

    const invalidEnvPatchImplicit = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${g1Id}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-inv-imp-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: g1Rev,
        dedicatedAccountId: accDed.id,
      },
    });
    expect(invalidEnvPatchImplicit.statusCode).toBe(422);
    expect(invalidEnvPatchImplicit.json().code).toBe("INVALID_FUNDING_MODE");

    // 4. envelope -> dedicated_account blocked while active allocations exist (409 GOAL_HAS_ACTIVE_ALLOCATIONS)
    const blockedSwitch = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${g1Id}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-blk-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: g1Rev,
        fundingMode: "dedicated_account",
        dedicatedAccountId: accDed.id,
      },
    });
    expect(blockedSwitch.statusCode).toBe(409);
    expect(blockedSwitch.json().code).toBe("GOAL_HAS_ACTIVE_ALLOCATIONS");

    // Release all allocations, then envelope -> dedicated_account succeeds
    const relAll = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-rel-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { accountId: accMain.id, amountMinor: "-7000" },
    });
    expect(relAll.statusCode).toBe(201);
    g1Rev = relAll.json().goal.revision as string;

    const toDed = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${g1Id}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-toded-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: g1Rev,
        fundingMode: "dedicated_account",
        dedicatedAccountId: accDed.id,
      },
    });
    expect(toDed.statusCode).toBe(200);
    expect(toDed.json().goal.fundingMode).toBe("dedicated_account");
    expect(toDed.json().goal.savedBaseMinor).toBe("25000");
    g1Rev = toDed.json().goal.revision as string;

    // dedicated_account -> envelope succeeds and frees accDed
    const toEnv = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${g1Id}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-toenv-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: g1Rev,
        fundingMode: "envelope",
        dedicatedAccountId: null,
      },
    });
    expect(toEnv.statusCode).toBe(200);
    expect(toEnv.json().goal.fundingMode).toBe("envelope");
    expect(toEnv.json().goal.dedicatedAccountId).toBeNull();
    g1Rev = toEnv.json().goal.revision as string;

    // Switch back to dedicated_account, archive it, then test unarchive conflicts!
    const backToDed = await app.inject({
      method: "PATCH",
      url: `/api/v1/goals/${g1Id}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-bded-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: g1Rev,
        fundingMode: "dedicated_account",
        dedicatedAccountId: accDed.id,
      },
    });
    expect(backToDed.statusCode).toBe(200);

    const archDed = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-arch-${crypto.randomUUID()}`,
      },
    });
    expect(archDed.statusCode).toBe(200);

    // 5a. Claim accDed with another dedicated goal while g1 is archived -> unarchiving g1 fails 409 ACCOUNT_ALREADY_DEDICATED
    const g2Res = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-g2-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Claimed Vault Goal",
        targetMinor: "25000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: accDed.id,
        visibility: "private",
      },
    });
    expect(g2Res.statusCode).toBe(201);
    const g2Id = g2Res.json().goal.id as string;

    const unarchConflictDed = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/unarchive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-un1-${crypto.randomUUID()}`,
      },
    });
    expect(unarchConflictDed.statusCode).toBe(409);
    expect(unarchConflictDed.json().code).toBe("ACCOUNT_ALREADY_DEDICATED");

    // 5b. Archive g2, then allocate envelope funds from accDed -> unarchiving g1 fails 409 ACCOUNT_HAS_ENVELOPE_ALLOCATIONS
    const archG2 = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g2Id}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-ag2-${crypto.randomUUID()}`,
      },
    });
    expect(archG2.statusCode).toBe(200);

    const g3Res = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-g3-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Envelope On Vault",
        targetMinor: "10000",
        currency: "PLN",
        fundingMode: "envelope",
        visibility: "private",
      },
    });
    expect(g3Res.statusCode).toBe(201);
    const g3Id = g3Res.json().goal.id as string;

    const allocVault = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g3Id}/allocations`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-av-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { accountId: accDed.id, amountMinor: "2000" },
    });
    expect(allocVault.statusCode).toBe(201);

    const unarchConflictEnv = await app.inject({
      method: "POST",
      url: `/api/v1/goals/${g1Id}/unarchive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "idempotency-key": `lc-un2-${crypto.randomUUID()}`,
      },
    });
    expect(unarchConflictEnv.statusCode).toBe(409);
    expect(unarchConflictEnv.json().code).toBe(
      "ACCOUNT_HAS_ENVELOPE_ALLOCATIONS",
    );
  });
});
