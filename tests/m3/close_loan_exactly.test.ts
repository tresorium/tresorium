import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebLocaleBundle } from "../locales.js";
import { executeReadonlyAiTool } from "../../apps/api/src/assistant.js";
import { buildAssetRequestHeaders } from "../../apps/web/src/features/propertyClient.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type {
  AssetsOverviewResponseDto,
  DebtPayoffComparisonDto,
  LoanDto,
  PropertyDto,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import type { Id, Ratio } from "../../packages/core/src/index.js";
import {
  addMonthsToIsoDay,
  annualBpsToMonthlyRatio,
  compareDebtPayoff,
  computeAnnuityPayment,
  computeSingleInstallment,
  type Debt,
  forecastRemainingSchedule,
  planDebtPayoff,
  schedule,
  ValidationError,
} from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import {
  getSkill,
  listSkills,
  verifySkillSafety,
} from "../../packages/skills/index.js";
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

function collectLeafKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    const nextPath = prefix ? `${prefix}.${k}` : k;
    const v = obj[k];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, nextPath));
    } else {
      keys.push(nextPath);
    }
  }
  return keys;
}

describe("M3-10 · close_loan_exactly (exact rational amortization & debt payoff)", () => {
  it("shortens a 12-month 0% loan of 12000n to 10 months after 2000n extra in month 1 with zero outstanding", () => {
    const zeroRate: Ratio = { n: 0n, d: 1n };
    const rates = Array.from({ length: 12 }, () => zeroRate);
    const shortened = schedule(12000n, rates, [2000n], "shorten");

    expect(shortened).toHaveLength(10);
    const last = shortened[shortened.length - 1]!;
    expect(last.outstanding).toBe(0n);

    const totalPrincipalPaid = shortened.reduce(
      (sum, inst) => sum + inst.principal + inst.extra,
      0n,
    );
    expect(totalPrincipalPaid).toBe(12000n);
  });

  it("reduces scheduled installment after prepayment in reduce mode while closing at exactly 0n", () => {
    const zeroRate: Ratio = { n: 0n, d: 1n };
    const rates = Array.from({ length: 12 }, () => zeroRate);
    const reduced = schedule(12000n, rates, [2000n], "reduce");

    expect(reduced).toHaveLength(12);
    expect(reduced[0]!.principal).toBe(1000n);
    expect(reduced[0]!.extra).toBe(2000n);
    expect(reduced[0]!.outstanding).toBe(9000n);
    // Remaining 9000n split over 11 months -> rounded ~818n < initial 1000n
    expect(reduced[1]!.payment).toBeLessThan(1000n);
    expect(reduced[reduced.length - 1]!.outstanding).toBe(0n);

    const sumPrincipal = reduced.reduce(
      (sum, inst) => sum + inst.principal + inst.extra,
      0n,
    );
    expect(sumPrincipal).toBe(12000n);
  });

  it("uses exact rational annuity formula for positive rates, handles mid-term rate changes, and trims excess prepayments cleanly", () => {
    const rate6Pct = annualBpsToMonthlyRatio(600); // { n: 1n, d: 200n }
    const rate9Pct = annualBpsToMonthlyRatio(900); // { n: 3n, d: 400n }
    expect(rate6Pct).toEqual({ n: 1n, d: 200n });

    const expectedInitialPmt = computeAnnuityPayment(1_000_000n, rate6Pct, 24);
    expect(expectedInitialPmt).toBeGreaterThan(0n);

    const rates = [
      ...Array.from({ length: 12 }, () => rate6Pct),
      ...Array.from({ length: 12 }, () => rate9Pct),
    ];
    const items = schedule(1_000_000n, rates, [], "shorten");
    expect(items).toHaveLength(24);
    expect(items[0]!.payment).toBe(expectedInitialPmt);
    // Rate jump in month 13 raises scheduled annuity payment
    expect(items[12]!.payment).toBeGreaterThan(items[11]!.payment);
    expect(items[23]!.outstanding).toBe(0n);
    expect(
      items.reduce((acc, row) => acc + row.principal + row.extra, 0n),
    ).toBe(1_000_000n);

    // Excess prepayment trims cleanly so balance never goes negative
    const overpaid = schedule(10000n, [rate6Pct, rate6Pct], [50000n], "shorten");
    expect(overpaid).toHaveLength(1);
    expect(overpaid[0]!.outstanding).toBe(0n);
    expect(overpaid[0]!.principal + overpaid[0]!.extra).toBe(10000n);

    // Forecast remaining schedule after 1 prepayment mirrors shorten vs reduce behavior
    const remainShorten = forecastRemainingSchedule({
      currentBalance: 9000n,
      monthlyRate: { n: 0n, d: 1n },
      remainingMonths: 11,
      scheduledPayment: 1000n,
      mode: "shorten",
    });
    expect(remainShorten).toHaveLength(9);
    expect(remainShorten[8]!.outstanding).toBe(0n);

    const remainReduce = forecastRemainingSchedule({
      currentBalance: 9000n,
      monthlyRate: { n: 0n, d: 1n },
      remainingMonths: 11,
      scheduledPayment: 818n,
      mode: "reduce",
    });
    expect(remainReduce).toHaveLength(11);
    expect(remainReduce[10]!.outstanding).toBe(0n);

    expect(addMonthsToIsoDay("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsToIsoDay("2028-01-31", 1)).toBe("2028-02-29");
  });

  it("rejects under-interest paymentOverride cleanly with PAYMENT_BELOW_INTEREST (422)", () => {
    // 100_000n balance at 1%/mo (1200 bps) accrues 1_000n interest
    expect(() =>
      computeSingleInstallment({
        openingBalance: 100_000n,
        monthlyRate: annualBpsToMonthlyRatio(1200),
        scheduledPayment: 5_000n,
        remainingMonths: 24,
        paymentOverride: 999n,
      }),
    ).toThrowError(ValidationError);

    try {
      computeSingleInstallment({
        openingBalance: 100_000n,
        monthlyRate: annualBpsToMonthlyRatio(1200),
        scheduledPayment: 5_000n,
        remainingMonths: 24,
        paymentOverride: 999n,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).code).toBe("PAYMENT_BELOW_INTEREST");
    }
  });

  it("attaches x-csrf-token on all non-GET asset requests including POST simulate without idempotencyPrefix, and keeps keystrokes decoupled from overview refetch", async () => {
    let csrfFetches = 0;
    const getCsrfToken = async () => {
      csrfFetches += 1;
      return "csrf-token-123";
    };

    const getHeaders = await buildAssetRequestHeaders({
      method: "GET",
      getCsrfToken,
    });
    expect(getHeaders).toEqual({});
    expect(csrfFetches).toBe(0);

    const simulateHeaders = await buildAssetRequestHeaders({
      method: "POST",
      getCsrfToken,
    });
    expect(simulateHeaders).toEqual({
      "content-type": "application/json",
      "x-csrf-token": "csrf-token-123",
    });
    expect(simulateHeaders["idempotency-key"]).toBeUndefined();
    expect(csrfFetches).toBe(1);

    const mutationHeaders = await buildAssetRequestHeaders({
      method: "PATCH",
      idempotencyPrefix: "loan-upd",
      getCsrfToken,
    });
    expect(mutationHeaders["x-csrf-token"]).toBe("csrf-token-123");
    expect(mutationHeaders["idempotency-key"]).toMatch(/^loan-upd-/);
    expect(csrfFetches).toBe(2);

    const propTsx = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../apps/web/src/features/Property.tsx"),
      "utf8",
    );
    expect(propTsx).toContain("buildAssetRequestHeaders");
    expect(propTsx).toContain(
      "[baseCurrency, investmentsModuleEnabled, t, view]",
    );
  });

  it("compares avalanche vs snowball with 500n extra/mo, zeroes all balances, and rolls over freed minimum payments", () => {
    const debts: Debt[] = [
      {
        id: "high-rate-card",
        name: "High-rate credit card",
        balance: 5000n,
        rate: { n: 2n, d: 100n }, // 2%/mo (24% APR)
        minPayment: 200n,
      },
      {
        id: "small-balance-loan",
        name: "Small balance loan",
        balance: 1000n,
        rate: { n: 5n, d: 1000n }, // 0.5%/mo (6% APR)
        minPayment: 100n,
      },
    ];

    const avalanche = planDebtPayoff(debts, 500n, "avalanche");
    const snowball = planDebtPayoff(debts, 500n, "snowball");
    const cmp = compareDebtPayoff(debts, 500n);

    expect(avalanche.totalInterest).toBeLessThanOrEqual(
      snowball.totalInterest,
    );
    expect(cmp.recommendedStrategy).toBe("avalanche");
    expect(cmp.interestDelta).toBe(
      snowball.totalInterest - avalanche.totalInterest,
    );
    expect(avalanche.interestSaved).toBeGreaterThan(0n);
    expect(snowball.interestSaved).toBeGreaterThan(0n);

    for (const plan of [avalanche, snowball]) {
      expect(plan.timeline).toHaveLength(2);
      for (const debtLine of plan.timeline) {
        expect(debtLine.finalOutstanding).toBe(0n);
        const sumPrincipal = debtLine.steps.reduce(
          (acc, s) => acc + s.principal,
          0n,
        );
        expect(sumPrincipal).toBe(debtLine.initialBalance);
      }
    }

    // Verify snowball freed small-balance-loan's 100n minPayment onto high-rate-card once paid off
    const smallDebtSnowball = snowball.timeline.find(
      (d) => d.debtId === "small-balance-loan",
    )!;
    const highDebtSnowball = snowball.timeline.find(
      (d) => d.debtId === "high-rate-card",
    )!;
    const stepAfterPayoff = highDebtSnowball.steps.find(
      (s) => s.month === smallDebtSnowball.payoffMonth + 1,
    );
    expect(stepAfterPayoff).toBeDefined();
    expect(stepAfterPayoff!.rolledFromOtherDebts).toBe(100n);
    expect(stepAfterPayoff!.extraPrincipal).toBeGreaterThanOrEqual(500n + 100n);
  });

  it("verifies debt-payoff SKILL.md safety, UI bundle hygiene, EN/PL parity, and schema index parity", () => {
    const skill = getSkill("debt-payoff");
    expect(skill).not.toBeNull();
    expect(skill!.allowedTools).toContain("simulate_debt_payoff");
    const safety = verifySkillSafety(skill!.rawMarkdown);
    expect(safety.safe).toBe(true);
    expect(listSkills().some((s) => s.name === "debt-payoff")).toBe(true);

    const rootDir = path.resolve(import.meta.dirname, "../..");
    const propTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/Property.tsx"),
      "utf8",
    );
    const mainTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/main.tsx"),
      "utf8",
    );
    const dbSchemaTs = fs.readFileSync(
      path.join(rootDir, "packages/db/src/schema.ts"),
      "utf8",
    );
    const enJson = loadWebLocaleBundle("en") as {
      nav: Record<string, string>;
      property: Record<string, unknown>;
    };
    const plJson = loadWebLocaleBundle("pl") as {
      nav: Record<string, string>;
      property: Record<string, unknown>;
    };

    expect(mainTsx).toMatch(/lazy\(\(\)\s*=>[\s\S]*Property\.js/);
    expect(propTsx).toContain("extractApiErrorCode");
    expect(propTsx).not.toMatch(/\bstyle=/);
    expect(propTsx).not.toMatch(
      /\b(localStorage|sessionStorage|indexedDB)\b/,
    );
    expect(enJson.nav.property).toBeTruthy();
    expect(plJson.nav.property).toBeTruthy();
    expect(collectLeafKeys(enJson.property)).toEqual(
      collectLeafKeys(plJson.property),
    );

    expect(dbSchemaTs).toContain('index("properties_ws_scope_active_idx")');
    expect(dbSchemaTs).not.toContain(
      'uniqueIndex("properties_ws_scope_active_idx")',
    );
    expect(dbSchemaTs).toContain('index("loans_ws_scope_active_idx")');
    expect(dbSchemaTs).not.toContain(
      'uniqueIndex("loans_ws_scope_active_idx")',
    );
  });
});

