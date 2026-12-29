import { assertIsoDay, assertPgBigInt, gcdBigInt, roundRatio } from "../money.js";
import { type Day, type Ratio, ValidationError } from "../types.js";

/** Fixed-point scaling factor (`10^24`) for pure BigInt XIRR arithmetic. */
export const XIRR_FIXED_SCALE = 10n ** 24n;

/** Day-count denominator (`365`) for annualized XIRR discounting. */
export const XIRR_DAYS_PER_YEAR = 365n;

/** Initial XIRR lower rate bound (`-0.999999`, strictly `> -1`) scaled by `10^24`. */
export const XIRR_MIN_RATE_SCALED =
  -999_999n * (XIRR_FIXED_SCALE / 1_000_000n);

/** Initial XIRR upper rate bound (`+1.0`, i.e., `100%`) scaled by `10^24`. */
export const XIRR_INITIAL_RIGHT_SCALED = XIRR_FIXED_SCALE;

/** Maximum XIRR upper rate bound (`2^20 = 1_048_576`) scaled by `10^24`. */
export const XIRR_MAX_RIGHT_SCALED = (1n << 20n) * XIRR_FIXED_SCALE;

/** Bisection stopping width (`10^-10` at scale `10^24`, i.e., `10^14`). */
export const XIRR_BRACKET_TOLERANCE_SCALED = 10n ** 14n;

/** Maximum bisection iterations for XIRR convergence. */
export const XIRR_MAX_BISECTION_STEPS = 128;

const ISO_DAY_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type PerformanceWarning =
  | "EMPTY_PERIODS"
  | "MISSING_BOUNDARY_VALUATION"
  | "NON_POSITIVE_START"
  | "INSUFFICIENT_FLOWS"
  | "NO_SIGN_CHANGE"
  | "MULTIPLE_SIGN_CHANGES"
  | "UNRESOLVED_BRACKET"
  | "UNRESOLVED_CONVERGENCE";

export interface TwrPeriod {
  readonly start: bigint;
  readonly end: bigint;
}

export interface NullableTwrPeriod {
  readonly start: bigint | null;
  readonly end: bigint | null;
}

export interface TwrEvaluation {
  readonly ratio: Ratio | null;
  readonly bps: bigint | null;
  readonly warning: PerformanceWarning | null;
  readonly periodsCount: number;
}

export interface CashFlow {
  readonly day: Day;
  readonly minor: bigint;
}

export interface XirrEvaluation {
  readonly ratio: Ratio | null;
  readonly bps: bigint | null;
  readonly warning: PerformanceWarning | null;
  readonly iterations: number;
  readonly signChanges: number;
  readonly mergedFlowCount: number;
}

export interface WealthPerformanceDay {
  readonly day: Day;
  readonly totalMinor: bigint | null;
  readonly isComplete?: boolean;
}

export type WealthExternalCashFlowKind = "external" | "balance_adjustment";

export interface WealthExternalCashFlow {
  readonly day: Day;
  readonly minor: bigint;
  readonly isTransfer?: boolean;
  readonly kind?: WealthExternalCashFlowKind;
}

export interface BuildTwrPeriodsResult {
  readonly periods: TwrPeriod[];
  readonly warning: PerformanceWarning | null;
  readonly externalFlowsCount: number;
  readonly excludedTransfersCount: number;
}

export interface BuildXirrCashFlowsResult {
  readonly flows: CashFlow[];
  readonly warning: PerformanceWarning | null;
  readonly externalFlowsCount: number;
  readonly excludedTransfersCount: number;
}

export interface WealthPerformanceSummary {
  readonly from: Day | null;
  readonly to: Day | null;
  readonly twr: TwrEvaluation;
  readonly xirr: XirrEvaluation;
  readonly externalFlowsCount: number;
  readonly excludedTransfersCount: number;
}

/**
 * Reduces a signed rational `n / d` (`d > 0`) by `gcd(|n|, d)` without
 * floating-point arithmetic.
 */
