import {
  addDaysIsoDay,
  assertIsoDay,
  assertPgBigInt,
  NotFoundError,
  normalizeCurrency,
  roundRatio,
  ValidationError,
} from "@tresorium/core";
import type {
  BondEngine,
  BondInput,
  BondIssueTerms,
  BondPeriodValuation,
  BondValue,
  Currency,
  Day,
  Observation,
} from "@tresorium/core";
import rawIssuesConfig from "./issues.json" with { type: "json" };
import { selectReferenceRate, selectYearOnYear } from "./macro.js";

export const PL_BOND_FAMILIES = [
  "OTS",
  "ROR",
  "DOR",
  "TOS",
  "COI",
  "EDO",
  "ROS",
  "ROD",
] as const;

export type PlBondFamily = (typeof PL_BOND_FAMILIES)[number];

interface RawIssueEntry {
  readonly series: string;
  readonly family: string;
  readonly nominalMinor: string | number;
  readonly currency: string;
  readonly termMonths: number;
  readonly periodMonths: number;
  readonly firstPeriodRateBps: number;
  readonly indexKind: string;
  readonly marginBps: number;
  readonly minRateBps: number;
  readonly cpiDeflationFloorBps?: number;
  readonly cpiLagMonths?: number;
  readonly dayCountBasis: string;
  readonly payoutMode: string;
  readonly earlyRedemption: {
    readonly allowed: boolean;
    readonly forfeitInterest?: boolean;
    readonly feeMinorPerUnit: string | number;
    readonly minHoldDays?: number;
    readonly cutoffDaysBeforeMaturity?: number;
    readonly settlementBusinessDays?: number;
    readonly capFeeAtAccrued?: boolean;
  };
  readonly saleStartOn: string;
  readonly saleEndOn: string;
  readonly sourceUrl: string;
  readonly letterRef: string;
  readonly version: string;
}

function normalizeIssueTerms(raw: RawIssueEntry | BondIssueTerms): BondIssueTerms {
  const nominalMinor =
    typeof raw.nominalMinor === "bigint"
      ? raw.nominalMinor
      : BigInt(raw.nominalMinor);
  const feeMinorPerUnit =
    typeof raw.earlyRedemption.feeMinorPerUnit === "bigint"
      ? raw.earlyRedemption.feeMinorPerUnit
      : BigInt(raw.earlyRedemption.feeMinorPerUnit);
  assertPgBigInt(nominalMinor, "nominalMinor");
  assertPgBigInt(feeMinorPerUnit, "feeMinorPerUnit");
  return Object.freeze({
    series: raw.series.trim().toUpperCase(),
    country: "country" in raw && raw.country ? raw.country : "pl",
    family: raw.family.trim().toUpperCase(),
    nominalMinor,
    currency: normalizeCurrency(raw.currency) as Currency,
    termMonths: raw.termMonths,
    periodMonths: raw.periodMonths,
    firstPeriodRateBps: raw.firstPeriodRateBps,
    indexKind: raw.indexKind,
    marginBps: raw.marginBps,
    minRateBps: raw.minRateBps,
    cpiDeflationFloorBps: raw.cpiDeflationFloorBps ?? 0,
    cpiLagMonths: raw.cpiLagMonths ?? 2,
    dayCountBasis: raw.dayCountBasis,
    payoutMode: raw.payoutMode,
    earlyRedemption: Object.freeze({
      allowed: raw.earlyRedemption.allowed,
      forfeitInterest: raw.earlyRedemption.forfeitInterest ?? false,
      feeMinorPerUnit,
      minHoldDays: raw.earlyRedemption.minHoldDays ?? 7,
      cutoffDaysBeforeMaturity:
        raw.earlyRedemption.cutoffDaysBeforeMaturity ?? 20,
      settlementBusinessDays: raw.earlyRedemption.settlementBusinessDays ?? 5,
      capFeeAtAccrued: raw.earlyRedemption.capFeeAtAccrued ?? true,
    }),
    saleStartOn: assertIsoDay(raw.saleStartOn),
    saleEndOn: assertIsoDay(raw.saleEndOn),
    sourceUrl: raw.sourceUrl,
    letterRef: raw.letterRef,
    version: raw.version,
  });
}

