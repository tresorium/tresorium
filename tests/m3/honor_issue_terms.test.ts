import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebLocaleBundle } from "../locales.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { syncIssueTermsCatalog } from "../../apps/api/src/bonds.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { getPack } from "../../packages/country-packs/src/index.js";
import {
  computeEarlyRedemptionSettlementDay,
  evaluatePlBond,
  getPlBondIssueTerms,
  listPlBondSeries,
  PL_BOND_FAMILIES,
  PL_BOND_ISSUE_TERMS,
  plBondValuationEngine,
} from "../../packages/country-packs/pl/bonds.js";
import { plCountryPack, registerPlCountryPack } from "../../packages/country-packs/pl/index.js";
import { loadVerifiedRepoMacroSnapshot } from "../../packages/country-packs/pl/macro.js";
import type {
  BondCreatePositionResponseDto,
  BondListPositionsResponseDto,
  BondListSeriesResponseDto,
  BondRedeemPositionResponseDto,
  BondSimulateResponseDto,
  NetWorthHistoryResponseDto,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import type {
  BondEngine,
  BondInput,
  BondValue,
  Ctx,
  Currency,
  Day,
  Id,
  Observation,
  Ratio,
  Scope,
} from "../../packages/core/src/index.js";
import { NotFoundError, ValidationError } from "../../packages/core/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
import redemptionsFixture from "../fixtures/pl/redemptions.json" with { type: "json" };

function normalizeBondValueForFixture(value: BondValue) {
  return {
    series: value.series,
    family: value.family,
    units: value.units,
    principal: value.principal.toString(),
    accrued: value.accrued.toString(),
    paid: value.paid.toString(),
    capitalized: value.capitalized.toString(),
    fee: value.fee.toString(),
    redemption: value.redemption.toString(),
    netValue: value.netValue.toString(),
    currentRateBps: value.currentRateBps,
    maturityOn: value.maturityOn,
  };
}

function buildFixtureMacroObservations(): readonly Observation[] {
  const cpi: Observation[] = redemptionsFixture.macroObservations.cpi.map((row) => ({
    kind: "cpi_yoy",
    period: row.period,
    value: { n: BigInt(row.value.n), d: BigInt(row.value.d) } as Ratio,
    valueBps: BigInt(row.valueBps),
    publishedAt: row.publishedAt as Day,
    effectiveFrom: row.effectiveFrom as Day,
    source: row.source,
    revision: 1,
  }));
  const nbp: Observation[] = redemptionsFixture.macroObservations.nbpRef.map((row) => ({
    kind: "nbp_ref_rate",
    period: row.period,
    value: { n: BigInt(row.value.n), d: BigInt(row.value.d) } as Ratio,
    valueBps: BigInt(row.valueBps),
    publishedAt: row.publishedAt as Day,
    effectiveFrom: row.effectiveFrom as Day,
    source: row.source,
    revision: 1,
  }));
  return [...cpi, ...nbp];
}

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

function toCookieHeader(jar: ReadonlyMap<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function collectLeafKeys(obj: unknown, prefix = ""): string[] {
  if (obj === null || typeof obj !== "object") {
    return prefix ? [prefix] : [];
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

describe("M3-14 · Honor issue terms (PL 8 retail Treasury bond families + core port)", () => {
  const macroObservations = buildFixtureMacroObservations();

  it("defines neutral BondEngine on @tresorium/core and registers PL engine on plCountryPack", () => {
    const rootDir = path.resolve(__dirname, "../..");
    const portsSource = fs.readFileSync(
      path.join(rootDir, "packages/core/src/ports.ts"),
      "utf8",
    );
    expect(portsSource).not.toMatch(/\b(COI0929|OTS|ROR|DOR|TOS|EDO|ROS|ROD|obligacj|grosz)\b/i);
    expect(portsSource).toContain("export type BondEngine = Extension<BondInput, BondValue>;");

    registerPlCountryPack();
    const pack = getPack("pl");
    expect(pack).toBeDefined();
    expect(pack!.bondValuationEngines).toHaveLength(1);
    const engine: BondEngine = plCountryPack.bondValuationEngines[0]!;
    expect(engine.id).toBe(plBondValuationEngine.id);
    expect(PL_BOND_FAMILIES).toEqual([
      "OTS",
      "ROR",
      "DOR",
      "TOS",
      "COI",
      "EDO",
      "ROS",
      "ROD",
    ]);

    const catalog = listPlBondSeries();
    for (const family of PL_BOND_FAMILIES) {
      expect(catalog.some((entry) => entry.family === family)).toBe(true);
    }
  });

  it("matches golden redemption fixtures across ALL 8 families (Day 1, mid-period, capitalization, deflation, leap year, early redemption, maturity)", () => {
    for (const [series, cases] of Object.entries(redemptionsFixture.cases)) {
      for (const [caseName, fixtureCase] of Object.entries(cases)) {
        const input: BondInput = {
          series: fixtureCase.input.series,
          units: fixtureCase.input.units,
          boughtOn: fixtureCase.input.boughtOn as Day,
          asOf: fixtureCase.input.asOf as Day,
          ...("redeemOn" in fixtureCase.input && fixtureCase.input.redeemOn
            ? { redeemOn: fixtureCase.input.redeemOn as Day }
            : {}),
          macroObservations,
        };
        const value = plBondValuationEngine.run(input);
        expect(
          normalizeBondValueForFixture(value),
          `${series}.${caseName}`,
        ).toEqual(fixtureCase.expected);
        expect(value.sources.series).toBe(series);
        expect(value.sources.letterRef.length).toBeGreaterThan(0);
        expect(value.sources.sourceUrl).toMatch(/^https:\/\//);
      }
    }
  });

  it("verifies synthetic 10000n @ 5% capitalization -> 500n -> year 2 10500n @ 5% -> 525n, and per-unit rounding before multiplying by units", () => {
    const syntheticOverride = {
      series: "SYNTH5",
      country: "pl",
      family: "TOS",
      nominalMinor: 10000n,
      currency: "PLN" as Currency,
      termMonths: 36,
      periodMonths: 12,
      firstPeriodRateBps: 500,
      indexKind: "fixed",
      marginBps: 0,
      minRateBps: 0,
      dayCountBasis: "ACT/ACT",
      payoutMode: "capitalize",
      earlyRedemption: {
        allowed: true,
        forfeitInterest: false,
        feeMinorPerUnit: 100n,
        minHoldDays: 7,
        cutoffDaysBeforeMaturity: 20,
        settlementBusinessDays: 5,
        capFeeAtAccrued: true,
      },
      saleStartOn: "2025-01-01" as Day,
      saleEndOn: "2025-01-31" as Day,
      sourceUrl: "https://www.obligacjeskarbowe.pl/synthetic",
      letterRef: "SYNTH-5",
      version: "1.0.0",
    };

    const y1 = evaluatePlBond({
      series: "SYNTH5",
      units: 1,
      boughtOn: "2025-01-10" as Day,
      asOf: "2026-01-10" as Day,
      issueTermsOverride: syntheticOverride,
    });
    expect(y1.capitalized).toBe(500n);
    expect(y1.accrued).toBe(0n);
    expect(y1.netValue).toBe(10500n);

    const y2 = evaluatePlBond({
      series: "SYNTH5",
      units: 1,
      boughtOn: "2025-01-10" as Day,
      asOf: "2027-01-10" as Day,
      issueTermsOverride: syntheticOverride,
    });
    expect(y2.capitalized).toBe(1025n);
    expect(y2.periods[1]!.capitalizedMinorPerUnit).toBe(525n);
    expect(y2.netValue).toBe(11025n);

    // Per-unit rounding FIRST: 1 unit DOR0128 full Period 1 -> 37n; 7 units -> 259n (NOT round(70000*440/120000) = 257n!)
    const oneUnit = evaluatePlBond({
      series: "DOR0128",
      units: 1,
      boughtOn: "2026-01-15" as Day,
      asOf: "2026-02-15" as Day,
      macroObservations,
    });
    const sevenUnits = evaluatePlBond({
      series: "DOR0128",
      units: 7,
      boughtOn: "2026-01-15" as Day,
      asOf: "2026-02-15" as Day,
      macroObservations,
    });
    expect(oneUnit.paid).toBe(37n);
    expect(sevenUnits.paid).toBe(259n);
    expect(sevenUnits.paid).toBe(oneUnit.paid * 7n);
  });

  it("never prices an unknown series by analogy and honors vintage-specific issue terms", () => {
    expect(() => getPlBondIssueTerms("COI9999")).toThrowError(NotFoundError);
    try {
      evaluatePlBond({
        series: "COI9999",
        units: 1,
        boughtOn: "2026-01-01" as Day,
        asOf: "2026-06-01" as Day,
        macroObservations,
      });
      throw new Error("Expected UNKNOWN_BOND_SERIES");
    } catch (err) {
      expect(err).toBeInstanceOf(NotFoundError);
      expect((err as NotFoundError).code).toBe("UNKNOWN_BOND_SERIES");
    }

    // Older vintage TOS0825 (0.70 PLN fee) vs 2026 TOS0429 (1.00 PLN fee)
    const oldTos = evaluatePlBond({
      series: "TOS0825",
      units: 1,
      boughtOn: "2022-08-01" as Day,
      asOf: "2023-08-01" as Day,
    });
    const newTos = evaluatePlBond({
      series: "TOS0429",
      units: 1,
      boughtOn: "2026-04-01" as Day,
      asOf: "2027-04-01" as Day,
    });
    expect(oldTos.fee).toBe(70n);
    expect(newTos.fee).toBe(100n);
  });

  it("enforces anti-lookahead on macro observations, blocks missing macro with MISSING_MACRO, validates early redemption windows, and evaluates real repo snapshot", () => {
    // Future publishedAt beyond period fix day is ignored -> MISSING_MACRO
    const futurePublishedCpi: Observation[] = [
      {
        kind: "cpi_yoy",
        period: "2026-07",
        value: { n: 250n, d: 10000n },
        valueBps: 250n,
        publishedAt: "2026-09-02" as Day, // after COI0929 period 2 fix (< 2026-09-01)
        effectiveFrom: "2026-07-01" as Day,
        source: "gus:future",
        revision: 1,
      },
    ];
    expect(() =>
      evaluatePlBond({
        series: "COI0929",
        units: 1,
        boughtOn: "2025-09-01" as Day,
        asOf: "2026-10-01" as Day,
        macroObservations: futurePublishedCpi,
      }),
    ).toThrowError(expect.objectContaining({ code: "MISSING_MACRO" }));

    // Early redemption min-hold (< 7 days) and cutoff (< 20 days before maturity)
    expect(() =>
      evaluatePlBond({
        series: "TOS0429",
        units: 1,
        boughtOn: "2026-04-01" as Day,
        asOf: "2026-04-04" as Day,
        redeemOn: "2026-04-04" as Day,
      }),
    ).toThrowError(expect.objectContaining({ code: "EARLY_REDEMPTION_MIN_HOLD" }));

    expect(() =>
      evaluatePlBond({
        series: "TOS0429",
        units: 1,
        boughtOn: "2026-04-01" as Day,
        asOf: "2029-03-20" as Day,
        redeemOn: "2029-03-20" as Day,
      }),
    ).toThrowError(expect.objectContaining({ code: "EARLY_REDEMPTION_CUTOFF_WINDOW" }));

    expect(() =>
      evaluatePlBond({
        series: "TOS0429",
        units: 1,
        boughtOn: "2026-04-01" as Day,
        asOf: "2026-03-31" as Day,
      }),
    ).toThrowError(ValidationError);

    // Real verified repo macro snapshot works for COI0929 in Period 2 (2026-07 CPI in repo snapshot)
    const repo = loadVerifiedRepoMacroSnapshot();
    const realMacros: Observation[] = [
      ...repo.cpiObservations,
      ...repo.referenceObservations,
    ];
    const coiReal = evaluatePlBond({
      series: "COI0929",
      units: 2,
      boughtOn: "2025-09-01" as Day,
      asOf: "2026-10-15" as Day,
      macroObservations: realMacros,
    });
    expect(coiReal.paid).toBe(1150n); // 575n * 2 units for Year 1
    expect(coiReal.accrued).toBeGreaterThan(0n);
  });

  it("computes +5 PL business-day settlement (incl. Dec 24 from 2025+), supports requestOn, and enforces coupon record-date blackout window", () => {
    // Dec 24 (Wigilia) is skipped from 2025 onwards, but not in 2024
    expect(computeEarlyRedemptionSettlementDay("2025-12-22" as Day, 5)).toBe(
      "2026-01-02",
    );
    expect(computeEarlyRedemptionSettlementDay("2024-12-23" as Day, 5)).toBe(
      "2025-01-02",
    );

    // requestOn computes settlementOn = +5 PL business days ("2026-05-08" -> "2026-05-15")
    const requested = evaluatePlBond({
      series: "OTS0726",
      units: 2,
      boughtOn: "2026-04-15" as Day,
      asOf: "2026-05-08" as Day,
      requestOn: "2026-05-08" as Day,
    });
    expect(requested.settlementOn).toBe("2026-05-15");
    expect(requested.accrued).toBe(32n);
    expect(requested.fee).toBe(32n);
    expect(requested.redemption).toBe(20000n);

    // Record-date blackout window: COI0929 Period 1 payout is 2026-09-01; 5 PL business days before is 2026-08-25
    expect(() =>
      evaluatePlBond({
        series: "COI0929",
        units: 1,
        boughtOn: "2025-09-01" as Day,
        asOf: "2026-08-25" as Day,
        requestOn: "2026-08-25" as Day,
        macroObservations,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "EARLY_REDEMPTION_RECORD_DATE_WINDOW" }),
    );
    expect(() =>
      evaluatePlBond({
        series: "ROR1126",
        units: 1,
        boughtOn: "2025-11-30" as Day,
        asOf: "2026-02-25" as Day,
        requestOn: "2026-02-25" as Day,
        macroObservations,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "EARLY_REDEMPTION_RECORD_DATE_WINDOW" }),
    );

    // Day of coupon payout itself ("2026-09-01") is outside prior [2026-08-25, 2026-09-01) window -> allowed
    const afterPayout = evaluatePlBond({
      series: "COI0929",
      units: 1,
      boughtOn: "2025-09-01" as Day,
      asOf: "2026-09-01" as Day,
      requestOn: "2026-09-01" as Day,
      macroObservations,
    });
    expect(afterPayout.settlementOn).toBe("2026-09-08");
    expect(afterPayout.paid).toBe(575n);

    // requestOn within 5 PL business days before maturity MUST NOT bypass early-redemption checks even when settlementOn >= maturityOn
    // OTS0726 bought 2026-04-15 matures 2026-07-15; 5 PL bd before 2026-07-15 is 2026-07-08 -> settlementOn would be 2026-07-15
    expect(() =>
      evaluatePlBond({
        series: "OTS0726",
        units: 1,
        boughtOn: "2026-04-15" as Day,
        asOf: "2026-07-08" as Day,
        requestOn: "2026-07-08" as Day,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "EARLY_REDEMPTION_RECORD_DATE_WINDOW" }),
    );
    // Earlier inside 20-day cutoff before maturityRecordDay -> EARLY_REDEMPTION_CUTOFF_WINDOW
    expect(() =>
      evaluatePlBond({
        series: "OTS0726",
        units: 1,
        boughtOn: "2026-04-15" as Day,
        asOf: "2026-07-02" as Day,
        requestOn: "2026-07-02" as Day,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "EARLY_REDEMPTION_CUTOFF_WINDOW" }),
    );
    // Capitalized series (TOS0429 maturing 2029-04-01) with requestOn within 5 bd before maturity -> EARLY_REDEMPTION_CUTOFF_WINDOW
    expect(() =>
      evaluatePlBond({
        series: "TOS0429",
        units: 1,
        boughtOn: "2026-04-01" as Day,
        asOf: "2029-03-28" as Day,
        requestOn: "2029-03-28" as Day,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "EARLY_REDEMPTION_CUTOFF_WINDOW" }),
    );

    // Providing both redeemOn and requestOn simultaneously is strictly rejected
    expect(() =>
      evaluatePlBond({
        series: "OTS0726",
        units: 1,
        boughtOn: "2026-04-15" as Day,
        asOf: "2026-05-15" as Day,
        redeemOn: "2026-05-15" as Day,
        requestOn: "2026-05-08" as Day,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_REDEMPTION_DATE" }),
    );
  });

  it("loads issues.json from compiled dist/pl/bonds.js without ENOENT", async () => {
    const distBondsPath = path.resolve(
      __dirname,
      "../../packages/country-packs/dist/pl/bonds.js",
    );
    expect(fs.existsSync(distBondsPath)).toBe(true);
    const distMod = (await import(
      /* @vite-ignore */ pathToFileURL(distBondsPath).href
    )) as {
      plBondValuationEngine: BondEngine;
      listPlBondSeries: () => readonly { series: string }[];
    };
    expect(distMod.listPlBondSeries().length).toBeGreaterThanOrEqual(8);
    const val = distMod.plBondValuationEngine.run({
      series: "TOS0429",
      units: 1,
      boughtOn: "2026-04-01" as Day,
      asOf: "2029-04-01" as Day,
    });
    expect(val.redemption).toBe(11379n);
  });
});

describe("M3-14 · Bonds persistence (028_bonds.sql), M3-11 backfill non-double-counting, REST/OpenAPI/RLS & Web UI", () => {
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
  let viewerB: UserSession;
  let otherOwner: UserSession;
  let wsA: Id;
  let wsB: Id;
  let ownerACtx: Ctx;
  let sharedScopeA: Scope;

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `m314-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M314Pass!-${crypto.randomBytes(6).toString("hex")}`;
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
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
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

    const logStream = new Writable({
      write(chunk, _enc, cb) {
        capturedLogs.push(chunk.toString("utf8"));
        cb();
      },
    });
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: {
        level: "trace",
        stream: logStream,
      },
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

    ownerA = await signUpSession("Bond Owner A");
    viewerB = await signUpSession("Bond Viewer B");
    otherOwner = await signUpSession("Bond Owner B");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Bonds Household A",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsA = hhA.workspace.id;
    ownerACtx = hhA.ctx;

    const invV = await invite(hhA.ctx, viewerB.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerB.userId, invV, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const hhB = await createHouseholdWorkspace(
      otherOwner.userId,
      {
        name: "Bonds Household B",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsB = hhB.workspace.id;

    const scopeRow = await withScope(
      ownerACtx,
      async (tx) => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           LIMIT 1`,
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    sharedScopeA = {
      workspace_id: scopeRow.workspace_id,
      scope_id: scopeRow.id,
      owner_user_id: scopeRow.owner_user_id,
      visibility: scopeRow.visibility,
    };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("enforces module gating, viewer 403, unknown series 422, card secret blocking, cross-workspace 404, and OpenAPI parity", async () => {
    const openapi = buildOpenApiDocument();
    expect(openapi.paths["/api/v1/bonds/series"]?.get).toBeDefined();
    expect(openapi.paths["/api/v1/bonds/positions"]?.get).toBeDefined();
    expect(openapi.paths["/api/v1/bonds/positions"]?.post).toBeDefined();
    expect(openapi.paths["/api/v1/bonds/positions/{id}/redeem"]?.post).toBeDefined();
    expect(openapi.paths["/api/v1/bonds/simulate"]?.post).toBeDefined();

    // 1. Module disabled -> 403 MODULE_DISABLED
    const disabledRes = await app.inject({
      method: "GET",
      url: "/api/v1/bonds/positions",
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(disabledRes.statusCode).toBe(403);
    expect((disabledRes.json() as { code: string }).code).toBe("MODULE_DISABLED");

    // Enable investments_net_worth on wsA & wsB
    for (const [sess, wsId] of [
      [ownerA, wsA],
      [otherOwner, wsB],
    ] as const) {
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie: sess.cookie,
          "x-workspace-id": wsId,
          "x-csrf-token": sess.csrfToken,
          "idempotency-key": `m314-mod-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { enabledModules: ["investments_net_worth", "household"] },
      });
      expect(modRes.statusCode).toBe(200);
    }

    // 2. List supported PL bond series across all 8 families
    const seriesRes = await app.inject({
      method: "GET",
      url: "/api/v1/bonds/series",
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(seriesRes.statusCode).toBe(200);
    const seriesBody = seriesRes.json() as BondListSeriesResponseDto;
    expect(seriesBody.series.length).toBeGreaterThanOrEqual(8);

    // 3. Viewer cannot POST /bonds/positions -> 403
    const viewerPost = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: {
        origin,
        cookie: viewerB.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": viewerB.csrfToken,
        "idempotency-key": `m314-vw-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        series: "TOS0429",
        units: 10,
        boughtOn: "2026-04-01",
      },
    });
    expect(viewerPost.statusCode).toBe(403);

    // 4. Unknown bond series rejected with 422 UNKNOWN_BOND_SERIES
    const unknownRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-unk-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        series: "COI9999",
        units: 5,
        boughtOn: "2026-01-01",
      },
    });
    expect(unknownRes.statusCode).toBe(422);
    expect((unknownRes.json() as { code: string }).code).toBe("UNKNOWN_BOND_SERIES");

    // 5. Simulate TOS0429 at maturity via POST /api/v1/bonds/simulate
    const simRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/simulate",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        series: "TOS0429",
        units: 2,
        boughtOn: "2026-04-01",
        asOf: "2029-04-01",
      },
    });
    expect(simRes.statusCode).toBe(200);
    const simBody = simRes.json() as BondSimulateResponseDto;
    expect(simBody.valuation.redemptionMinor).toBe("22758");
    expect(simBody.valuation.feeMinor).toBe("0");

    // 6. Create TOS0429 position & verify cross-workspace 404 on redeem
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-cr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        series: "TOS0429",
        units: 2,
        boughtOn: "2026-04-01",
        notes: "Emergency fund tranche",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as BondCreatePositionResponseDto;
    expect(created.position.series).toBe("TOS0429");

    const crossRedeem = await app.inject({
      method: "POST",
      url: `/api/v1/bonds/positions/${created.position.id}/redeem`,
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `m314-x-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        redeemOn: "2027-10-01",
        earlyRedeemed: true,
      },
    });
    expect(crossRedeem.statusCode).toBe(404);

    // 6b. Verify contradictory earlyRedeemed=false before maturity is rejected with 422 INVALID_REDEMPTION_FLAG
    const contradictoryRedeem = await app.inject({
      method: "POST",
      url: `/api/v1/bonds/positions/${created.position.id}/redeem`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-badflag-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        redeemOn: "2027-10-01",
        earlyRedeemed: false,
      },
    });
    expect(contradictoryRedeem.statusCode).toBe(422);
    expect((contradictoryRedeem.json() as { code: string }).code).toBe(
      "INVALID_REDEMPTION_FLAG",
    );

    // 7. List positions with asOf="2027-10-01" & redeem using requestOn="2027-09-24" (+5 PL bd -> "2027-10-01")
    const listRes = await app.inject({
      method: "GET",
      url: "/api/v1/bonds/positions?asOf=2027-10-01&view=all",
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as BondListPositionsResponseDto;
    const item = listBody.positions.find((p) => p.position.id === created.position.id);
    expect(item).toBeDefined();
    expect(item!.valuation?.accruedMinor).toBe("460"); // 230n * 2
    expect(item!.valuation?.capitalizedMinor).toBe("880"); // 440n * 2

    const redeemRes = await app.inject({
      method: "POST",
      url: `/api/v1/bonds/positions/${created.position.id}/redeem`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-rd-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        requestOn: "2027-09-24",
      },
    });
    expect(redeemRes.statusCode).toBe(200);
    const redeemed = redeemRes.json() as BondRedeemPositionResponseDto;
    expect(redeemed.position.redeemedOn).toBe("2027-10-01");
    expect(redeemed.position.earlyRedeemed).toBe(true);
    expect(redeemed.valuation.settlementOn).toBe("2027-10-01");
    expect(redeemed.valuation.redemptionMinor).toBe("21140"); // 20000 + 880 + 460 - 200

    // 8. HTTP check: requestOn inside 5-bd maturity window returns 422 (never silently redeems as full maturity),
    // and passing both redeemOn + requestOn on /simulate & /redeem is rejected with 422.
    const otsRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-ots-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "private",
        series: "OTS0726",
        units: 1,
        boughtOn: "2026-04-15",
      },
    });
    expect(otsRes.statusCode).toBe(201);
    const otsId = (otsRes.json() as BondCreatePositionResponseDto).position.id;

    const otsWindowRedeem = await app.inject({
      method: "POST",
      url: `/api/v1/bonds/positions/${otsId}/redeem`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-ots-win-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        requestOn: "2026-07-08",
      },
    });
    expect(otsWindowRedeem.statusCode).toBe(422);
    expect((otsWindowRedeem.json() as { code: string }).code).toBe(
      "EARLY_REDEMPTION_RECORD_DATE_WINDOW",
    );

    const simCutoff = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/simulate",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        series: "TOS0429",
        units: 1,
        boughtOn: "2026-04-01",
        asOf: "2029-03-28",
        requestOn: "2029-03-28",
      },
    });
    expect(simCutoff.statusCode).toBe(422);
    expect((simCutoff.json() as { code: string }).code).toBe(
      "EARLY_REDEMPTION_CUTOFF_WINDOW",
    );

    const bothRedeem = await app.inject({
      method: "POST",
      url: `/api/v1/bonds/positions/${otsId}/redeem`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-both-rd-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        redeemOn: "2026-05-15",
        requestOn: "2026-05-08",
      },
    });
    expect(bothRedeem.statusCode).toBe(422);

    const bothSimulate = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/simulate",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        series: "OTS0726",
        units: 1,
        boughtOn: "2026-04-15",
        asOf: "2026-05-15",
        redeemOn: "2026-05-15",
        requestOn: "2026-05-08",
      },
    });
    expect(bothSimulate.statusCode).toBe(422);
  });

  it("wires bond_positions into M3-11 backfill() without double-counting paid COI/ROR coupons and emits structured WealthGap when macro is missing", async () => {
    // Seed GUS CPI 2026-07 (2.50%) into public.macro_series via workerPool so COI0929 Period 2 is priced in DB backfill,
    // while leaving 2027-07 CPI missing so future period beyond 2027-09 triggers WealthGap!
    await workerPool.query(
      `INSERT INTO public.macro_series (
         country, series_kind, period, value_n, value_d, value_bps, published_at, effective_from, source, revision, is_current
       )
       VALUES (
         'PL', 'cpi_yoy', '2026-07', 250, 10000, 250, '2026-08-14T12:00:00Z', '2026-07-01', 'gus:cpi-yoy', 1, true
       )
       ON CONFLICT DO NOTHING`,
    );

    // Create 1 COI0929 unit bought 2025-09-01 (redeemed_on NULL) AND a checking account + 575n coupon cash deposit on 2026-09-01!
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        name: "Bond Coupon Cash",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-09-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // Seed COI0929 position directly in sharedScopeA + coupon payout entry of 575n on 2026-09-01
    const coiRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-coi-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        series: "COI0929",
        units: 1,
        boughtOn: "2025-09-01",
      },
    });
    expect(coiRes.statusCode).toBe(201);

    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-tx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        bookedOn: "2026-09-01",
        amountMinor: "575",
        payee: "MF Skarb Państwa",
        title: "COI0929 coupon Y1",
      },
    });
    expect(txRes.statusCode).toBe(201);

    // Run backfill over 2026-08-31 .. 2026-09-02:
    // Note: earlier TOS0429 position had boughtOn=2026-04-01 and redeemedOn=2027-10-01 so BOTH COI0929 & TOS0429 are active here;
    // on 2026-09-01 COI0929 pays 575n coupon into cash account AND resets COI accrued to 0n -> NO double counting!
    const runCompleteId = await backfill(
      ownerACtx,
      sharedScopeA,
      "2026-08-31",
      "2026-09-02",
      { pool: appPool, workerPool },
    );
    await publish(runCompleteId, { ctx: ownerACtx, pool: appPool });

    const histRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=all&from=2026-08-31&to=2026-09-02",
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(histRes.statusCode).toBe(200);
    const hist = histRes.json() as NetWorthHistoryResponseDto;
    const aug31 = hist.days.find((d) => d.day === "2026-08-31")!;
    const sep01 = hist.days.find((d) => d.day === "2026-09-01")!;
    // On 2026-08-31: cash=0, COI = 10000 + 573 (364/365 of 575)
    // On 2026-09-01: cash=575, COI = 10000 + 0 accrued (575 moved to cash, NOT added twice to bonds!)
    // Meanwhile TOS0429 is in Y1 on both days (accrues +2n from Aug 31 -> Sep 01).
    // If COI paid coupon were double-counted, bondsMinor would stay >= 10575 instead of dropping by ~573!
    expect(BigInt(aug31.bondsMinor) - BigInt(sep01.bondsMinor)).toBeGreaterThanOrEqual(565n);
    expect(BigInt(sep01.cashMinor)).toBe(575n);

    // Backfill into 2027-09-02 (COI0929 Period 3 needs 2027-07 CPI which is NOT seeded) -> structured WealthGap + isComplete=false!
    const runGapId = await backfill(
      ownerACtx,
      sharedScopeA,
      "2027-09-01",
      "2027-09-02",
      { pool: appPool, workerPool },
    );
    const dayRow = await withScope(
      ownerACtx,
      async (tx) => {
        const res = await tx.client.query<{
          is_complete: boolean;
          missing: Array<{ kind: string; reason: string; instrument: string }>;
        }>(
          `SELECT is_complete, missing
           FROM public.wealth_days
           WHERE run_id = $1::uuid AND day = '2027-09-02'::date
           LIMIT 1`,
          [runGapId],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(dayRow.is_complete).toBe(false);
    expect(
      dayRow.missing.some(
        (g) => g.kind === "bond" && g.reason === "MISSING_MACRO" && g.instrument === "COI0929",
      ),
    ).toBe(true);

    // MISSING_MACRO on /bonds/simulate & /bonds/positions/:id/redeem MUST return 422 (not 404!)
    const simMissingMacro = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/simulate",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        series: "COI0929",
        units: 1,
        boughtOn: "2025-09-01",
        asOf: "2028-03-01",
      },
    });
    expect(simMissingMacro.statusCode).toBe(422);
    expect((simMissingMacro.json() as { code: string }).code).toBe("MISSING_MACRO");

    const coiPositionId = (coiRes.json() as BondCreatePositionResponseDto).position.id;
    const redeemMissingMacro = await app.inject({
      method: "POST",
      url: `/api/v1/bonds/positions/${coiPositionId}/redeem`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `m314-miss-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        redeemOn: "2028-03-01",
      },
    });
    expect(redeemMissingMacro.statusCode).toBe(422);
    expect((redeemMissingMacro.json() as { code: string }).code).toBe("MISSING_MACRO");
  });

  it("converts PL bonds in non-PL 0-decimal (JPY) and 3-decimal (KWD) workspaces using convertMoney + fixing-over-raw FX ordering, and syncs issue_terms atomically", async () => {
    // 1. Verify syncIssueTermsCatalog atomically commits all catalog series under tresorium_worker role
    await syncIssueTermsCatalog(workerPool);
    const catalogCountRes = await appPool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.issue_terms`,
    );
    expect(Number(catalogCountRes.rows[0]!.count)).toBe(PL_BOND_ISSUE_TERMS.length);

    // 2. Create DE/JPY workspace (0-decimal currency) with a 1-unit TOS0429 bought 2026-04-01 (100.00 PLN = 10000n grosz)
    const hhJpy = await createHouseholdWorkspace(
      otherOwner.userId,
      {
        name: "DE JPY Bonds",
        baseCurrency: "JPY",
        timezone: "Europe/Berlin",
        country: "DE",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const jpyScopeRes = await withScope(
      hhJpy.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           LIMIT 1`,
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    const jpyScope: Scope = {
      workspace_id: jpyScopeRes.workspace_id,
      scope_id: jpyScopeRes.id,
      owner_user_id: jpyScopeRes.owner_user_id,
      visibility: jpyScopeRes.visibility,
    };

    await withScope(
      hhJpy.ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.bond_positions (
             workspace_id, scope_id, owner_user_id, visibility,
             series, units, bought_on, revision
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'TOS0429', 1, '2026-04-01', 1)`,
          [jpyScope.workspace_id, jpyScope.scope_id, jpyScope.owner_user_id],
        );
      },
      { pool: appPool },
    );

    // Same-day FX quotes: "raw" has a LATER timestamp (18:00) than "fixing" (15:00),
    // yet "fixing" (40 JPY/PLN -> 100.00 PLN = 4000 JPY minor) MUST beat "raw" (30 JPY/PLN)!
    const jpyRunId = await backfill(
      hhJpy.ctx,
      jpyScope,
      "2026-04-01",
      "2026-04-01",
      {
        pool: appPool,
        workerPool,
        baseCurrency: "JPY",
        prefetchedFxQuotes: [
          {
            from: "PLN",
            to: "JPY",
            effectiveDay: "2026-04-01" as Day,
            value: { n: 30n, d: 1n },
            basis: "raw",
            at: "2026-04-01T18:00:00.000Z",
          },
          {
            from: "PLN",
            to: "JPY",
            effectiveDay: "2026-04-01" as Day,
            value: { n: 40n, d: 1n },
            basis: "fixing",
            at: "2026-04-01T15:00:00.000Z",
          },
        ],
      },
    );
    const jpyDayRow = await withScope(
      hhJpy.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          bonds_minor: string;
          is_complete: boolean;
        }>(
          `SELECT bonds_minor::text AS bonds_minor, is_complete
           FROM public.wealth_days
           WHERE run_id = $1::uuid AND day = '2026-04-01'::date`,
          [jpyRunId],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(jpyDayRow.is_complete).toBe(true);
    expect(jpyDayRow.bonds_minor).toBe("4000"); // 100.00 PLN * 40 = 4000 JPY (scale 0!)

    // 3. Test 3-decimal currency (KWD, scale 3): 100.00 PLN * 0.08 KWD/PLN = 8.000 KWD = 8000 minor
    const kwdRunId = await backfill(
      hhJpy.ctx,
      jpyScope,
      "2026-04-01",
      "2026-04-01",
      {
        pool: appPool,
        workerPool,
        baseCurrency: "KWD",
        prefetchedFxQuotes: [
          {
            from: "PLN",
            to: "KWD",
            effectiveDay: "2026-04-01" as Day,
            value: { n: 8n, d: 100n },
            basis: "fixing",
            at: "2026-04-01T15:00:00.000Z",
          },
        ],
      },
    );
    const kwdDayRow = await withScope(
      hhJpy.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          bonds_minor: string;
          is_complete: boolean;
        }>(
          `SELECT bonds_minor::text AS bonds_minor, is_complete
           FROM public.wealth_days
           WHERE run_id = $1::uuid AND day = '2026-04-01'::date`,
          [kwdRunId],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(kwdDayRow.is_complete).toBe(true);
    expect(kwdDayRow.bonds_minor).toBe("8000"); // 100.00 PLN * 0.08 = 8.000 KWD (scale 3!)
  });

  it("verifies web UI Bonds.tsx token compliance, lazy routing, CSRF, error handling, and EN/PL key parity", () => {
    const rootDir = path.resolve(__dirname, "../..");
    const bondsTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/Bonds.tsx"),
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
      bonds: Record<string, unknown>;
    };
    const plJson = loadWebLocaleBundle("pl") as {
      nav: Record<string, string>;
      bonds: Record<string, unknown>;
    };

    expect(mainTsx).toMatch(/lazy\(\(\)\s*=>[\s\S]*Bonds\.js/);
    expect(bondsTsx).toContain("extractApiErrorCode");
    expect(bondsTsx).toContain("MISSING_MACRO");
    expect(bondsTsx).toContain("EARLY_REDEMPTION_RECORD_DATE_WINDOW");
    expect(bondsTsx).toContain("x-csrf-token");
    expect(bondsTsx).not.toMatch(/\bstyle=/);
    expect(bondsTsx).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(bondsTsx).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);
    expect(enJson.nav.bonds).toBeTruthy();
    expect(plJson.nav.bonds).toBeTruthy();
    expect(collectLeafKeys(enJson.bonds)).toEqual(collectLeafKeys(plJson.bonds));

    expect(dbSchemaTs).toContain("issueTerms");
    expect(dbSchemaTs).toContain("bondPositions");
  });
});