function reduceSignedRatio(n: bigint, d: bigint): Ratio {
  if (typeof n !== "bigint" || typeof d !== "bigint") {
    throw new TypeError("Ratio numerator and denominator must be bigint");
  }
  if (d === 0n) {
    throw new RangeError("Ratio denominator must not be zero");
  }
  const normN = d < 0n ? -n : n;
  const normD = d < 0n ? -d : d;
  if (normN === 0n) {
    return { n: 0n, d: 1n };
  }
  const divisor = gcdBigInt(normN, normD);
  return {
    n: normN / divisor,
    d: normD / divisor,
  };
}

/**
 * Converts an exact rational `Ratio` (`n / d`) into integer basis points
 * (`1n / 100n -> 100n` = `1.00%`, `21n / 100n -> 2100n` = `21.00%`) rounding
 * halves away from zero via `roundRatio`.
 */
export function ratioToBps(ratio: Ratio): bigint {
  if (!ratio || typeof ratio.n !== "bigint" || typeof ratio.d !== "bigint") {
    throw new TypeError("ratioToBps expects a Ratio with bigint n and d");
  }
  return roundRatio(ratio.n * 10000n, ratio.d);
}

/**
 * Evaluates Time-Weighted Return (TWR) across sub-periods `[(start_i, end_i)]`
 * by multiplying exact rational sub-period growth factors `∏ (end_i / start_i)`
 * reduced by `gcd` at each step, then subtracting `1`.
 *
 * Returns `null` with a structured warning on empty periods, missing boundary
 * valuations (`null`), or zero/negative starting valuations (`start <= 0n`).
 */
export function evaluateTwr(
  periods: readonly NullableTwrPeriod[],
): TwrEvaluation {
  if (!Array.isArray(periods) || periods.length === 0) {
    return {
      ratio: null,
      bps: null,
      warning: "EMPTY_PERIODS",
      periodsCount: 0,
    };
  }

  let prodNum = 1n;
  let prodDen = 1n;

  for (let i = 0; i < periods.length; i += 1) {
    const period = periods[i];
    if (
      !period ||
      period.start === null ||
      period.start === undefined ||
      period.end === null ||
      period.end === undefined
    ) {
      return {
        ratio: null,
        bps: null,
        warning: "MISSING_BOUNDARY_VALUATION",
        periodsCount: periods.length,
      };
    }
    if (typeof period.start !== "bigint" || typeof period.end !== "bigint") {
      throw new TypeError(
        `TWR period[${i}] start and end must be bigint or null`,
      );
    }
    if (period.start <= 0n) {
      return {
        ratio: null,
        bps: null,
        warning: "NON_POSITIVE_START",
        periodsCount: periods.length,
      };
    }

    const sub = reduceSignedRatio(period.end, period.start);
    if (sub.n === 0n) {
      prodNum = 0n;
      prodDen = 1n;
    } else {
      const reduced = reduceSignedRatio(prodNum * sub.n, prodDen * sub.d);
      prodNum = reduced.n;
      prodDen = reduced.d;
    }
  }

  const ratio = reduceSignedRatio(prodNum - prodDen, prodDen);
  return {
    ratio,
    bps: ratioToBps(ratio),
    warning: null,
    periodsCount: periods.length,
  };
}

/**
 * Computes exact rational Time-Weighted Return (TWR) across sub-periods, or
 * `null` when any boundary is missing, empty, or starts with `start <= 0n`.
 */
export function twr(periods: readonly TwrPeriod[]): Ratio | null {
  return evaluateTwr(periods).ratio;
}

/**
 * Pure Gregorian civil-date-to-day-number conversion (`1970-01-01 -> 0n`)
 * using Howard Hinnant's integer algorithm with zero `Date` or `Number` calls.
 */
function isoDayToBigIntEpochDay(day: Day): bigint {
  const valid = assertIsoDay(day);
  const m = ISO_DAY_PARTS_RE.exec(valid)!;
  let y = BigInt(m[1]!);
  const month = BigInt(m[2]!);
  const dom = BigInt(m[3]!);
  y -= month <= 2n ? 1n : 0n;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n;
  const doy = (153n * (month + (month > 2n ? -3n : 9n)) + 2n) / 5n + dom - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
}

