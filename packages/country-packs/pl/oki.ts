import {
  assertIsoDay,
  assertPgBigInt,
  assertValidRatio,
  type BondInput,
  type CalculationReport,
  type CalculationReportSource,
  countCalendarDays,
  type Day,
  enumerateCalendarDays,
  expectedNbpFixingDay,
  gcdBigInt,
  type Id,
  isAllowedOkiCashKindGroup,
  isOkiAccountForm,
  isOkiCashKind,
  isOkiGroup,
  NotFoundError,
  type Observation,
  OKI_ACCOUNT_FORMS,
  OKI_CASH_KINDS,
  OKI_GROUPS,
  type OkiAccount,
  type OkiAccountForm,
  type OkiAverageResult,
  type OkiCashKind,
  type OkiClassifierPlugin,
  type OkiDay,
  type OkiEvidence,
  type OkiGroup,
  type OkiMovement,
  type OkiResult,
  type OkiRules,
  type OkiTaxableGroup,
  type OkiTotals,
  polishNbpNonWorkingDays,
  type Ratio,
  roundRatio,
  ValidationError,
  valueLinearDiscountMinor,
} from "@tresorium/core";
import { evaluatePlBond } from "./bonds.js";
import { selectReferenceRate } from "./macro.js";
import rawOkiRulesConfig from "./okiRules.json" with { type: "json" };

export {
  expectedNbpFixingDay,
  isAllowedOkiCashKindGroup,
  isOkiAccountForm,
  isOkiCashKind,
  isOkiGroup,
  OKI_ACCOUNT_FORMS,
  OKI_CASH_KINDS,
  OKI_GROUPS,
  type OkiAccount,
  type OkiAccountForm,
  type OkiAverageResult,
  type OkiCashKind,
  type OkiClassifierPlugin,
  type OkiDay,
  type OkiEvidence,
  type OkiGroup,
  type OkiMovement,
  type OkiResult,
  type OkiRules,
  type OkiTaxableGroup,
  type OkiTotals,
  polishNbpNonWorkingDays,
};

export const PL_OKI_ACT_URL =
  "https://eli.gov.pl/api/acts/DU/2026/1098/text/O/D20261098.pdf" as const;

export const PL_OKI_ARTICLE_23_URL =
  "https://eli.gov.pl/api/acts/DU/2026/1098/text/O/D20261098.pdf#page=8" as const;

export const PL_OKI_ARTICLE_24_URL =
  "https://eli.gov.pl/api/acts/DU/2026/1098/text/O/D20261098.pdf#page=9" as const;

export const PL_OKI_ARTICLE_26_URL =
  "https://eli.gov.pl/api/acts/DU/2026/1098/text/O/D20261098.pdf#page=10" as const;

export const PL_OKI_REGULATION_URL =
  "https://eli.gov.pl/api/acts/DU/2026/1569/text/O/D20261569.pdf#page=3" as const;

export const PL_OKI_MF_EDUCATION_URL =
  "https://dbajofinanse.gov.pl/co-mozesz-zyskac-korzystajac-z-osobistego-konta-inwestycyjnego/" as const;

export const OKI_AVERAGE_VERSION = "1.0.0" as const;

export const PL_OKI_ACT_CITATION =
  "Ustawa z 3 lipca 2026 r. o osobistych kontach inwestycyjnych (Dz.U. 2026 poz. 1098)" as const;

const ART_26_LEGAL_BASIS_RE =
  /(^|[^a-zA-Z0-9])art\.?\s*26([^a-zA-Z0-9]|$)/i;

/**
 * Verifies that a statutory citation explicitly references Art. 26 of the
 * Polish OKI Act (Dz.U. 2026 poz. 1098) governing asset group qualification.
 */
export function isArt26LegalBasis(article: string): boolean {
  if (typeof article !== "string") return false;
  const trimmed = article.trim();
  if (trimmed.length === 0 || trimmed.length > 160) return false;
  return ART_26_LEGAL_BASIS_RE.test(trimmed);
}

export interface OkiClassificationEvaluation {
  readonly group: OkiGroup;
  readonly conflict: boolean;
  readonly activeConfirmedCount: number;
  readonly distinctConfirmedGroups: readonly OkiGroup[];
}

/**
 * Evaluates all statutory qualification evidence records for a single `day`
 * using half-open `[valid.from, valid.to)` validity intervals.
 *
 * Rules:
 * - Never infers qualification from instrument kind (ETF/bond/equity/fund).
 * - Empty evidence, unconfirmed evidence, or missing article/source -> `"unclassified"`.
 * - Multiple conflicting confirmed groups active on `day` -> `"unclassified"` with `conflict: true`.
 */
export function evaluateOkiClassification(
  day: Day,
  evidence: readonly OkiEvidence[],
  options?: { readonly cashKind?: OkiCashKind | null },
): OkiClassificationEvaluation {
  const targetDay = assertIsoDay(day);
  const cashKind = options?.cashKind ?? null;
  const distinctGroups = new Set<OkiGroup>();
  let activeConfirmedCount = 0;

  for (const item of evidence) {
    const from = assertIsoDay(item.valid.from);
    const to = assertIsoDay(item.valid.to);
    if (from >= to) {
      throw new ValidationError(
        `Invalid OKI evidence period: valid.from (${from}) must strictly precede valid.to (${to})`,
        { code: "INVALID_PERIOD", details: { from, to } },
      );
    }
    if (targetDay < from || targetDay >= to) {
      continue;
    }
    if (!item.confirmed) {
      continue;
    }
    if (
      typeof item.article !== "string" ||
      typeof item.source !== "string" ||
      item.source.trim().length === 0 ||
      !isOkiGroup(item.group)
    ) {
      continue;
    }
    if (
      item.group !== "unclassified" &&
      !isArt26LegalBasis(item.article)
    ) {
      continue;
    }
    if (
      cashKind !== null &&
      !isAllowedOkiCashKindGroup(cashKind, item.group)
    ) {
      continue;
    }
    activeConfirmedCount += 1;
    distinctGroups.add(item.group);
  }

  const distinctList = [...distinctGroups];
  if (distinctGroups.size === 0) {
    return {
      group: "unclassified",
      conflict: false,
      activeConfirmedCount,
      distinctConfirmedGroups: distinctList,
    };
  }

  if (distinctGroups.size > 1) {
    return {
      group: "unclassified",
      conflict: true,
      activeConfirmedCount,
      distinctConfirmedGroups: distinctList,
    };
  }

  return {
    group: distinctList[0]!,
    conflict: false,
    activeConfirmedCount,
    distinctConfirmedGroups: distinctList,
  };
}

/**
 * Canonical pure OKI classifier: determines the active statutory asset group
 * (`savings` | `investment` | `non_exempt` | `unclassified`) on `day` strictly
 * from confirmed statutory evidence.
 */
export function classifyOki(
  day: Day,
  evidence: readonly OkiEvidence[],
): OkiGroup {
  return evaluateOkiClassification(day, evidence).group;
}

/**
 * Converts inclusive database validity bounds (`valid_from`, nullable `valid_to`)
 * into a half-open `[from, to)` `Period` for `OkiEvidence`.
 */