describe("M3-10 · HTTP, DB/RLS, Export, MCP & OpenAPI integration", () => {
  const origin = "http://localhost:3000";
  let db: TestDatabase;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const capturedLogs: string[] = [];

  interface UserSession {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: UserSession;
  let memberB: UserSession;
  let viewerC: UserSession;
  let otherOwner: UserSession;
  let wsA: Id;
  let wsB: Id;

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `m310-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M310Pass!-${crypto.randomBytes(6).toString("hex")}`;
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
    return { userId, email, cookie: toCookieHeader(jar), csrfToken };
  }

  function writeHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m310-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  function readHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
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

    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        capturedLogs.push(chunk.toString());
        callback();
      },
    });

    app = await buildServer({
      logger: { level: "trace", stream: logStream },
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

    ownerA = await signUpSession("Assets Owner A");
    memberB = await signUpSession("Assets Member B");
    viewerC = await signUpSession("Assets Viewer C");
    otherOwner = await signUpSession("Assets Other Owner");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Assets Household A",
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
      otherOwner.userId,
      {
        name: "Assets Household B",
        baseCurrency: "USD",
        timezone: "America/New_York",
        country: "US",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsB = hhB.workspace.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("enforces module gate, property appraisals & disposal, loan closing, debt payoff planning, MCP read-only isolation, ZIP export & OpenAPI parity", async () => {
    // 1. Module gate -> 403 MODULE_DISABLED
    const gatedOverview = await app.inject({
      method: "GET",
      url: "/api/v1/assets/overview",
      headers: readHeaders(ownerA, wsA),
    });
    expect(gatedOverview.statusCode).toBe(403);
    expect(gatedOverview.json().code).toBe("MODULE_DISABLED");

    const gatedSimulate = await app.inject({
      method: "POST",
      url: "/api/v1/assets/debt-payoff/simulate",
      headers: writeHeaders(ownerA, wsA),
      payload: { extraMonthlyMinor: "50000" },
    });
    expect(gatedSimulate.statusCode).toBe(403);
    expect(gatedSimulate.json().code).toBe("MODULE_DISABLED");

    // Enable investments_net_worth & ai_assistant on wsA
    const enableA = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, wsA),
      payload: { enabledModules: ["investments_net_worth", "ai_assistant"] },
    });
    expect(enableA.statusCode).toBe(200);

    const enableB = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(otherOwner, wsB),
      payload: { enabledModules: ["investments_net_worth"] },
    });
    expect(enableB.statusCode).toBe(200);

    // 2. Reject card PAN cleanly with 422
    const panReject = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        name: "Card 4532015112830366",
        currency: "PLN",
        principalMinor: "10000",
        annualRateBps: 500,
        termMonths: 12,
        startedOn: "2026-01-01",
      },
    });
    expect(panReject.statusCode).toBe(422);

    // 3. Create shared Real Estate + periodic appraisals + private Vehicle disposal
    const createAptRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Mokotow Apartment",
        currency: "PLN",
        acquiredOn: "2023-05-10",
        acquisitionCostMinor: "50000000",
        notes: "Initial purchase",
      },
    });
    expect(createAptRes.statusCode).toBe(201);
    const aptId = (createAptRes.json() as { property: PropertyDto }).property.id;

    const apprRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${aptId}/appraisals`,
      headers: writeHeaders(ownerA, wsA),
      payload: {
        valuedOn: "2025-06-01",
        valueMinor: "58000000",
        method: "appraisal",
        notes: "Certified valuation",
      },
    });
    expect(apprRes.statusCode).toBe(201);
    const apprBody = apprRes.json() as { property: PropertyDto };
    expect(apprBody.property.currentValue.minor).toBe("58000000");
    expect(apprBody.property.gainLoss.minor).toBe("8000000");
    expect(apprBody.property.appraisals).toHaveLength(1);

    const createCarRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "private",
        assetKind: "vehicle",
        name: "Family Estate Car",
        currency: "PLN",
        acquiredOn: "2022-01-01",
        acquisitionCostMinor: "8000000",
      },
    });
    expect(createCarRes.statusCode).toBe(201);
    const carId = (createCarRes.json() as { property: PropertyDto }).property.id;

    // Bad disposal before acquisition date -> 422
    const badDisposeRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/properties/${carId}`,
      headers: writeHeaders(ownerA, wsA),
      payload: {
        disposedOn: "2021-12-01",
        disposalProceedsMinor: "4500000",
      },
    });
    expect(badDisposeRes.statusCode).toBe(422);

    const disposeCarRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/properties/${carId}`,
      headers: writeHeaders(ownerA, wsA),
      payload: {
        disposedOn: "2026-02-15",
        disposalProceedsMinor: "4500000",
      },
    });
    expect(disposeCarRes.statusCode).toBe(200);
    const disposedCar = (disposeCarRes.json() as { property: PropertyDto }).property;
    expect(disposedCar.disposedOn).toBe("2026-02-15");
    expect(disposedCar.disposalProceeds?.minor).toBe("4500000");

    // 4. Create 0% 12-month 12000n shorten loan -> prepay 2000n -> verify actual vs forecast separation -> close to 0n
    const shortLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        propertyId: aptId,
        name: "Zero-Rate Equipment Loan",
        loanKind: "other",
        currency: "PLN",
        principalMinor: "12000",
        annualRateBps: 0,
        termMonths: 12,
        prepaymentMode: "shorten",
        startedOn: "2026-01-01",
      },
    });
    expect(shortLoanRes.statusCode).toBe(201);
    const shortLoan = (shortLoanRes.json() as { loan: LoanDto }).loan;
    expect(shortLoan.scheduledPayment.minor).toBe("1000");
    expect(shortLoan.forecastMonths).toBe(12);
    expect(shortLoan.actualInstallments).toHaveLength(0);

    const pay1Res = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${shortLoan.id}/installments`,
      headers: writeHeaders(ownerA, wsA),
      payload: {
        paidOn: "2026-02-01",
        extraMinor: "2000",
        notes: "Month 1 + extra prepayment",
      },
    });
    expect(pay1Res.statusCode).toBe(201);
    const pay1Body = pay1Res.json() as {
      installment: { total: { minor: string }; extra: { minor: string } };
      loan: LoanDto;
    };
    expect(pay1Body.installment.extra.minor).toBe("2000");
    expect(pay1Body.installment.total.minor).toBe("3000");
    expect(pay1Body.loan.currentBalance.minor).toBe("9000");
    expect(pay1Body.loan.actualInstallments).toHaveLength(1);
    // Strict forward shorten forecast = 9 remaining months -> 1 actual + 9 forecast = 10 total!
    expect(pay1Body.loan.forecastSchedule).toHaveLength(9);
    expect(pay1Body.loan.forecastMonths).toBe(9);
    expect(pay1Body.loan.forecastSchedule[8]!.outstanding.minor).toBe("0");

    // Close the loan completely with an extra-only final prepayment
    const closeLoanRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${shortLoan.id}/installments`,
      headers: writeHeaders(ownerA, wsA),
      payload: {
        paidOn: "2026-02-15",
        extraOnly: true,
        extraMinor: "12000", // excess over 9000 must be trimmed to 9000!
      },
    });
    expect(closeLoanRes.statusCode).toBe(201);
    const closedBody = closeLoanRes.json() as {
      installment: { extra: { minor: string }; outstanding: { minor: string } };
      loan: LoanDto;
    };
    expect(closedBody.installment.extra.minor).toBe("9000");
    expect(closedBody.installment.outstanding.minor).toBe("0");
    expect(closedBody.loan.currentBalance.minor).toBe("0");
    expect(closedBody.loan.closedAt).not.toBeNull();
    expect(closedBody.loan.forecastSchedule).toHaveLength(0);

    // Another payment after close -> 409 LOAN_ALREADY_CLOSED
    const closedReject = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${shortLoan.id}/installments`,
      headers: writeHeaders(ownerA, wsA),
      payload: { paidOn: "2026-03-01" },
    });
    expect(closedReject.statusCode).toBe(409);

    // 5. Create active debts for payoff planning & mid-term rate update
    const highRateRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        name: "High Rate Personal Loan",
        loanKind: "personal",
        currency: "PLN",
        principalMinor: "500000",
        annualRateBps: 1200,
        termMonths: 24,
        prepaymentMode: "shorten",
        startedOn: "2026-01-01",
      },
    });
    expect(highRateRes.statusCode).toBe(201);
    const highLoan = (highRateRes.json() as { loan: LoanDto }).loan;

    // Mid-term rate change on highLoan recalculates scheduledPayment
    const ratePatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/loans/${highLoan.id}`,
      headers: writeHeaders(ownerA, wsA),
      payload: { annualRateBps: 1800 },
    });
    expect(ratePatchRes.statusCode).toBe(200);
    const patchedHigh = (ratePatchRes.json() as { loan: LoanDto }).loan;
    expect(patchedHigh.annualRateBps).toBe(1800);
    expect(BigInt(patchedHigh.scheduledPayment.minor)).toBeGreaterThan(
      BigInt(highLoan.scheduledPayment.minor),
    );

    const smallLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        name: "Small Auto Loan",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 600,
        termMonths: 24,
        startedOn: "2026-01-01",
      },
    });
    expect(smallLoanRes.statusCode).toBe(201);

    const privateLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "private",
        propertyId: carId,
        name: "Owner Private Debt",
        loanKind: "credit_card",
        currency: "PLN",
        principalMinor: "250000",
        annualRateBps: 2400,
        termMonths: 12,
        startedOn: "2026-01-01",
      },
    });
    expect(privateLoanRes.statusCode).toBe(201);
    const privateLoanId = (privateLoanRes.json() as { loan: LoanDto }).loan.id;

    // Viewer RBAC: read & simulate allowed (200) without private loans; writes blocked (403)
    const viewerSimRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/debt-payoff/simulate",
      headers: {
        origin,
        cookie: viewerC.cookie,
        "x-csrf-token": viewerC.csrfToken,
        "x-workspace-id": wsA,
        "content-type": "application/json",
      },
      payload: { view: "all", extraMonthlyMinor: "50000" },
    });
    expect(viewerSimRes.statusCode).toBe(200);
    const viewerCmp = (
      viewerSimRes.json() as { comparison: DebtPayoffComparisonDto }
    ).comparison;
    expect(viewerCmp.activeDebtCount).toBe(2); // excludes Owner Private Debt & closed loan!
    expect(
      viewerCmp.avalanche.timeline.some((d) => d.loanId === privateLoanId),
    ).toBe(false);
    expect(BigInt(viewerCmp.avalanche.totalInterest.minor)).toBeLessThanOrEqual(
      BigInt(viewerCmp.snowball.totalInterest.minor),
    );

    const viewerWriteRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: writeHeaders(viewerC, wsA),
      payload: {
        assetKind: "real_estate",
        name: "Forbidden Asset",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "100000",
      },
    });
    expect(viewerWriteRes.statusCode).toBe(403);

    // Cross-workspace & private RLS checks -> 404
    const memberPrivateRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/loans/${privateLoanId}`,
      headers: writeHeaders(memberB, wsA),
      payload: { annualRateBps: 100 },
    });
    expect(memberPrivateRes.statusCode).toBe(404);

    const crossWsRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${aptId}/appraisals`,
      headers: writeHeaders(otherOwner, wsB),
      payload: { valuedOn: "2026-03-01", valueMinor: "100" },
    });
    expect(crossWsRes.statusCode).toBe(404);

    // 6. Read-only MCP tool simulate_debt_payoff as memberB (never sees Owner Private Debt)
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: memberB.cookie,
        "x-csrf-token": memberB.csrfToken,
        "x-workspace-id": wsA,
        "content-type": "application/json",
      },
      payload: {
        name: "M3-10 Debt Payoff MCP PAT",
        scopes: ["read:finance"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const { token: mcpToken } = patRes.json() as { token: string };

    const mcpListRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(mcpListRes.statusCode).toBe(200);
    const toolsList = mcpListRes.json() as {
      result: { tools: Array<{ name: string }> };
    };
    expect(toolsList.result.tools.map((t) => t.name)).toContain(
      "simulate_debt_payoff",
    );

    const mcpCallRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "simulate_debt_payoff",
          arguments: { extraMonthlyMinor: "50000", strategy: "avalanche" },
        },
      },
    });
    expect(mcpCallRes.statusCode).toBe(200);
    const callPayloadText = (
      mcpCallRes.json() as {
        result: { content: Array<{ text: string }> };
      }
    ).result.content[0]!.text;
    expect(callPayloadText).toContain("avalanche");
    expect(callPayloadText).not.toContain("Owner Private Debt");
    expect(callPayloadText).not.toContain(privateLoanId);

    // 7. Export ZIP includes all 4 asset/loan tables for visible rows ONLY
    const ownerOverview = (
      await app.inject({
        method: "GET",
        url: "/api/v1/assets/overview?view=all&extraMonthlyMinor=50000",
        headers: readHeaders(ownerA, wsA),
      })
    ).json() as AssetsOverviewResponseDto;
    expect(ownerOverview.properties).toHaveLength(2);
    expect(ownerOverview.loans).toHaveLength(4);
    expect(ownerOverview.debtPayoff.activeDebtCount).toBe(3);

    const ownerZipRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: readHeaders(ownerA, wsA),
    });
    expect(ownerZipRes.statusCode).toBe(200);
    const ownerZipEntries = await unzipAllEntries(
      new Uint8Array(ownerZipRes.rawPayload),
    );
    expect(ownerZipEntries.get("properties.json")).toContain(aptId);
    expect(ownerZipEntries.get("properties.json")).toContain(carId);
    expect(ownerZipEntries.get("appraisals.json")).toContain(aptId);
    expect(ownerZipEntries.get("loans.json")).toContain(privateLoanId);
    expect(ownerZipEntries.get("installments.json")).toContain(shortLoan.id);

    const memberZipRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: readHeaders(memberB, wsA),
    });
    expect(memberZipRes.statusCode).toBe(200);
    const memberZipEntries = await unzipAllEntries(
      new Uint8Array(memberZipRes.rawPayload),
    );
    expect(memberZipEntries.get("properties.json")).toContain(aptId);
    expect(memberZipEntries.get("properties.json")).not.toContain(carId);
    expect(memberZipEntries.get("loans.json")).not.toContain(privateLoanId);

    // 8. Non-amortizing loan guardrails: reject 422 on write, safely exclude existing stalled rows on overview/simulate/MCP
    const stalledCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        name: "Under-Interest Stalled Loan",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 1200, // 1%/mo = 1000 minor interest in month 1
        termMonths: 24,
        scheduledPaymentMinor: "1000", // equal to interest -> stalled!
        startedOn: "2026-01-01",
      },
    });
    expect(stalledCreateRes.statusCode).toBe(422);
    expect(stalledCreateRes.json().code).toBe("DEBT_AMORTIZATION_STALLED");

    const stalledPatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/loans/${highLoan.id}`,
      headers: writeHeaders(ownerA, wsA),
      payload: { scheduledPaymentMinor: "100" },
    });
    expect(stalledPatchRes.statusCode).toBe(422);
    expect(stalledPatchRes.json().code).toBe("DEBT_AMORTIZATION_STALLED");

    // Simulate a stalled row present in DB (e.g. legacy or FX edge case): bump rate on a 1200bps loan directly via workerPool
    const stalledSeedRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        name: "Legacy Stalled Loan",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 1200,
        termMonths: 24,
        scheduledPaymentMinor: "2000",
        startedOn: "2026-01-01",
      },
    });
    expect(stalledSeedRes.statusCode).toBe(201);
    const stalledLoanId = (stalledSeedRes.json() as { loan: LoanDto }).loan.id;
    const adminPool = db.createPool();
    const updRes = await adminPool.query(
      `UPDATE public.loans SET annual_rate_bps = 3600 WHERE id = $1::uuid`,
      [stalledLoanId],
    );
    expect(updRes.rowCount).toBe(1);

    const safeOverviewRes = await app.inject({
      method: "GET",
      url: "/api/v1/assets/overview?view=all&extraMonthlyMinor=50000",
      headers: readHeaders(ownerA, wsA),
    });
    expect(safeOverviewRes.statusCode).toBe(200);
    const safeOverview = safeOverviewRes.json() as AssetsOverviewResponseDto;
    expect(safeOverview.debtPayoff.excludedLoanIds).toContain(stalledLoanId);

    const safeMcpCallRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "simulate_debt_payoff",
          arguments: { extraMonthlyMinor: "50000" },
        },
      },
    });
    expect(safeMcpCallRes.statusCode).toBe(200);

    // 8b. Closed loan financial-term mutations -> 409 LOAN_ALREADY_CLOSED (while non-financial metadata still allowed)
    for (const financialPatch of [
      { annualRateBps: 750 },
      { loanKind: "mortgage" },
      { remainingMonths: 6 },
      { prepaymentMode: "reduce" },
      { scheduledPaymentMinor: "1200" },
    ]) {
      const closedPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/assets/loans/${shortLoan.id}`,
        headers: writeHeaders(ownerA, wsA),
        payload: financialPatch,
      });
      expect(closedPatchRes.statusCode).toBe(409);
      expect(closedPatchRes.json().code).toBe("LOAN_ALREADY_CLOSED");
    }

    const closedNotePatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/loans/${shortLoan.id}`,
      headers: writeHeaders(ownerA, wsA),
      payload: { notes: "Settled in full" },
    });
    expect(closedNotePatchRes.statusCode).toBe(200);
    expect((closedNotePatchRes.json() as { loan: LoanDto }).loan.notes).toBe(
      "Settled in full",
    );

    // 8c. Concurrent POST /assets/loans/:id/installments serialize via FOR UPDATE with zero lost updates
    const concLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        name: "Concurrent Installment Loan",
        loanKind: "personal",
        currency: "PLN",
        principalMinor: "10000",
        annualRateBps: 0,
        termMonths: 10,
        scheduledPaymentMinor: "1000",
        startedOn: "2026-01-01",
      },
    });
    expect(concLoanRes.statusCode).toBe(201);
    const concLoanId = (concLoanRes.json() as { loan: LoanDto }).loan.id;

    const concurrentPayments = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${concLoanId}/installments`,
        headers: writeHeaders(ownerA, wsA),
        payload: { paidOn: "2026-02-01", extraMinor: "0" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${concLoanId}/installments`,
        headers: writeHeaders(ownerA, wsA),
        payload: { paidOn: "2026-03-01", extraMinor: "0" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${concLoanId}/installments`,
        headers: writeHeaders(ownerA, wsA),
        payload: { paidOn: "2026-04-01", extraMinor: "0" },
      }),
    ]);
    for (const r of concurrentPayments) {
      expect(r.statusCode).toBe(201);
    }
    const openingBalancesDesc = concurrentPayments
      .map(
        (r) =>
          (
            r.json() as {
              installment: { openingBalance: { minor: string } };
            }
          ).installment.openingBalance.minor,
      )
      .sort((a, b) => Number(BigInt(b) - BigInt(a)));
    expect(openingBalancesDesc).toEqual(["10000", "9000", "8000"]);

    const concOverviewRes = await app.inject({
      method: "GET",
      url: "/api/v1/assets/overview?view=all",
      headers: readHeaders(ownerA, wsA),
    });
    expect(concOverviewRes.statusCode).toBe(200);
    const concLoanAfter = (
      concOverviewRes.json() as AssetsOverviewResponseDto
    ).loans.find((l) => l.id === concLoanId)!;
    expect(concLoanAfter.currentBalance.minor).toBe("7000");
    expect(concLoanAfter.actualInstallments).toHaveLength(3);

    // Concurrent close race: 1500 balance with 1000 scheduled payment -> 2 succeed (1000 + 500 = 1500), 3rd gets 409 LOAN_ALREADY_CLOSED
    const raceCloseRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        name: "Concurrent Close Race Loan",
        loanKind: "personal",
        currency: "PLN",
        principalMinor: "1500",
        annualRateBps: 0,
        termMonths: 2,
        scheduledPaymentMinor: "1000",
        startedOn: "2026-01-01",
      },
    });
    expect(raceCloseRes.statusCode).toBe(201);
    const raceLoanId = (raceCloseRes.json() as { loan: LoanDto }).loan.id;

    const racePayments = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${raceLoanId}/installments`,
        headers: writeHeaders(ownerA, wsA),
        payload: { paidOn: "2026-02-01" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${raceLoanId}/installments`,
        headers: writeHeaders(ownerA, wsA),
        payload: { paidOn: "2026-03-01" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${raceLoanId}/installments`,
        headers: writeHeaders(ownerA, wsA),
        payload: { paidOn: "2026-04-01" },
      }),
    ]);
    expect(racePayments.filter((r) => r.statusCode === 201)).toHaveLength(2);
    const rejectedRace = racePayments.filter((r) => r.statusCode === 409);
    expect(rejectedRace).toHaveLength(1);
    expect(rejectedRace[0]!.json().code).toBe("LOAN_ALREADY_CLOSED");

    // 8d. simulate_debt_payoff tool fails closed with 403 MODULE_DISABLED when investments_net_worth is disabled
    const disableModsRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, wsA),
      payload: { enabledModules: ["ai_assistant"] },
    });
    expect(disableModsRes.statusCode).toBe(200);
    await expect(
      executeReadonlyAiTool(
        appPool,
        { workspace_id: wsA, user_id: ownerA.userId, role: "owner" },
        "simulate_debt_payoff",
        { extraMonthlyMinor: "50000" },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });
    const restoreModsRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, wsA),
      payload: { enabledModules: ["investments_net_worth", "ai_assistant"] },
    });
    expect(restoreModsRes.statusCode).toBe(200);

    // 9. Zero card secret leak in server logs & OpenAPI 0-drift parity
    expect(capturedLogs.join("\n")).not.toContain("4532015112830366");
    const liveSpecRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: readHeaders(ownerA, wsA),
    });
    expect(liveSpecRes.statusCode).toBe(200);
    const committedSpec = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, "../../packages/contracts/openapi.json"),
        "utf8",
      ),
    ) as unknown;
    expect(liveSpecRes.json()).toEqual(buildOpenApiDocument());
    expect(liveSpecRes.json()).toEqual(committedSpec);
  }, 60_000);
});