function divRoundHalfAwayFromZero(n: bigint, d: bigint): bigint {
  const negative = n < 0n;
  const absN = negative ? -n : n;
  const q = absN / d;
  const r = absN % d;
  const rounded = r * 2n >= d ? q + 1n : q;
  return negative && rounded !== 0n ? -rounded : rounded;
}

function mulFixed(a: bigint, b: bigint): bigint {
  return divRoundHalfAwayFromZero(a * b, XIRR_FIXED_SCALE);
}

function powFixed(baseScaled: bigint, exp: bigint): bigint {
  let res = XIRR_FIXED_SCALE;
  let cur = baseScaled;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      res = mulFixed(res, cur);
    }
    e >>= 1n;
    if (e > 0n) {
      cur = mulFixed(cur, cur);
    }
  }
  return res;
}

/**
 * Returns `true` iff `(baseScaled / SCALE)^exp > limit / SCALE` for
 * `baseScaled >= SCALE` (`exp >= 0`), short-circuiting before intermediate
 * multi-thousand-digit exponentiation.
 */
function powFixedExceeds(
  baseScaled: bigint,
  exp: bigint,
  limit: bigint,
): boolean {
  let res = XIRR_FIXED_SCALE;
  let cur = baseScaled;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      res = mulFixed(res, cur);
      if (res > limit) return true;
    }
    e >>= 1n;
    if (e > 0n) {
      cur = mulFixed(cur, cur);
      if (cur > limit) return true;
    }
  }
  return false;
}

/**
 * Computes `(baseScaled / SCALE)^exp` at scale `10^24` when `baseScaled >= SCALE`,
 * returning `null` as soon as the value strictly exceeds `cap` so discounted
 * cash flows truncating to `0n` never waste BigInt digits.
 */
function powFixedWithCap(
  baseScaled: bigint,
  exp: bigint,
  cap: bigint,
): bigint | null {
  let res = XIRR_FIXED_SCALE;
  let cur = baseScaled;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      res = mulFixed(res, cur);
      if (res > cap) return null;
    }
    e >>= 1n;
    if (e > 0n) {
      cur = mulFixed(cur, cur);
      if (cur > cap) return null;
    }
  }
  return res;
}

/**
 * Computes `target^(1/365)` in fixed-point `10^24` units via pure BigInt
 * bisection (`targetScaled >= XIRR_FIXED_SCALE`).
 */
