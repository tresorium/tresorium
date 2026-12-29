import {
  assertIsoDay,
  assertPgBigInt,
  type BusinessEstimateBreakdown,
  type BusinessEstimateDetailed,
  type BusinessInput,
  type BusinessLegalSource,
  type BusinessProfileCatalogItem,
  type CalculationReport,
  type CalculationReportSource,
  type Currency,
  type Day,
  type Extension,
  type ReserveKind,
  roundRatio,
  ValidationError,
} from "@tresorium/core";
import rawBusinessRulesConfig from "./businessRules.json" with { type: "json" };

export type { BusinessInput } from "@tresorium/core";

interface RawSourceConfig {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly publishedOn: string;
  readonly verifiedOn: string;
}

interface RawRyczaltHealthTier {
  readonly maxYtdRevenueMinor: string | null;
  readonly baseMinor: string;
  readonly rateBps: number;
  readonly monthlyHealthMinor: string;
}

interface RawZusProfileConfig {
  readonly year: number;
  readonly monthlyBaseMinor: string;
  readonly pensionBps: number;
  readonly disabilityBps: number;
  readonly accidentDefaultBps: number;
  readonly sicknessBps: number;
  readonly fpFsBps: number;
  readonly fpFsApplies: boolean;
  readonly annualPensionDisabilityBaseCapMinor: string;
  readonly statutoryFpFsMinor: string;
  readonly statutoryTotalWithSicknessMinor: string;
  readonly statutoryTotalWithoutSicknessMinor: string;
  readonly ryczaltHealthTiers: readonly RawRyczaltHealthTier[];
  readonly sourceIds: readonly string[];
}

interface RawBusinessProfileConfig {
  readonly id: string;
  readonly version: string;
  readonly year: number;
  readonly periodicity: "monthly" | "quarterly";
  readonly currency: Currency;
  readonly form: string;
  readonly vatStatus: "exempt" | "monthly" | "quarterly";
  readonly zusProfile: string;
  readonly verified: boolean;
  readonly testOnly: boolean;
  readonly pit: {
    readonly kind: "ryczalt";
    readonly rateBps: number;
    readonly deductSocialBps: number;
    readonly deductFpBps: number;
    readonly deductHealthBps: number;
    readonly rounding: "ordynacja_art_63_pln" | "none";
  };
  readonly vat: {
    readonly rounding: "ordynacja_art_63_pln" | "none";
  };
  readonly sourceIds: readonly string[];
}

interface RawBusinessRulesConfig {
  readonly schemaVersion: number;
  readonly rulesVersion: string;
  readonly verifiedOn: string;
  readonly sources: Record<string, RawSourceConfig>;
  readonly zusProfiles: Record<string, RawZusProfileConfig>;
  readonly profiles: readonly RawBusinessProfileConfig[];
}

const RULES_CONFIG = rawBusinessRulesConfig as RawBusinessRulesConfig;

export const PL_BUSINESS_RULES_VERSION = RULES_CONFIG.rulesVersion;
export const PL_BUSINESS_VERIFIED_ON: Day = assertIsoDay(
  RULES_CONFIG.verifiedOn,
);

const PROFILE_MAP = new Map<string, RawBusinessProfileConfig>(
  RULES_CONFIG.profiles.map((p) => [p.id, p]),
);

function resolveLegalSources(
  sourceIds: readonly string[],
): readonly BusinessLegalSource[] {
  const out: BusinessLegalSource[] = [];
  for (const id of sourceIds) {
    const src = RULES_CONFIG.sources[id];
    if (!src) continue;
    out.push(
      Object.freeze({
        id: src.id,
        title: src.title,
        url: src.url,
        publishedOn: assertIsoDay(src.publishedOn),
        verifiedOn: assertIsoDay(src.verifiedOn),
      }),
    );
  }
  return Object.freeze(out);
}

/**
 * Ordynacja podatkowa art. 63 § 1: amounts ending in < 50 groszy round down,
 * >= 50 groszy round up to full PLN (multiples of 100 minor units).
 */
export function roundHalfUpToPln(minor: bigint): bigint {
  assertPgBigInt(minor, "minor");
  if (minor <= 0n) return 0n;
  return ((minor + 50n) / 100n) * 100n;
}

