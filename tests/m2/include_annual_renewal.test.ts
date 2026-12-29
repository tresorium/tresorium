import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../../apps/api/src/audit.js";
import {
  acceptInvite,
  changeMemberRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { enqueueJob, runJobWithResult } from "../../apps/api/src/jobs.js";
import { saveMethod } from "../../apps/api/src/methods.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  cancelSubscription,
  createSubscription,
  createSubscriptionsRecurringJobHandler,
  evaluateSubscriptionAlerts,
  SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND,
  updateSubscription,
} from "../../apps/api/src/subscriptions.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  type Id,
  type PriceProvider,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  advanceAnchoredDate,
  computeCardExpiryAlertWindows,
  computeSubscriptionAlertWindows,
  detectRecurringProposals,
  impact,
  nextDueOnOrAfter,
  normalizeSubscriptionCadence,
} from "../../packages/core/src/subscriptions.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  recordFxSnapshot,
  upsertMarketQuote,
} from "../../packages/providers/src/fx.js";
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

describe("M2-08 · Subscriptions anchored dates, cadence math, recurring detection, and alert windows (unit)", () => {
  it("steps anchored monthly dates across short months and leap years: 2026-01-31 -> 2026-02-28 -> 2026-03-31 and 2028-01-31 -> 2028-02-29 -> 2028-03-31", () => {
    const feb2026 = advanceAnchoredDate("2026-01-31", "monthly", 31);
    expect(feb2026).toBe("2026-02-28");
    const mar2026 = advanceAnchoredDate(feb2026, "monthly", 31);
    expect(mar2026).toBe("2026-03-31");
    const apr2026 = advanceAnchoredDate(mar2026, "monthly", 31);
    expect(apr2026).toBe("2026-04-30");
    const may2026 = advanceAnchoredDate(apr2026, "monthly", 31);
    expect(may2026).toBe("2026-05-31");

    // Leap year February 2028
    const feb2028 = advanceAnchoredDate("2028-01-31", "monthly", 31);
    expect(feb2028).toBe("2028-02-29");
    const mar2028 = advanceAnchoredDate(feb2028, "monthly", 31);
    expect(mar2028).toBe("2028-03-31");

    // Yearly leap day anchor preserved back in next leap year
    const y2029 = advanceAnchoredDate("2028-02-29", "yearly", 29, 2);
    expect(y2029).toBe("2029-02-28");
    const y2032 = nextDueOnOrAfter("2028-02-29", "2032-01-01", "yearly", 29, 2);
    expect(y2032).toBe("2032-02-29");

    // Quarterly & weekly stepping
    expect(advanceAnchoredDate("2026-01-31", "quarterly", 31)).toBe("2026-04-30");
    expect(advanceAnchoredDate("2026-04-30", "quarterly", 31)).toBe("2026-07-31");
    expect(advanceAnchoredDate("2026-03-01", "weekly", 1)).toBe("2026-03-08");

    // nextDueOnOrAfter preserves anchor across short months
    expect(nextDueOnOrAfter("2026-01-31", "2026-02-01", "monthly", 31)).toBe(
      "2026-02-28",
    );
    expect(nextDueOnOrAfter("2026-01-31", "2026-03-01", "monthly", 31)).toBe(
      "2026-03-31",
    );
    expect(nextDueOnOrAfter("2028-01-31", "2028-02-01", "monthly", 31)).toBe(
      "2028-02-29",
    );
  });

  it("normalizes monthly, yearly, quarterly, and weekly cadences using exact bigint rounding", () => {
    expect(normalizeSubscriptionCadence(1000n, "monthly")).toEqual({
      monthlyMinor: 1000n,
      annualMinor: 12000n,
    });
    expect(normalizeSubscriptionCadence(12000n, "yearly")).toEqual({
      monthlyMinor: 1000n,
      annualMinor: 12000n,
    });
    // Half-up rounding for non-divisible yearly amount: 1002 / 12 = 83.5 -> 84n
    expect(normalizeSubscriptionCadence(1002n, "yearly")).toEqual({
      monthlyMinor: 84n,
      annualMinor: 1002n,
    });
    expect(normalizeSubscriptionCadence(3000n, "quarterly")).toEqual({
      monthlyMinor: 1000n,
      annualMinor: 12000n,
    });
    // Weekly: 1000n * 52 = 52000n annual, roundRatio(52000n, 12n) = 4333n monthly
    expect(normalizeSubscriptionCadence(1000n, "weekly")).toEqual({
      monthlyMinor: 4333n,
      annualMinor: 52000n,
    });
  });

  it("detects >= 3 expenses of same payee and currency within ±3 days and ±5% amount, rejecting 2 occurrences, ±4 days, and ±6% amount", () => {
    const scopeA = "11111111-1111-4111-8111-111111111111";
    const scopeB = "22222222-2222-4222-8222-222222222222";
    const methodId = "33333333-3333-4333-8333-333333333333";

    const proposals = detectRecurringProposals(
      [
        // Valid monthly: ±3 days (+3d, -3d) and ±5% (+5%, -5%)
        {
          id: "00000000-0000-4000-8000-000000000001",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: methodId,
          bookedOn: "2026-01-15",
          amountMinor: -1000n,
          currency: "PLN",
          payee: "Spotify Poland",
        },
        {
          id: "00000000-0000-4000-8000-000000000002",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: methodId,
          bookedOn: "2026-02-18", // +3 days from 2026-02-15
          amountMinor: -1050n, // +5% of 1000n
          currency: "PLN",
          payee: "  spotify   poland ",
        },
        {
          id: "00000000-0000-4000-8000-000000000003",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: methodId,
          bookedOn: "2026-03-12", // -3 days from 2026-03-15
          amountMinor: -950n, // -5% of 1000n
          currency: "PLN",
          payee: "Spotify Poland",
        },

        // Valid end-of-month anchored: Jan 31 -> Feb 28 -> Mar 31
        {
          id: "00000000-0000-4000-8000-000000000004",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-01-31",
          amountMinor: -4900n,
          currency: "PLN",
          payee: "iCloud Storage",
        },
        {
          id: "00000000-0000-4000-8000-000000000005",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-02-28",
          amountMinor: -4900n,
          currency: "PLN",
          payee: "iCloud Storage",
        },
        {
          id: "00000000-0000-4000-8000-000000000006",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-03-31",
          amountMinor: -4900n,
          currency: "PLN",
          payee: "iCloud Storage",
        },

        // REJECT: only 2 occurrences
        {
          id: "00000000-0000-4000-8000-000000000010",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-01-10",
          amountMinor: -2500n,
          currency: "PLN",
          payee: "Two Times Only",
        },
        {
          id: "00000000-0000-4000-8000-000000000011",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-02-10",
          amountMinor: -2500n,
          currency: "PLN",
          payee: "Two Times Only",
        },

        // REJECT: ±4 days drift
        {
          id: "00000000-0000-4000-8000-000000000020",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-01-15",
          amountMinor: -3000n,
          currency: "PLN",
          payee: "Four Days Late",
        },
        {
          id: "00000000-0000-4000-8000-000000000021",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-02-19", // +4 days
          amountMinor: -3000n,
          currency: "PLN",
          payee: "Four Days Late",
        },
        {
          id: "00000000-0000-4000-8000-000000000022",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-03-15",
          amountMinor: -3000n,
          currency: "PLN",
          payee: "Four Days Late",
        },

        // REJECT: ±6% amount drift
        {
          id: "00000000-0000-4000-8000-000000000030",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-01-10",
          amountMinor: -1000n,
          currency: "PLN",
          payee: "Six Percent Drift",
        },
        {
          id: "00000000-0000-4000-8000-000000000031",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-02-10",
          amountMinor: -1000n,
          currency: "PLN",
          payee: "Six Percent Drift",
        },
        {
          id: "00000000-0000-4000-8000-000000000032",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-03-10",
          amountMinor: -1060n, // +6%
          currency: "PLN",
          payee: "Six Percent Drift",
        },

        // REJECT: already tracked active subscription in same scope
        {
          id: "00000000-0000-4000-8000-000000000040",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: methodId,
          bookedOn: "2026-01-05",
          amountMinor: -6000n,
          currency: "PLN",
          payee: "Already Tracked",
        },
        {
          id: "00000000-0000-4000-8000-000000000041",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: methodId,
          bookedOn: "2026-02-05",
          amountMinor: -6000n,
          currency: "PLN",
          payee: "Already Tracked",
        },
        {
          id: "00000000-0000-4000-8000-000000000042",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: methodId,
          bookedOn: "2026-03-05",
          amountMinor: -6000n,
          currency: "PLN",
          payee: "Already Tracked",
        },

        // REJECT: split across scopes (2 in scopeA + 1 in scopeB)
        {
          id: "00000000-0000-4000-8000-000000000050",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-01-10",
          amountMinor: -1500n,
          currency: "PLN",
          payee: "Cross Scope",
        },
        {
          id: "00000000-0000-4000-8000-000000000051",
          scopeId: scopeA,
          visibility: "shared",
          paymentMethodId: null,
          bookedOn: "2026-02-10",
          amountMinor: -1500n,
          currency: "PLN",
          payee: "Cross Scope",
        },
        {
          id: "00000000-0000-4000-8000-000000000052",
          scopeId: scopeB,
          visibility: "private",
          paymentMethodId: null,
          bookedOn: "2026-03-10",
          amountMinor: -1500n,
          currency: "PLN",
          payee: "Cross Scope",
        },
      ],
      {
        existingSubscriptions: [
          {
            scopeId: scopeA,
            payee: "already tracked",
            currency: "PLN",
            status: "active",
          },
        ],
      },
    );

    const names = proposals.map((p) => p.payee).sort();
    expect(names).toEqual(["Spotify Poland", "iCloud Storage"]);

    const icloud = proposals.find((p) => p.payee === "iCloud Storage")!;
    expect(icloud.cadence).toBe("monthly");
    expect(icloud.anchorDay).toBe(31);
    expect(icloud.nextDueOn).toBe("2026-04-30");
    expect(icloud.amountMinor).toBe(4900n);
    expect(icloud.occurrenceCount).toBe(3);

    const spotify = proposals.find((p) => p.payee === "Spotify Poland")!;
    expect(spotify.cadence).toBe("monthly");
    expect(spotify.amountMinor).toBe(1000n);
    expect(spotify.suggestedPaymentMethodId).toBe(methodId);
  });

  it("handles ascending/boundary ±5% chains ([950n, 1000n, 1050n]) regardless of order and preserves 3+ month prefixes before a trailing price hike ([1000n, 1000n, 1000n, 1070n])", () => {
    const scopeA = "11111111-1111-4111-8111-111111111111";

    const proposals = detectRecurringProposals([
      // Ascending ±5% boundary starting at lowest value (950n -> 1000n -> 1050n, median = 1000n)
      {
        id: "00000000-0000-4000-8000-000000000101",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-01-10",
        amountMinor: -950n,
        currency: "PLN",
        payee: "Ascending Boundary",
      },
      {
        id: "00000000-0000-4000-8000-000000000102",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-02-10",
        amountMinor: -1000n,
        currency: "PLN",
        payee: "Ascending Boundary",
      },
      {
        id: "00000000-0000-4000-8000-000000000103",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-03-10",
        amountMinor: -1050n,
        currency: "PLN",
        payee: "Ascending Boundary",
      },

      // Trailing +7% price hike after 3 valid monthly payments must NOT erase the valid 3-month prefix
      {
        id: "00000000-0000-4000-8000-000000000201",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-01-20",
        amountMinor: -1000n,
        currency: "PLN",
        payee: "Price Hiked SaaS",
      },
      {
        id: "00000000-0000-4000-8000-000000000202",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-02-20",
        amountMinor: -1000n,
        currency: "PLN",
        payee: "Price Hiked SaaS",
      },
      {
        id: "00000000-0000-4000-8000-000000000203",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-03-20",
        amountMinor: -1000n,
        currency: "PLN",
        payee: "Price Hiked SaaS",
      },
      {
        id: "00000000-0000-4000-8000-000000000204",
        scopeId: scopeA,
        visibility: "shared",
        paymentMethodId: null,
        bookedOn: "2026-04-20",
        amountMinor: -1070n, // +7% hike
        currency: "PLN",
        payee: "Price Hiked SaaS",
      },
    ]);

    expect(proposals.map((p) => p.payee).sort()).toEqual([
      "Ascending Boundary",
      "Price Hiked SaaS",
    ]);

    const asc = proposals.find((p) => p.payee === "Ascending Boundary")!;
    expect(asc.amountMinor).toBe(1000n);
    expect(asc.occurrenceCount).toBe(3);

    const hiked = proposals.find((p) => p.payee === "Price Hiked SaaS")!;
    expect(hiked.amountMinor).toBe(1000n);
    expect(hiked.occurrenceCount).toBe(3);
    expect(hiked.transactionIds).not.toContain(
      "00000000-0000-4000-8000-000000000204",
    );
  });

  it("computes alert windows: [30, 7, 1] for yearly renewal & card expiry, [1] only for monthly/quarterly/weekly", () => {
    // Yearly renewal due 2026-06-30
    expect(
      computeSubscriptionAlertWindows("yearly", "2026-06-30", "2026-05-30"),
    ).toEqual([]);
    expect(
      computeSubscriptionAlertWindows("yearly", "2026-06-30", "2026-05-31"),
    ).toEqual([30]);
    expect(
      computeSubscriptionAlertWindows("yearly", "2026-06-30", "2026-06-23", [30]),
    ).toEqual([7]);
    expect(
      computeSubscriptionAlertWindows("yearly", "2026-06-30", "2026-06-29", [
        30, 7,
      ]),
    ).toEqual([1]);
    expect(
      computeSubscriptionAlertWindows("yearly", "2026-06-30", "2026-06-29", [
        30, 7, 1,
      ]),
    ).toEqual([]);

    // Card expiry 2026-06 -> valid through 2026-06-30
    expect(computeCardExpiryAlertWindows("2026-06", "2026-05-30")).toEqual([]);
    expect(computeCardExpiryAlertWindows("2026-06", "2026-05-31")).toEqual([30]);
    expect(computeCardExpiryAlertWindows("2026-06", "2026-06-23", [30])).toEqual(
      [7],
    );
    expect(
      computeCardExpiryAlertWindows("2026-06", "2026-06-29", [30, 7]),
    ).toEqual([1]);

    // Monthly / quarterly / weekly: 1 day only
    for (const cadence of ["monthly", "quarterly", "weekly"] as const) {
      expect(
        computeSubscriptionAlertWindows(cadence, "2026-06-30", "2026-05-31"),
      ).toEqual([]);
      expect(
        computeSubscriptionAlertWindows(cadence, "2026-06-30", "2026-06-23"),
      ).toEqual([]);
      expect(
        computeSubscriptionAlertWindows(cadence, "2026-06-30", "2026-06-29"),
      ).toEqual([1]);
    }
  });
});