function root365Fixed(targetScaled: bigint): bigint {
  if (targetScaled <= XIRR_FIXED_SCALE) {
    return XIRR_FIXED_SCALE;
  }
  let lo = XIRR_FIXED_SCALE;
  // Bernoulli upper bound: (1 + (B - 1)/365)^365 >= B, plus guard ULPs for fixed-point rounding
  let hi =
    XIRR_FIXED_SCALE +
    (targetScaled - XIRR_FIXED_SCALE) / XIRR_DAYS_PER_YEAR +
    1000n;
  while (lo + 1n < hi) {
    const mid = lo + (hi - lo) / 2n;
    if (powFixedExceeds(mid, XIRR_DAYS_PER_YEAR, targetScaled)) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return lo;
}

interface PreparedXirrFlow {
  readonly minor: bigint;
  readonly fullYears: bigint;
  readonly remDays: bigint;
  readonly totalDays: bigint;
}

function sameSign(a: bigint, b: bigint): boolean {
  return (a > 0n && b > 0n) || (a < 0n && b < 0n);
}

/**
 * Evaluates `NPV(r) = ∑ CF_i / (1 + r)^(days_i / 365)` scaled by `10^24`.
 *
 * - For `r >= 0` (`B = 1 + r >= 1`), decomposes `days_i = fullYears * 365 + remDays`,
 *   computes `B^(1/365)` once via BigInt bisection, and short-circuits terms whose
 *   discount denominator exceeds `2 * |CF_i| * SCALE^2` (rounding cleanly to `0n`).
 * - For `r < 0` (`0 < B < 1`), evaluates via `A = 1 / B > 1` so `CF_i / B^t = CF_i * A^t`
 *   never underflows `B^t -> 0` on multi-year negative returns, with algebraic
 *   sign-dominance short-circuiting across the single sign change on extreme spans.
 */
function evaluateXirrNpvScaled(
  flows: readonly PreparedXirrFlow[],
  splitIdx: number,
  earlyAbsSum: bigint,
  rScaled: bigint,
): bigint {
  const baseScaled = XIRR_FIXED_SCALE + rScaled;

  if (baseScaled >= XIRR_FIXED_SCALE) {
    const root365 = root365Fixed(baseScaled);
    let npv = 0n;
    for (let i = 0; i < flows.length; i += 1) {
      const f = flows[i]!;
      if (f.totalDays === 0n) {
        npv += f.minor * XIRR_FIXED_SCALE;
        continue;
      }
      const absMinor = f.minor < 0n ? -f.minor : f.minor;
      const cap = 2n * absMinor * XIRR_FIXED_SCALE * XIRR_FIXED_SCALE + XIRR_FIXED_SCALE;
      const yearPow = powFixedWithCap(baseScaled, f.fullYears, cap);
      if (yearPow === null) {
        continue;
      }
      const remPow =
        f.remDays === 0n ? XIRR_FIXED_SCALE : powFixed(root365, f.remDays);
      const denom = mulFixed(yearPow, remPow);
      if (denom > cap) {
        continue;
      }
      const numerator = f.minor * XIRR_FIXED_SCALE * XIRR_FIXED_SCALE;
      npv += divRoundHalfAwayFromZero(numerator, denom);
    }
    return npv;
  }

  // r < 0 => 0 < B < 1 => evaluate via A = 1 / B > 1 so multi-year powers never underflow to 0
  const invBaseScaled = divRoundHalfAwayFromZero(
    XIRR_FIXED_SCALE * XIRR_FIXED_SCALE,
    baseScaled,
  );
  if (invBaseScaled <= XIRR_FIXED_SCALE) {
    let sum = 0n;
    for (const f of flows) {
      sum += f.minor * XIRR_FIXED_SCALE;
    }
    return sum;
  }

  // Exact algebraic sign-dominance check across the single sign change when gap spans >= 1 year
  const lastEarly = flows[splitIdx - 1]!;
  const firstLate = flows[splitIdx]!;
  const gapYears = (firstLate.totalDays - lastEarly.totalDays) / XIRR_DAYS_PER_YEAR;
  if (gapYears >= 1n) {
    const absFirstLate = firstLate.minor < 0n ? -firstLate.minor : firstLate.minor;
    const ratioBound = (earlyAbsSum / absFirstLate + 1n) * XIRR_FIXED_SCALE;
    if (powFixedExceeds(invBaseScaled, gapYears, ratioBound)) {
      return firstLate.minor > 0n ? XIRR_FIXED_SCALE : -XIRR_FIXED_SCALE;
    }
  }

  const invRoot365 = root365Fixed(invBaseScaled);
  let npv = 0n;
  for (let i = 0; i < flows.length; i += 1) {
    const f = flows[i]!;
    if (f.totalDays === 0n) {
      npv += f.minor * XIRR_FIXED_SCALE;
      continue;
    }
    const yearPow = powFixed(invBaseScaled, f.fullYears);
    const remPow =
      f.remDays === 0n ? XIRR_FIXED_SCALE : powFixed(invRoot365, f.remDays);
    const factor = mulFixed(yearPow, remPow);
    npv += f.minor * factor;
  }
  return npv;
}

/**
 * Evaluates Money-Weighted Return (XIRR) using pure `10^24` fixed-point BigInt
 * bisection after merging same-day cash flows, sorting chronologically,
 * stripping zero entries, and enforcing a single chronological sign change.
 */
export function evaluateXirr(flows: readonly CashFlow[]): XirrEvaluation {
  if (!Array.isArray(flows) || flows.length === 0) {
    return {
      ratio: null,
      bps: null,
      warning: "INSUFFICIENT_FLOWS",
      iterations: 0,
      signChanges: 0,
      mergedFlowCount: 0,
    };
  }

  const byDay = new Map<Day, bigint>();
  for (let i = 0; i < flows.length; i += 1) {
    const f = flows[i];
    if (!f || typeof f !== "object") {
      throw new ValidationError(`Cash flow[${i}] must be an object`, {
        code: "INVALID_CASH_FLOW",
      });
    }
    const day = assertIsoDay(f.day);
    const minor = assertPgBigInt(f.minor, `cashFlow[${i}].minor`);
    byDay.set(day, (byDay.get(day) ?? 0n) + minor);
  }

  const merged = [...byDay.entries()]
    .filter(([, minor]) => minor !== 0n)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, minor]) => ({ day, minor }));

  if (merged.length < 2) {
    return {
      ratio: null,
      bps: null,
      warning: "INSUFFICIENT_FLOWS",
      iterations: 0,
      signChanges: 0,
      mergedFlowCount: merged.length,
    };
  }

  let signChanges = 0;
  let splitIdx = -1;
  for (let i = 1; i < merged.length; i += 1) {
    if (!sameSign(merged[i - 1]!.minor, merged[i]!.minor)) {
      signChanges += 1;
      if (splitIdx < 0) {
        splitIdx = i;
      }
    }
  }

  if (signChanges === 0) {
    return {
      ratio: null,
      bps: null,
      warning: "NO_SIGN_CHANGE",
      iterations: 0,
      signChanges: 0,
      mergedFlowCount: merged.length,
    };
  }

  if (signChanges > 1) {
    return {
      ratio: null,
      bps: null,
      warning: "MULTIPLE_SIGN_CHANGES",
      iterations: 0,
      signChanges,
      mergedFlowCount: merged.length,
    };
  }

  const startEpochDay = isoDayToBigIntEpochDay(merged[0]!.day);
  const prepared: PreparedXirrFlow[] = merged.map((entry) => {
    const totalDays = isoDayToBigIntEpochDay(entry.day) - startEpochDay;
    return {
      minor: entry.minor,
      fullYears: totalDays / XIRR_DAYS_PER_YEAR,
      remDays: totalDays % XIRR_DAYS_PER_YEAR,
      totalDays,
    };
  });

  let earlyAbsSum = 0n;
  for (let i = 0; i < splitIdx; i += 1) {
    const m = prepared[i]!.minor;
    earlyAbsSum += m < 0n ? -m : m;
  }

  let low = XIRR_MIN_RATE_SCALED;
  let high = XIRR_INITIAL_RIGHT_SCALED;

  let fLow = evaluateXirrNpvScaled(prepared, splitIdx, earlyAbsSum, low);
  if (fLow === 0n) {
    const ratio = reduceSignedRatio(low, XIRR_FIXED_SCALE);
    return {
      ratio,
      bps: ratioToBps(ratio),
      warning: null,
      iterations: 0,
      signChanges,
      mergedFlowCount: merged.length,
    };
  }

  let fHigh = evaluateXirrNpvScaled(prepared, splitIdx, earlyAbsSum, high);
  if (fHigh === 0n) {
    const ratio = reduceSignedRatio(high, XIRR_FIXED_SCALE);
    return {
      ratio,
      bps: ratioToBps(ratio),
      warning: null,
      iterations: 0,
      signChanges,
      mergedFlowCount: merged.length,
    };
  }

  while (sameSign(fLow, fHigh) && high < XIRR_MAX_RIGHT_SCALED) {
    const nextHigh = high * 2n;
    const clampedHigh =
      nextHigh > XIRR_MAX_RIGHT_SCALED ? XIRR_MAX_RIGHT_SCALED : nextHigh;
    const fNextHigh = evaluateXirrNpvScaled(
      prepared,
      splitIdx,
      earlyAbsSum,
      clampedHigh,
    );
    if (fNextHigh === 0n) {
      const ratio = reduceSignedRatio(clampedHigh, XIRR_FIXED_SCALE);
      return {
        ratio,
        bps: ratioToBps(ratio),
        warning: null,
        iterations: 0,
        signChanges,
        mergedFlowCount: merged.length,
      };
    }
    low = high;
    fLow = fHigh;
    high = clampedHigh;
    fHigh = fNextHigh;
  }

  if (sameSign(fLow, fHigh)) {
    return {
      ratio: null,
      bps: null,
      warning: "UNRESOLVED_BRACKET",
      iterations: 0,
      signChanges,
      mergedFlowCount: merged.length,
    };
  }

  let iterations = 0;
  let exactHit: bigint | null = null;
  while (
    high - low >= XIRR_BRACKET_TOLERANCE_SCALED &&
    iterations < XIRR_MAX_BISECTION_STEPS
  ) {
    const mid = low + (high - low) / 2n;
    if (mid === low || mid === high) {
      break;
    }
    iterations += 1;
    const fMid = evaluateXirrNpvScaled(prepared, splitIdx, earlyAbsSum, mid);
    if (fMid === 0n) {
      exactHit = mid;
      break;
    }
    if (sameSign(fLow, fMid)) {
      low = mid;
      fLow = fMid;
    } else {
      high = mid;
      fHigh = fMid;
    }
  }

  if (exactHit === null && high - low >= XIRR_BRACKET_TOLERANCE_SCALED) {
    return {
      ratio: null,
      bps: null,
      warning: "UNRESOLVED_CONVERGENCE",
      iterations,
      signChanges,
      mergedFlowCount: merged.length,
    };
  }

  const finalScaled = exactHit ?? low + (high - low) / 2n;
  const ratio = reduceSignedRatio(finalScaled, XIRR_FIXED_SCALE);
  return {
    ratio,
    bps: ratioToBps(ratio),
    warning: null,
    iterations,
    signChanges,
    mergedFlowCount: merged.length,
  };
}

