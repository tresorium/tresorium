import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBusinessWorkspace } from "../../apps/api/src/business.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import type { BusinessInput } from "../../packages/core/src/index.js";
import {
  estimateBusiness,
  estimateBusinessWithBreakdown,
  plCountryPack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import { getPack } from "../../packages/country-packs/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(
  __dirname,
  "../fixtures/m3v2/business-profiles.json",
);
const ORIGIN = "http://localhost:3497";

interface BusinessProfilesFixture {
  readonly syntheticRyczalt10NoDeductions: {
    readonly input: {
      readonly period: { readonly from: string; readonly to: string };
      readonly profile: string;
      readonly version: string;
      readonly revenue: string;
      readonly cost: string;
      readonly outputVat: string;
      readonly inputVat: string;
      readonly social: string;
      readonly health: string;
      readonly advances: string;
      readonly corrections: {
        readonly zus: string;
        readonly pit: string;
        readonly vat: string;
      };
    };
    readonly expected: {
      readonly pit: string;
      readonly vat: string;
      readonly zus: string;
    };
  };
  readonly verifiedJdg2026Ryczalt12MonthlyVatJan: {
    readonly input: {
      readonly period: { readonly from: string; readonly to: string };
      readonly profile: string;
      readonly version: string;
      readonly revenue: string;
      readonly cost: string;
      readonly outputVat: string;
      readonly inputVat: string;
      readonly social: string;
      readonly health: string;
      readonly advances: string;
      readonly corrections: {
        readonly zus: string;
        readonly pit: string;
        readonly vat: string;
      };
    };
    readonly expected: {
      readonly zus: string;
      readonly pit: string;
      readonly vat: string;
      readonly deductibleSocial: string;
      readonly nonDeductibleFpFs: string;
      readonly deductibleHealth: string;
      readonly taxableBase: string;
      readonly vatCarryForward: string;
    };
  };
  readonly verifiedJdg2026Ryczalt12CumulativeAndVatCarry: {
    readonly input: {
      readonly period: { readonly from: string; readonly to: string };
      readonly profile: string;
      readonly version: string;
      readonly revenue: string;
      readonly ytdRevenue: string;
      readonly cost: string;
      readonly outputVat: string;
      readonly inputVat: string;
      readonly vatCarryIn: string;
      readonly social: string;
      readonly health: string;
      readonly ytdSocial: string;
      readonly ytdHealth: string;
      readonly advances: string;
      readonly corrections: {
        readonly zus: string;
        readonly pit: string;
        readonly vat: string;
      };
    };
    readonly expected: {
      readonly zus: string;
      readonly pit: string;
      readonly vat: string;
      readonly vatCarryForward: string;
    };
  };
}

const fixture = JSON.parse(
  readFileSync(FIXTURE_PATH, "utf8"),
) as BusinessProfilesFixture;