export function inclusiveDatesToOkiPeriod(
  validFrom: Day,
  validTo: Day | null,
): { readonly from: Day; readonly to: Day } {
  const from = assertIsoDay(validFrom);
  if (from >= "9999-12-31") {
    throw new ValidationError(
      `validFrom (${from}) must precede 9999-12-31`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  if (validTo === null) {
    return { from, to: "9999-12-31" };
  }
  const endInclusive = assertIsoDay(validTo);
  if (endInclusive < from) {
    throw new ValidationError(
      `validTo (${endInclusive}) cannot precede validFrom (${from})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  if (endInclusive >= "9999-12-31") {
    throw new ValidationError(
      `validTo (${endInclusive}) must precede 9999-12-31`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const [y, m, d] = endInclusive.split("-").map((part) => Number.parseInt(part, 10));
  const nextUtc = new Date(Date.UTC(y!, m! - 1, d! + 1));
  const nextDay = `${String(nextUtc.getUTCFullYear()).padStart(4, "0")}-${String(nextUtc.getUTCMonth() + 1).padStart(2, "0")}-${String(nextUtc.getUTCDate()).padStart(2, "0")}`;
  return { from, to: nextDay };
}

export const plOkiClassifier: OkiClassifierPlugin = Object.freeze({
  id: "pl-oki-art26",
  version: "1.0.0",
  classify: classifyOki,
});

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

function utcEpochDaysToIsoDay(epochDays: number): Day {
  const dt = new Date(epochDays * 86_400_000);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}` as Day;
}

/**
 * Returns Warsaw Stock Exchange (GPW / XWAR) weekday non-trading holidays for a
 * given Gregorian year (weekends are always treated as closed by the engine).
 * Includes Polish statutory holidays plus Good Friday, Christmas Eve, and
 * December 31 GPW market closure days.
 */
export function polishMarketClosedDays(year: number): ReadonlySet<Day> {
  if (!Number.isInteger(year) || year < 1991 || year > 2100) {
    throw new ValidationError(
      `Unsupported Polish market calendar year: ${String(year)}`,
      { code: "INVALID_YEAR" },
    );
  }
  const yyyy = String(year).padStart(4, "0");
  const easter = easterSundayUtcEpochDays(year);
  const closed = new Set<Day>([
    `${yyyy}-01-01`,
    `${yyyy}-01-06`,
    utcEpochDaysToIsoDay(easter - 2), // Good Friday (GPW closed)
    utcEpochDaysToIsoDay(easter + 1), // Easter Monday
    `${yyyy}-05-01`,
    `${yyyy}-05-03`,
    utcEpochDaysToIsoDay(easter + 60), // Corpus Christi
    `${yyyy}-08-15`,
    `${yyyy}-11-01`,
    `${yyyy}-11-11`,
    `${yyyy}-12-24`, // GPW closed + Polish statutory holiday from 2025
    `${yyyy}-12-25`,
    `${yyyy}-12-26`,
    `${yyyy}-12-31`, // GPW non-trading session
  ]);
  return closed;
}

export interface PlOkiArt24SavingsBondValuation {
  readonly series: string;
  readonly minor: bigint;
  readonly principal: bigint;
  readonly capitalized: bigint;
  readonly accrued: bigint;
  readonly excludedEarlyRedemptionFee: bigint;
}

/**
 * Values Polish retail Treasury savings bonds under OKI Act art. 24:
 * nominal principal + capitalized interest + accrued interest WITHOUT deducting
 * early-redemption fees (paid coupons are excluded because they settle into cash).
 */
export function valuePlSavingsBondForOkiArt24(
  input: BondInput,
): PlOkiArt24SavingsBondValuation {
  const valuation = evaluatePlBond(input);
  const minor = assertPgBigInt(
    valuation.principal + valuation.capitalized + valuation.accrued,
    "oki.art24.savingsBond.minor",
  );
  return {
    series: valuation.series,
    minor,
    principal: valuation.principal,
    capitalized: valuation.capitalized,
    accrued: valuation.accrued,
    excludedEarlyRedemptionFee: valuation.fee,
  };
}

export const valueLinearDiscountForOkiArt24 = valueLinearDiscountMinor;

const OKI_TAXABLE_GROUPS: readonly OkiTaxableGroup[] = [
  "savings",
  "investment",
  "non_exempt",
] as const;

function reduceOkiRatio(n: bigint, d: bigint): Ratio {
  if (typeof n !== "bigint" || typeof d !== "bigint") {
    throw new TypeError("Ratio numerator and denominator must be bigint");
  }
  if (d <= 0n) {
    throw new RangeError(
      "Ratio denominator d must be strictly positive (d > 0)",
    );
  }
  if (n === 0n) {
    return { n: 0n, d: 1n };
  }
  const divisor = gcdBigInt(n, d);
  return {
    n: n / divisor,
    d: d / divisor,
  };
}

function zeroOkiTotals(): OkiTotals {
  return {
    savings: { n: 0n, d: 1n },
    investment: { n: 0n, d: 1n },
    non_exempt: { n: 0n, d: 1n },
  };
}

/**
 * Proportionally allocates a non-negative same-day deposit/withdrawal correction
 * `W` across the three statutory OKI groups (`savings`, `investment`, `non_exempt`)
 * by their annual EOD valuation sums using exact reduced `Ratio` fractions.
 *
 * Returns `null` when `correction > 0n` and total annual EOD sum is `0n`
 * (signalling institution reconciliation `RECONCILE_INSTITUTION` without dividing by zero).
 */
export function allocateOkiSameDayCorrection(
  correction: bigint,
  groupSums: Readonly<Record<OkiTaxableGroup, bigint>>,
): OkiTotals | null {
  if (typeof correction !== "bigint" || correction < 0n) {
    throw new ValidationError(
      "OKI same-day correction must be a non-negative bigint",
      { code: "INVALID_OKI_CORRECTION" },
    );
  }
  for (const group of OKI_TAXABLE_GROUPS) {
    const val = groupSums[group];
    if (typeof val !== "bigint" || val < 0n) {
      throw new ValidationError(
        `OKI annual group sum for '${group}' must be a non-negative bigint`,
        { code: "INVALID_OKI_GROUP_SUM", details: { group } },
      );
    }
  }
  if (correction === 0n) {
    return zeroOkiTotals();
  }
  const total =
    groupSums.savings + groupSums.investment + groupSums.non_exempt;
  if (total === 0n) {
    return null;
  }
  return {
    savings: reduceOkiRatio(correction * groupSums.savings, total),
    investment: reduceOkiRatio(correction * groupSums.investment, total),
    non_exempt: reduceOkiRatio(correction * groupSums.non_exempt, total),
  };
}

/**
 * Computes annual and held-period exact rational OKI asset averages per account
 * under Polish OKI Act art. 23 & art. 26 ust. 3 (Dz.U. 2026 poz. 1098) and
 * §7 pkt 8 of the Regulation of 23 Nov 2026 (Dz.U. 2026 poz. 1569).
 *
 * Key statutory invariants:
 * - Same-day correction `W = Σ_d min(deposits_d, withdrawals_d)` over confirmed
 *   taxpayer deposits/withdrawals (excluding transfers and trading turnover),
 *   set to `0n` exclusively under the documented art. 23 ust. 5 fund exception.
 * - `W` is allocated proportionally across statutory groups by their annual EOD
 *   valuation sums with exact reduced `Ratio` fractions (zero float, zero early rounding).
 * - Confirmed zero annual EOD sum (complete sources, no outages, missing days,
 *   or unclassified assets) with `W > 0n` returns `value: null`, `complete: false`,
 *   and `RECONCILE_INSTITUTION` (never divides by zero).
 * - Incomplete EOD weights (outage, missing active days, or unclassified assets)
 *   with `W > 0n` returns `value: null`, `complete: false`, preserving all
 *   root-cause missing codes plus `INCOMPLETE_OKI_CORRECTION_WEIGHTS` without
 *   distorting group weights or emitting `RECONCILE_INSTITUTION`.
 * - `annual` divides by full tax-year calendar days (`365n` or `366n` in leap years);
 *   `held` divides by inclusive held days inside `year`. Partial-year holding emits
 *   `warning: true` until official MF form/explanations resolve the denominator discrepancy.
 * - Number of available priced days NEVER determines denominator `D`.
 * - Missing active days, valuation outages, or any `unclassified` group row block
 *   a full result (`complete: false`).
 */
export function okiAverage(
  account: OkiAccount,
  year: number,
  days: readonly OkiDay[],
  flows: readonly OkiMovement[],
): CalculationReport<OkiAverageResult> {
  if (!account || typeof account !== "object") {
    throw new ValidationError("OkiAccount must be an object", {
      code: "INVALID_OKI_ACCOUNT",
    });
  }
  if (
    typeof account.portfolioId !== "string" ||
    account.portfolioId.trim().length === 0
  ) {
    throw new ValidationError("OkiAccount.portfolioId must be a non-empty string", {
      code: "INVALID_OKI_ACCOUNT",
    });
  }
  if (typeof account.fundException !== "boolean") {
    throw new ValidationError("OkiAccount.fundException must be a boolean", {
      code: "INVALID_OKI_ACCOUNT",
    });
  }
  const opened = assertIsoDay(account.opened);
  const closed = account.closed !== null ? assertIsoDay(account.closed) : null;
  if (closed !== null && closed < opened) {
    throw new ValidationError(
      `OkiAccount.closed (${closed}) cannot precede opened (${opened})`,
      { code: "INVALID_DATE_RANGE", details: { opened, closed } },
    );
  }
  if (!Number.isInteger(year) || year < 1999 || year > 2100) {
    throw new ValidationError(`Invalid OKI tax year '${String(year)}'`, {
      code: "INVALID_YEAR",
      details: { year },
    });
  }
  if (!Array.isArray(days)) {
    throw new ValidationError("days must be an array of OkiDay", {
      code: "INVALID_OKI_DAYS",
    });
  }
  if (!Array.isArray(flows)) {
    throw new ValidationError("flows must be an array of OkiMovement", {
      code: "INVALID_OKI_MOVEMENTS",
    });
  }

  // Validate all movement entries upfront
  const validatedFlows: Array<{
    readonly day: Day;
    readonly deposit: bigint;
    readonly withdrawal: bigint;
  }> = [];
  for (const flow of flows) {
    if (!flow || typeof flow !== "object") {
      throw new ValidationError("OkiMovement entry must be an object", {
        code: "INVALID_OKI_MOVEMENT",
      });
    }
    const day = assertIsoDay(flow.day);
    if (
      typeof flow.deposit !== "bigint" ||
      typeof flow.withdrawal !== "bigint"
    ) {
      throw new ValidationError(
        "OkiMovement deposit and withdrawal must be bigint",
        { code: "INVALID_OKI_MOVEMENT" },
      );
    }
    assertPgBigInt(flow.deposit, "okiMovement.deposit");
    assertPgBigInt(flow.withdrawal, "okiMovement.withdrawal");
    if (flow.deposit < 0n || flow.withdrawal < 0n) {
      throw new ValidationError(
        `OkiMovement deposit and withdrawal must be non-negative on ${day}`,
        { code: "INVALID_OKI_MOVEMENT", details: { day } },
      );
    }
    validatedFlows.push({
      day,
      deposit: flow.deposit,
      withdrawal: flow.withdrawal,
    });
  }

  // Validate all OkiDay entries upfront
  const validatedDays: Array<{
    readonly portfolioId: string;
    readonly day: Day;
    readonly group: OkiGroup;
    readonly minor: bigint | null;
    readonly sourceDay: Day | null;
    readonly missing: readonly string[];
  }> = [];
  for (const row of days) {
    if (!row || typeof row !== "object") {
      throw new ValidationError("OkiDay entry must be an object", {
        code: "INVALID_OKI_DAY",
      });
    }
    if (
      typeof row.portfolioId !== "string" ||
      row.portfolioId.trim().length === 0
    ) {
      throw new ValidationError("OkiDay.portfolioId must be a non-empty string", {
        code: "INVALID_OKI_DAY",
      });
    }
    const day = assertIsoDay(row.day);
    if (!isOkiGroup(row.group)) {
      throw new ValidationError(`Invalid OkiGroup '${String(row.group)}'`, {
        code: "INVALID_OKI_GROUP",
      });
    }
    const sourceDay =
      row.sourceDay !== null ? assertIsoDay(row.sourceDay) : null;
    if (sourceDay !== null && sourceDay > day) {
      throw new ValidationError(
        `OkiDay.sourceDay (${sourceDay}) cannot follow day (${day})`,
        { code: "INVALID_SOURCE_DAY", details: { day, sourceDay } },
      );
    }
    const minor =
      row.minor !== null ? assertPgBigInt(row.minor, "okiDay.minor") : null;
    const missing = Array.isArray(row.missing)
      ? (row.missing as readonly unknown[])
          .filter(
            (m: unknown): m is string =>
              typeof m === "string" && m.trim().length > 0,
          )
          .map((m: string) => m.trim())
      : [];
    validatedDays.push({
      portfolioId: row.portfolioId,
      day,
      group: row.group,
      minor,
      sourceDay,
      missing,
    });
  }

  const yyyy = String(year).padStart(4, "0");
  const nextYyyy = String(year + 1).padStart(4, "0");
  const yearStart = `${yyyy}-01-01` as Day;
  const yearEnd = `${yyyy}-12-31` as Day;
  const nextYearStart = `${nextYyyy}-01-01` as Day;
  const period = { from: yearStart, to: nextYearStart };
  const annualDenom = BigInt(countCalendarDays(yearStart, yearEnd));

  const activeFrom = opened > yearStart ? opened : yearStart;
  const activeTo = closed !== null && closed < yearEnd ? closed : yearEnd;

  // Account not active during `year`: clean zero totals, no divide-by-zero, no warning.
  if (activeFrom > activeTo) {
    const assumptions = [
      `Account ${account.portfolioId} was not active during tax year ${year} (opened ${opened}, closed ${closed ?? "open"}).`,
      `Primary annual denominator for ${year} is D=${annualDenom.toString(10)} calendar days per art. 23 & art. 26 ust. 3 (Dz.U. 2026 poz. 1098).`,
      ...(year < 2027
        ? [
            "Simulation mode: Polish OKI Act (Dz.U. 2026 poz. 1098) enters into force on 2027-01-01.",
          ]
        : []),
    ];
    const sources: CalculationReportSource[] = [
      {
        id: `oki_days:${account.portfolioId}`,
        day: yearEnd,
        version: OKI_AVERAGE_VERSION,
      },
      {
        id: "pl_oki_act:DU/2026/1098#art23,26",
        day: "2026-07-03",
        version: "2026-1098",
      },
      {
        id: "pl_oki_reg:DU/2026/1569#par7pkt8",
        day: "2026-11-23",
        version: "2026-1569",
      },
    ];
    return {
      value: {
        annual: zeroOkiTotals(),
        held: zeroOkiTotals(),
        correction: 0n,
        warning: false,
      },
      period,
      currency: "PLN",
      complete: true,
      missing: [],
      sources,
      asOf: yearEnd,
      version: OKI_AVERAGE_VERSION,
      assumptions,
    };
  }

  const heldDays = BigInt(countCalendarDays(activeFrom, activeTo));
  const warning = heldDays < annualDenom;
  const asOf = activeTo;

  // 1. Sum positive taxpayer deposits and withdrawals per active day
  const dailyFlows = new Map<Day, { deposit: bigint; withdrawal: bigint }>();
  for (const flow of validatedFlows) {
    if (flow.day < activeFrom || flow.day > activeTo) continue;
    const bucket = dailyFlows.get(flow.day) ?? { deposit: 0n, withdrawal: 0n };
    bucket.deposit += flow.deposit;
    bucket.withdrawal += flow.withdrawal;
    dailyFlows.set(flow.day, bucket);
  }

  let rawCorrection = 0n;
  for (const bucket of dailyFlows.values()) {
    if (bucket.deposit > 0n && bucket.withdrawal > 0n) {
      rawCorrection +=
        bucket.deposit < bucket.withdrawal
          ? bucket.deposit
          : bucket.withdrawal;
    }
  }
  const correction = account.fundException ? 0n : rawCorrection;

  // 2. Aggregate daily EOD group valuations for this portfolio inside [activeFrom, activeTo]
  const seenDayGroup = new Set<string>();
  const coveredDays = new Set<Day>();
  const missingSet = new Set<string>();
  const groupSums: Record<OkiTaxableGroup, bigint> = {
    savings: 0n,
    investment: 0n,
    non_exempt: 0n,
  };

  let latestObservedDay: Day | null = null;
  let hasOutage = false;
  let hasUnclassified = false;
  let hasNegativeMinor = false;

  for (const row of validatedDays) {
    if (row.portfolioId !== account.portfolioId) continue;
    if (row.day < activeFrom || row.day > activeTo) continue;

    const dupKey = `${row.day}|${row.group}`;
    if (seenDayGroup.has(dupKey)) {
      throw new ValidationError(
        `Duplicate OkiDay entry for portfolio ${account.portfolioId} on ${row.day} group '${row.group}'`,
        {
          code: "DUPLICATE_OKI_DAY",
          details: { portfolioId: account.portfolioId, day: row.day, group: row.group },
        },
      );
    }
    seenDayGroup.add(dupKey);
    coveredDays.add(row.day);
    if (latestObservedDay === null || row.day > latestObservedDay) {
      latestObservedDay = row.day;
    }

    if (row.missing.length > 0) {
      hasOutage = true;
      for (const code of row.missing) {
        missingSet.add(code);
      }
    }

    if (row.minor === null) {
      hasOutage = true;
      if (row.missing.length === 0) {
        missingSet.add(`MISSING_OKI_VALUATION:${row.day}:${row.group}`);
      }
    } else if (row.minor < 0n) {
      hasNegativeMinor = true;
      missingSet.add("RECONCILE_INSTITUTION");
      missingSet.add(`NEGATIVE_OKI_VALUATION:${row.day}:${row.group}`);
    }

    if (row.group === "unclassified") {
      hasUnclassified = true;
      missingSet.add("UNCLASSIFIED_OKI_ASSETS");
    } else if (row.minor !== null && row.minor >= 0n) {
      groupSums[row.group] += row.minor;
    }
  }

  // 3. Detect any uncovered active calendar days (D NEVER shrinks to priced day count)
  const activeCalendarDays = enumerateCalendarDays(activeFrom, activeTo);
  const uncoveredDays: Day[] = [];
  for (const d of activeCalendarDays) {
    if (!coveredDays.has(d)) {
      uncoveredDays.push(d);
    }
  }
  if (uncoveredDays.length > 0) {
    missingSet.add("MISSING_OKI_VALUATION_DAYS");
    if (uncoveredDays.length <= 5) {
      for (const d of uncoveredDays) {
        missingSet.add(`MISSING_OKI_DAY:${d}`);
      }
    } else {
      missingSet.add(
        `MISSING_OKI_DAYS:${uncoveredDays[0]}..${uncoveredDays[uncoveredDays.length - 1]}(${uncoveredDays.length})`,
      );
    }
  }

  const sources: CalculationReportSource[] = [
    {
      id: `oki_days:${account.portfolioId}`,
      day: latestObservedDay ?? asOf,
      version: OKI_AVERAGE_VERSION,
    },
    {
      id: "pl_oki_act:DU/2026/1098#art23,26",
      day: "2026-07-03",
      version: "2026-1098",
    },
    {
      id: "pl_oki_reg:DU/2026/1569#par7pkt8",
      day: "2026-11-23",
      version: "2026-1569",
    },
    ...(warning
      ? [
          {
            id: "mf_education:dbajofinanse_oki",
            day: "2026-11-23" as Day,
            version: "informational",
          },
        ]
      : []),
  ];

  const assumptions: string[] = [
    `Primary annual denominator uses full tax-year calendar days D=${annualDenom.toString(10)} per art. 23 & art. 26 ust. 3 (Dz.U. 2026 poz. 1098) and §7 pkt 8 (Dz.U. 2026 poz. 1569).`,
    `Comparison held-period denominator uses inclusive active holding days in ${year} (${heldDays.toString(10)} day(s), ${activeFrom}..${activeTo}); available priced days never determine D.`,
    ...(warning
      ? [
          `Partial-year holding (${heldDays.toString(10)}/${annualDenom.toString(10)} days): statutory full-year denominator and MF educational held-period denominator diverge; confirm against official MF form/explanations before final use.`,
        ]
      : []),
    account.fundException
      ? "Same-day deposit/withdrawal correction set to 0n under documented art. 23 ust. 5 investment-fund exception prohibiting same-day purchase and redemption/repurchase of the same units."
      : "Same-day correction W = sum_d min(deposits_d, withdrawals_d) across confirmed taxpayer cash flows (excluding transfers and trading turnover), allocated proportionally by annual group EOD sums using exact rational arithmetic.",
    ...(year < 2027
      ? [
          "Simulation mode: Polish OKI Act (Dz.U. 2026 poz. 1098) enters into force on 2027-01-01.",
        ]
      : []),
  ];

  const totalEodSum =
    groupSums.savings + groupSums.investment + groupSums.non_exempt;
  const hasIncompleteWeights =
    hasOutage || hasUnclassified || uncoveredDays.length > 0;
  const hasIncompleteCorrectionWeights =
    correction > 0n && hasIncompleteWeights;
  const hasConfirmedZeroEodWithCorrection =
    correction > 0n && totalEodSum === 0n && !hasIncompleteWeights;

  if (
    hasNegativeMinor ||
    hasIncompleteCorrectionWeights ||
    hasConfirmedZeroEodWithCorrection
  ) {
    if (hasNegativeMinor || hasConfirmedZeroEodWithCorrection) {
      missingSet.add("RECONCILE_INSTITUTION");
    }
    if (hasIncompleteCorrectionWeights) {
      missingSet.add("INCOMPLETE_OKI_CORRECTION_WEIGHTS");
      assumptions.push(
        "Same-day correction W > 0 cannot be proportionally allocated across OKI groups because daily EOD valuation weights are incomplete (valuation outage, missing active calendar days, or unclassified assets).",
      );
    }
    return {
      value: null,
      period,
      currency: "PLN",
      complete: false,
      missing: [...missingSet].sort(),
      sources,
      asOf,
      version: OKI_AVERAGE_VERSION,
      assumptions,
    };
  }

  const buildTotalsForDenominator = (denom: bigint): OkiTotals => {
    if (correction === 0n) {
      return {
        savings: reduceOkiRatio(groupSums.savings, denom),
        investment: reduceOkiRatio(groupSums.investment, denom),
        non_exempt: reduceOkiRatio(groupSums.non_exempt, denom),
      };
    }
    // Exact rational identity: (V_g + W * V_g / S) / D = V_g * (S + W) / (S * D)
    const adjustedTotal = totalEodSum + correction;
    const combinedDenom = totalEodSum * denom;
    return {
      savings: reduceOkiRatio(groupSums.savings * adjustedTotal, combinedDenom),
      investment: reduceOkiRatio(
        groupSums.investment * adjustedTotal,
        combinedDenom,
      ),
      non_exempt: reduceOkiRatio(
        groupSums.non_exempt * adjustedTotal,
        combinedDenom,
      ),
    };
  };

  const annual = buildTotalsForDenominator(annualDenom);
  const held =
    heldDays === annualDenom ? annual : buildTotalsForDenominator(heldDays);
  const missing = [...missingSet].sort();
  const complete =
    !hasOutage &&
    !hasUnclassified &&
    uncoveredDays.length === 0 &&
    missing.length === 0;

  return {
    value: {
      annual,
      held,
      correction,
      warning,
    },
    period,
    currency: "PLN",
    complete,
    missing,
    sources,
    asOf,
    version: OKI_AVERAGE_VERSION,
    assumptions,
  };
}

export const OKI_CPI_Q1_Q3_KIND = "cpi_q1_q3_yoy" as const;

export interface OkiRuleAnnouncement {
  readonly year: number;
  readonly kind: "statutory" | "obwieszczenie";
  readonly savingsMinor: bigint | null;
  readonly totalMinor: bigint | null;
  readonly rateBps: bigint | null;
  readonly version: string;
  readonly source: string;
  readonly sourceUrl?: string;
  readonly effectiveFrom?: Day;
}

export interface PlOkiRulesConfig {
  readonly country: "PL";
  readonly currency: "PLN";
  readonly policy: string;
  readonly actCitation: string;
  readonly actUrl: string;
  readonly effectiveFromYear: number;
  readonly indexationStartYear: number;
  readonly cpiQ1Q3SeriesKind: string;
  readonly statutoryDefaults: {
    readonly baseSavingsMinor: bigint;
    readonly baseTotalMinor: bigint;
    readonly minRateBps: bigint;
    readonly nbpMultiplierNumerator: bigint;
    readonly nbpMultiplierDenominator: bigint;
    readonly indexationRoundingUnitMinor: bigint;
  };
  readonly years: readonly OkiRuleAnnouncement[];
}

export interface OkiRulesOptions {
  readonly announcements?: readonly OkiRuleAnnouncement[];
  readonly asOf?: Day;
}

interface RawOkiRuleYearJson {
  readonly year: number;
  readonly kind: "statutory" | "obwieszczenie";
  readonly savingsMinor: string | null;
  readonly totalMinor: string | null;
  readonly rateBps: string | null;
  readonly version: string;
  readonly source: string;
  readonly sourceUrl?: string;
  readonly effectiveFrom?: string;
}

function validateOkiRuleAnnouncement(
  entry: OkiRuleAnnouncement,
): OkiRuleAnnouncement {
  if (!entry || typeof entry !== "object") {
    throw new ValidationError("OKI rule announcement must be an object", {
      code: "INVALID_OKI_RULE_ANNOUNCEMENT",
    });
  }
  if (!Number.isInteger(entry.year) || entry.year < 2027 || entry.year > 2100) {
    throw new ValidationError(
      `Invalid OKI rule announcement year '${String(entry.year)}'`,
      { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
    );
  }
  if (entry.kind !== "statutory" && entry.kind !== "obwieszczenie") {
    throw new ValidationError(
      `Invalid OKI rule announcement kind '${String(entry.kind)}'`,
      { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
    );
  }
  if (typeof entry.version !== "string" || entry.version.trim().length === 0) {
    throw new ValidationError(
      "OKI rule announcement version must be a non-empty string",
      { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
    );
  }
  if (typeof entry.source !== "string" || entry.source.trim().length === 0) {
    throw new ValidationError(
      "OKI rule announcement source must be a non-empty string",
      { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
    );
  }

  const hasSavings = entry.savingsMinor !== null;
  const hasTotal = entry.totalMinor !== null;
  if (hasSavings !== hasTotal) {
    throw new ValidationError(
      `OKI rule announcement for ${entry.year} must specify both savingsMinor and totalMinor or neither`,
      { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
    );
  }
  if (entry.savingsMinor !== null) {
    if (typeof entry.savingsMinor !== "bigint" || entry.savingsMinor < 0n) {
      throw new ValidationError(
        `OKI rule announcement savingsMinor for ${entry.year} must be a non-negative bigint`,
        { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
      );
    }
    assertPgBigInt(entry.savingsMinor, "okiRuleAnnouncement.savingsMinor");
  }
  if (entry.totalMinor !== null) {
    if (typeof entry.totalMinor !== "bigint" || entry.totalMinor < 0n) {
      throw new ValidationError(
        `OKI rule announcement totalMinor for ${entry.year} must be a non-negative bigint`,
        { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
      );
    }
    assertPgBigInt(entry.totalMinor, "okiRuleAnnouncement.totalMinor");
  }
  if (
    entry.savingsMinor !== null &&
    entry.totalMinor !== null &&
    entry.totalMinor < entry.savingsMinor
  ) {
    throw new ValidationError(
      `OKI rule announcement totalMinor (${entry.totalMinor}) cannot be smaller than savingsMinor (${entry.savingsMinor}) for ${entry.year}`,
      { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
    );
  }
  if (entry.rateBps !== null) {
    if (typeof entry.rateBps !== "bigint" || entry.rateBps < 0n) {
      throw new ValidationError(
        `OKI rule announcement rateBps for ${entry.year} must be a non-negative bigint`,
        { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
      );
    }
    assertPgBigInt(entry.rateBps, "okiRuleAnnouncement.rateBps");
  }

  return Object.freeze({
    year: entry.year,
    kind: entry.kind,
    savingsMinor: entry.savingsMinor,
    totalMinor: entry.totalMinor,
    rateBps: entry.rateBps,
    version: entry.version.trim(),
    source: entry.source.trim(),
    ...(entry.sourceUrl !== undefined ? { sourceUrl: entry.sourceUrl } : {}),
    ...(entry.effectiveFrom !== undefined
      ? { effectiveFrom: assertIsoDay(entry.effectiveFrom) }
      : {}),
  });
}

export const PL_OKI_RULES_CONFIG: PlOkiRulesConfig = Object.freeze({
  country: "PL",
  currency: "PLN",
  policy: rawOkiRulesConfig.policy,
  actCitation: rawOkiRulesConfig.actCitation,
  actUrl: rawOkiRulesConfig.actUrl,
  effectiveFromYear: rawOkiRulesConfig.effectiveFromYear,
  indexationStartYear: rawOkiRulesConfig.indexationStartYear,
  cpiQ1Q3SeriesKind: rawOkiRulesConfig.cpiQ1Q3SeriesKind,
  statutoryDefaults: Object.freeze({
    baseSavingsMinor: assertPgBigInt(
      BigInt(rawOkiRulesConfig.statutoryDefaults.baseSavingsMinor),
      "okiRules.baseSavingsMinor",
    ),
    baseTotalMinor: assertPgBigInt(
      BigInt(rawOkiRulesConfig.statutoryDefaults.baseTotalMinor),
      "okiRules.baseTotalMinor",
    ),
    minRateBps: assertPgBigInt(
      BigInt(rawOkiRulesConfig.statutoryDefaults.minRateBps),
      "okiRules.minRateBps",
    ),
    nbpMultiplierNumerator: BigInt(
      rawOkiRulesConfig.statutoryDefaults.nbpMultiplierNumerator,
    ),
    nbpMultiplierDenominator: BigInt(
      rawOkiRulesConfig.statutoryDefaults.nbpMultiplierDenominator,
    ),
    indexationRoundingUnitMinor: assertPgBigInt(
      BigInt(rawOkiRulesConfig.statutoryDefaults.indexationRoundingUnitMinor),
      "okiRules.indexationRoundingUnitMinor",
    ),
  }),
  years: Object.freeze(
    (rawOkiRulesConfig.years as readonly RawOkiRuleYearJson[]).map((row) =>
      validateOkiRuleAnnouncement({
        year: row.year,
        kind: row.kind,
        savingsMinor:
          row.savingsMinor !== null ? BigInt(row.savingsMinor) : null,
        totalMinor: row.totalMinor !== null ? BigInt(row.totalMinor) : null,
        rateBps: row.rateBps !== null ? BigInt(row.rateBps) : null,
        version: row.version,
        source: row.source,
        ...(row.sourceUrl !== undefined ? { sourceUrl: row.sourceUrl } : {}),
        ...(row.effectiveFrom !== undefined
          ? { effectiveFrom: row.effectiveFrom }
          : {}),
      }),
    ),
  ),
});

function floorDivBigInt(a: bigint, b: bigint): bigint {
  if (b <= 0n) {
    throw new RangeError("Divisor must be strictly positive");
  }
  const quotient = a / b;
  const remainder = a % b;
  return remainder < 0n ? quotient - 1n : quotient;
}

function selectGusQ1Q3Cpi(
  observations: readonly Observation[],
  cpiYear: number,
  asOfDay?: Day,
): Observation | null {
  const yyyy = String(cpiYear).padStart(4, "0");
  const canonicalPeriod = `${yyyy}-Q1-Q3`;
  const candidates: Observation[] = [];

  for (const obs of observations) {
    if (obs.kind !== OKI_CPI_Q1_Q3_KIND) continue;
    const normalizedPeriod =
      typeof obs.period === "string" ? obs.period.trim().toUpperCase() : "";
    if (normalizedPeriod !== canonicalPeriod && normalizedPeriod !== yyyy) {
      continue;
    }
    if (typeof obs.publishedAt !== "string" || obs.publishedAt.trim() === "") {
      continue;
    }
    if (!Number.isSafeInteger(obs.revision) || obs.revision < 1) {
      throw new ValidationError(
        `Invalid GUS Q1-Q3 CPI revision '${String(obs.revision)}' for ${cpiYear}`,
        { code: "INVALID_MACRO_VALUE" },
      );
    }
    const pub = assertIsoDay(obs.publishedAt.trim());
    if (asOfDay !== undefined && pub > asOfDay) {
      continue;
    }
    const eff = assertIsoDay(obs.effectiveFrom);
    const ratio = assertValidRatio(obs.value);
    if (ratio.n < -ratio.d) {
      throw new ValidationError(
        `Invalid GUS Q1-Q3 CPI YoY ratio (${ratio.n}/${ratio.d}) for ${cpiYear}: price index cannot be negative`,
        { code: "INVALID_MACRO_VALUE" },
      );
    }
    candidates.push({
      ...obs,
      period: normalizedPeriod,
      publishedAt: pub,
      effectiveFrom: eff,
      value: ratio,
    });
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort(
    (a, b) =>
      a.publishedAt.localeCompare(b.publishedAt) ||
      a.revision - b.revision ||
      a.source.localeCompare(b.source),
  );
  return candidates[candidates.length - 1]!;
}

function indexOkiLimitMinor(
  previousMinor: bigint,
  cpiYoY: Ratio,
  roundingUnitMinor: bigint,
): bigint {
  // Art. 26 ust. 5: annual upward indexation ("podwyższenie") rounded DOWN to full 100 PLN.
  // Zero inflation or deflation (CPI <= 100) keeps prior limit unchanged.
  if (cpiYoY.n <= 0n) {
    return previousMinor;
  }
  const indexedUnits =
    (previousMinor * (cpiYoY.d + cpiYoY.n)) / (cpiYoY.d * roundingUnitMinor);
  const indexedMinor = assertPgBigInt(
    indexedUnits * roundingUnitMinor,
    "okiRules.indexedLimit",
  );
  return indexedMinor < previousMinor ? previousMinor : indexedMinor;
}

interface ResolvedOkiLimits {
  readonly savings: bigint;
  readonly total: bigint;
  readonly fromAnnouncement: OkiRuleAnnouncement | null;
  readonly cpiObs: Observation | null;
}

function resolveOkiLimits(
  year: number,
  macro: readonly Observation[],
  announcementsByYear: ReadonlyMap<number, OkiRuleAnnouncement>,
  asOfDay?: Day,
): ResolvedOkiLimits | null {
  const announcement = announcementsByYear.get(year) ?? null;
  if (
    announcement !== null &&
    announcement.savingsMinor !== null &&
    announcement.totalMinor !== null
  ) {
    return {
      savings: announcement.savingsMinor,
      total: announcement.totalMinor,
      fromAnnouncement: announcement,
      cpiObs: null,
    };
  }

  const defaults = PL_OKI_RULES_CONFIG.statutoryDefaults;
  if (year < PL_OKI_RULES_CONFIG.indexationStartYear) {
    return {
      savings: defaults.baseSavingsMinor,
      total: defaults.baseTotalMinor,
      fromAnnouncement: null,
      cpiObs: null,
    };
  }

  const previous = resolveOkiLimits(
    year - 1,
    macro,
    announcementsByYear,
    asOfDay,
  );
  if (previous === null) {
    return null;
  }

  const cpiObs = selectGusQ1Q3Cpi(macro, year - 1, asOfDay);
  if (cpiObs === null) {
    return null;
  }

  const savings = indexOkiLimitMinor(
    previous.savings,
    cpiObs.value,
    defaults.indexationRoundingUnitMinor,
  );
  const total = indexOkiLimitMinor(
    previous.total,
    cpiObs.value,
    defaults.indexationRoundingUnitMinor,
  );
  return {
    savings,
    total,
    fromAnnouncement: null,
    cpiObs,
  };
}

interface ResolvedOkiRate {
  readonly rateBps: bigint;
  readonly fromAnnouncement: OkiRuleAnnouncement | null;
  readonly refObs: Observation | null;
}

function resolveOkiRate(
  year: number,
  macro: readonly Observation[],
  announcementsByYear: ReadonlyMap<number, OkiRuleAnnouncement>,
  asOfDay?: Day,
): ResolvedOkiRate | null {
  const announcement = announcementsByYear.get(year) ?? null;
  if (announcement !== null && announcement.rateBps !== null) {
    return {
      rateBps: announcement.rateBps,
      fromAnnouncement: announcement,
      refObs: null,
    };
  }

  if (year <= PL_OKI_RULES_CONFIG.effectiveFromYear) {
    return null;
  }

  const cutoffDay = `${String(year - 1).padStart(4, "0")}-10-31` as Day;
  // Anti-lookahead: statutory NBP reference rate as of Oct 31 of year - 1 cannot be known before Oct 31!
  if (asOfDay !== undefined && asOfDay < cutoffDay) {
    return null;
  }
  let refObs: Observation;
  try {
    refObs = selectReferenceRate(macro, cutoffDay);
  } catch (err) {
    if (
      (err instanceof NotFoundError && err.code === "MISSING_MACRO") ||
      (err instanceof ValidationError && err.code === "MISSING_PUBLISHED_AT")
    ) {
      return null;
    }
    throw err;
  }

  if (typeof refObs.valueBps !== "bigint") {
    throw new ValidationError(
      "NBP reference rate observation valueBps must be bigint",
      { code: "INVALID_MACRO_VALUE" },
    );
  }
  assertPgBigInt(refObs.valueBps, "okiRules.refBps");
  assertValidRatio(refObs.value);

  const defaults = PL_OKI_RULES_CONFIG.statutoryDefaults;
  const computedRateBps = floorDivBigInt(
    refObs.valueBps * defaults.nbpMultiplierNumerator,
    defaults.nbpMultiplierDenominator,
  );
  const rateBps =
    computedRateBps < defaults.minRateBps
      ? defaults.minRateBps
      : computedRateBps;

  return {
    rateBps: assertPgBigInt(rateBps, "okiRules.rateBps"),
    fromAnnouncement: null,
    refObs,
  };
}

/**
 * Resolves the Polish OKI annual exemption limits (`savings`, `total`, in minor
 * units / grosze) and asset-value tax rate (`rateBps`, in basis points) for a
 * given tax `year` under art. 25, 26, 43, and 44 of the OKI Act (Dz.U. 2026
 * poz. 1098).
 *
 * Rules:
 * - Years `< 2027` return `null` (statute enters into force on 2027-01-01).
 * - Year `2027` returns statutory 0.85% (`85n` bp) and 25,000 / 100,000 PLN
 *   (`2_500_000n` / `10_000_000n`) from versioned `okiRules.json`.
 * - Official Minister of Finance announcements (`obwieszczenie`) take
 *   precedence over derived macro formulas whenever published for a year.
 * - From `2028`, absent an official rate announcement, rate is
 *   `max(10n, floor(refBps * 19n / 100n))` from the NBP reference rate
 *   applicable on October 31 of `year - 1` (via `selectReferenceRate`).
 * - From `2030`, absent official limit announcements, limits are indexed
 *   sequentially from `year - 1` using GUS Q1–Q3 YoY CPI (`cpi_q1_q3_yoy`)
 *   rounded down to full 100 PLN (`10_000n` minor units), non-decreasing on
 *   zero/negative inflation.
 * - Missing macro sources or gaps in the indexation chain return `null`
 *   (never silently copying a prior year's rate or limits).
 */
export function okiRules(
  year: number,
  macro: readonly Observation[],
  options?: OkiRulesOptions,
): OkiRules | null {
  if (!Number.isInteger(year) || year > 2100) {
    throw new ValidationError(`Invalid OKI tax year '${String(year)}'`, {
      code: "INVALID_YEAR",
      details: { year },
    });
  }
  if (!Array.isArray(macro)) {
    throw new ValidationError("macro must be an array of Observation", {
      code: "INVALID_MACRO_OBSERVATIONS",
    });
  }
  if (year < PL_OKI_RULES_CONFIG.effectiveFromYear) {
    return null;
  }

  const rateAnnouncementsByYear = new Map<number, OkiRuleAnnouncement>();
  const limitAnnouncementsByYear = new Map<number, OkiRuleAnnouncement>();
  const registerAnnouncement = (entry: OkiRuleAnnouncement): void => {
    if (entry.rateBps !== null) {
      rateAnnouncementsByYear.set(entry.year, entry);
    }
    if (entry.savingsMinor !== null && entry.totalMinor !== null) {
      limitAnnouncementsByYear.set(entry.year, entry);
    }
  };
  for (const entry of PL_OKI_RULES_CONFIG.years) {
    registerAnnouncement(entry);
  }
  if (options?.announcements !== undefined) {
    if (!Array.isArray(options.announcements)) {
      throw new ValidationError(
        "options.announcements must be an array of OkiRuleAnnouncement",
        { code: "INVALID_OKI_RULE_ANNOUNCEMENT" },
      );
    }
    for (const raw of options.announcements) {
      registerAnnouncement(validateOkiRuleAnnouncement(raw));
    }
  }

  const asOfDay =
    options?.asOf !== undefined ? assertIsoDay(options.asOf) : undefined;

  const resolvedRate = resolveOkiRate(
    year,
    macro,
    rateAnnouncementsByYear,
    asOfDay,
  );
  if (resolvedRate === null) {
    return null;
  }

  const resolvedLimits = resolveOkiLimits(
    year,
    macro,
    limitAnnouncementsByYear,
    asOfDay,
  );
  if (resolvedLimits === null) {
    return null;
  }

  const rateAnn = resolvedRate.fromAnnouncement;
  const limitAnn = resolvedLimits.fromAnnouncement;

  let version: string;
  let source: string;

  if (rateAnn !== null && limitAnn !== null && rateAnn === limitAnn) {
    version = rateAnn.version;
    source = rateAnn.source;
  } else if (
    rateAnn !== null &&
    limitAnn === null &&
    resolvedLimits.cpiObs === null
  ) {
    // 2028–2029 official rate announcement paired with unchanged statutory limits
    version = rateAnn.version;
    source = rateAnn.source;
  } else {
    const versionParts: string[] = [];
    const sourceParts: string[] = [];

    if (rateAnn !== null) {
      versionParts.push(rateAnn.version);
      sourceParts.push(rateAnn.source);
    } else if (resolvedRate.refObs !== null) {
      const refObs = resolvedRate.refObs;
      versionParts.push(
        `nbp:${refObs.effectiveFrom}#r${refObs.revision}`,
      );
      sourceParts.push(
        `${PL_OKI_ACT_CITATION}, art. 25, 26, 44; ${refObs.source}@${refObs.effectiveFrom}`,
      );
    }

    if (limitAnn !== null) {
      versionParts.push(limitAnn.version);
      sourceParts.push(limitAnn.source);
    } else if (resolvedLimits.cpiObs !== null) {
      const cpiObs = resolvedLimits.cpiObs;
      versionParts.push(`cpi:${cpiObs.period}#r${cpiObs.revision}`);
      if (rateAnn !== null) {
        sourceParts.push(
          `${PL_OKI_ACT_CITATION}, art. 26 ust. 5, 44; ${cpiObs.source}@${cpiObs.period}`,
        );
      } else {
        sourceParts.push(`${cpiObs.source}@${cpiObs.period}`);
      }
    }

    version =
      rateAnn === null && limitAnn === null
        ? `${year}.0-macro(${versionParts.join(";")})`
        : versionParts.join("+");
    source = sourceParts.join("; ");
  }

  return {
    year,
    savings: resolvedLimits.savings,
    total: resolvedLimits.total,
    rateBps: resolvedRate.rateBps,
    version,
    source,
  };
}

function assertNonNegativeOkiRatio(ratio: Ratio, label: string): Ratio {
  const valid = assertValidRatio(ratio);
  if (valid.n < 0n) {
    throw new ValidationError(`${label} must be non-negative`, {
      code: "INVALID_OKI_TOTAL",
    });
  }
  return reduceOkiRatio(valid.n, valid.d);
}

function addOkiRatios(a: Ratio, b: Ratio): Ratio {
  if (a.n === 0n) return reduceOkiRatio(b.n, b.d);
  if (b.n === 0n) return reduceOkiRatio(a.n, a.d);
  const g = gcdBigInt(a.d, b.d);
  const aScale = b.d / g;
  const bScale = a.d / g;
  return reduceOkiRatio(a.n * aScale + b.n * bScale, a.d * aScale);
}

function subOkiRatios(a: Ratio, b: Ratio): Ratio {
  if (b.n === 0n) return reduceOkiRatio(a.n, a.d);
  const g = gcdBigInt(a.d, b.d);
  const aScale = b.d / g;
  const bScale = a.d / g;
  return reduceOkiRatio(a.n * aScale - b.n * bScale, a.d * aScale);
}

function minOkiRatios(a: Ratio, b: Ratio): Ratio {
  return a.n * b.d <= b.n * a.d
    ? reduceOkiRatio(a.n, a.d)
    : reduceOkiRatio(b.n, b.d);
}

/**
 * Pools exact rational OKI asset averages (`OkiTotals`, in minor units / grosze)
 * across all accounts belonging strictly to `taxpayerId` and computes exemption
 * utilization, taxable base, and OKI asset-value tax under `rules`.
 *
 * Key statutory invariants (art. 25–26 Dz.U. 2026 poz. 1098 & Ordynacja podatkowa art. 63 § 1):
 * - Aggregates ONLY rows matching `taxpayerId` (spouses / household members never share limits).
 * - Sums exact `Ratio` means across accounts BEFORE any rounding.
 * - Savings exemption has priority inside total exemption:
 *   `ZS = min(S, rules.savings)`, `ZI = min(I, rules.total - ZS)`,
 *   `base_exact = (S - ZS) + (I - ZI) + N`.
 * - Taxable `base` and `tax` are rounded at the taxpayer level to full PLN
 *   (multiples of `100n` minor units), halves up via `roundRatio`.
 * - Tax applies to asset value regardless of economic profit or loss (§4.6).
 */
export function okiTax(
  taxpayerId: Id,
  rows: readonly { readonly taxpayerId: Id; readonly means: OkiTotals }[],
  rules: OkiRules,
): OkiResult {
  if (typeof taxpayerId !== "string" || taxpayerId.trim().length === 0) {
    throw new ValidationError("taxpayerId must be a non-empty string", {
      code: "INVALID_TAXPAYER_ID",
    });
  }
  if (!Array.isArray(rows)) {
    throw new ValidationError("rows must be an array", {
      code: "INVALID_OKI_ROWS",
    });
  }
  if (!rules || typeof rules !== "object") {
    throw new ValidationError("rules must be an OkiRules object", {
      code: "INVALID_OKI_RULES",
    });
  }
  if (!Number.isInteger(rules.year)) {
    throw new ValidationError("rules.year must be an integer", {
      code: "INVALID_OKI_RULES",
    });
  }
  if (typeof rules.savings !== "bigint" || rules.savings < 0n) {
    throw new ValidationError("rules.savings must be a non-negative bigint", {
      code: "INVALID_OKI_RULES",
    });
  }
  if (typeof rules.total !== "bigint" || rules.total < rules.savings) {
    throw new ValidationError(
      "rules.total must be a bigint greater than or equal to rules.savings",
      { code: "INVALID_OKI_RULES" },
    );
  }
  if (typeof rules.rateBps !== "bigint" || rules.rateBps < 0n) {
    throw new ValidationError("rules.rateBps must be a non-negative bigint", {
      code: "INVALID_OKI_RULES",
    });
  }
  assertPgBigInt(rules.savings, "okiTax.rules.savings");
  assertPgBigInt(rules.total, "okiTax.rules.total");
  assertPgBigInt(rules.rateBps, "okiTax.rules.rateBps");

  let totalSavings: Ratio = { n: 0n, d: 1n };
  let totalInvestment: Ratio = { n: 0n, d: 1n };
  let totalNonExempt: Ratio = { n: 0n, d: 1n };

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      throw new ValidationError("OKI taxpayer row must be an object", {
        code: "INVALID_OKI_ROW",
      });
    }
    if (
      typeof row.taxpayerId !== "string" ||
      row.taxpayerId.trim().length === 0
    ) {
      throw new ValidationError("row.taxpayerId must be a non-empty string", {
        code: "INVALID_OKI_ROW",
      });
    }
    if (!row.means || typeof row.means !== "object") {
      throw new ValidationError("row.means must be an OkiTotals object", {
        code: "INVALID_OKI_ROW",
      });
    }
    const rowS = assertNonNegativeOkiRatio(
      row.means.savings,
      "row.means.savings",
    );
    const rowI = assertNonNegativeOkiRatio(
      row.means.investment,
      "row.means.investment",
    );
    const rowN = assertNonNegativeOkiRatio(
      row.means.non_exempt,
      "row.means.non_exempt",
    );

    if (row.taxpayerId !== taxpayerId) {
      continue;
    }

    totalSavings = addOkiRatios(totalSavings, rowS);
    totalInvestment = addOkiRatios(totalInvestment, rowI);
    totalNonExempt = addOkiRatios(totalNonExempt, rowN);
  }

  const savingsCap: Ratio = { n: rules.savings, d: 1n };
  const totalCap: Ratio = { n: rules.total, d: 1n };

  const zsExact = minOkiRatios(totalSavings, savingsCap);
  const remainingCap = subOkiRatios(totalCap, zsExact);
  const ziExact = minOkiRatios(totalInvestment, remainingCap);

  const excessSavings = subOkiRatios(totalSavings, zsExact);
  const excessInvestment = subOkiRatios(totalInvestment, ziExact);
  const baseExact = addOkiRatios(
    addOkiRatios(excessSavings, excessInvestment),
    totalNonExempt,
  );

  // Round used exemption buckets to minor units while preserving usedSavings + usedInvestment <= rules.total
  // (savings exemption has statutory priority inside the total cap).
  const usedSavings = assertPgBigInt(
    roundRatio(zsExact.n, zsExact.d),
    "okiTax.usedSavings",
  );
  const rawUsedInvestment = assertPgBigInt(
    roundRatio(ziExact.n, ziExact.d),
    "okiTax.usedInvestment",
  );
  const maxUsedInvestment = rules.total - usedSavings;
  const usedInvestment =
    rawUsedInvestment > maxUsedInvestment
      ? maxUsedInvestment
      : rawUsedInvestment;

  // Taxpayer-level rounding to full PLN (multiples of 100n minor units), halves up.
  const basePln = roundRatio(baseExact.n, baseExact.d * 100n);
  const base = assertPgBigInt(basePln * 100n, "okiTax.base");

  const taxPln = roundRatio(basePln * rules.rateBps, 10_000n);
  const tax = assertPgBigInt(taxPln * 100n, "okiTax.tax");

  return {
    usedSavings,
    usedInvestment,
    base,
    tax,
  };
}