/**
 * Exact single-step rational rounding directly to full PLN (multiples of 100 minor units)
 * per Ordynacja podatkowa art. 63 § 1 — eliminates double-rounding errors on fractional grosze
 * (e.g. 147 PLN * 8.5% = 12.495 PLN -> 12 PLN, NOT 12.50 -> 13 PLN).
 */
export function roundRatioHalfUpToPln(
  numerator: bigint,
  denominator: bigint,
): bigint {
  if (denominator <= 0n) {
    throw new ValidationError("Denominator must be positive", {
      code: "INVALID_RATIO",
    });
  }
  if (numerator <= 0n) return 0n;
  const plnDenom = denominator * 100n;
  const wholePln = (numerator * 2n + plnDenom) / (plnDenom * 2n);
  return assertPgBigInt(wholePln * 100n, "pln_minor");
}

function subtractOneDay(day: Day): Day {
  const [yStr, mStr, dStr] = day.split("-");
  const dt = new Date(
    Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) - 1),
  );
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return assertIsoDay(`${y}-${m}-${d}`);
}

function isExactCalendarMonth(from: Day, to: Day): boolean {
  const [fy, fm, fd] = from.split("-").map(Number);
  if (!fy || !fm || fd !== 1) return false;
  const nextMonth = fm === 12 ? 1 : fm + 1;
  const nextYear = fm === 12 ? fy + 1 : fy;
  const expectedTo = `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`;
  return to === expectedTo;
}

function isExactCalendarQuarter(from: Day, to: Day): boolean {
  const [fy, fm, fd] = from.split("-").map(Number);
  if (!fy || !fm || fd !== 1) return false;
  if (fm !== 1 && fm !== 4 && fm !== 7 && fm !== 10) return false;
  const nextMonth = fm === 10 ? 1 : fm + 3;
  const nextYear = fm === 10 ? fy + 1 : fy;
  const expectedTo = `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`;
  return to === expectedTo;
}

function resolveRuntimeEnvironment(
  explicit?: "production" | "development" | "test",
): "production" | "development" | "test" {
  // Never allow caller-provided `explicit: "test"` or stray test markers to override production or development runtimes.
  if (
    process.env.NODE_ENV === "production" ||
    process.env.TRESORIUM_ENV === "production"
  ) {
    return "production";
  }
  if (
    process.env.NODE_ENV === "development" ||
    process.env.TRESORIUM_ENV === "development"
  ) {
    return "development";
  }
  if (explicit === "production" || explicit === "development") {
    return explicit;
  }
  if (process.env.NODE_ENV === "test" || process.env.VITEST === "true") {
    return "test";
  }
  return "development";
}

export function isTestOnlyPlBusinessProfile(profileId: string): boolean {
  return PROFILE_MAP.get(profileId)?.testOnly === true;
}

export function listPlBusinessProfiles(
  options: { readonly includeTestOnly?: boolean } = {},
): readonly BusinessProfileCatalogItem[] {
  const includeTestOnly =
    options.includeTestOnly === true && resolveRuntimeEnvironment() === "test";
  return Object.freeze(
    RULES_CONFIG.profiles
      .filter((p) => includeTestOnly || !p.testOnly)
      .map((p) =>
        Object.freeze({
          id: p.id,
          version: p.version,
          year: p.year,
          form: p.form,
          vatStatus: p.vatStatus,
          periodicity: p.periodicity,
          zusProfile: p.zusProfile,
          currency: p.currency,
          rateBps: p.pit.rateBps,
          verified: p.verified,
          legalSources: resolveLegalSources(p.sourceIds),
        }),
      ),
  );
}

export interface PlStatutoryZusResult {
  readonly socialTotalMinor: bigint;
  readonly deductibleSocialMinor: bigint;
  readonly nonDeductibleFpFsMinor: bigint;
  readonly healthMinor: bigint;
  readonly pensionMinor: bigint;
  readonly disabilityMinor: bigint;
  readonly accidentMinor: bigint;
  readonly sicknessMinor: bigint;
}