const RAW_CONFIG = rawIssuesConfig as {
  readonly country: string;
  readonly currency: string;
  readonly policy: string;
  readonly issues: readonly RawIssueEntry[];
};

export const PL_BOND_ISSUE_TERMS: readonly BondIssueTerms[] = Object.freeze(
  RAW_CONFIG.issues.map((entry) => normalizeIssueTerms(entry)),
);

const ISSUE_TERMS_BY_SERIES: ReadonlyMap<string, BondIssueTerms> = new Map(
  PL_BOND_ISSUE_TERMS.map((entry) => [entry.series, entry]),
);

export function listPlBondSeries(): readonly BondIssueTerms[] {
  return PL_BOND_ISSUE_TERMS;
}

export function getPlBondIssueTerms(series: string): BondIssueTerms {
  if (typeof series !== "string" || series.trim().length === 0) {
    throw new NotFoundError("Bond series identifier must be non-empty", {
      code: "UNKNOWN_BOND_SERIES",
    });
  }
  const normalized = series.trim().toUpperCase();
  const found = ISSUE_TERMS_BY_SERIES.get(normalized);
  if (!found) {
    throw new NotFoundError(
      `Unknown Polish Treasury bond series '${normalized}' (never priced by analogy)`,
      {
        code: "UNKNOWN_BOND_SERIES",
      },
    );
  }
  return found;
}

function parseIsoDayParts(day: Day): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  const [y, m, d] = day.split("-").map((v) => Number(v));
  return { year: y!, month: m!, day: d! };
}

function formatIsoDay(year: number, month: number, day: number): Day {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` as Day;
}

function daysInGregorianMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addMonthsClamped(baseDay: Day, monthsToAdd: number): Day {
  const { year, month, day } = parseIsoDayParts(assertIsoDay(baseDay));
  const totalMonths = year * 12 + (month - 1) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const targetDay = Math.min(day, daysInGregorianMonth(targetYear, targetMonth));
  return formatIsoDay(targetYear, targetMonth, targetDay);
}

function toUtcEpochDays(day: Day): number {
  const { year, month, day: dom } = parseIsoDayParts(day);
  return Math.floor(Date.UTC(year, month - 1, dom) / 86_400_000);
}

function countCalendarDays(fromDay: Day, toDay: Day): number {
  return toUtcEpochDays(toDay) - toUtcEpochDays(fromDay);
}

function shiftMonthString(
  year: number,
  month: number,
  deltaMonths: number,
): string {
  const total = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (((total % 12) + 12) % 12) + 1;
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}`;
}