describe("M2-08 · Subscriptions, Card-Loss Impact, Multi-Currency FX, Recurring Proposals, Alerts & Worker Integration", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;

  const origin = "http://localhost:3208";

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
  let ownerCtx: Ctx;
  let memberCtx: Ctx;

  let sharedScopeId: Id;
  let sharedAccId: Id;
  let ownerPrivAccId: Id;
  let memberPrivAccId: Id;
  let cardAId: Id;
  let cardBId: Id;
  let archivedCardId: Id;
  let ownerPrivCardId: Id;
  let memberPrivCardId: Id;

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `m208-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M208Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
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

  function authedWriteHeaders(
    user: TestUser,
    idempotencyKey = `m208-${crypto.randomUUID()}`,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": idempotencyKey,
      "content-type": "application/json",
    };
  }

  function authedEmptyWriteHeaders(
    user: TestUser,
    idempotencyKey = `m208-${crypto.randomUUID()}`,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": idempotencyKey,
    };
  }

  function authedReadHeaders(user: TestUser): Record<string, string> {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  async function setWorkspaceModules(modules: string[]): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: authedWriteHeaders(ownerA),
      payload: { enabledModules: modules },
    });
    expect(res.statusCode).toBe(200);
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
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
    await app.ready();

    ownerA = await signUpSession("Owner Subs");
    memberB = await signUpSession("Member Subs");
    viewerC = await signUpSession("Viewer Subs");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Subs Vault",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ownerCtx = hh.ctx;
    sharedScopeId = hh.sharedScopeId;

    const invB = await invite(ownerCtx, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    memberCtx = {
      workspace_id: workspaceId,
      user_id: memberB.userId,
      role: "member",
    };

    const invC = await invite(ownerCtx, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    await setWorkspaceModules(["subscriptions_cards", "household"]);

    const createAcc = async (
      user: TestUser,
      name: string,
      visibility: "shared" | "private",
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: authedWriteHeaders(user),
        payload: {
          name,
          kind: "checking",
          currency: "PLN",
          visibility,
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { account: { id: Id } }).account.id;
    };

    sharedAccId = await createAcc(ownerA, "Shared Main", "shared");
    ownerPrivAccId = await createAcc(ownerA, "Owner Private", "private");
    memberPrivAccId = await createAcc(memberB, "Member Private", "private");

    // Seed payment methods via M2-07 saveMethod
    await withScope(
      ownerCtx,
      async (tx) => {
        cardAId = await saveMethod(tx, {
          label: "Shared Visa Primary",
          accountId: sharedAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0042",
          expiryMonth: "2026-06",
        });
        cardBId = await saveMethod(tx, {
          label: "Shared Virtual Backup",
          accountId: sharedAccId,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "9911",
          expiryMonth: "2028-02",
        });
        archivedCardId = await saveMethod(tx, {
          label: "Retired Card",
          accountId: sharedAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "7777",
          expiryMonth: "2027-01",
        });
        ownerPrivCardId = await saveMethod(tx, {
          label: "Owner Private Card",
          accountId: ownerPrivAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "1234",
          expiryMonth: "2027-05",
        });
      },
      { pool: appPool },
    );

    await withScope(
      memberCtx,
      async (tx) => {
        memberPrivCardId = await saveMethod(tx, {
          label: "Member Private Card",
          accountId: memberPrivAccId,
          kind: "physical",
          ownerId: memberB.userId,
          last4: "5678",
          expiryMonth: "2027-09",
        });
      },
      { pool: appPool },
    );

    // Archive retired card
    const archRes = await app.inject({
      method: "POST",
      url: `/api/v1/payment-methods/${archivedCardId}/archive`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(archRes.statusCode).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 30_000);

  it("includes annual renewal and excludes cancelled/paused items in card impact(): 1000n/monthly + 12000n/yearly + cancelled => [2000n, 24000n]", async () => {
    const monthlyRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: cardAId,
        payee: "Music Stream",
        label: "Music Stream Monthly",
        amountMinor: "1000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 31,
        nextDueOn: "2026-03-31",
      },
    });
    expect(monthlyRes.statusCode).toBe(201);
    const monthlyId = (monthlyRes.json() as { subscription: { id: Id } })
      .subscription.id;

    const yearlyRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: cardAId,
        payee: "Cloud Backup Annual",
        label: "Cloud Backup Annual",
        amountMinor: "12000",
        currency: "PLN",
        cadence: "yearly",
        anchorDay: 30,
        anchorMonth: 6,
        nextDueOn: "2026-06-30",
      },
    });
    expect(yearlyRes.statusCode).toBe(201);
    const yearlyId = (yearlyRes.json() as { subscription: { id: Id } })
      .subscription.id;

    const cancelledCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: cardAId,
        payee: "Old News Sub",
        label: "Old News Sub",
        amountMinor: "5000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 15,
        nextDueOn: "2026-03-15",
      },
    });
    expect(cancelledCreateRes.statusCode).toBe(201);
    const cancelledId = (
      cancelledCreateRes.json() as { subscription: { id: Id } }
    ).subscription.id;

    const cancelRes = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${cancelledId}/cancel`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(
      (cancelRes.json() as { subscription: { status: string; cancelledAt: string | null } })
        .subscription.status,
    ).toBe("cancelled");

    const pausedCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: cardAId,
        payee: "Gym Paused",
        label: "Gym Paused",
        amountMinor: "9900",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 1,
        nextDueOn: "2026-04-01",
        status: "paused",
      },
    });
    expect(pausedCreateRes.statusCode).toBe(201);

    // Direct domain contract impact(tx, cardAId, asOf)
    const directImpact = await withScope(
      ownerCtx,
      async (tx) => impact(tx, cardAId, "2026-03-15"),
      { pool: appPool },
    );
    expect([directImpact.monthly, directImpact.annual]).toEqual([2000n, 24000n]);
    expect(directImpact.active).toHaveLength(2);
    expect(new Set(directImpact.active)).toEqual(new Set([monthlyId, yearlyId]));
    expect(directImpact.baseCurrency).toBe("PLN");
    expect(directImpact.valuationDate).toBe("2026-03-15");

    // HTTP endpoint GET /api/v1/payment-methods/:id/impact
    const httpImpactRes = await app.inject({
      method: "GET",
      url: `/api/v1/payment-methods/${cardAId}/impact?asOf=2026-03-15`,
      headers: authedReadHeaders(ownerA),
    });
    expect(httpImpactRes.statusCode).toBe(200);
    const httpImpact = httpImpactRes.json() as {
      monthlyMinor: string;
      annualMinor: string;
      activeIds: string[];
      baseCurrency: string;
      valuationDate: string;
      items: Array<{ id: string }>;
    };
    expect([BigInt(httpImpact.monthlyMinor), BigInt(httpImpact.annualMinor)]).toEqual([
      2000n,
      24000n,
    ]);
    expect(new Set(httpImpact.activeIds)).toEqual(new Set([monthlyId, yearlyId]));
    expect(httpImpact.baseCurrency).toBe("PLN");
    expect(httpImpact.valuationDate).toBe("2026-03-15");
    expect(httpImpact.items).toHaveLength(2);
  });

  it("converts multi-currency subscriptions via FX with explicit valuationDate and fails closed when FX is missing", async () => {
    const fxCardId = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Multi-FX Card",
          accountId: sharedAccId,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "4455",
          expiryMonth: "2027-12",
        }),
      { pool: appPool },
    );

    const eurSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: fxCardId,
        payee: "Hetzner Cloud",
        label: "Hetzner Server",
        amountMinor: "1000", // 10.00 EUR
        currency: "EUR",
        cadence: "monthly",
        anchorDay: 10,
        nextDueOn: "2026-04-10",
      },
    });
    expect(eurSubRes.statusCode).toBe(201);

    const plnSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: fxCardId,
        payee: "Local ISP",
        label: "Local ISP",
        amountMinor: "5000", // 50.00 PLN
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 10,
        nextDueOn: "2026-04-10",
      },
    });
    expect(plnSubRes.statusCode).toBe(201);

    // Without any EUR/PLN quote in DB, impact() MUST fail closed (MISSING_FIX), never 1:1
    await expect(
      withScope(ownerCtx, async (tx) => impact(tx, fxCardId, "2026-03-15"), {
        pool: appPool,
      }),
    ).rejects.toMatchObject({ code: "MISSING_FIX", statusCode: 422 });

    // Seed official EUR/PLN = 4.25 fixing on 2026-03-13 (Friday before Sunday 2026-03-15)
    await upsertMarketQuote(adminPool, {
      source: "nbp:a",
      tableNumber: "051/A/NBP/2026",
      instrument: "EUR/PLN",
      currency: "PLN",
      effectiveDay: "2026-03-13",
      at: "2026-03-13T12:00:00.000Z",
      basis: "fixing",
      value: { n: 425n, d: 100n },
    });

    const converted = await withScope(
      ownerCtx,
      async (tx) => impact(tx, fxCardId, "2026-03-15"),
      { pool: appPool },
    );
    // 1000n EUR * 4.25 = 4250n PLN + 5000n PLN = 9250n PLN/month, 111000n PLN/year
    expect([converted.monthly, converted.annual]).toEqual([9250n, 111000n]);
    expect(converted.valuationDate).toBe("2026-03-15");
    expect(converted.fxEffectiveDay).toBe("2026-03-13");
    const eurItem = converted.items.find((i) => i.currency === "EUR")!;
    expect(eurItem.baseMonthlyMinor).toBe(4250n);
    expect(eurItem.fxEffectiveDay).toBe("2026-03-13");
  });

  it("proposes recurring expenses without auto-creating subscriptions, and enforces active same-scope paymentMethodId on confirm", async () => {
    const postExpense = async (bookedOn: string, amountMinor: string, payee: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: authedWriteHeaders(ownerA),
        payload: {
          accountId: sharedAccId,
          bookedOn,
          amountMinor,
          payee,
          title: `Charge ${payee}`,
          paymentMethodId: cardBId,
        },
      });
      expect(res.statusCode).toBe(201);
    };

    // 3 valid occurrences within ±3 days and ±5%
    await postExpense("2026-01-12", "-2999", "StreamFlix PL");
    await postExpense("2026-02-14", "-3100", "StreamFlix PL"); // +2d, +3.37%
    await postExpense("2026-03-10", "-2900", "StreamFlix PL"); // -2d, -3.30%

    // Only 2 occurrences -> must NOT be proposed
    await postExpense("2026-01-08", "-1900", "TwoShot SaaS");
    await postExpense("2026-02-08", "-1900", "TwoShot SaaS");

    // 3 occurrences with +4 days drift -> must NOT be proposed
    await postExpense("2026-01-05", "-4000", "Drifting Utility");
    await postExpense("2026-02-09", "-4000", "Drifting Utility"); // +4d
    await postExpense("2026-03-05", "-4000", "Drifting Utility");

    // 3 occurrences with +6% amount drift -> must NOT be proposed
    await postExpense("2026-01-06", "-10000", "Variable Grocer");
    await postExpense("2026-02-06", "-10000", "Variable Grocer");
    await postExpense("2026-03-06", "-10600", "Variable Grocer"); // +6%

    const beforeSubs = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions?view=ours",
      headers: authedReadHeaders(ownerA),
    });
    expect(beforeSubs.statusCode).toBe(200);
    const beforeCount = (
      beforeSubs.json() as { subscriptions: Array<{ payee: string }> }
    ).subscriptions.filter((s) => s.payee === "StreamFlix PL").length;
    expect(beforeCount).toBe(0);

    const suggRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/suggestions?view=ours",
      headers: authedReadHeaders(ownerA),
    });
    expect(suggRes.statusCode).toBe(200);
    const suggestions = (
      suggRes.json() as {
        proposals: Array<{
          payee: string;
          cadence: string;
          amountMinor: string;
          currency: string;
          anchorDay: number;
          nextDueOn: string;
          occurrenceCount: number;
        }>;
      }
    ).proposals;

    expect(suggestions.map((p) => p.payee)).toEqual(["StreamFlix PL"]);
    const proposal = suggestions[0]!;
    expect(proposal.cadence).toBe("monthly");
    expect(proposal.occurrenceCount).toBe(3);

    // Strictly proposal-only: public.subscriptions STILL has 0 StreamFlix rows!
    const afterSuggSubs = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions?view=ours",
      headers: authedReadHeaders(ownerA),
    });
    expect(
      (
        afterSuggSubs.json() as { subscriptions: Array<{ payee: string }> }
      ).subscriptions.filter((s) => s.payee === "StreamFlix PL"),
    ).toHaveLength(0);

    // Confirming with ARCHIVED card -> rejected (409 PAYMENT_METHOD_ARCHIVED)
    const archivedConfirm = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: archivedCardId,
        payee: proposal.payee,
        label: proposal.payee,
        amountMinor: proposal.amountMinor,
        currency: proposal.currency,
        cadence: proposal.cadence,
        anchorDay: proposal.anchorDay,
        nextDueOn: proposal.nextDueOn,
        source: "detected",
      },
    });
    expect(archivedConfirm.statusCode).toBe(409);
    expect((archivedConfirm.json() as { code: string }).code).toBe(
      "PAYMENT_METHOD_ARCHIVED",
    );

    // Confirming using another user's private payment method -> rejected (404 under RLS)
    const crossUserConfirm = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: memberPrivCardId,
        payee: proposal.payee,
        label: proposal.payee,
        amountMinor: proposal.amountMinor,
        currency: proposal.currency,
        cadence: proposal.cadence,
        anchorDay: proposal.anchorDay,
        nextDueOn: proposal.nextDueOn,
        source: "detected",
      },
    });
    expect(crossUserConfirm.statusCode).toBe(404);

    // Confirming with active same-scope cardB -> succeeds (201)
    const okConfirm = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: cardBId,
        payee: proposal.payee,
        label: proposal.payee,
        amountMinor: proposal.amountMinor,
        currency: proposal.currency,
        cadence: proposal.cadence,
        anchorDay: proposal.anchorDay,
        nextDueOn: proposal.nextDueOn,
        source: "detected",
      },
    });
    expect(okConfirm.statusCode).toBe(201);

    // Confirmed payee is no longer re-proposed
    const suggAfter = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/suggestions?view=ours",
      headers: authedReadHeaders(ownerA),
    });
    expect(
      (suggAfter.json() as { proposals: Array<{ payee: string }> }).proposals,
    ).toEqual([]);
  });

  it("emits renewal/expiry alerts once per window (30/7/1 for yearly & card expiry, 1d for monthly), cancels stale pending alerts on method reassignment, and updates both cards' impact()", async () => {
    const alertCardOld = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Alert Old Card",
          accountId: sharedAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "3131",
          expiryMonth: "2026-07", // valid through 2026-07-31 -> 30d = 2026-07-01, 7d = 2026-07-24, 1d = 2026-07-30
        }),
      { pool: appPool },
    );
    const alertCardNew = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Alert New Card",
          accountId: sharedAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "8282",
          expiryMonth: "2029-12",
        }),
      { pool: appPool },
    );

    const yearlySubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: alertCardOld,
        payee: "Domain Registrar Annual",
        label: "Domain Registrar Annual",
        amountMinor: "24000",
        currency: "PLN",
        cadence: "yearly",
        anchorDay: 31,
        anchorMonth: 7,
        nextDueOn: "2026-07-31",
      },
    });
    expect(yearlySubRes.statusCode).toBe(201);
    const yearlySub = (
      yearlySubRes.json() as { subscription: { id: Id; revision: string } }
    ).subscription;

    const monthlySubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: alertCardOld,
        payee: "Monthly VPS",
        label: "Monthly VPS",
        amountMinor: "3000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 31,
        nextDueOn: "2026-07-31",
      },
    });
    expect(monthlySubRes.statusCode).toBe(201);
    const monthlySub = (
      monthlySubRes.json() as { subscription: { id: Id; revision: string } }
    ).subscription;

    // 31 days before (2026-06-30): 0 alerts for these items
    const eval31 = await withScope(
      ownerCtx,
      async (tx) =>
        evaluateSubscriptionAlerts(tx, "2026-06-30", {
          scopeIds: [sharedScopeId],
        }),
      { pool: appPool },
    );
    const relevant31 = eval31.insertedAlerts.filter(
      (a) =>
        a.subscriptionId === yearlySub.id ||
        a.subscriptionId === monthlySub.id ||
        a.paymentMethodId === alertCardOld,
    );
    expect(relevant31).toHaveLength(0);

    // 30 days before (2026-07-01): yearly renewal [30] + card expiry [30]; monthly gets NONE!
    const eval30 = await withScope(
      ownerCtx,
      async (tx) =>
        evaluateSubscriptionAlerts(tx, "2026-07-01", {
          scopeIds: [sharedScopeId],
        }),
      { pool: appPool },
    );
    expect(
      eval30.insertedAlerts
        .filter((a) => a.subscriptionId === yearlySub.id)
        .map((a) => a.windowDays),
    ).toEqual([30]);
    expect(
      eval30.insertedAlerts
        .filter(
          (a) =>
            a.alertKind === "card_expiry" && a.paymentMethodId === alertCardOld,
        )
        .map((a) => a.windowDays),
    ).toEqual([30]);
    expect(
      eval30.insertedAlerts.filter((a) => a.subscriptionId === monthlySub.id),
    ).toHaveLength(0);

    // Idempotency: running again on 2026-07-01 inserts 0 duplicates
    const eval30Again = await withScope(
      ownerCtx,
      async (tx) =>
        evaluateSubscriptionAlerts(tx, "2026-07-01", {
          scopeIds: [sharedScopeId],
        }),
      { pool: appPool },
    );
    expect(
      eval30Again.insertedAlerts.filter(
        (a) =>
          a.subscriptionId === yearlySub.id ||
          (a.alertKind === "card_expiry" && a.paymentMethodId === alertCardOld),
      ),
    ).toHaveLength(0);

    // 7 days before (2026-07-24) via M2-04 enqueue + runJob (tresorium_worker)
    const jobRecord = await enqueueJob(
      SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND,
      sharedScopeId,
      "2026-07-24",
      {
        ctx: ownerCtx,
        pool: appPool,
        visibility: "shared",
      },
    );
    const runRes = await runJobWithResult(jobRecord.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND]:
          createSubscriptionsRecurringJobHandler(),
      },
    });
    expect(runRes.outcome).toBe("completed");
    expect(runRes.effectApplied).toBe(true);

    // 1 day before (2026-07-30): yearly gets [1], card expiry gets [1], monthly finally gets [1]
    const eval1 = await withScope(
      ownerCtx,
      async (tx) =>
        evaluateSubscriptionAlerts(tx, "2026-07-30", {
          scopeIds: [sharedScopeId],
        }),
      { pool: appPool },
    );
    expect(
      eval1.insertedAlerts
        .filter((a) => a.subscriptionId === yearlySub.id)
        .map((a) => a.windowDays),
    ).toEqual([1]);
    expect(
      eval1.insertedAlerts
        .filter((a) => a.subscriptionId === monthlySub.id)
        .map((a) => a.windowDays),
    ).toEqual([1]);
    expect(
      eval1.insertedAlerts
        .filter(
          (a) =>
            a.alertKind === "card_expiry" && a.paymentMethodId === alertCardOld,
        )
        .map((a) => a.windowDays),
    ).toEqual([1]);

    // Verify all windows emitted for yearlySub = [30, 7, 1], monthlySub = [1], alertCardOld = [30, 7, 1]
    const alertsRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/alerts?view=ours&asOf=2026-07-30",
      headers: authedReadHeaders(ownerA),
    });
    expect(alertsRes.statusCode).toBe(200);
    const allAlerts = (
      alertsRes.json() as {
        alerts: Array<{
          alertKind: string;
          subscriptionId: string | null;
          paymentMethodId: string | null;
          windowDays: number;
          status: string;
        }>;
      }
    ).alerts;
    expect(
      allAlerts
        .filter((a) => a.subscriptionId === yearlySub.id)
        .map((a) => a.windowDays)
        .sort((a, b) => b - a),
    ).toEqual([30, 7, 1]);
    expect(
      allAlerts
        .filter((a) => a.subscriptionId === monthlySub.id)
        .map((a) => a.windowDays),
    ).toEqual([1]);
    expect(
      allAlerts
        .filter(
          (a) =>
            a.alertKind === "card_expiry" && a.paymentMethodId === alertCardOld,
        )
        .map((a) => a.windowDays)
        .sort((a, b) => b - a),
    ).toEqual([30, 7, 1]);

    // Reassign yearlySub from alertCardOld -> alertCardNew via PATCH
    // Also check cross-scope reassignment is rejected (shared sub -> private card)
    const crossScopePatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${yearlySub.id}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        revision: yearlySub.revision,
        paymentMethodId: ownerPrivCardId,
      },
    });
    expect(crossScopePatch.statusCode).toBe(422);
    expect((crossScopePatch.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // Valid same-scope reassignment to alertCardNew
    const reassignRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${yearlySub.id}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        revision: yearlySub.revision,
        paymentMethodId: alertCardNew,
      },
    });
    expect(reassignRes.statusCode).toBe(200);

    // Verify old card impact dropped yearlySub (keeps only monthlySub: 3000n/mo, 36000n/yr)
    // and new card impact gained yearlySub (24000n/yr -> 2000n/mo, 24000n/yr)
    const [oldImpact, newImpact] = await withScope(
      ownerCtx,
      async (tx) =>
        Promise.all([
          impact(tx, alertCardOld, "2026-07-30"),
          impact(tx, alertCardNew, "2026-07-30"),
        ]),
      { pool: appPool },
    );
    expect(oldImpact.active).toEqual([monthlySub.id]);
    expect([oldImpact.monthly, oldImpact.annual]).toEqual([3000n, 36000n]);
    expect(newImpact.active).toEqual([yearlySub.id]);
    expect([newImpact.monthly, newImpact.annual]).toEqual([2000n, 24000n]);

    // Verify ALL stale pending alerts for yearlySub on alertCardOld were cancelled!
    const alertsAfterReassign = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/alerts?view=ours&asOf=2026-07-30&includeCancelled=true",
      headers: authedReadHeaders(ownerA),
    });
    expect(alertsAfterReassign.statusCode).toBe(200);
    const yearlyAlertsAfter = (
      alertsAfterReassign.json() as {
        alerts: Array<{
          subscriptionId: string | null;
          paymentMethodId: string | null;
          status: string;
          cancelledAt: string | null;
        }>;
      }
    ).alerts.filter((a) => a.subscriptionId === yearlySub.id);
    expect(yearlyAlertsAfter).toHaveLength(3);
    for (const stale of yearlyAlertsAfter) {
      expect(stale.paymentMethodId).toBe(alertCardOld);
      expect(stale.status).toBe("cancelled");
      expect(stale.cancelledAt).not.toBeNull();
    }
  });

  it("enforces card-secret rejection (422), viewer read-only (403), module disable without erasure (403 MODULE_DISABLED), worker epoch/module gates, scope isolation, and audit chain integrity", async () => {
    // 1. Card secret in payee / label / notes -> 422 CARD_SECRET_FORBIDDEN without echoing secret
    for (const [field, value] of [
      ["payee", "Netflix 4111 1111 1111 1111"],
      ["label", "Plan CVV 739"],
      ["notes", "PIN 8642 for renewal"],
    ] as const) {
      const secretRes = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: authedWriteHeaders(ownerA),
        payload: {
          paymentMethodId: cardBId,
          payee: field === "payee" ? value : "Safe Payee",
          label: field === "label" ? value : "Safe Label",
          amountMinor: "1500",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 10,
          nextDueOn: "2026-04-10",
          notes: field === "notes" ? value : null,
        },
      });
      expect(secretRes.statusCode, field).toBe(422);
      const bodyText = secretRes.body;
      expect((secretRes.json() as { code: string }).code, field).toBe(
        "CARD_SECRET_FORBIDDEN",
      );
      expect(bodyText, field).not.toContain("4111");
      expect(bodyText, field).not.toContain("739");
      expect(bodyText, field).not.toContain("8642");
    }

    // 2. Private subscription scope isolation: owner private sub invisible to memberB
    const privSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: ownerPrivCardId,
        payee: "Owner Secret SaaS",
        label: "Owner Secret SaaS",
        amountMinor: "4200",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 5,
        nextDueOn: "2026-04-05",
      },
    });
    expect(privSubRes.statusCode).toBe(201);
    const privSub = (
      privSubRes.json() as { subscription: { id: Id; revision: string } }
    ).subscription;

    const memberListRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions?view=all",
      headers: authedReadHeaders(memberB),
    });
    expect(memberListRes.statusCode).toBe(200);
    expect(
      (memberListRes.json() as { subscriptions: Array<{ id: Id }> }).subscriptions.some(
        (s) => s.id === privSub.id,
      ),
    ).toBe(false);

    // 3. Viewer role blocked from all writes (POST, PATCH, cancel) with 403
    const viewerPost = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(viewerC),
      payload: {
        paymentMethodId: cardBId,
        payee: "Viewer Attempt",
        label: "Viewer Attempt",
        amountMinor: "1000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 1,
        nextDueOn: "2026-04-01",
      },
    });
    expect(viewerPost.statusCode).toBe(403);

    const sharedList = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions?view=ours&status=active",
      headers: authedReadHeaders(ownerA),
    });
    const sharedSub = (
      sharedList.json() as {
        subscriptions: Array<{ id: Id; revision: string }>;
      }
    ).subscriptions[0]!;

    const viewerPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${sharedSub.id}`,
      headers: authedWriteHeaders(viewerC),
      payload: { revision: sharedSub.revision, label: "Hacked" },
    });
    expect(viewerPatch.statusCode).toBe(403);

    const viewerCancel = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sharedSub.id}/cancel`,
      headers: authedEmptyWriteHeaders(viewerC),
    });
    expect(viewerCancel.statusCode).toBe(403);

    // 4. Disable subscriptions_cards module -> blocks writes (403 MODULE_DISABLED) & worker job without erasing data
    const memberJobBeforeDemote = await enqueueJob(
      SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND,
      sharedScopeId,
      "2026-08-01",
      {
        ctx: memberCtx,
        pool: appPool,
        visibility: "shared",
      },
    );

    await setWorkspaceModules(["household"]);

    const disabledPost = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: cardBId,
        payee: "Blocked While Disabled",
        label: "Blocked While Disabled",
        amountMinor: "1000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 1,
        nextDueOn: "2026-04-01",
      },
    });
    expect(disabledPost.statusCode).toBe(403);
    expect((disabledPost.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const disabledPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${sharedSub.id}`,
      headers: authedWriteHeaders(ownerA),
      payload: { revision: sharedSub.revision, label: "Blocked Edit" },
    });
    expect(disabledPatch.statusCode).toBe(403);
    expect((disabledPatch.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Worker job enqueued while module was enabled is cancelled when module is disabled
    const disabledJobRun = await runJobWithResult(memberJobBeforeDemote.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND]:
          createSubscriptionsRecurringJobHandler(),
      },
    });
    expect(disabledJobRun.outcome).toBe("cancelled");
    expect(disabledJobRun.cancelReason).toBe("module_disabled");

    // Reads & impact STILL work cleanly without erasing data
    const readWhileDisabled = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions?view=all",
      headers: authedReadHeaders(ownerA),
    });
    expect(readWhileDisabled.statusCode).toBe(200);
    const readDisabledBody = readWhileDisabled.json() as {
      moduleEnabled: boolean;
      subscriptions: Array<{ id: Id }>;
    };
    expect(readDisabledBody.moduleEnabled).toBe(false);
    expect(readDisabledBody.subscriptions.length).toBeGreaterThanOrEqual(4);

    // Cancel STILL works cleanly when module is disabled
    const cancelWhileDisabled = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${privSub.id}/cancel`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(cancelWhileDisabled.statusCode).toBe(200);

    // Re-enable module and verify epoch gate on worker job after member role demotion
    await setWorkspaceModules(["subscriptions_cards", "household"]);
    const memberJobForEpoch = await enqueueJob(
      SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND,
      sharedScopeId,
      "2026-08-02",
      {
        ctx: memberCtx,
        pool: appPool,
        visibility: "shared",
      },
    );
    await changeMemberRole(ownerCtx, memberB.userId, "viewer", {
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    const staleEpochRun = await runJobWithResult(memberJobForEpoch.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND]:
          createSubscriptionsRecurringJobHandler(),
      },
    });
    expect(staleEpochRun.outcome).toBe("cancelled");

    // 5. Verify tamper-evident audit chain contains subscription events and verifies cleanly
    const auditChain = await verifyAuditChain({ db: auditPool, keyring });
    expect(auditChain.ok).toBe(true);
    const auditActions = await auditPool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_events WHERE action LIKE 'subscription.%'`,
    );
    const actionSet = new Set(auditActions.rows.map((r) => r.action));
    expect(actionSet.has("subscription.create")).toBe(true);
    expect(actionSet.has("subscription.update")).toBe(true);
    expect(actionSet.has("subscription.cancel")).toBe(true);

    // Ensure direct core functions exported properly
    expect(typeof createSubscription).toBe("function");
    expect(typeof updateSubscription).toBe("function");
    expect(typeof cancelSubscription).toBe("function");
    expect(ValidationError).toBeDefined();
  });

  it("enforces FX basis='fixing', 14-day lookback, freshest fx_snapshots preference, tiny foreign-currency 0n rounding, and live HTTP fix() without stale-quote short-circuit", async () => {
    const staleCardId = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Freshness & Tiny FX Card",
          accountId: sharedAccId,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "6161",
          expiryMonth: "2028-10",
        }),
      { pool: appPool },
    );

    const usdSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: staleCardId,
        payee: "US Dev Tools",
        label: "US Dev Tools",
        amountMinor: "1000", // 10.00 USD
        currency: "USD",
        cadence: "monthly",
        anchorDay: 15,
        nextDueOn: "2026-04-15",
      },
    });
    expect(usdSubRes.statusCode).toBe(201);

    // 1. Seed a stale 2024 fixing AND a same-day non-fixing ('raw') quote: BOTH must be rejected by impact()
    await upsertMarketQuote(adminPool, {
      source: "nbp:a",
      tableNumber: "005/A/NBP/2024",
      instrument: "USD/PLN",
      currency: "PLN",
      effectiveDay: "2024-01-10",
      at: "2024-01-10T12:00:00.000Z",
      basis: "fixing",
      value: { n: 350n, d: 100n },
    });
    await upsertMarketQuote(adminPool, {
      source: "live:raw",
      tableNumber: null,
      instrument: "USD/PLN",
      currency: "PLN",
      effectiveDay: "2026-03-15",
      at: "2026-03-15T10:00:00.000Z",
      basis: "raw",
      value: { n: 500n, d: 100n },
    });

    await expect(
      withScope(ownerCtx, async (tx) => impact(tx, staleCardId, "2026-03-15"), {
        pool: appPool,
      }),
    ).rejects.toMatchObject({ code: "MISSING_FIX", statusCode: 422 });

    // 2. Seed a 2026-03-10 market_quotes fixing (4.00) AND a fresher 2026-03-14 fx_snapshots fixing (4.10):
    //    impact() must prefer the fresher 2026-03-14 fx_snapshots fixing!
    await upsertMarketQuote(adminPool, {
      source: "nbp:a",
      tableNumber: "048/A/NBP/2026",
      instrument: "USD/PLN",
      currency: "PLN",
      effectiveDay: "2026-03-10",
      at: "2026-03-10T12:00:00.000Z",
      basis: "fixing",
      value: { n: 400n, d: 100n },
    });
    await withScope(
      ownerCtx,
      async (tx) => {
        await recordFxSnapshot(
          tx,
          {
            workspace_id: workspaceId,
            scope_id: sharedScopeId,
            owner_user_id: ownerA.userId,
            visibility: "shared",
          },
          {
            sourceMoney: { minor: 1000n, currency: "USD" },
            requestedDay: "2026-03-14",
            mode: "ledger",
            quote: {
              instrument: "USD/PLN",
              currency: "PLN",
              value: { n: 410n, d: 100n },
              at: "2026-03-14T12:00:00.000Z",
              source: "nbp:a",
              basis: "fixing",
              effectiveDay: "2026-03-14",
              tableNumber: "052/A/NBP/2026",
            },
          },
        );
      },
      { pool: appPool },
    );

    const fresherImpact = await withScope(
      ownerCtx,
      async (tx) => impact(tx, staleCardId, "2026-03-15"),
      { pool: appPool },
    );
    expect([fresherImpact.monthly, fresherImpact.annual]).toEqual([
      4100n,
      49200n,
    ]);
    expect(fresherImpact.fxEffectiveDay).toBe("2026-03-14");

    // 3. Tiny foreign-currency subscriptions that round to 0n monthly must NOT crash
    const tinyCardId = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Tiny Foreign FX Card",
          accountId: sharedAccId,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "0001",
          expiryMonth: "2028-11",
        }),
      { pool: appPool },
    );

    const krwSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: tinyCardId,
        payee: "Korean Micro Fee",
        label: "Korean Micro Fee",
        amountMinor: "1", // 1 KRW (scale 0) -> 0.0028 PLN = 0n monthly, 12 KRW = 0.0336 PLN = 3n annual
        currency: "KRW",
        cadence: "monthly",
        anchorDay: 1,
        nextDueOn: "2026-04-01",
      },
    });
    expect(krwSubRes.statusCode).toBe(201);
    const krwSubId = (krwSubRes.json() as { subscription: { id: Id } })
      .subscription.id;

    const vndSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        paymentMethodId: tinyCardId,
        payee: "Vietnam Micro Annual",
        label: "Vietnam Micro Annual",
        amountMinor: "1", // 1 VND (scale 0) -> 0n monthly AND 0n annual
        currency: "VND",
        cadence: "yearly",
        anchorDay: 1,
        anchorMonth: 4,
        nextDueOn: "2026-04-01",
      },
    });
    expect(vndSubRes.statusCode).toBe(201);
    const vndSubId = (vndSubRes.json() as { subscription: { id: Id } })
      .subscription.id;

    await upsertMarketQuote(adminPool, {
      source: "nbp:a",
      tableNumber: "051/A/NBP/2026",
      instrument: "KRW/PLN",
      currency: "PLN",
      effectiveDay: "2026-03-13",
      at: "2026-03-13T12:00:00.000Z",
      basis: "fixing",
      value: { n: 28n, d: 10000n },
    });
    await upsertMarketQuote(adminPool, {
      source: "nbp:a",
      tableNumber: "051/A/NBP/2026",
      instrument: "VND/PLN",
      currency: "PLN",
      effectiveDay: "2026-03-13",
      at: "2026-03-13T12:00:00.000Z",
      basis: "fixing",
      value: { n: 15n, d: 1000000n },
    });

    const tinyImpact = await withScope(
      ownerCtx,
      async (tx) => impact(tx, tinyCardId, "2026-03-15"),
      { pool: appPool },
    );
    expect([tinyImpact.monthly, tinyImpact.annual]).toEqual([0n, 3n]);
    expect(new Set(tinyImpact.active)).toEqual(new Set([krwSubId, vndSubId]));

    // 4. HTTP GET /api/v1/payment-methods/:id/impact with injected fxOptions:
    //    must invoke fix() (never short-circuited by stale 2024 DB quote) and record market_gaps on missing currency
    const providerCalls: string[] = [];
    const mockNbpProvider: PriceProvider = {
      async spot() {
        throw new Error("spot not used in ledger mode");
      },
      async history(instrument, currency) {
        providerCalls.push(`${instrument}->${currency}`);
        if (instrument === "CHF" && currency === "PLN") {
          return [
            {
              instrument: "CHF/PLN",
              currency: "PLN",
              value: { n: 450n, d: 100n },
              at: "2026-03-13T12:00:00.000Z",
              source: "nbp:a",
              basis: "fixing",
            },
          ];
        }
        return [];
      },
    };
    const emptyEcbProvider: PriceProvider = {
      async spot() {
        throw new Error("spot not used");
      },
      async history() {
        return [];
      },
    };

    const fxApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      fxOptions: {
        nbpProvider: mockNbpProvider,
        ecbProvider: emptyEcbProvider,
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
    await fxApp.ready();

    try {
      const chfCardId = await withScope(
        ownerCtx,
        async (tx) =>
          saveMethod(tx, {
            label: "Swiss CHF Card",
            accountId: sharedAccId,
            kind: "virtual",
            ownerId: ownerA.userId,
            last4: "7171",
            expiryMonth: "2028-12",
          }),
        { pool: appPool },
      );

      // Seed a STALE 2024 CHF/PLN fixing (3.00) in DB — must NOT short-circuit live fix()!
      await upsertMarketQuote(adminPool, {
        source: "nbp:a",
        tableNumber: "005/A/NBP/2024",
        instrument: "CHF/PLN",
        currency: "PLN",
        effectiveDay: "2024-01-10",
        at: "2024-01-10T12:00:00.000Z",
        basis: "fixing",
        value: { n: 300n, d: 100n },
      });

      const chfSubRes = await fxApp.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: authedWriteHeaders(ownerA),
        payload: {
          paymentMethodId: chfCardId,
          payee: "Proton Unlimited",
          label: "Proton Unlimited",
          amountMinor: "1000", // 10.00 CHF * 4.50 = 45.00 PLN (4500n)
          currency: "CHF",
          cadence: "monthly",
          anchorDay: 15,
          nextDueOn: "2026-04-15",
        },
      });
      expect(chfSubRes.statusCode).toBe(201);

      const httpChfRes = await fxApp.inject({
        method: "GET",
        url: `/api/v1/payment-methods/${chfCardId}/impact?asOf=2026-03-15`,
        headers: authedReadHeaders(ownerA),
      });
      expect(httpChfRes.statusCode).toBe(200);
      expect(providerCalls).toContain("CHF->PLN");
      const httpChfBody = httpChfRes.json() as {
        monthlyMinor: string;
        annualMinor: string;
        valuationDate: string;
        fxEffectiveDay: string;
      };
      expect([
        BigInt(httpChfBody.monthlyMinor),
        BigInt(httpChfBody.annualMinor),
      ]).toEqual([4500n, 54000n]);
      expect(httpChfBody.valuationDate).toBe("2026-03-15");
      expect(httpChfBody.fxEffectiveDay).toBe("2026-03-13");

      // Missing FX currency via HTTP fails closed with 422 MISSING_FIX and records a durable market_gaps entry
      const gapCardId = await withScope(
        ownerCtx,
        async (tx) =>
          saveMethod(tx, {
            label: "Missing FX Card",
            accountId: sharedAccId,
            kind: "virtual",
            ownerId: ownerA.userId,
            last4: "7272",
            expiryMonth: "2028-12",
          }),
        { pool: appPool },
      );
      const gapSubRes = await fxApp.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: authedWriteHeaders(ownerA),
        payload: {
          paymentMethodId: gapCardId,
          payee: "Japanese Sub",
          label: "Japanese Sub",
          amountMinor: "500",
          currency: "JPY",
          cadence: "monthly",
          anchorDay: 15,
          nextDueOn: "2026-04-15",
        },
      });
      expect(gapSubRes.statusCode).toBe(201);

      const gapImpactRes = await fxApp.inject({
        method: "GET",
        url: `/api/v1/payment-methods/${gapCardId}/impact?asOf=2026-03-15`,
        headers: authedReadHeaders(ownerA),
      });
      expect(gapImpactRes.statusCode).toBe(422);
      expect((gapImpactRes.json() as { code: string }).code).toBe("MISSING_FIX");

      const gapRows = await adminPool.query<{ from_currency: string; status: string }>(
        `SELECT from_currency, status
         FROM public.market_gaps
         WHERE from_currency = 'JPY'
           AND to_currency = 'PLN'
           AND requested_day = '2026-03-15'::date`,
      );
      expect(gapRows.rows).toHaveLength(1);
      expect(gapRows.rows[0]?.status).toBe("pending");
    } finally {
      await fxApp.close();
    }
  });

  it("prevents AB-BA deadlocks and stale pending alert resurrection under concurrent evaluateSubscriptionAlerts + cancel/reassign", async () => {
    const raceCardOld = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Race Old Card",
          accountId: sharedAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "9191",
          expiryMonth: "2026-09",
        }),
      { pool: appPool },
    );
    const raceCardNew = await withScope(
      ownerCtx,
      async (tx) =>
        saveMethod(tx, {
          label: "Race New Card",
          accountId: sharedAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "9292",
          expiryMonth: "2029-09",
        }),
      { pool: appPool },
    );

    // Run 6 concurrent rounds alternating cancel + evaluate and reassign + evaluate
    for (let round = 0; round < 6; round += 1) {
      const created = await withScope(
        ownerCtx,
        async (tx) =>
          createSubscription(tx, {
            paymentMethodId: raceCardOld,
            payee: `Race Sub ${round}`,
            label: `Race Sub ${round}`,
            amountMinor: 12000n,
            currency: "PLN",
            cadence: "yearly",
            anchorDay: 30,
            anchorMonth: 9,
            nextDueOn: "2026-09-30",
          }),
        { pool: appPool },
      );

      // Seed initial 30d alert so BOTH stale-alert cleanup AND new 7d/1d alert insertion compete with mutation
      await withScope(
        ownerCtx,
        async (tx) =>
          evaluateSubscriptionAlerts(tx, "2026-08-31", {
            scopeIds: [sharedScopeId],
          }),
        { pool: appPool },
      );

      if (round % 2 === 0) {
        // Concurrent evaluateSubscriptionAlerts (at 1d window) + cancelSubscription
        await Promise.all([
          withScope(
            ownerCtx,
            async (tx) =>
              evaluateSubscriptionAlerts(tx, "2026-09-29", {
                scopeIds: [sharedScopeId],
              }),
            { pool: appPool },
          ),
          withScope(
            ownerCtx,
            async (tx) => cancelSubscription(tx, created.id),
            { pool: appPool },
          ),
        ]);

        // Invariant: ZERO pending renewal alerts may remain for a cancelled subscription
        const pendingAfterCancel = await adminPool.query<{ id: string }>(
          `SELECT id
           FROM public.subscription_alerts
           WHERE subscription_id = $1::uuid
             AND status = 'pending'`,
          [created.id],
        );
        expect(pendingAfterCancel.rows).toHaveLength(0);
      } else {
        // Concurrent evaluateSubscriptionAlerts (at 1d window) + reassign to raceCardNew
        await Promise.all([
          withScope(
            ownerCtx,
            async (tx) =>
              evaluateSubscriptionAlerts(tx, "2026-09-29", {
                scopeIds: [sharedScopeId],
              }),
            { pool: appPool },
          ),
          withScope(
            ownerCtx,
            async (tx) =>
              updateSubscription(tx, created.id, {
                expectedRevision: BigInt(created.revision),
                paymentMethodId: raceCardNew,
              }),
            { pool: appPool },
          ),
        ]);

        // Invariant: ZERO pending renewal alerts may still point to the OLD card!
        const staleOldCardAlerts = await adminPool.query<{ id: string }>(
          `SELECT id
           FROM public.subscription_alerts
           WHERE subscription_id = $1::uuid
             AND payment_method_id = $2::uuid
             AND status = 'pending'`,
          [created.id, raceCardOld],
        );
        expect(staleOldCardAlerts.rows).toHaveLength(0);
      }
    }
  });
});