export function computePlStatutoryZus2026(params: {
  readonly zusProfile: string;
  readonly ytdRevenueMinor: bigint;
  /**
   * Paid deductible YTD social contributions (E+R+W+Ch, excluding FP/FS) subtracted from
   * YTD ryczałt revenue before evaluating the 60k / 300k PLN health-insurance tiers per ZUS rules.
   */
  readonly deductibleSocialYtdMinor?: bigint;
  readonly includeSickness?: boolean;
  readonly accidentRateBps?: bigint;
  readonly priorAnnualSocialBaseMinor?: bigint;
}): PlStatutoryZusResult | null {
  const cfg = RULES_CONFIG.zusProfiles[params.zusProfile];
  if (!cfg || cfg.ryczaltHealthTiers.length === 0) return null;

  const monthlyBase = BigInt(cfg.monthlyBaseMinor);
  const annualCap = BigInt(cfg.annualPensionDisabilityBaseCapMinor);
  const priorBase = params.priorAnnualSocialBaseMinor ?? 0n;
  const remainingCapBase =
    annualCap > priorBase ? annualCap - priorBase : 0n;
  const pensionDisabilityBase =
    monthlyBase < remainingCapBase ? monthlyBase : remainingCapBase;

  const pensionMinor = roundRatio(
    pensionDisabilityBase * BigInt(cfg.pensionBps),
    10_000n,
  );
  const disabilityMinor = roundRatio(
    pensionDisabilityBase * BigInt(cfg.disabilityBps),
    10_000n,
  );
  const accidentBps =
    params.accidentRateBps !== undefined
      ? params.accidentRateBps
      : BigInt(cfg.accidentDefaultBps);
  const accidentMinor = roundRatio(monthlyBase * accidentBps, 10_000n);
  const includeSickness = params.includeSickness ?? true;
  const sicknessMinor = includeSickness
    ? roundRatio(monthlyBase * BigInt(cfg.sicknessBps), 10_000n)
    : 0n;
  const nonDeductibleFpFsMinor = cfg.fpFsApplies
    ? roundRatio(monthlyBase * BigInt(cfg.fpFsBps), 10_000n)
    : 0n;

  const deductibleSocialMinor =
    pensionMinor + disabilityMinor + accidentMinor + sicknessMinor;
  const socialTotalMinor = deductibleSocialMinor + nonDeductibleFpFsMinor;

  const socialReduction =
    params.deductibleSocialYtdMinor !== undefined
      ? params.deductibleSocialYtdMinor
      : deductibleSocialMinor;
  const healthTierRevenueBase =
    params.ytdRevenueMinor > socialReduction
      ? params.ytdRevenueMinor - socialReduction
      : 0n;

  let healthMinor = 0n;
  for (const tier of cfg.ryczaltHealthTiers) {
    if (
      tier.maxYtdRevenueMinor === null ||
      healthTierRevenueBase <= BigInt(tier.maxYtdRevenueMinor)
    ) {
      healthMinor = BigInt(tier.monthlyHealthMinor);
      break;
    }
  }

  return {
    socialTotalMinor,
    deductibleSocialMinor,
    nonDeductibleFpFsMinor,
    healthMinor,
    pensionMinor,
    disabilityMinor,
    accidentMinor,
    sicknessMinor,
  };
}

function parseBigIntField(
  obj: Record<string, unknown>,
  key: string,
  options: { readonly allowNegative?: boolean } = {},
): bigint {
  const val = obj[key];
  let parsed: bigint;
  if (typeof val === "bigint") {
    parsed = val;
  } else if (typeof val === "string" && /^-?\d+$/.test(val.trim())) {
    parsed = BigInt(val.trim());
  } else {
    throw new ValidationError(`BusinessInput.${key} must be a bigint`, {
      code: "INVALID_BUSINESS_INPUT",
      details: { field: key },
    });
  }
  assertPgBigInt(parsed, `BusinessInput.${key}`);
  if (!options.allowNegative && parsed < 0n) {
    throw new ValidationError(`BusinessInput.${key} cannot be negative`, {
      code: "INVALID_BUSINESS_INPUT",
      details: { field: key },
    });
  }
  return parsed;
}

function parseOptionalBigIntField(
  obj: Record<string, unknown>,
  key: string,
  options: { readonly allowNegative?: boolean } = {},
): bigint | undefined {
  if (obj[key] === undefined) return undefined;
  return parseBigIntField(obj, key, options);
}

/**
 * Validating adapter parser used by `CountryPack.businessExtensions` (`pl-business`).
 */