function toBusinessInput(
  raw: BusinessProfilesFixture["syntheticRyczalt10NoDeductions"]["input"],
): BusinessInput {
  return {
    period: raw.period,
    profile: raw.profile,
    version: raw.version,
    revenue: BigInt(raw.revenue),
    cost: BigInt(raw.cost),
    outputVat: BigInt(raw.outputVat),
    inputVat: BigInt(raw.inputVat),
    social: BigInt(raw.social),
    health: BigInt(raw.health),
    advances: BigInt(raw.advances),
    corrections: {
      zus: BigInt(raw.corrections.zus),
      pit: BigInt(raw.corrections.pit),
      vat: BigInt(raw.corrections.vat),
    },
  };
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(rawHeaders: string | string[] | number | undefined): void {
    if (!rawHeaders) return;
    const list = Array.isArray(rawHeaders) ? rawHeaders : [String(rawHeaders)];
    for (const raw of list) {
      const first = raw.split(";")[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

describe("M3v2-57 · Verified pl-business calculation profiles & PUT /business/profile", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    await migrate({ connectionString: dbUrl });
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });
  }, 120_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("evaluates synthetic 10% ryczałt profile in test, blocks synthetic profile in production, enforces partial on unknown year / missing health / unknown form, and matches independent 2026 ZUS+MF worked examples", () => {
    // 1. Registered on plCountryPack.businessExtensions via validating adapter
    const pack = getPack("pl");
    expect(pack?.country).toBe(plCountryPack.country);
    const plBusinessExt = pack?.businessExtensions?.find(
      (ext) => ext.id === "pl-business",
    );
    expect(plBusinessExt).toBeDefined();

    // 2. Synthetic test profile: 10% ryczałt without deductions
    const synthInput = toBusinessInput(fixture.syntheticRyczalt10NoDeductions.input);
    const synthReport = estimateBusiness(synthInput);
    expect(synthReport.complete).toBe(true);
    expect(synthReport.value).toEqual({
      pit: BigInt(fixture.syntheticRyczalt10NoDeductions.expected.pit),
      vat: BigInt(fixture.syntheticRyczalt10NoDeductions.expected.vat),
      zus: BigInt(fixture.syntheticRyczalt10NoDeductions.expected.zus),
    });

    // Same result via CountryPack.businessExtensions validating adapter
    const viaExt = plBusinessExt!.run(synthInput) as ReturnType<
      typeof estimateBusiness
    >;
    expect(viaExt.complete).toBe(true);
    expect(viaExt.value).toEqual({ pit: 7000n, vat: 18400n, zus: 7000n });

    // Invalid untrusted input to adapter throws ValidationError
    expect(() => plBusinessExt!.run({ invalid: true })).toThrow();

    // 3. Synthetic test rate MUST be blocked in production
    const synthInProd = estimateBusiness({
      ...synthInput,
      environment: "production",
    });
    expect(synthInProd.complete).toBe(false);
    expect(synthInProd.value).toBeNull();
    expect(synthInProd.missing).toContain("test_profile_forbidden_in_production");

    // Also blocked when NODE_ENV === "production", TRESORIUM_ENV === "production", or non-test runtime,
    // EVEN IF caller explicitly passes environment: "test" (no production override!)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTresoriumEnv = process.env.TRESORIUM_ENV;
    const prevVitest = process.env.VITEST;
    try {
      process.env.NODE_ENV = "production";
      const synthByEnv = estimateBusiness(synthInput);
      expect(synthByEnv.complete).toBe(false);
      expect(synthByEnv.value).toBeNull();

      const synthOverrideInProd = estimateBusiness({
        ...synthInput,
        environment: "test",
      });
      expect(synthOverrideInProd.complete).toBe(false);
      expect(synthOverrideInProd.value).toBeNull();
      expect(synthOverrideInProd.missing).toContain(
        "test_profile_forbidden_in_production",
      );

      const synthExtOverrideInProd = plBusinessExt!.run({
        ...synthInput,
        environment: "test",
      }) as ReturnType<typeof estimateBusiness>;
      expect(synthExtOverrideInProd.complete).toBe(false);
      expect(synthExtOverrideInProd.value).toBeNull();

      process.env.NODE_ENV = "test";
      process.env.TRESORIUM_ENV = "production";
      const synthOverrideTresoriumProd = estimateBusiness({
        ...synthInput,
        environment: "test",
      });
      expect(synthOverrideTresoriumProd.complete).toBe(false);
      expect(synthOverrideTresoriumProd.value).toBeNull();

      delete process.env.TRESORIUM_ENV;
      process.env.NODE_ENV = "development";
      delete process.env.VITEST;
      const synthOverrideInDev = estimateBusiness({
        ...synthInput,
        environment: "test",
      });
      expect(synthOverrideInDev.complete).toBe(false);
      expect(synthOverrideInDev.value).toBeNull();

      // Minor 1: NODE_ENV=development MUST override VITEST=true!
      process.env.NODE_ENV = "development";
      process.env.VITEST = "true";
      const synthDevOverridesVitest = estimateBusiness(synthInput);
      expect(synthDevOverridesVitest.complete).toBe(false);
      expect(synthDevOverridesVitest.value).toBeNull();
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
      if (prevTresoriumEnv === undefined) {
        delete process.env.TRESORIUM_ENV;
      } else {
        process.env.TRESORIUM_ENV = prevTresoriumEnv;
      }
      if (prevVitest === undefined) {
        delete process.env.VITEST;
      } else {
        process.env.VITEST = prevVitest;
      }
    }

    // 3b. Periodicity mismatch (partial month on a monthly profile) -> partial
    const partialMonth = estimateBusiness({
      ...toBusinessInput(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.input),
      period: { from: "2026-01-01", to: "2026-01-16" },
    });
    expect(partialMonth.complete).toBe(false);
    expect(partialMonth.value).toBeNull();
    expect(partialMonth.missing).toContain(
      "period_does_not_match_profile_periodicity",
    );

    // 4. Unknown year (never carry 2026 rates into 2027 or 2025) -> partial
    const unknownYear = estimateBusiness({
      ...toBusinessInput(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.input),
      period: { from: "2027-01-01", to: "2027-02-01" },
    });
    expect(unknownYear.complete).toBe(false);
    expect(unknownYear.value).toBeNull();
    expect(unknownYear.missing.some((m) => m.includes("unverified_tax_year"))).toBe(
      true,
    );

    // 5. Missing health contribution -> partial
    const missingHealth = estimateBusiness({
      ...toBusinessInput(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.input),
      health: 0n,
    });
    expect(missingHealth.complete).toBe(false);
    expect(missingHealth.value).toBeNull();
    expect(missingHealth.missing).toContain("missing_health_contribution");

    // 6. Unsupported form outside verified list -> partial
    const unsupportedForm = estimateBusiness({
      ...toBusinessInput(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.input),
      profile: "pl-jdg-karta-podatkowa-2026",
    });
    expect(unsupportedForm.complete).toBe(false);
    expect(unsupportedForm.value).toBeNull();
    expect(
      unsupportedForm.missing.some((m) =>
        m.includes("unsupported_business_profile"),
      ),
    ).toBe(true);

    // 7. Independent verified 2026 JDG 12% ryczałt + monthly VAT example (Jan 2026, Duży ZUS, Tier 1 health)
    const janInput = toBusinessInput(
      fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.input,
    );
    const janDetailed = estimateBusinessWithBreakdown(janInput);
    expect(janDetailed.report.complete).toBe(true);
    expect(janDetailed.report.value).toEqual({
      zus: BigInt(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.zus),
      pit: BigInt(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.pit),
      vat: BigInt(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.vat),
    });
    expect(janDetailed.breakdown?.deductibleSocialMinor).toBe(
      BigInt(
        fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.deductibleSocial,
      ),
    );
    expect(janDetailed.breakdown?.nonDeductibleFpFsMinor).toBe(
      BigInt(
        fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.nonDeductibleFpFs,
      ),
    );
    expect(janDetailed.breakdown?.deductibleHealthMinor).toBe(
      BigInt(
        fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.deductibleHealth,
      ),
    );
    expect(janDetailed.breakdown?.taxableBaseMinor).toBe(
      BigInt(fixture.verifiedJdg2026Ryczalt12MonthlyVatJan.expected.taxableBase),
    );
    expect(janDetailed.breakdown?.vatCarryForwardMinor).toBe(0n);

    // Same Jan 2026 result when deriving statutory ZUS & Tier 1 health directly from profile bases/thresholds!
    const janDerived = estimateBusinessWithBreakdown({
      ...janInput,
      social: 0n,
      health: 0n,
      ytdRevenue: 1500000n,
      deriveZusFromProfile: true,
    });
    expect(janDerived.report.complete).toBe(true);
    expect(janDerived.report.value).toEqual(janDetailed.report.value);

    // 8. Cumulative March 2026 + Tier 2 health + prior advances + VAT surplus carry-forward
    const marRaw = fixture.verifiedJdg2026Ryczalt12CumulativeAndVatCarry.input;
    const marDetailed = estimateBusinessWithBreakdown({
      ...toBusinessInput(marRaw),
      ytdRevenue: BigInt(marRaw.ytdRevenue),
      ytdSocial: BigInt(marRaw.ytdSocial),
      ytdHealth: BigInt(marRaw.ytdHealth),
      vatCarryIn: BigInt(marRaw.vatCarryIn),
    });
    expect(marDetailed.report.complete).toBe(true);
    expect(marDetailed.report.value).toEqual({
      zus: BigInt(
        fixture.verifiedJdg2026Ryczalt12CumulativeAndVatCarry.expected.zus,
      ),
      pit: BigInt(
        fixture.verifiedJdg2026Ryczalt12CumulativeAndVatCarry.expected.pit,
      ),
      vat: BigInt(
        fixture.verifiedJdg2026Ryczalt12CumulativeAndVatCarry.expected.vat,
      ),
    });
    expect(marDetailed.breakdown?.vatCarryForwardMinor).toBe(
      BigInt(
        fixture.verifiedJdg2026Ryczalt12CumulativeAndVatCarry.expected
          .vatCarryForward,
      ),
    );

    // 9. Finding 2 (Critical): March calculation WITHOUT cumulative YTD inputs MUST NOT silently return PIT = 0 with complete: true!
    const marWithoutYtd = estimateBusiness(toBusinessInput(marRaw));
    expect(marWithoutYtd.complete).toBe(false);
    expect(marWithoutYtd.value).toBeNull();
    expect(marWithoutYtd.missing).toContain("missing_cumulative_ytd_revenue");
    expect(marWithoutYtd.missing).toContain("missing_cumulative_ytd_social");
    expect(marWithoutYtd.missing).toContain("missing_cumulative_ytd_health");

    // 10. Finding 3 (Important):
    // 10a. Health tier deducts paid YTD social before checking 60k PLN threshold (61k - 1788.29 = 59211.71 <= 60k -> Tier 1 49835n)
    const tierBoundary1 = estimateBusinessWithBreakdown({
      ...janInput,
      revenue: 6_100_000n,
      ytdRevenue: 6_100_000n,
      ytdSocial: 178_829n,
      social: 0n,
      health: 0n,
      deriveZusFromProfile: true,
    });
    expect(tierBoundary1.report.complete).toBe(true);
    expect(tierBoundary1.breakdown?.healthMinor).toBe(49_835n);

    const tierBoundary2 = estimateBusinessWithBreakdown({
      ...janInput,
      revenue: 6_200_000n,
      ytdRevenue: 6_200_000n,
      ytdSocial: 178_829n,
      social: 0n,
      health: 0n,
      deriveZusFromProfile: true,
    });
    expect(tierBoundary2.report.complete).toBe(true);
    expect(tierBoundary2.breakdown?.healthMinor).toBe(83_058n);

    // 10b. Unfamiliar non-statutory social total on FP/FS profile without confirmedFpFsMinor -> partial (never guess FP/FS = 0!)
    const customSocialNoFpFs = estimateBusiness({
      ...janInput,
      social: 150_000n,
    });
    expect(customSocialNoFpFs.complete).toBe(false);
    expect(customSocialNoFpFs.value).toBeNull();
    expect(customSocialNoFpFs.missing).toContain(
      "missing_confirmed_fp_fs_component",
    );

    // 10c. Zero double-rounding on PIT (art. 63 § 1 OP): 147 PLN * 8.5% = 12.495 PLN -> MUST round to 12 PLN (1200n), NOT 13 PLN!
    const singleRoundPit = estimateBusinessWithBreakdown({
      period: { from: "2026-01-01", to: "2026-02-01" },
      profile: "pl-jdg-ryczalt-85-vat-m-2026",
      version: "2026.1",
      revenue: 24_700n,
      cost: 0n,
      outputVat: 0n,
      inputVat: 0n,
      social: 0n,
      health: 20_000n, // 50% deductible = 10_000n -> taxableBase = 14_700n (147 PLN)
      advances: 0n,
      corrections: { zus: 0n, pit: 0n, vat: 0n },
    });
    expect(singleRoundPit.report.complete).toBe(true);
    expect(singleRoundPit.breakdown?.taxableBaseMinor).toBe(14_700n);
    expect(singleRoundPit.report.value?.pit).toBe(1_200n);
  });

  it("persists verified pl-business profile via PUT /business/profile, blocks synthetic test profiles over HTTP, keeps unsupported cases manual without guessing, and audits without tax_id", async () => {
    const app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      keyring,
      staticDir: false,
      verifyMigrations: false,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        trustedOrigins: [ORIGIN],
        baseURL: ORIGIN,
      },
    });
    await app.ready();

    try {
      const secretNip = "5252674798";
      const jar = new CookieJar();
      const signUpRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN },
        payload: {
          email: "jdg-owner@example.com",
          password: "CorrectHorseBatteryStaple2026!",
          name: "JDG Owner",
        },
      });
      expect(signUpRes.statusCode).toBe(200);
      jar.absorb(signUpRes.headers["set-cookie"]);
      const userId = (signUpRes.json() as { user: { id: string } }).user.id;

      const csrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { origin: ORIGIN, cookie: jar.header() },
      });
      expect(csrfRes.statusCode).toBe(200);
      jar.absorb(csrfRes.headers["set-cookie"]);
      const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

      const businessWsId = await createBusinessWorkspace(
        userId,
        "Studio JDG",
        "PL",
        secretNip,
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring,
          auditDb: auditPool,
          auditEnabled: true,
        },
      );

      const switchRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
        },
        payload: { workspaceId: businessWsId },
      });
      expect(switchRes.statusCode).toBe(200);
      jar.absorb(switchRes.headers["set-cookie"]);

      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-mod-business",
        },
        payload: { enabledModules: ["business"] },
      });
      expect(modRes.statusCode).toBe(200);

      // 1. Synthetic test profile MUST be rejected over HTTP API (422)
      const synthHttpRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/profile",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-synth-block",
        },
        payload: {
          period: "2026-03",
          mode: "calculated",
          confirmed: true,
          profile: "pl-test-ryczalt-10-flat",
          version: "test-2026.1",
          revenueMinor: "100000",
          costMinor: "0",
          outputVatMinor: "23000",
          inputVatMinor: "4600",
          socialMinor: "5000",
          healthMinor: "2000",
          advancesMinor: "3000",
          corrections: { zus: "0", pit: "0", vat: "0" },
        },
      });
      expect(synthHttpRes.statusCode).toBe(422);
      expect((synthHttpRes.json() as { code?: string }).code).toBe(
        "TEST_PROFILE_FORBIDDEN",
      );

      // 2. Unconfirmed calculated profile MUST be rejected (422)
      const unconfirmedRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/profile",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-unconfirmed",
        },
        payload: {
          period: "2026-01",
          mode: "calculated",
          confirmed: false,
          profile: "pl-jdg-ryczalt-12-vat-m-2026",
          version: "2026.1",
          revenueMinor: "1500000",
          costMinor: "0",
          outputVatMinor: "345000",
          inputVatMinor: "46000",
          socialMinor: "192676",
          healthMinor: "49835",
          advancesMinor: "0",
          corrections: { zus: "0", pit: "0", vat: "0" },
        },
      });
      expect(unconfirmedRes.statusCode).toBe(422);

      // 3. Verified 2026 JDG ryczałt 12% + monthly VAT profile persists calculated reserves
      const verifiedRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/profile",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-verified-jan",
        },
        payload: {
          period: "2026-01",
          mode: "calculated",
          confirmed: true,
          profile: "pl-jdg-ryczalt-12-vat-m-2026",
          version: "2026.1",
          revenueMinor: "1500000",
          costMinor: "0",
          outputVatMinor: "345000",
          inputVatMinor: "46000",
          socialMinor: "192676",
          healthMinor: "49835",
          advancesMinor: "0",
          corrections: { zus: "0", pit: "0", vat: "0" },
        },
      });
      expect(verifiedRes.statusCode).toBe(200);
      const verifiedBody = verifiedRes.json() as {
        profile: { mode: string; version: string; confirmedAt: string | null } | null;
        calculation: {
          complete: boolean;
          fallbackToManual: boolean;
          report: {
            value: { zus: string; pit: string; vat: string } | null;
            version: string;
          };
          breakdown: {
            vatCarryForwardMinor: string;
            taxableBaseMinor: string;
          } | null;
        };
        reserves: Array<{ kind: string; amountMinor: string; source: string }>;
        availableProfiles: Array<{ id: string }>;
      };
      expect(verifiedBody.profile?.mode).toBe("calculated");
      expect(verifiedBody.profile?.confirmedAt).not.toBeNull();
      expect(verifiedBody.calculation.complete).toBe(true);
      expect(verifiedBody.calculation.fallbackToManual).toBe(false);
      expect(verifiedBody.calculation.report.value).toEqual({
        zus: "242511",
        pit: "155600",
        vat: "299000",
      });
      expect(verifiedBody.calculation.breakdown?.taxableBaseMinor).toBe(
        "1296300",
      );
      expect(verifiedBody.calculation.breakdown?.vatCarryForwardMinor).toBe("0");
      expect(verifiedBody.reserves.every((r) => r.source === "calculated")).toBe(
        true,
      );
      expect(
        verifiedBody.availableProfiles.some(
          (p) => p.id === "pl-test-ryczalt-10-flat",
        ),
      ).toBe(false);

      // 3b. Updating calculated profile with a shifted due date updates existing unpaid reserve in place (no duplicate!)
      const shiftedDueRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/profile",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-verified-jan-shifted-due",
        },
        payload: {
          period: "2026-01",
          mode: "calculated",
          confirmed: true,
          profile: "pl-jdg-ryczalt-12-vat-m-2026",
          version: "2026.1",
          revenueMinor: "1500000",
          costMinor: "0",
          outputVatMinor: "345000",
          inputVatMinor: "46000",
          socialMinor: "192676",
          healthMinor: "49835",
          advancesMinor: "0",
          corrections: { zus: "0", pit: "0", vat: "0" },
          dueDates: { zus: "2026-02-23" },
        },
      });
      expect(shiftedDueRes.statusCode).toBe(200);
      const shiftedBody = shiftedDueRes.json() as {
        reserves: Array<{ kind: string; dueOn: string; amountMinor: string }>;
      };
      expect(shiftedBody.reserves).toHaveLength(3);
      expect(
        shiftedBody.reserves.find((r) => r.kind === "zus")?.dueOn,
      ).toBe("2026-02-23");

      // 3c. Finding 4: Falling back to manual mode on 2026-01 retires stale unpaid calculated reserves & their flow_occurrences
      const fallbackSamePeriodRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/profile",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-jan-fallback-manual",
        },
        payload: {
          period: "2026-01",
          mode: "calculated",
          confirmed: true,
          profile: "pl-jdg-ryczalt-12-vat-m-2026",
          version: "2026.1",
          revenueMinor: "1500000",
          costMinor: "0",
          outputVatMinor: "345000",
          inputVatMinor: "46000",
          socialMinor: "192676",
          healthMinor: "0", // missing health triggers manual fallback
          advancesMinor: "0",
          corrections: { zus: "0", pit: "0", vat: "0" },
        },
      });
      expect(fallbackSamePeriodRes.statusCode).toBe(200);
      const fallbackSameBody = fallbackSamePeriodRes.json() as {
        profile: { mode: string } | null;
        calculation: { fallbackToManual: boolean };
        reserves: unknown[];
      };
      expect(fallbackSameBody.calculation.fallbackToManual).toBe(true);
      expect(fallbackSameBody.profile?.mode).toBe("manual");
      expect(fallbackSameBody.reserves).toHaveLength(0);

      // 4. Unsupported year (2027) falls back to manual mode without fabricating reserves
      const year2027Res = await app.inject({
        method: "PUT",
        url: "/api/v1/business/profile",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m57-unverified-2027",
        },
        payload: {
          period: "2027-01",
          mode: "calculated",
          confirmed: true,
          profile: "pl-jdg-ryczalt-12-vat-m-2026",
          version: "2026.1",
          revenueMinor: "1500000",
          costMinor: "0",
          outputVatMinor: "345000",
          inputVatMinor: "46000",
          socialMinor: "192676",
          healthMinor: "49835",
          advancesMinor: "0",
          corrections: { zus: "0", pit: "0", vat: "0" },
        },
      });
      expect(year2027Res.statusCode).toBe(200);
      const year2027Body = year2027Res.json() as {
        profile: { mode: string } | null;
        calculation: {
          complete: boolean;
          fallbackToManual: boolean;
          report: { value: unknown };
        };
        reserves: unknown[];
      };
      expect(year2027Body.calculation.complete).toBe(false);
      expect(year2027Body.calculation.fallbackToManual).toBe(true);
      expect(year2027Body.calculation.report.value).toBeNull();
      expect(year2027Body.profile?.mode).toBe("manual");
      expect(year2027Body.reserves).toHaveLength(0);

      // 5. Audit log recorded business.profile_update and NEVER contains workspace tax_id
      const auditRows = await auditPool.query<{
        action: string;
        row_text: string;
      }>(
        `SELECT action, row_to_json(a)::text AS row_text FROM public.audit_events AS a ORDER BY seq ASC`,
      );
      expect(
        auditRows.rows.some((r) => r.action === "business.profile_update"),
      ).toBe(true);
      expect(auditRows.rows.some((r) => r.row_text.includes(secretNip))).toBe(
        false,
      );
    } finally {
      await app.close();
    }
  }, 60_000);
});
