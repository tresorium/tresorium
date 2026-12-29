import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebLocaleBundle } from "../locales.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type {
  ContributionResponseDto,
  GetRetirementLimitsResponseDto,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import type {
  ContributionYear,
  LimitResult,
  Wrapper,
} from "../../packages/core/src/ports.js";
import {
  evaluatePlWrapperLimit,
  groupContributionsByPerson,
  PL_TAX_WRAPPERS,
  plIkeWrapper,
  plIkzeWrapper,
  plOipeWrapper,
  plPpeWrapper,
  plPpkWrapper,
} from "../../packages/country-packs/pl/wrappers.js";
import { plCountryPack } from "../../packages/country-packs/pl/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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

describe("M3-12 · separate_payroll_limits (IKE, IKZE etat/JDG, OIPE, PPE, PPK)", () => {
  it("computes sample IKZE limits 100n / 150n with paid 120n -> expect(excess).toEqual([20n, 0n]) and verifies 2 IKZE profiles across 2024/2025/2026", () => {
    const wrappers: readonly Wrapper[] = plCountryPack.taxWrappers;
    expect(wrappers.length).toBeGreaterThanOrEqual(5);
    expect(PL_TAX_WRAPPERS.map((w) => w.id)).toEqual([
      "pl-ike",
      "pl-ikze",
      "pl-oipe",
      "pl-ppe",
      "pl-ppk",
    ]);

    // Sample limit check requested by brief: 100 / 150 with paid 120 -> [20n, 0n]
    const sampleInputs: readonly ContributionYear[] = [
      {
        year: 2026,
        kind: "ikze",
        employment: "employee",
        paid: { minor: 120n, currency: "PLN" },
        limitsOverride: { allowedMinor: 100n },
      },
      {
        year: 2026,
        kind: "ikze",
        employment: "self_employed",
        paid: { minor: 120n, currency: "PLN" },
        limitsOverride: { allowedMinor: 150n },
      },
    ];
    const sampleResults: LimitResult[] = sampleInputs.map((input) =>
      plIkzeWrapper.run(input),
    );
    const excess = sampleResults.map((r) => r.excess);
    expect(excess).toEqual([20n, 0n]);
    expect(sampleResults.map((r) => r.remaining)).toEqual([0n, 30n]);

    // Two IKZE profiles (employee vs self_employed) across two years (2025 & 2026) + 2024
    const ikze2025Employee = plIkzeWrapper.run({
      year: 2025,
      kind: "ikze",
      employment: "employee",
      paid: { minor: 1000000n, currency: "PLN" },
    });
    const ikze2025Self = plIkzeWrapper.run({
      year: 2025,
      kind: "ikze",
      employment: "self_employed",
      paid: { minor: 1000000n, currency: "PLN" },
    });
    const ikze2026Employee = plIkzeWrapper.run({
      year: 2026,
      kind: "ikze",
      employment: "employee",
      paid: { minor: 1150000n, currency: "PLN" },
    });
    const ikze2026Self = plIkzeWrapper.run({
      year: 2026,
      kind: "ikze",
      employment: "self_employed",
      paid: { minor: 1150000n, currency: "PLN" },
    });
    const ikze2024Employee = plIkzeWrapper.run({
      year: 2024,
      kind: "ikze",
      employment: "employee",
      paid: { minor: 0n, currency: "PLN" },
    });
    const ikze2024Self = plIkzeWrapper.run({
      year: 2024,
      kind: "ikze",
      employment: "self_employed",
      paid: { minor: 0n, currency: "PLN" },
    });

    expect(ikze2024Employee.allowed).toBe(938880n);
    expect(ikze2024Self.allowed).toBe(1408320n);
    expect(ikze2025Employee.allowed).toBe(1040760n);
    expect(ikze2025Employee.remaining).toBe(40760n);
    expect(ikze2025Employee.excess).toBe(0n);
    expect(ikze2025Self.allowed).toBe(1561140n);
    expect(ikze2025Self.remaining).toBe(561140n);

    expect(ikze2026Employee.allowed).toBe(1130400n);
    expect(ikze2026Employee.excess).toBe(19600n);
    expect(ikze2026Employee.remaining).toBe(0n);
    expect(ikze2026Self.allowed).toBe(1695600n);
    expect(ikze2026Self.remaining).toBe(545600n);
    expect(ikze2026Self.excess).toBe(0n);

    // IKE, OIPE, PPE additional statutory caps & citations
    const ike2026 = plIkeWrapper.run({
      year: 2026,
      kind: "ike",
      employment: "employee",
      paid: { minor: 2000000n, currency: "PLN" },
    });
    const oipe2026 = plOipeWrapper.run({
      year: 2026,
      kind: "oipe",
      employment: "employee",
      paid: { minor: 2826000n, currency: "PLN" },
    });
    const ppe2026 = plPpeWrapper.run({
      year: 2026,
      kind: "ppe",
      employment: "employee",
      paid: { minor: 1000000n, currency: "PLN" },
    });

    expect(ike2026.allowed).toBe(2826000n);
    expect(ike2026.source?.ruleKind).toBe("fixed_amount");
    expect(ike2026.source?.url).toContain("gov.pl/web/rodzina/ike");
    expect(oipe2026.allowed).toBe(2826000n);
    expect(oipe2026.remaining).toBe(0n);
    expect(oipe2026.source?.url).toContain("gov.pl/web/rodzina/oipe");
    expect(ppe2026.allowed).toBe(4239000n);
    expect(ppe2026.source?.url).toContain("gov.pl/web/rodzina/ppe");

    // PPE PaidBreakdown omitting `employee` (e.g. only employer basic paid) MUST count 0n toward dodatkowa cap
    const ppeEmployerOnly = plPpeWrapper.run({
      year: 2026,
      kind: "ppe",
      employment: "employee",
      paid: {
        total: { minor: 1000n, currency: "PLN" },
        employer: { minor: 1000n, currency: "PLN" },
      },
      limitsOverride: { allowedMinor: 500n },
    });
    expect(ppeEmployerOnly.paid).toBe(0n);
    expect(ppeEmployerOnly.excess).toBe(0n);
    expect(ppeEmployerOnly.remaining).toBe(500n);
    expect(ppeEmployerOnly.employerPaid).toBe(1000n);
  });

  it("returns MISSING_PAYROLL for PPK without payroll basis, enforces separate employee/employer caps against sum of period limits, and returns MISSING_LIMIT for unknown future years without copying rates", () => {
    // PPK without payroll basis -> MISSING_PAYROLL
    const missingPayroll = plPpkWrapper.run({
      year: 2026,
      kind: "ppk",
      employment: "employee",
      paid: { minor: 35000n, currency: "PLN" },
      payroll: null,
    });
    expect(missingPayroll.status).toBe("missing_payroll");
    expect(missingPayroll.code).toBe("MISSING_PAYROLL");
    expect(missingPayroll.allowed).toBeNull();
    expect(missingPayroll.periodLimitsSum).toBeNull();
    expect(missingPayroll.incompleteCoverage).toBe(true);

    const emptyPeriods = plPpkWrapper.run({
      year: 2026,
      kind: "ppk",
      employment: "employee",
      paid: { minor: 0n, currency: "PLN" },
      payroll: [],
    });
    expect(emptyPeriods.status).toBe("missing_payroll");
    expect(emptyPeriods.code).toBe("MISSING_PAYROLL");

    // Unknown future year (2027) MUST NOT copy 2026 rates -> MISSING_LIMIT
    for (const kind of ["ike", "ikze", "oipe", "ppe", "ppk"] as const) {
      const unknownYear = evaluatePlWrapperLimit({
        year: 2027,
        kind,
        employment: "employee",
        paid: { minor: 10000n, currency: "PLN" },
        payroll: kind === "ppk" ? { minor: 1000000n, currency: "PLN" } : null,
      });
      expect(unknownYear.status).toBe("missing_limit");
      expect(unknownYear.code).toBe("MISSING_LIMIT");
      expect(unknownYear.allowed).toBeNull();
      expect(unknownYear.remaining).toBeNull();
      expect(unknownYear.excess).toBeNull();
      expect(unknownYear.source).toBeNull();
    }

    // PPK per-period calculation with separate employee (max 4%) and employer (max 4%) caps:
    // Month 1: payroll 10,000.00 PLN (1,000,000 minor) -> employee max 40,000, employer max 40,000 (sum 80,000)
    //   employee paid 45,000 (4.5% -> 5,000 excess!), employer paid 15,000 (1.5% -> 25,000 remaining)
    // Month 2: payroll 12,000.00 PLN (1,200,000 minor) -> employee max 48,000, employer max 48,000 (sum 96,000)
    //   employee paid 24,000 (2.0%), employer paid 18,000 (1.5%)
    const ppkTwoMonths = plPpkWrapper.run({
      year: 2026,
      kind: "ppk",
      employment: "employee",
      paid: {
        total: { minor: 102000n, currency: "PLN" },
        employee: { minor: 69000n, currency: "PLN" },
        employer: { minor: 33000n, currency: "PLN" },
      },
      payroll: [
        {
          period: "2026-01",
          payrollMinor: 1000000n,
          employeePaidMinor: 45000n,
          employerPaidMinor: 15000n,
        },
        {
          period: "2026-02",
          payrollMinor: 1200000n,
          employeePaidMinor: 24000n,
          employerPaidMinor: 18000n,
        },
      ],
    });
    expect(ppkTwoMonths.status).toBe("ok");
    expect(ppkTwoMonths.code).toBeNull();
    expect(ppkTwoMonths.employeeAllowed).toBe(88000n);
    expect(ppkTwoMonths.employerAllowed).toBe(88000n);
    expect(ppkTwoMonths.periodLimitsSum).toBe(176000n);
    expect(ppkTwoMonths.allowed).toBe(176000n);
    expect(ppkTwoMonths.employeePaid).toBe(69000n);
    expect(ppkTwoMonths.employerPaid).toBe(33000n);
    expect(ppkTwoMonths.employeeRemaining).toBe(19000n);
    expect(ppkTwoMonths.employerRemaining).toBe(55000n);
    expect(ppkTwoMonths.employeeExcess).toBe(0n);
    expect(ppkTwoMonths.incompleteCoverage).toBe(false);

    // Single period where employee exceeds 4% cap while employer is only at 1.5%:
    // excess MUST reflect the employee excess (5,000n), not be masked by unused employer headroom!
    const ppkSingleExcess = plPpkWrapper.run({
      year: 2026,
      kind: "ppk",
      employment: "employee",
      paid: {
        total: { minor: 60000n, currency: "PLN" },
        employee: { minor: 45000n, currency: "PLN" },
        employer: { minor: 15000n, currency: "PLN" },
      },
      payroll: [
        {
          period: "2026-01",
          payrollMinor: 1000000n,
          employeePaidMinor: 45000n,
          employerPaidMinor: 15000n,
        },
      ],
    });
    expect(ppkSingleExcess.employeeExcess).toBe(5000n);
    expect(ppkSingleExcess.employerExcess).toBe(0n);
    expect(ppkSingleExcess.excess).toBe(5000n);

    // Partial missing payroll period -> reveals missingPayrollPeriods & incompleteCoverage while preserving sum of known periods
    const ppkPartialMissing = plPpkWrapper.run({
      year: 2026,
      kind: "ppk",
      employment: "employee",
      paid: {
        total: { minor: 70000n, currency: "PLN" },
        employee: { minor: 40000n, currency: "PLN" },
        employer: { minor: 30000n, currency: "PLN" },
      },
      payroll: [
        {
          period: "2026-01",
          payrollMinor: 1000000n,
          employeePaidMinor: 20000n,
          employerPaidMinor: 15000n,
        },
        {
          period: "2026-02",
          payrollMinor: null,
          employeePaidMinor: 20000n,
          employerPaidMinor: 15000n,
        },
      ],
    });
    expect(ppkPartialMissing.status).toBe("missing_payroll");
    expect(ppkPartialMissing.code).toBe("MISSING_PAYROLL");
    expect(ppkPartialMissing.periodLimitsSum).toBe(80000n);
    expect(ppkPartialMissing.missingPayrollPeriods).toEqual(["2026-02"]);
    expect(ppkPartialMissing.incompleteCoverage).toBe(true);
  });

  it("groups contributions per person, excludes internal transfers, and exposes incomplete coverage flags", () => {
    const grouped = groupContributionsByPerson({
      year: 2026,
      defaultEmployment: "employee",
      entries: [
        {
          personId: "person-a",
          kind: "ike",
          employment: "employee",
          party: "self",
          paidMinor: 1000000n,
          payrollMinor: null,
          currency: "PLN",
          occurredOn: "2026-02-01",
          source: "manual",
        },
        {
          // Internal IKE->IKE transfer MUST NOT count toward annual limit
          personId: "person-a",
          kind: "ike",
          employment: "employee",
          party: "self",
          paidMinor: 5000000n,
          payrollMinor: null,
          currency: "PLN",
          occurredOn: "2026-02-15",
          source: "internal_transfer",
          isTransfer: true,
        },
        {
          personId: "person-b",
          kind: "ike",
          employment: "employee",
          party: "self",
          paidMinor: 2500000n,
          payrollMinor: null,
          currency: "PLN",
          occurredOn: "2026-03-01",
          source: "manual",
        },
        {
          // PPE employer basic contribution MUST NOT consume PPE dodatkowa limit
          personId: "person-a",
          kind: "ppe",
          employment: "employee",
          party: "employer",
          paidMinor: 500000n,
          payrollMinor: null,
          currency: "PLN",
          occurredOn: "2026-03-05",
          source: "payroll",
        },
        {
          personId: "person-a",
          kind: "ppe",
          employment: "employee",
          party: "employee",
          paidMinor: 200000n,
          payrollMinor: null,
          currency: "PLN",
          occurredOn: "2026-03-05",
          source: "payroll",
        },
      ],
    });

    expect(grouped.excludedTransfersCount).toBe(1);
    expect(grouped.excludedTransfersMinor).toBe(5000000n);
    expect(grouped.persons).toHaveLength(2);

    const personA = grouped.persons.find((p) => p.personId === "person-a")!;
    const personB = grouped.persons.find((p) => p.personId === "person-b")!;
    expect(personA.wrappers.find((w) => w.kind === "ike")!.paid).toBe(1000000n);
    expect(personA.wrappers.find((w) => w.kind === "ike")!.remaining).toBe(
      1826000n,
    );
    expect(personA.wrappers.find((w) => w.kind === "ppe")!.paid).toBe(200000n);
    expect(personA.wrappers.find((w) => w.kind === "ppe")!.employerPaid).toBe(
      500000n,
    );
    expect(personB.wrappers.find((w) => w.kind === "ike")!.paid).toBe(2500000n);
    expect(personB.wrappers.find((w) => w.kind === "ike")!.remaining).toBe(
      326000n,
    );
  });

  describe("DB + HTTP integration: module gates, RLS, transfer exclusion, incomplete coverage & OpenAPI parity", () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let appPool: TestPgPool;
    let workerPool: TestPgPool;
    let bootstrapPool: TestPgPool;
    let authPool: TestPgPool;
    let auditPool: TestPgPool;
    const origin = "http://localhost:3120";

    interface SessionUser {
      readonly userId: string;
      readonly email: string;
      readonly cookie: string;
      readonly csrfToken: string;
    }

    let ownerA: SessionUser;
    let memberB: SessionUser;
    let viewerC: SessionUser;
    let foreignOwner: SessionUser;
    let wsA: string;
    let wsB: string;

    async function signUpSession(name: string): Promise<SessionUser> {
      const email = `ret-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `RetirePass!-${crypto.randomBytes(6).toString("hex")}`;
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

    function readHeaders(user: SessionUser, workspaceId: string) {
      return {
        cookie: user.cookie,
        "x-workspace-id": workspaceId,
      };
    }

    function writeHeaders(user: SessionUser, workspaceId: string) {
      return {
        origin,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      };
    }

    function deleteHeaders(user: SessionUser, workspaceId: string) {
      return {
        origin,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": crypto.randomUUID(),
      };
    }

    beforeAll(async () => {
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      appPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"]),
      );
      workerPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_worker"]),
      );
      bootstrapPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
      );
      authPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_auth"]),
      );
      auditPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_audit"]),
      );

      const keyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
      });

      app = await buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        workerPool,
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

      ownerA = await signUpSession("Retirement Owner A");
      memberB = await signUpSession("Retirement Member B");
      viewerC = await signUpSession("Retirement Viewer C");
      foreignOwner = await signUpSession("Retirement Foreign Owner");

      const hhA = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: "Retirement Household A",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      wsA = hhA.workspace.id;

      const invB = await invite(hhA.ctx, memberB.email, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(memberB.userId, invB, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });

      const invC = await invite(hhA.ctx, viewerC.email, "viewer", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(viewerC.userId, invC, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });

      const hhB = await createHouseholdWorkspace(
        foreignOwner.userId,
        {
          name: "Retirement Foreign B",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      wsB = hhB.workspace.id;
    }, 60_000);

    afterAll(async () => {
      await app?.close();
      await db?.cleanup();
    }, 60_000);

    it("gates /retirement/* behind investments_net_worth, enforces viewer read-only & cross-scope 404, excludes internal transfers, groups per-person, reveals incomplete coverage, and matches OpenAPI 0-drift", async () => {
      // 1. Module disabled -> 403 MODULE_DISABLED
      const disabledGet = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2026",
        headers: readHeaders(ownerA, wsA),
      });
      expect(disabledGet.statusCode).toBe(403);
      expect(disabledGet.json()).toMatchObject({ code: "MODULE_DISABLED" });

      const disabledPost = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ike",
          employmentProfile: "employee",
          party: "self",
          paidMinor: "500000",
          currency: "PLN",
          occurredOn: "2026-01-15",
          visibility: "private",
        },
      });
      expect(disabledPost.statusCode).toBe(403);
      expect(disabledPost.json()).toMatchObject({ code: "MODULE_DISABLED" });

      // Enable investments_net_worth on wsA and wsB
      for (const [u, w] of [
        [ownerA, wsA],
        [foreignOwner, wsB],
      ] as const) {
        const modRes = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: writeHeaders(u, w),
          payload: { enabledModules: ["investments_net_worth", "household"] },
        });
        expect(modRes.statusCode).toBe(200);
      }

      // 2. Foreign scope override & card secret rejection
      const foreignScopeRes = await app.inject({
        method: "GET",
        url: `/api/v1/retirement/limits?scopeId=${crypto.randomUUID()}`,
        headers: readHeaders(ownerA, wsA),
      });
      expect(foreignScopeRes.statusCode).toBe(403);
      expect(foreignScopeRes.json()).toMatchObject({
        code: "FORBIDDEN_SCOPE_OVERRIDE",
      });

      const panRejectRes = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ike",
          paidMinor: "100000",
          occurredOn: "2026-01-20",
          notes: "Paid with 4532015112830366",
        },
      });
      expect(panRejectRes.statusCode).toBe(422);
      expect(panRejectRes.json()).toMatchObject({
        code: "CARD_SECRET_FORBIDDEN",
      });

      // 3. Record ownerA & memberB contributions + viewer read-only check
      const ownerIkeRes = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ike",
          employmentProfile: "employee",
          party: "self",
          paidMinor: "1000000",
          currency: "PLN",
          occurredOn: "2026-01-15",
          visibility: "private",
        },
      });
      expect(ownerIkeRes.statusCode).toBe(201);
      const ownerIkeId = (ownerIkeRes.json() as ContributionResponseDto)
        .contribution.id;

      // Viewer cannot create or delete
      const viewerPost = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(viewerC, wsA),
        payload: {
          kind: "ike",
          paidMinor: "100000",
          occurredOn: "2026-01-20",
        },
      });
      expect(viewerPost.statusCode).toBe(403);

      const viewerDel = await app.inject({
        method: "DELETE",
        url: `/api/v1/retirement/contributions/${ownerIkeId}`,
        headers: deleteHeaders(viewerC, wsA),
      });
      expect(viewerDel.statusCode).toBe(403);

      // Member B records private IKE contribution -> isolated by RLS from ownerA
      const memberIkeRes = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(memberB, wsA),
        payload: {
          kind: "ike",
          employmentProfile: "employee",
          party: "self",
          paidMinor: "2000000",
          currency: "PLN",
          occurredOn: "2026-02-10",
          visibility: "private",
        },
      });
      expect(memberIkeRes.statusCode).toBe(201);
      const memberIkeId = (memberIkeRes.json() as ContributionResponseDto)
        .contribution.id;

      // Cross-scope 404: ownerA cannot delete memberB's private contribution, and foreignOwner cannot delete ownerA's
      const ownerDelMember = await app.inject({
        method: "DELETE",
        url: `/api/v1/retirement/contributions/${memberIkeId}`,
        headers: deleteHeaders(ownerA, wsA),
      });
      expect(ownerDelMember.statusCode).toBe(404);

      const foreignDel = await app.inject({
        method: "DELETE",
        url: `/api/v1/retirement/contributions/${ownerIkeId}`,
        headers: deleteHeaders(foreignOwner, wsB),
      });
      expect(foreignDel.statusCode).toBe(404);

      // 4. PPK with payroll in Jan 2026 + missing payroll in Feb 2026
      const ppkJanEmp = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ppk",
          employmentProfile: "employee",
          party: "employee",
          paidMinor: "20000",
          payrollMinor: "1000000",
          currency: "PLN",
          occurredOn: "2026-01-31",
          visibility: "private",
        },
      });
      expect(ppkJanEmp.statusCode).toBe(201);

      const ppkJanEr = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ppk",
          employmentProfile: "employee",
          party: "employer",
          paidMinor: "15000",
          payrollMinor: "1000000",
          currency: "PLN",
          occurredOn: "2026-01-31",
          visibility: "private",
        },
      });
      expect(ppkJanEr.statusCode).toBe(201);

      const ppkFebMissing = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ppk",
          employmentProfile: "employee",
          party: "employee",
          paidMinor: "20000",
          payrollMinor: null,
          currency: "PLN",
          occurredOn: "2026-02-28",
          visibility: "private",
        },
      });
      expect(ppkFebMissing.statusCode).toBe(201);

      // 5. Internal transfer exclusion check:
      // Reject direct internal transfer source on POST AND exclude any confirmed transfer_pair deposit trade
      const transferReject = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ike",
          paidMinor: "500000",
          occurredOn: "2026-02-01",
          source: "internal_transfer",
        },
      });
      expect(transferReject.statusCode).toBe(422);
      expect(transferReject.json()).toMatchObject({
        code: "INTERNAL_TRANSFER_EXCLUDED",
      });

      // Seed a private IKE portfolio + confirmed transfer pair + deposit trade linked to transfer
      const pfRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          name: "IKE Transfer Target",
          taxWrapper: "ike",
          assetClass: "etf",
          currency: "PLN",
          visibility: "private",
        },
      });
      expect(pfRes.statusCode).toBe(201);
      const pfId = (pfRes.json() as { portfolio: { id: string } }).portfolio.id;

      const acc1Res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          name: "Checking Private",
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "1000000",
          openingBalanceOn: "2026-01-01",
          visibility: "private",
        },
      });
      expect(acc1Res.statusCode).toBe(201);
      const acc1Id = (acc1Res.json() as { account: { id: string } }).account.id;

      const acc2Res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          name: "IKE Cash Private",
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
          visibility: "private",
        },
      });
      expect(acc2Res.statusCode).toBe(201);
      const acc2Id = (acc2Res.json() as { account: { id: string } }).account.id;

      const txOutRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          accountId: acc1Id,
          bookedOn: "2026-02-15",
          amountMinor: "-500000",
          payee: "Own IKE Transfer",
          title: "Internal transfer out",
        },
      });
      expect(txOutRes.statusCode).toBe(201);
      const txOutId = (txOutRes.json() as { transaction: { id: string } })
        .transaction.id;

      const txInRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          accountId: acc2Id,
          bookedOn: "2026-02-15",
          amountMinor: "500000",
          payee: "Own IKE Transfer",
          title: "Internal transfer in",
        },
      });
      expect(txInRes.statusCode).toBe(201);
      const txInId = (txInRes.json() as { transaction: { id: string } })
        .transaction.id;

      const pairRes = await app.inject({
        method: "POST",
        url: "/api/v1/transfers/pair",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          leftTransactionId: txOutId,
          rightTransactionId: txInId,
        },
      });
      expect(pairRes.statusCode).toBe(201);

      const linkedTransferReject = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          kind: "ike",
          paidMinor: "500000",
          occurredOn: "2026-02-15",
          visibility: "private",
          linkedTransactionId: txInId,
        },
      });
      expect(linkedTransferReject.statusCode).toBe(422);
      expect(linkedTransferReject.json()).toMatchObject({
        code: "INTERNAL_TRANSFER_EXCLUDED",
      });

      const depTradeRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          portfolioId: pfId,
          kind: "deposit",
          occurredAt: "2026-02-15T12:00:00.000Z",
          taxDay: "2026-02-15",
          gross: { minor: "500000", currency: "PLN" },
          linkedTransactionId: txInId,
        },
      });
      expect(depTradeRes.statusCode).toBe(201);

      // Verify GET /retirement/limits for ownerA:
      // - Only ownerA's 1,000,000n IKE contribution counted (NOT memberB's 2,000,000n, NOT the 500,000n internal transfer!)
      // - PPK shows periodLimitsSum = 80,000n, missingPayrollPeriods = ["2026-02"], status = "missing_payroll"
      // - incompleteCoverage = true with explicit reasons
      const ownerLimitsRes = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2026&view=all&employmentProfile=self_employed",
        headers: readHeaders(ownerA, wsA),
      });
      expect(ownerLimitsRes.statusCode).toBe(200);
      const ownerLimits = ownerLimitsRes.json() as GetRetirementLimitsResponseDto;
      expect(ownerLimits.incompleteCoverage).toBe(true);
      expect(ownerLimits.incompleteCoverageReasons).toContain(
        "household_other_members_private",
      );
      expect(ownerLimits.incompleteCoverageReasons).toContain(
        "missing_payroll_periods",
      );
      expect(ownerLimits.excludedTransfersCount).toBeGreaterThanOrEqual(1);
      expect(BigInt(ownerLimits.excludedTransfersMinor)).toBeGreaterThanOrEqual(
        500000n,
      );

      const ownerSummary = ownerLimits.persons.find(
        (p) => p.personId === ownerA.userId,
      )!;
      expect(ownerSummary).toBeDefined();
      expect(
        ownerSummary.wrappers.find((w) => w.kind === "ike")!.paidMinor,
      ).toBe("1000000");
      expect(
        ownerSummary.wrappers.find((w) => w.kind === "ikze")!.allowedMinor,
      ).toBe("1695600");
      const ownerPpk = ownerSummary.wrappers.find((w) => w.kind === "ppk")!;
      expect(ownerPpk.status).toBe("missing_payroll");
      expect(ownerPpk.code).toBe("MISSING_PAYROLL");
      expect(ownerPpk.periodLimitsSumMinor).toBe("80000");
      expect(ownerPpk.missingPayrollPeriods).toEqual(["2026-02"]);

      // Unknown year (2027) -> MISSING_LIMIT (never copies 2026!)
      const unknownYearRes = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2027&view=all",
        headers: readHeaders(ownerA, wsA),
      });
      expect(unknownYearRes.statusCode).toBe(200);
      const unknownLimits =
        unknownYearRes.json() as GetRetirementLimitsResponseDto;
      expect(unknownLimits.incompleteCoverage).toBe(true);
      expect(unknownLimits.incompleteCoverageReasons).toContain(
        "missing_statutory_limit",
      );
      const unknownOwner = unknownLimits.persons.find(
        (p) => p.personId === ownerA.userId,
      )!;
      for (const w of unknownOwner.wrappers) {
        expect(w.status).toBe("missing_limit");
        expect(w.code).toBe("MISSING_LIMIT");
        expect(w.allowedMinor).toBeNull();
      }

      // View = "ours" excludes ownerA's private IKE contribution -> shows view_narrowed_ours
      const oursRes = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2026&view=ours",
        headers: readHeaders(ownerA, wsA),
      });
      expect(oursRes.statusCode).toBe(200);
      const oursLimits = oursRes.json() as GetRetirementLimitsResponseDto;
      expect(oursLimits.incompleteCoverage).toBe(true);
      expect(oursLimits.incompleteCoverageReasons).toContain(
        "view_narrowed_ours",
      );
      expect(oursLimits.contributions).toHaveLength(0);

      // Delete ownerA's IKE contribution -> 204 (and second delete -> 404)
      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/retirement/contributions/${ownerIkeId}`,
        headers: deleteHeaders(ownerA, wsA),
      });
      expect(delRes.statusCode).toBe(204);

      const secondDelRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/retirement/contributions/${ownerIkeId}`,
        headers: deleteHeaders(ownerA, wsA),
      });
      expect(secondDelRes.statusCode).toBe(404);

      // Single-member workspace (wsB) with complete PPK payroll -> incompleteCoverage === false
      const wsBPpkRes = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(foreignOwner, wsB),
        payload: {
          kind: "ppk",
          party: "employee",
          paidMinor: "20000",
          payrollMinor: "1000000",
          occurredOn: "2026-01-31",
          visibility: "private",
        },
      });
      expect(wsBPpkRes.statusCode).toBe(201);
      const wsBLimitsRes = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2026&view=all",
        headers: readHeaders(foreignOwner, wsB),
      });
      expect(wsBLimitsRes.statusCode).toBe(200);
      const wsBLimits =
        wsBLimitsRes.json() as GetRetirementLimitsResponseDto;
      expect(wsBLimits.incompleteCoverage).toBe(false);
      expect(wsBLimits.incompleteCoverageReasons).toEqual([]);

      // DB-versioned contribution_limits row via tresorium_worker for 2028 -> applied cleanly without affecting 2029 (MISSING_LIMIT)
      // Also insert both 'self_employed' (earlier) and 'standard' (later) at same version=1 for ikze, plus combined 800 bps ppk row
      await workerPool.query(
        `INSERT INTO public.contribution_limits
           (country, year, kind, employment_profile, allowed_minor, rate_bps, currency, source, effective_from, version, created_at)
         VALUES
           ('PL', 2028, 'ike', 'all', 3000000, NULL, 'PLN', 'Obwieszczenie Test 2028', '2028-01-01', 1, '2028-01-01T00:00:00Z'),
           ('PL', 2028, 'ikze', 'self_employed', 1800000, NULL, 'PLN', 'Obwieszczenie IKZE JDG 2028', '2028-01-01', 1, '2028-01-01T00:00:00Z'),
           ('PL', 2028, 'ikze', 'standard', 1200000, NULL, 'PLN', 'Obwieszczenie IKZE Std 2028', '2028-01-01', 1, '2028-01-02T00:00:00Z'),
           ('PL', 2028, 'ppk', 'standard', NULL, 800, 'PLN', 'Ustawa o PPK 2028', '2028-01-01', 1, '2028-01-01T00:00:00Z')`,
      );
      const y2028PpkContrib = await app.inject({
        method: "POST",
        url: "/api/v1/retirement/contributions",
        headers: writeHeaders(foreignOwner, wsB),
        payload: {
          kind: "ppk",
          party: "employee",
          paidMinor: "20000",
          payrollMinor: "1000000",
          occurredOn: "2028-01-31",
          visibility: "private",
        },
      });
      expect(y2028PpkContrib.statusCode).toBe(201);

      const y2028SelfRes = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2028&view=all&employmentProfile=self_employed",
        headers: readHeaders(foreignOwner, wsB),
      });
      expect(y2028SelfRes.statusCode).toBe(200);
      const y2028Self = y2028SelfRes.json() as GetRetirementLimitsResponseDto;
      const y2028Ike = y2028Self.persons[0]!.wrappers.find((w) => w.kind === "ike")!;
      expect(y2028Ike.status).toBe("ok");
      expect(y2028Ike.allowedMinor).toBe("3000000");
      expect(y2028Ike.source?.citation).toBe("Obwieszczenie Test 2028");
      // Exact 'self_employed' row MUST beat newer 'standard' row at the same version!
      const y2028IkzeSelf = y2028Self.persons[0]!.wrappers.find((w) => w.kind === "ikze")!;
      expect(y2028IkzeSelf.allowedMinor).toBe("1800000");
      expect(y2028IkzeSelf.source?.citation).toBe("Obwieszczenie IKZE JDG 2028");
      // Combined 800 bps PPK row splits to 400 + 400 (never 800 + 800 = 1600)
      const y2028Ppk = y2028Self.persons[0]!.wrappers.find((w) => w.kind === "ppk")!;
      expect(y2028Ppk.employeeAllowedMinor).toBe("40000");
      expect(y2028Ppk.employerAllowedMinor).toBe("40000");
      expect(y2028Ppk.periodLimitsSumMinor).toBe("80000");

      const y2028EmpRes = await app.inject({
        method: "GET",
        url: "/api/v1/retirement/limits?year=2028&view=all&employmentProfile=employee",
        headers: readHeaders(foreignOwner, wsB),
      });
      expect(y2028EmpRes.statusCode).toBe(200);
      const y2028Emp = y2028EmpRes.json() as GetRetirementLimitsResponseDto;
      expect(
        y2028Emp.persons[0]!.wrappers.find((w) => w.kind === "ikze")!.allowedMinor,
      ).toBe("1200000");
      expect(y2028Emp.persons[0]!.wrappers.find((w) => w.kind === "oipe")!.code).toBe(
        "MISSING_LIMIT",
      );

      // OpenAPI 0-drift parity check
      const liveSpecRes = await app.inject({
        method: "GET",
        url: "/api/v1/openapi.json",
        headers: readHeaders(ownerA, wsA),
      });
      expect(liveSpecRes.statusCode).toBe(200);
      const committedSpec = JSON.parse(
        fs.readFileSync(
          path.resolve(
            import.meta.dirname,
            "../../packages/contracts/openapi.json",
          ),
          "utf8",
        ),
      ) as unknown;
      expect(liveSpecRes.json()).toEqual(buildOpenApiDocument());
      expect(liveSpecRes.json()).toEqual(committedSpec);
    }, 60_000);
  });

  it("verifies Retirement.tsx UI hygiene (no inline styles, no browser storage, no undefined shadcn classes) and i18n parity", () => {
    const retirementPath = path.resolve(
      import.meta.dirname,
      "../../apps/web/src/features/Retirement.tsx",
    );
    const source = fs.readFileSync(retirementPath, "utf8");
    expect(source).not.toMatch(/style=\{\{/);
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    expect(source).not.toMatch(
      /\b(text-muted-foreground|bg-muted|text-destructive|bg-destructive|text-primary|text-foreground)\b/,
    );

    const enJson = loadWebLocaleBundle("en") as {
      nav: Record<string, unknown>;
      retirement: Record<string, unknown>;
    };
    const plJson = loadWebLocaleBundle("pl") as {
      nav: Record<string, unknown>;
      retirement: Record<string, unknown>;
    };
    const flatten = (obj: Record<string, unknown>, pfx = ""): string[] =>
      Object.keys(obj)
        .sort()
        .flatMap((k) => {
          const val = obj[k];
          const pathKey = pfx ? `${pfx}.${k}` : k;
          return val && typeof val === "object" && !Array.isArray(val)
            ? flatten(val as Record<string, unknown>, pathKey)
            : [pathKey];
        });
    expect(enJson.nav.retirement).toBeTruthy();
    expect(plJson.nav.retirement).toBeTruthy();
    expect(flatten(plJson.retirement)).toEqual(flatten(enJson.retirement));
  });
});