export function parseBusinessInput(raw: unknown): BusinessInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("BusinessInput must be an object", {
      code: "INVALID_BUSINESS_INPUT",
    });
  }
  const obj = raw as Record<string, unknown>;
  if (
    !obj.period ||
    typeof obj.period !== "object" ||
    Array.isArray(obj.period)
  ) {
    throw new ValidationError("BusinessInput.period must be { from, to }", {
      code: "INVALID_BUSINESS_INPUT",
    });
  }
  const periodObj = obj.period as Record<string, unknown>;
  if (
    typeof periodObj.from !== "string" ||
    typeof periodObj.to !== "string"
  ) {
    throw new ValidationError(
      "BusinessInput.period.from and .to must be ISO dates",
      { code: "INVALID_BUSINESS_INPUT" },
    );
  }
  const from = assertIsoDay(periodObj.from);
  const to = assertIsoDay(periodObj.to);
  if (from >= to) {
    throw new ValidationError(
      "BusinessInput.period.from must precede period.to",
      { code: "INVALID_BUSINESS_INPUT" },
    );
  }
  if (typeof obj.profile !== "string" || obj.profile.trim().length === 0) {
    throw new ValidationError("BusinessInput.profile must be a non-empty string", {
      code: "INVALID_BUSINESS_INPUT",
    });
  }
  if (typeof obj.version !== "string" || obj.version.trim().length === 0) {
    throw new ValidationError("BusinessInput.version must be a non-empty string", {
      code: "INVALID_BUSINESS_INPUT",
    });
  }
  if (
    !obj.corrections ||
    typeof obj.corrections !== "object" ||
    Array.isArray(obj.corrections)
  ) {
    throw new ValidationError(
      "BusinessInput.corrections must provide { zus, pit, vat }",
      { code: "INVALID_BUSINESS_INPUT" },
    );
  }
  const corrObj = obj.corrections as Record<string, unknown>;
  const corrections: Record<ReserveKind, bigint> = {
    zus: parseBigIntField(corrObj, "zus", { allowNegative: true }),
    pit: parseBigIntField(corrObj, "pit", { allowNegative: true }),
    vat: parseBigIntField(corrObj, "vat", { allowNegative: true }),
  };

  let settledPayments: Partial<Record<ReserveKind, bigint>> | undefined;
  if (obj.settledPayments !== undefined) {
    if (
      !obj.settledPayments ||
      typeof obj.settledPayments !== "object" ||
      Array.isArray(obj.settledPayments)
    ) {
      throw new ValidationError(
        "BusinessInput.settledPayments must be an object",
        { code: "INVALID_BUSINESS_INPUT" },
      );
    }
    const spObj = obj.settledPayments as Record<string, unknown>;
    const zus = parseOptionalBigIntField(spObj, "zus");
    const pit = parseOptionalBigIntField(spObj, "pit");
    const vat = parseOptionalBigIntField(spObj, "vat");
    settledPayments = {
      ...(zus !== undefined ? { zus } : {}),
      ...(pit !== undefined ? { pit } : {}),
      ...(vat !== undefined ? { vat } : {}),
    };
  }

  let environment: "production" | "development" | "test" | undefined;
  if (obj.environment !== undefined) {
    if (
      obj.environment !== "production" &&
      obj.environment !== "development" &&
      obj.environment !== "test"
    ) {
      throw new ValidationError(
        "BusinessInput.environment must be production, development, or test",
        { code: "INVALID_BUSINESS_INPUT" },
      );
    }
    environment = obj.environment;
  }

  const ytdRevenue = parseOptionalBigIntField(obj, "ytdRevenue");
  const ytdCost = parseOptionalBigIntField(obj, "ytdCost");
  const ytdSocial = parseOptionalBigIntField(obj, "ytdSocial");
  const ytdHealth = parseOptionalBigIntField(obj, "ytdHealth");
  const vatCarryIn = parseOptionalBigIntField(obj, "vatCarryIn");
  const accidentRateBps = parseOptionalBigIntField(obj, "accidentRateBps");
  const priorAnnualSocialBase = parseOptionalBigIntField(
    obj,
    "priorAnnualSocialBase",
  );
  const confirmedFpFsMinor = parseOptionalBigIntField(
    obj,
    "confirmedFpFsMinor",
  );
  const asOf =
    typeof obj.asOf === "string" ? assertIsoDay(obj.asOf) : undefined;

  return {
    period: { from, to },
    profile: obj.profile.trim(),
    version: obj.version.trim(),
    revenue: parseBigIntField(obj, "revenue"),
    cost: parseBigIntField(obj, "cost"),
    outputVat: parseBigIntField(obj, "outputVat"),
    inputVat: parseBigIntField(obj, "inputVat"),
    social: parseBigIntField(obj, "social"),
    health: parseBigIntField(obj, "health"),
    advances: parseBigIntField(obj, "advances"),
    corrections,
    ...(ytdRevenue !== undefined ? { ytdRevenue } : {}),
    ...(ytdCost !== undefined ? { ytdCost } : {}),
    ...(ytdSocial !== undefined ? { ytdSocial } : {}),
    ...(ytdHealth !== undefined ? { ytdHealth } : {}),
    ...(vatCarryIn !== undefined ? { vatCarryIn } : {}),
    ...(settledPayments !== undefined ? { settledPayments } : {}),
    ...(typeof obj.deriveZusFromProfile === "boolean"
      ? { deriveZusFromProfile: obj.deriveZusFromProfile }
      : {}),
    ...(typeof obj.includeSickness === "boolean"
      ? { includeSickness: obj.includeSickness }
      : {}),
    ...(accidentRateBps !== undefined ? { accidentRateBps } : {}),
    ...(priorAnnualSocialBase !== undefined ? { priorAnnualSocialBase } : {}),
    ...(confirmedFpFsMinor !== undefined ? { confirmedFpFsMinor } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(asOf !== undefined ? { asOf } : {}),
  };
}