function easterSundayUtcEpochDays(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

const FIXED_PL_HOLIDAY_MMDD = new Set([
  "01-01",
  "01-06",
  "05-01",
  "05-03",
  "08-15",
  "11-01",
  "11-11",
  "12-25",
  "12-26",
]);

function isPolishBusinessDay(day: Day): boolean {
  const { year, month, day: dom } = parseIsoDayParts(day);
  const utc = Date.UTC(year, month - 1, dom);
  const dow = new Date(utc).getUTCDay();
  if (dow === 0 || dow === 6) return false;

  const mmdd = day.slice(5);
  if (FIXED_PL_HOLIDAY_MMDD.has(mmdd)) return false;
  if (mmdd === "12-24" && year >= 2025) return false;

  const epochDays = Math.floor(utc / 86_400_000);
  const easter = easterSundayUtcEpochDays(year);
  // Easter Monday (+1) and Corpus Christi (+60)
  if (epochDays === easter + 1 || epochDays === easter + 60) return false;
  return true;
}

export function subtractPolishBusinessDays(
  targetDay: Day,
  businessDays = 5,
): Day {
  let cursor = assertIsoDay(targetDay);
  let remaining = businessDays;
  while (remaining > 0) {
    cursor = addDaysIsoDay(cursor, -1);
    if (isPolishBusinessDay(cursor)) {
      remaining -= 1;
    }
  }
  return cursor;
}

export function computeNbpFixDay(periodStartDay: Day): Day {
  const { year, month } = parseIsoDayParts(assertIsoDay(periodStartDay));
  return subtractPolishBusinessDays(formatIsoDay(year, month, 1), 10);
}

export function computeEarlyRedemptionSettlementDay(
  requestDay: Day,
  settlementBusinessDays = 5,
): Day {
  let cursor = assertIsoDay(requestDay);
  let remaining = settlementBusinessDays;
  while (remaining > 0) {
    cursor = addDaysIsoDay(cursor, 1);
    if (isPolishBusinessDay(cursor)) {
      remaining -= 1;
    }
  }
  return cursor;
}

function resolvePeriodInterestRate(params: {
  readonly periodIndex: number;
  readonly periodStart: Day;
  readonly terms: BondIssueTerms;
  readonly macroObservations: readonly Observation[];
}): {
  readonly rateBps: number;
  readonly rateFixDay: Day | null;
  readonly macroPeriod: string | null;
  readonly macroPublishedAt: Day | null;
  readonly macroSource: string | null;
} {
  const { periodIndex, periodStart, terms, macroObservations } = params;
  if (periodIndex === 1 || terms.indexKind === "fixed") {
    return {
      rateBps: terms.firstPeriodRateBps,
      rateFixDay: null,
      macroPeriod: null,
      macroPublishedAt: null,
      macroSource: null,
    };
  }

  if (terms.indexKind === "cpi_yoy") {
    const { year, month } = parseIsoDayParts(periodStart);
    const lag = terms.cpiLagMonths ?? 2;
    const macroPeriod = shiftMonthString(year, month, -lag);
    // Announcement occurs in month preceding period start -> enforce strictly < periodStart.
    const rateFixDay = addDaysIsoDay(periodStart, -1);
    const obs = selectYearOnYear(macroObservations, macroPeriod, rateFixDay);
    const rawCpiBps = Number(obs.valueBps ?? 0n);
    const floorBps = terms.cpiDeflationFloorBps ?? 0;
    const effectiveCpiBps = Math.max(floorBps, rawCpiBps);
    const rateBps = Math.max(
      terms.minRateBps,
      effectiveCpiBps + terms.marginBps,
    );
    return {
      rateBps,
      rateFixDay,
      macroPeriod,
      macroPublishedAt: obs.publishedAt ?? null,
      macroSource: obs.source,
    };
  }

  if (terms.indexKind === "nbp_ref") {
    const rateFixDay = computeNbpFixDay(periodStart);
    const obs = selectReferenceRate(macroObservations, rateFixDay);
    const rawRefBps = Number(obs.valueBps ?? 0n);
    const effectiveRefBps = Math.max(0, rawRefBps);
    const rateBps = Math.max(
      terms.minRateBps,
      effectiveRefBps + terms.marginBps,
    );
    return {
      rateBps,
      rateFixDay,
      macroPeriod: rateFixDay,
      macroPublishedAt: obs.publishedAt ?? null,
      macroSource: obs.source,
    };
  }

  throw new ValidationError(
    `Unsupported bond indexKind '${terms.indexKind}' for series '${terms.series}'`,
    { code: "UNSUPPORTED_BOND_INDEX" },
  );
}

export function evaluatePlBond(input: BondInput): BondValue {
  if (!Number.isInteger(input.units) || input.units < 1) {
    throw new ValidationError("Bond units must be a positive integer", {
      code: "INVALID_BOND_UNITS",
    });
  }

  const boughtOn = assertIsoDay(input.boughtOn);
  const asOf = assertIsoDay(input.asOf);
  const explicitRedeemOn =
    input.redeemOn !== undefined && input.redeemOn !== null
      ? assertIsoDay(input.redeemOn)
      : null;
  const requestOn =
    input.requestOn !== undefined && input.requestOn !== null
      ? assertIsoDay(input.requestOn)
      : null;

  if (explicitRedeemOn !== null && requestOn !== null) {
    throw new ValidationError(
      "Cannot specify both redeemOn and requestOn simultaneously",
      { code: "INVALID_REDEMPTION_DATE" },
    );
  }

  const terms = input.issueTermsOverride
    ? normalizeIssueTerms(input.issueTermsOverride)
    : getPlBondIssueTerms(input.series);

  if (terms.periodMonths <= 0 || terms.termMonths % terms.periodMonths !== 0) {
    throw new ValidationError(
      `Invalid periodMonths (${terms.periodMonths}) for termMonths (${terms.termMonths})`,
      { code: "INVALID_BOND_TERMS" },
    );
  }

  const numPeriods = terms.termMonths / terms.periodMonths;
  const maturityOn = addMonthsClamped(boughtOn, terms.termMonths);
  const settlementOn =
    explicitRedeemOn ??
    (requestOn !== null
      ? computeEarlyRedemptionSettlementDay(
          requestOn,
          terms.earlyRedemption.settlementBusinessDays ?? 5,
        )
      : null);

  if (settlementOn !== null) {
    const checkDay = requestOn ?? settlementOn;
    if (checkDay < boughtOn || settlementOn < boughtOn) {
      throw new ValidationError(
        `Redemption date (${checkDay}) cannot precede purchase date (${boughtOn})`,
        { code: "INVALID_REDEMPTION_DATE" },
      );
    }
    if (checkDay < maturityOn) {
      if (!terms.earlyRedemption.allowed) {
        throw new ValidationError(
          `Early redemption is not allowed for series '${terms.series}'`,
          { code: "EARLY_REDEMPTION_NOT_ALLOWED" },
        );
      }
      const heldDays = countCalendarDays(boughtOn, checkDay);
      const minHold = terms.earlyRedemption.minHoldDays ?? 7;
      if (heldDays < minHold) {
        throw new ValidationError(
          `Early redemption requires holding at least ${minHold} calendar days (held ${heldDays}d)`,
          { code: "EARLY_REDEMPTION_MIN_HOLD" },
        );
      }
      if (terms.payoutMode === "periodic_payout") {
        for (let k = 1; k < numPeriods; k += 1) {
          const couponPayDay = addMonthsClamped(boughtOn, k * terms.periodMonths);
          const recordDay = subtractPolishBusinessDays(couponPayDay, 5);
          if (checkDay >= recordDay && checkDay < couponPayDay) {
            throw new ValidationError(
              `Early redemption cannot occur during coupon record-date window [${recordDay}, ${couponPayDay})`,
              { code: "EARLY_REDEMPTION_RECORD_DATE_WINDOW" },
            );
          }
        }
      } else if (terms.payoutMode === "maturity") {
        const maturityRecordDay = subtractPolishBusinessDays(maturityOn, 5);
        if (checkDay >= maturityRecordDay && checkDay < maturityOn) {
          throw new ValidationError(
            `Early redemption cannot occur during maturity record-date window [${maturityRecordDay}, ${maturityOn})`,
            { code: "EARLY_REDEMPTION_RECORD_DATE_WINDOW" },
          );
        }
      }
      const daysBeforeMaturity = countCalendarDays(checkDay, maturityOn);
      const cutoffDays = terms.earlyRedemption.cutoffDaysBeforeMaturity ?? 20;
      if (daysBeforeMaturity < cutoffDays) {
        throw new ValidationError(
          `Early redemption cannot occur within ${cutoffDays} calendar days before maturity (${maturityOn})`,
          { code: "EARLY_REDEMPTION_CUTOFF_WINDOW" },
        );
      }
    }
  } else if (asOf < boughtOn) {
    throw new ValidationError(
      `Valuation date (${asOf}) cannot precede purchase date (${boughtOn})`,
      { code: "INVALID_VALUATION_DATE" },
    );
  }

  const rawEvalDay = settlementOn ?? asOf;
  const evalDay = rawEvalDay > maturityOn ? maturityOn : rawEvalDay;
  const isAtMaturity =
    evalDay >= maturityOn && (requestOn === null || requestOn >= maturityOn);
  const macroObservations = input.macroObservations ?? [];

  const periodsPerYear = BigInt(12 / terms.periodMonths);
  let unitCapitalized = 0n;
  let unitPaid = 0n;
  let unitAccrued = 0n;
  let currentRateBps = terms.firstPeriodRateBps;
  let upcomingFallbackRate = false;
  const periods: BondPeriodValuation[] = [];
  const macroSourceSet = new Set<string>();

  for (let k = 1; k <= numPeriods; k += 1) {
    const startOn =
      k === 1
        ? boughtOn
        : addMonthsClamped(boughtOn, (k - 1) * terms.periodMonths);
    const endOn = addMonthsClamped(boughtOn, k * terms.periodMonths);
    const periodDays = countCalendarDays(startOn, endOn);
    const baseMinorPerUnit = terms.nominalMinor + unitCapitalized;

    if (evalDay < startOn) {
      periods.push({
        index: k,
        startOn,
        endOn,
        rateBps: terms.indexKind === "fixed" ? terms.firstPeriodRateBps : 0,
        baseMinorPerUnit,
        accruedMinorPerUnit: 0n,
        payoutMinorPerUnit: 0n,
        capitalizedMinorPerUnit: 0n,
        accruedDays: 0,
        periodDays,
        rateFixDay: null,
        macroPeriod: null,
        macroPublishedAt: null,
        status: "upcoming",
      });
      continue;
    }

    const rateInfo = resolvePeriodInterestRate({
      periodIndex: k,
      periodStart: startOn,
      terms,
      macroObservations,
    });
    if (rateInfo.macroSource) {
      macroSourceSet.add(rateInfo.macroSource);
    }

    const fullCouponPerUnit = roundRatio(
      baseMinorPerUnit * BigInt(rateInfo.rateBps),
      10000n * periodsPerYear,
    );

    const isStrictlyCompleted =
      evalDay > endOn ||
      (evalDay === endOn &&
        (k < numPeriods || terms.payoutMode === "capitalize"));
    const isFinalMaturityAccrued =
      k === numPeriods &&
      evalDay >= endOn &&
      terms.payoutMode !== "capitalize";

    if (isStrictlyCompleted) {
      let payoutMinorPerUnit = 0n;
      let capitalizedMinorPerUnit = 0n;
      if (terms.payoutMode === "capitalize") {
        capitalizedMinorPerUnit = fullCouponPerUnit;
        unitCapitalized += fullCouponPerUnit;
      } else if (terms.payoutMode === "periodic_payout") {
        payoutMinorPerUnit = fullCouponPerUnit;
        unitPaid += fullCouponPerUnit;
      }
      if (!upcomingFallbackRate) {
        currentRateBps = rateInfo.rateBps;
      }
      periods.push({
        index: k,
        startOn,
        endOn,
        rateBps: rateInfo.rateBps,
        baseMinorPerUnit,
        accruedMinorPerUnit: 0n,
        payoutMinorPerUnit,
        capitalizedMinorPerUnit,
        accruedDays: periodDays,
        periodDays,
        rateFixDay: rateInfo.rateFixDay,
        macroPeriod: rateInfo.macroPeriod,
        macroPublishedAt: rateInfo.macroPublishedAt,
        status: "completed",
      });
      continue;
    }

    if (isFinalMaturityAccrued) {
      unitAccrued += fullCouponPerUnit;
      currentRateBps = rateInfo.rateBps;
      upcomingFallbackRate = true;
      periods.push({
        index: k,
        startOn,
        endOn,
        rateBps: rateInfo.rateBps,
        baseMinorPerUnit,
        accruedMinorPerUnit: fullCouponPerUnit,
        payoutMinorPerUnit: 0n,
        capitalizedMinorPerUnit: 0n,
        accruedDays: periodDays,
        periodDays,
        rateFixDay: rateInfo.rateFixDay,
        macroPeriod: rateInfo.macroPeriod,
        macroPublishedAt: rateInfo.macroPublishedAt,
        status: "completed",
      });
      continue;
    }

    // Active period: startOn <= evalDay < endOn
    const accruedDays = countCalendarDays(startOn, evalDay);
    const accruedMinorPerUnit =
      accruedDays === 0
        ? 0n
        : roundRatio(
            baseMinorPerUnit * BigInt(rateInfo.rateBps) * BigInt(accruedDays),
            10000n * BigInt(periodDays) * periodsPerYear,
          );
    unitAccrued += accruedMinorPerUnit;
    currentRateBps = rateInfo.rateBps;
    upcomingFallbackRate = true;

    periods.push({
      index: k,
      startOn,
      endOn,
      rateBps: rateInfo.rateBps,
      baseMinorPerUnit,
      accruedMinorPerUnit,
      payoutMinorPerUnit: 0n,
      capitalizedMinorPerUnit: 0n,
      accruedDays,
      periodDays,
      rateFixDay: rateInfo.rateFixDay,
      macroPeriod: rateInfo.macroPeriod,
      macroPublishedAt: rateInfo.macroPublishedAt,
      status: "current",
    });
  }

  const unitsBig = BigInt(input.units);
  const principal = terms.nominalMinor * unitsBig;
  const accrued = unitAccrued * unitsBig;
  const paid = unitPaid * unitsBig;
  const capitalized = unitCapitalized * unitsBig;

  let unitFee = 0n;
  if (!isAtMaturity) {
    if (terms.earlyRedemption.forfeitInterest) {
      unitFee = unitAccrued;
    } else {
      const unitCapPool =
        terms.payoutMode === "capitalize"
          ? unitCapitalized + unitAccrued
          : unitAccrued;
      const rawFee = terms.earlyRedemption.feeMinorPerUnit;
      unitFee =
        (terms.earlyRedemption.capFeeAtAccrued ?? true) && rawFee > unitCapPool
          ? unitCapPool
          : rawFee;
    }
  }
  const fee = unitFee * unitsBig;

  const redemption =
    terms.earlyRedemption.forfeitInterest && !isAtMaturity
      ? principal
      : principal + capitalized + accrued - fee;
  const netValue = settlementOn !== null ? redemption : principal + capitalized + accrued;
  const effectiveSettlementOn =
    settlementOn !== null
      ? settlementOn > maturityOn
        ? maturityOn
        : settlementOn
      : null;

  return {
    series: terms.series,
    family: terms.family,
    units: input.units,
    principal,
    accrued,
    paid,
    capitalized,
    fee,
    redemption,
    netValue,
    currentRateBps,
    maturityOn,
    settlementOn: effectiveSettlementOn,
    periods,
    sources: {
      series: terms.series,
      letterRef: terms.letterRef,
      sourceUrl: terms.sourceUrl,
      version: terms.version,
      macroSources: Array.from(macroSourceSet),
    },
  };
}

export const plBondValuationEngine: BondEngine = {
  id: "pl-treasury-bonds",
  version: "2026.1.0",
  run(input: BondInput): BondValue {
    return evaluatePlBond(input);
  },
};