/**
 * Solves exact `10^24` fixed-point XIRR for investor cash flows (`minor < 0`
 * outflows into portfolio, `minor > 0` inflows from portfolio), returning `null`
 * when no unique root can be resolved.
 */
export function xirr(flows: readonly CashFlow[]): Ratio | null {
  return evaluateXirr(flows).ratio;
}

function indexWealthDays(
  days: readonly WealthPerformanceDay[],
  from?: Day,
  to?: Day,
): {
  readonly byDay: Map<Day, WealthPerformanceDay>;
  readonly startDay: Day | null;
  readonly endDay: Day | null;
} {
  const byDay = new Map<Day, WealthPerformanceDay>();
  let minDay: Day | null = null;
  let maxDay: Day | null = null;

  for (let i = 0; i < days.length; i += 1) {
    const d = days[i]!;
    const iso = assertIsoDay(d.day);
    if (d.totalMinor !== null) {
      assertPgBigInt(d.totalMinor, `wealthDays[${i}].totalMinor`);
    }
    byDay.set(iso, {
      day: iso,
      totalMinor: d.totalMinor,
      isComplete: d.isComplete,
    });
    if (minDay === null || iso < minDay) minDay = iso;
    if (maxDay === null || iso > maxDay) maxDay = iso;
  }

  const startDay = from ? assertIsoDay(from) : minDay;
  const endDay = to ? assertIsoDay(to) : maxDay;
  if (startDay && endDay && startDay > endDay) {
    throw new ValidationError(
      `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  return { byDay, startDay, endDay };
}

function hasCompleteValuation(entry: WealthPerformanceDay | undefined): entry is {
  readonly day: Day;
  readonly totalMinor: bigint;
  readonly isComplete?: boolean;
} {
  return (
    entry !== undefined &&
    entry.totalMinor !== null &&
    entry.isComplete !== false
  );
}

/**
 * Builds sub-periods `{ start, end }` from daily net-worth valuations and
 * external cash flows (`minor > 0` = external inflow into wealth, `minor < 0` =
 * external outflow out of wealth).
 *
 * Internal transfers (`isTransfer === true`) are strictly neutral and excluded.
 * Missing or incomplete valuations at `[startDay, ...splitDays, endDay]` return
 * `warning: "MISSING_BOUNDARY_VALUATION"`.
 */
export function buildTwrPeriodsFromWealthDays(params: {
  readonly days: readonly WealthPerformanceDay[];
  readonly cashFlows: readonly WealthExternalCashFlow[];
  readonly from?: Day;
  readonly to?: Day;
}): BuildTwrPeriodsResult {
  const { byDay, startDay, endDay } = indexWealthDays(
    params.days,
    params.from,
    params.to,
  );

  let externalFlowsCount = 0;
  let excludedTransfersCount = 0;
  const splitFlowsByDay = new Map<Day, bigint>();
  const requiredBoundaryDays = new Set<Day>();

  for (let i = 0; i < params.cashFlows.length; i += 1) {
    const cf = params.cashFlows[i]!;
    const day = assertIsoDay(cf.day);
    const minor = assertPgBigInt(cf.minor, `cashFlows[${i}].minor`);
    if (startDay && day <= startDay) {
      // Flows on or before startDay are already baked into startDay EOD wealth
      continue;
    }
    if (endDay && day > endDay) {
      continue;
    }
    const isBalanceAdjustment = cf.kind === "balance_adjustment";
    if (!isBalanceAdjustment && cf.isTransfer === true) {
      excludedTransfersCount += 1;
      continue;
    }
    if (minor !== 0n) {
      externalFlowsCount += 1;
      splitFlowsByDay.set(day, (splitFlowsByDay.get(day) ?? 0n) + minor);
      if (isBalanceAdjustment) {
        requiredBoundaryDays.add(day);
      }
    }
  }

  if (byDay.size === 0 || !startDay || !endDay || startDay >= endDay) {
    return {
      periods: [],
      warning: "EMPTY_PERIODS",
      externalFlowsCount,
      excludedTransfersCount,
    };
  }

  const startEntry = byDay.get(startDay);
  if (!hasCompleteValuation(startEntry)) {
    return {
      periods: [],
      warning: "MISSING_BOUNDARY_VALUATION",
      externalFlowsCount,
      excludedTransfersCount,
    };
  }

  for (const adjDay of requiredBoundaryDays) {
    if (!hasCompleteValuation(byDay.get(adjDay))) {
      return {
        periods: [],
        warning: "MISSING_BOUNDARY_VALUATION",
        externalFlowsCount,
        excludedTransfersCount,
      };
    }
  }

  const splitDays = [...splitFlowsByDay.entries()]
    .filter(([, net]) => net !== 0n)
    .map(([d]) => d)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const periods: TwrPeriod[] = [];
  let cursorDay = startDay;
  let cursorStart = startEntry.totalMinor;

  for (const splitDay of splitDays) {
    const splitEntry = byDay.get(splitDay);
    if (!hasCompleteValuation(splitEntry)) {
      return {
        periods: [],
        warning: "MISSING_BOUNDARY_VALUATION",
        externalFlowsCount,
        excludedTransfersCount,
      };
    }
    const netFlow = splitFlowsByDay.get(splitDay)!;
    const preFlowEnd = splitEntry.totalMinor - netFlow;
    periods.push({ start: cursorStart, end: preFlowEnd });
    cursorDay = splitDay;
    cursorStart = splitEntry.totalMinor;
  }

  if (cursorDay < endDay) {
    const endEntry = byDay.get(endDay);
    if (!hasCompleteValuation(endEntry)) {
      return {
        periods: [],
        warning: "MISSING_BOUNDARY_VALUATION",
        externalFlowsCount,
        excludedTransfersCount,
      };
    }
    periods.push({ start: cursorStart, end: endEntry.totalMinor });
  }

  return {
    periods,
    warning: periods.length === 0 ? "EMPTY_PERIODS" : null,
    externalFlowsCount,
    excludedTransfersCount,
  };
}

/**
 * Converts daily wealth valuations and external cash flows into investor-signed
 * `CashFlow[]` for `xirr()`:
 * - `-startMinor` on `startDay`
 * - `-cf.minor` on `cf.day` for non-transfer flows in `(startDay, endDay]`
 * - `+endMinor` on `endDay`
 */
export function buildXirrCashFlows(params: {
  readonly days: readonly WealthPerformanceDay[];
  readonly cashFlows: readonly WealthExternalCashFlow[];
  readonly from?: Day;
  readonly to?: Day;
}): BuildXirrCashFlowsResult {
  const { byDay, startDay, endDay } = indexWealthDays(
    params.days,
    params.from,
    params.to,
  );

  let externalFlowsCount = 0;
  let excludedTransfersCount = 0;
  const flows: CashFlow[] = [];

  if (byDay.size === 0 || !startDay || !endDay || startDay >= endDay) {
    return {
      flows: [],
      warning: "INSUFFICIENT_FLOWS",
      externalFlowsCount: 0,
      excludedTransfersCount: 0,
    };
  }

  const startEntry = byDay.get(startDay);
  const endEntry = byDay.get(endDay);
  if (!hasCompleteValuation(startEntry) || !hasCompleteValuation(endEntry)) {
    return {
      flows: [],
      warning: "MISSING_BOUNDARY_VALUATION",
      externalFlowsCount: 0,
      excludedTransfersCount: 0,
    };
  }

  if (startEntry.totalMinor !== 0n) {
    flows.push({ day: startDay, minor: -startEntry.totalMinor });
  }

  for (let i = 0; i < params.cashFlows.length; i += 1) {
    const cf = params.cashFlows[i]!;
    const day = assertIsoDay(cf.day);
    const minor = assertPgBigInt(cf.minor, `cashFlows[${i}].minor`);
    if (day <= startDay || day > endDay) {
      continue;
    }
    const isBalanceAdjustment = cf.kind === "balance_adjustment";
    if (!isBalanceAdjustment && cf.isTransfer === true) {
      excludedTransfersCount += 1;
      continue;
    }
    if (minor !== 0n) {
      if (isBalanceAdjustment && !hasCompleteValuation(byDay.get(day))) {
        return {
          flows: [],
          warning: "MISSING_BOUNDARY_VALUATION",
          externalFlowsCount,
          excludedTransfersCount,
        };
      }
      externalFlowsCount += 1;
      flows.push({ day, minor: -minor });
    }
  }

  flows.push({ day: endDay, minor: endEntry.totalMinor });

  return {
    flows,
    warning: null,
    externalFlowsCount,
    excludedTransfersCount,
  };
}

/**
 * Evaluates both TWR and XIRR over a daily wealth window while honoring
 * external cash flows, internal transfer exclusions, and missing valuation boundaries.
 */
export function evaluateWealthPerformance(params: {
  readonly days: readonly WealthPerformanceDay[];
  readonly cashFlows: readonly WealthExternalCashFlow[];
  readonly from?: Day;
  readonly to?: Day;
}): WealthPerformanceSummary {
  const twrBuilt = buildTwrPeriodsFromWealthDays(params);
  const xirrBuilt = buildXirrCashFlows(params);
  const { startDay, endDay } = indexWealthDays(
    params.days,
    params.from,
    params.to,
  );

  const twrEval: TwrEvaluation = twrBuilt.warning
    ? {
        ratio: null,
        bps: null,
        warning: twrBuilt.warning,
        periodsCount: 0,
      }
    : evaluateTwr(twrBuilt.periods);

  const xirrEval: XirrEvaluation = xirrBuilt.warning
    ? {
        ratio: null,
        bps: null,
        warning: xirrBuilt.warning,
        iterations: 0,
        signChanges: 0,
        mergedFlowCount: 0,
      }
    : evaluateXirr(xirrBuilt.flows);

  return {
    from: startDay,
    to: endDay,
    twr: twrEval,
    xirr: xirrEval,
    externalFlowsCount: twrBuilt.externalFlowsCount,
    excludedTransfersCount: twrBuilt.excludedTransfersCount,
  };
}