function buildPartialEstimate(params: {
  readonly period: { readonly from: Day; readonly to: Day };
  readonly currency: Currency;
  readonly missing: readonly string[];
  readonly sources: readonly CalculationReportSource[];
  readonly legalSources: readonly BusinessLegalSource[];
  readonly version: string;
  readonly asOf: Day;
  readonly assumptions: readonly string[];
}): BusinessEstimateDetailed {
  return {
    report: {
      value: null,
      period: params.period,
      currency: params.currency,
      complete: false,
      missing: [...params.missing],
      sources: [...params.sources],
      asOf: params.asOf,
      version: params.version,
      assumptions: [...params.assumptions],
    },
    breakdown: null,
    legalSources: params.legalSources,
  };
}

/**
 * Evaluates a verified Polish business tax/ZUS profile with full component breakdown,
 * legal source provenance, VAT surplus carry-forward, and strict partial fallback on
 * unknown years, unsupported forms, missing health data, or test-only profiles in production.
 */
export function estimateBusinessWithBreakdown(
  rawInput: BusinessInput,
): BusinessEstimateDetailed {
  const input = parseBusinessInput(rawInput);
  const { from, to } = input.period;
  const lastIncludedDay = subtractOneDay(to);
  const effectiveAsOf = input.asOf ?? lastIncludedDay;
  const startYear = Number(from.slice(0, 4));
  const endYear = Number(lastIncludedDay.slice(0, 4));

  const rule = PROFILE_MAP.get(input.profile);
  const missing: string[] = [];
  const assumptions: string[] = [];

  if (!rule) {
    missing.push(`unsupported_business_profile:${input.profile}`);
    return buildPartialEstimate({
      period: { from, to },
      currency: "PLN",
      missing,
      sources: [],
      legalSources: [],
      version: `${PL_BUSINESS_RULES_VERSION}:unverified`,
      asOf: effectiveAsOf,
      assumptions: [
        "Unsupported business profile remains in manual mode without guessing rates.",
      ],
    });
  }

  const legalSources = resolveLegalSources(rule.sourceIds);
  const reportSources: CalculationReportSource[] = legalSources.map((s) => ({
    id: `rule_source:${s.id}`,
    day: s.verifiedOn,
    version: `${rule.id}@${rule.version}`,
  }));

  const env = resolveRuntimeEnvironment(input.environment);
  if (rule.testOnly && env !== "test") {
    missing.push("test_profile_forbidden_in_production");
    return buildPartialEstimate({
      period: { from, to },
      currency: rule.currency,
      missing,
      sources: reportSources,
      legalSources,
      version: `${rule.id}@${rule.version}`,
      asOf: effectiveAsOf,
      assumptions: [
        "Synthetic test-only profile is disabled outside automated test execution.",
      ],
    });
  }

  if (startYear !== endYear) {
    missing.push("period_crosses_tax_year");
  } else if (startYear !== rule.year) {
    missing.push(`unverified_tax_year:${startYear}`);
  }

  if (
    (rule.periodicity === "monthly" && !isExactCalendarMonth(from, to)) ||
    (rule.periodicity === "quarterly" && !isExactCalendarQuarter(from, to))
  ) {
    missing.push("period_does_not_match_profile_periodicity");
  }

  if (input.version !== rule.version) {
    missing.push(`profile_version_mismatch:${input.version}`);
  }

  if (!rule.verified) {
    missing.push(`unverified_business_profile:${rule.id}`);
  }

  const zusCfg = RULES_CONFIG.zusProfiles[rule.zusProfile];
  if (!zusCfg) {
    missing.push(`missing_zus_profile:${rule.zusProfile}`);
  }

  if (input.ytdRevenue !== undefined && input.ytdRevenue < input.revenue) {
    missing.push("ytd_revenue_below_period_revenue");
  }

  if (rule.vatStatus === "exempt" && input.outputVat > 0n) {
    missing.push("vat_mismatch_for_exempt_profile");
  }

  const isFirstPeriodOfYear = from.endsWith("-01-01");
  if (!rule.testOnly && !isFirstPeriodOfYear) {
    if (input.ytdRevenue === undefined) {
      missing.push("missing_cumulative_ytd_revenue");
    }
    if (rule.pit.deductSocialBps > 0 && input.ytdSocial === undefined) {
      missing.push("missing_cumulative_ytd_social");
    }
    if (rule.pit.deductHealthBps > 0 && input.ytdHealth === undefined) {
      missing.push("missing_cumulative_ytd_health");
    }
  }

  // Resolve social & health contributions (either statutory profile derivation or confirmed amounts)
  let socialTotalMinor = input.social;
  let deductibleSocialMinor = input.social;
  let nonDeductibleFpFsMinor = 0n;
  let healthMinor = input.health;

  if (input.deriveZusFromProfile === true) {
    if (rule.testOnly || !zusCfg || zusCfg.ryczaltHealthTiers.length === 0) {
      missing.push("statutory_zus_derivation_unavailable");
    } else {
      const effectiveYtdRevenue =
        input.ytdRevenue !== undefined
          ? input.ytdRevenue
          : isFirstPeriodOfYear
            ? input.revenue
            : undefined;
      if (effectiveYtdRevenue === undefined) {
        missing.push("missing_ytd_revenue_for_health_tier");
      } else if (!isFirstPeriodOfYear && input.ytdSocial === undefined) {
        missing.push("missing_ytd_social_for_health_tier");
      } else {
        const statutory = computePlStatutoryZus2026({
          zusProfile: rule.zusProfile,
          ytdRevenueMinor: effectiveYtdRevenue,
          ...(input.ytdSocial !== undefined
            ? { deductibleSocialYtdMinor: input.ytdSocial }
            : {}),
          ...(input.includeSickness !== undefined
            ? { includeSickness: input.includeSickness }
            : {}),
          ...(input.accidentRateBps !== undefined
            ? { accidentRateBps: input.accidentRateBps }
            : {}),
          ...(input.priorAnnualSocialBase !== undefined
            ? { priorAnnualSocialBaseMinor: input.priorAnnualSocialBase }
            : {}),
        });
        if (!statutory) {
          missing.push("statutory_zus_derivation_unavailable");
        } else {
          socialTotalMinor = statutory.socialTotalMinor;
          deductibleSocialMinor = statutory.deductibleSocialMinor;
          nonDeductibleFpFsMinor = statutory.nonDeductibleFpFsMinor;
          healthMinor = statutory.healthMinor;
          assumptions.push(
            `Derived 2026 statutory ZUS from ${rule.zusProfile} base and YTD revenue minus paid social health tier.`,
          );
        }
      }
    }
  } else {
    if (input.health <= 0n) {
      missing.push("missing_health_contribution");
    }
    if (zusCfg && rule.pit.deductFpBps === 0) {
      const statutoryFpFs = BigInt(zusCfg.statutoryFpFsMinor);
      const statutoryWithSick = BigInt(zusCfg.statutoryTotalWithSicknessMinor);
      const statutoryNoSick = BigInt(zusCfg.statutoryTotalWithoutSicknessMinor);
      if (input.confirmedFpFsMinor !== undefined) {
        if (input.confirmedFpFsMinor > socialTotalMinor) {
          missing.push("confirmed_fp_fs_exceeds_social_total");
        } else {
          nonDeductibleFpFsMinor = input.confirmedFpFsMinor;
        }
      } else if (!zusCfg.fpFsApplies || socialTotalMinor === 0n) {
        nonDeductibleFpFsMinor = 0n;
      } else if (
        socialTotalMinor === statutoryWithSick ||
        socialTotalMinor === statutoryNoSick
      ) {
        nonDeductibleFpFsMinor = statutoryFpFs;
      } else {
        // Never guess FP/FS = 0 for custom non-statutory social totals when FP/FS applies
        missing.push("missing_confirmed_fp_fs_component");
      }
      deductibleSocialMinor = socialTotalMinor - nonDeductibleFpFsMinor;
    }
  }

  if (missing.length > 0) {
    return buildPartialEstimate({
      period: { from, to },
      currency: rule.currency,
      missing,
      sources: reportSources,
      legalSources,
      version: `${rule.id}@${rule.version}`,
      asOf: effectiveAsOf,
      assumptions: [
        "Missing or unverified inputs prevent automatic reserve calculation; use manual mode.",
      ],
    });
  }

  // Cumulative ryczałt calculation (PIT/ryczałt licz narastająco według tabeli profilu)
  const cumulativeRevenueMinor =
    input.ytdRevenue !== undefined ? input.ytdRevenue : input.revenue;
  const effectiveDeductibleSocialYtd =
    input.ytdSocial !== undefined ? input.ytdSocial : deductibleSocialMinor;
  const effectiveHealthPaidYtd =
    input.ytdHealth !== undefined ? input.ytdHealth : healthMinor;

  const appliedSocialDedMinor = roundRatio(
    effectiveDeductibleSocialYtd * BigInt(rule.pit.deductSocialBps),
    10_000n,
  );
  const appliedHealthDedMinor = roundRatio(
    effectiveHealthPaidYtd * BigInt(rule.pit.deductHealthBps),
    10_000n,
  );
  const periodHealthDedMinor = roundRatio(
    healthMinor * BigInt(rule.pit.deductHealthBps),
    10_000n,
  );

  // Exact rational taxable base numerator over 10_000n to avoid double rounding when rounding to full PLN
  const taxableBaseNumerator =
    cumulativeRevenueMinor * 10_000n -
    effectiveDeductibleSocialYtd * BigInt(rule.pit.deductSocialBps) -
    effectiveHealthPaidYtd * BigInt(rule.pit.deductHealthBps);
  const taxableBaseRawMinor =
    taxableBaseNumerator > 0n
      ? roundRatio(taxableBaseNumerator, 10_000n)
      : 0n;
  const taxableBaseMinor =
    taxableBaseNumerator <= 0n
      ? 0n
      : rule.pit.rounding === "ordynacja_art_63_pln"
        ? roundRatioHalfUpToPln(taxableBaseNumerator, 10_000n)
        : taxableBaseRawMinor;

  // Single-step exact rational rounding to full PLN per Ordynacja podatkowa art. 63 § 1
  const cumulativePitMinor =
    rule.pit.rounding === "ordynacja_art_63_pln"
      ? roundRatioHalfUpToPln(
          taxableBaseMinor * BigInt(rule.pit.rateBps),
          10_000n,
        )
      : roundRatio(taxableBaseMinor * BigInt(rule.pit.rateBps), 10_000n);

  const settledZus = input.settledPayments?.zus ?? 0n;
  const settledPit = input.settledPayments?.pit ?? 0n;
  const settledVat = input.settledPayments?.vat ?? 0n;

  const pitRaw =
    cumulativePitMinor - input.advances + input.corrections.pit - settledPit;
  const pitDueMinor = pitRaw > 0n ? pitRaw : 0n;

  // VAT: należny minus dopuszczony naliczony minus przeniesienie z poprzedniego okresu + korekty
  const vatCarryInMinor = input.vatCarryIn ?? 0n;
  let vatDueMinor = 0n;
  let vatCarryForwardMinor = 0n;
  if (rule.vatStatus === "exempt") {
    vatDueMinor = 0n;
    vatCarryForwardMinor = 0n;
  } else {
    const netVatRaw =
      input.outputVat -
      input.inputVat -
      vatCarryInMinor +
      input.corrections.vat;
    if (netVatRaw <= 0n) {
      vatDueMinor = 0n;
      vatCarryForwardMinor = -netVatRaw;
    } else {
      const roundedVat =
        rule.vat.rounding === "ordynacja_art_63_pln"
          ? roundHalfUpToPln(netVatRaw)
          : netVatRaw;
      const afterSettledVat = roundedVat - settledVat;
      vatDueMinor = afterSettledVat > 0n ? afterSettledVat : 0n;
      vatCarryForwardMinor = 0n;
    }
  }

  // ZUS: social + health + correction - settled (never negative)
  const zusRaw =
    socialTotalMinor + healthMinor + input.corrections.zus - settledZus;
  const zusDueMinor = zusRaw > 0n ? zusRaw : 0n;

  if (rule.pit.rounding === "ordynacja_art_63_pln") {
    assumptions.push(
      "Tax base and ryczałt tax rounded to full PLN per Ordynacja podatkowa art. 63 § 1.",
    );
  }
  if (rule.pit.deductFpBps === 0 && nonDeductibleFpFsMinor > 0n) {
    assumptions.push(
      "Fundusz Pracy / Fundusz Solidarnościowy excluded from ryczałt social deduction.",
    );
  }
  if (vatCarryForwardMinor > 0n) {
    assumptions.push(
      "Excess input VAT reported as carry-forward surplus; VAT reserve set to 0.",
    );
  }

  const value: Record<ReserveKind, bigint> = {
    zus: zusDueMinor,
    pit: pitDueMinor,
    vat: vatDueMinor,
  };

  const breakdown: BusinessEstimateBreakdown = {
    profileId: rule.id,
    ruleVersion: `${rule.id}@${rule.version}`,
    year: rule.year,
    form: rule.form,
    vatStatus: rule.vatStatus,
    zusProfile: rule.zusProfile,
    socialTotalMinor,
    deductibleSocialMinor,
    nonDeductibleFpFsMinor,
    healthMinor,
    deductibleHealthMinor:
      input.ytdHealth !== undefined
        ? appliedHealthDedMinor
        : periodHealthDedMinor,
    cumulativeRevenueMinor,
    taxableBaseRawMinor,
    taxableBaseMinor,
    cumulativePitMinor,
    priorAdvancesMinor: input.advances,
    pitCorrectionMinor: input.corrections.pit,
    outputVatMinor: input.outputVat,
    inputVatMinor: input.inputVat,
    vatCarryInMinor,
    vatCorrectionMinor: input.corrections.vat,
    vatDueMinor,
    vatCarryForwardMinor,
    settledPayments: {
      zus: settledZus,
      pit: settledPit,
      vat: settledVat,
    },
    legalSources,
  };

  return {
    report: {
      value,
      period: { from, to },
      currency: rule.currency,
      complete: true,
      missing: [],
      sources: reportSources,
      asOf: effectiveAsOf,
      version: `${rule.id}@${rule.version}`,
      assumptions,
    },
    breakdown,
    legalSources,
  };
}

/**
 * Public M3v2-57 contract: evaluates a verified `pl-business` profile and returns
 * a `CalculationReport<Record<ReserveKind, bigint>>`.
 */
export function estimateBusiness(
  input: BusinessInput,
): CalculationReport<Record<ReserveKind, bigint>> {
  return estimateBusinessWithBreakdown(input).report;
}

/**
 * Validating `CountryPack.businessExtensions` adapter for `pl-business`.
 */
export const plBusinessExtension: Extension<unknown, unknown> = Object.freeze({
  id: "pl-business",
  version: PL_BUSINESS_RULES_VERSION,
  run(input: unknown): CalculationReport<Record<ReserveKind, bigint>> {
    const validated = parseBusinessInput(input);
    return estimateBusiness(validated);
  },
});
