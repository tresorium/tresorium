import {
  assertPgBigInt,
  reducePositiveRatio,
  roundRatio,
} from "../money.js";
import {
  assertValidRatio,
  type Ratio,
  ValidationError,
} from "../types.js";

export const LOAN_SCHEDULE_MODES = ["shorten", "reduce"] as const;
export type LoanScheduleMode = (typeof LOAN_SCHEDULE_MODES)[number];

export const LOAN_KINDS = [
  "mortgage",
  "auto",
  "personal",
  "credit_card",
  "student",
  "other",
] as const;
export type LoanKind = (typeof LOAN_KINDS)[number];

export const PROPERTY_ASSET_KINDS = ["real_estate", "vehicle"] as const;
export type PropertyAssetKind = (typeof PROPERTY_ASSET_KINDS)[number];

export const APPRAISAL_METHODS = [
  "manual",
  "appraisal",
  "market_index",
  "purchase",
  "disposal",
] as const;
export type AppraisalMethod = (typeof APPRAISAL_METHODS)[number];

export const MAX_LOAN_TERM_MONTHS = 1200;

export interface Installment {
  readonly month: number;
  readonly openingBalance: bigint;
  readonly interest: bigint;
  readonly principal: bigint;
  readonly extra: bigint;
  readonly payment: bigint;
  readonly outstanding: bigint;
  readonly rate: Ratio;
}

const MODE_SET: ReadonlySet<string> = new Set(LOAN_SCHEDULE_MODES);

function minBigInt(a: bigint, b: bigint): bigint {
  return a <= b ? a : b;
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

function powBigInt(base: bigint, exp: number): bigint {
  if (exp < 0 || !Number.isInteger(exp)) {
    throw new RangeError(`Exponent must be a non-negative integer (got ${exp})`);
  }
  let result = 1n;
  let b = base;
  let e = exp;
  while (e > 0) {
    if ((e & 1) === 1) {
      result *= b;
    }
    e >>= 1;
    if (e > 0) {
      b *= b;
    }
  }
  return result;
}

export function isLoanScheduleMode(value: unknown): value is LoanScheduleMode {
  return typeof value === "string" && MODE_SET.has(value);
}

/**
 * Validates and normalizes a non-negative monthly interest rate `Ratio`
 * (`n >= 0n`, `d > 0n`), reducing positive ratios via `gcd(n, d)`.
 */
export function normalizeMonthlyRate(rate: Ratio): Ratio {
  if (!rate || typeof rate.n !== "bigint" || typeof rate.d !== "bigint") {
    throw new TypeError("Interest rate must be a Ratio with bigint n and d");
  }
  assertValidRatio(rate);
  if (rate.n < 0n) {
    throw new ValidationError("Monthly interest rate numerator cannot be negative", {
      code: "INVALID_INTEREST_RATE",
    });
  }
  if (rate.n === 0n) {
    return { n: 0n, d: 1n };
  }
  return reducePositiveRatio(rate.n, rate.d);
}

export function ratiosEqual(a: Ratio, b: Ratio): boolean {
  return a.n * b.d === b.n * a.d;
}

/**
 * Converts an annual interest rate expressed in basis points (e.g. `750n` =
 * `7.50%` p.a.) into an exact reduced monthly rational `Ratio` (`bps / 120000`).
 */
export function annualBpsToMonthlyRatio(annualRateBps: bigint | number): Ratio {
  const bps =
    typeof annualRateBps === "bigint"
      ? annualRateBps
      : Number.isSafeInteger(annualRateBps)
        ? BigInt(annualRateBps)
        : (() => {
            throw new ValidationError("annualRateBps must be a safe integer", {
              code: "INVALID_INTEREST_RATE",
            });
          })();
  if (bps < 0n || bps > 100_000n) {
    throw new ValidationError(
      `annualRateBps must be between 0 and 100000 (got ${bps.toString()})`,
      { code: "INVALID_INTEREST_RATE" },
    );
  }
  if (bps === 0n) {
    return { n: 0n, d: 1n };
  }
  return reducePositiveRatio(bps, 120_000n);
}

/**
 * Computes exact rounded monthly interest `roundRatio(balance * n, d)` (`0n` when `rate.n === 0n`).
 */
export function computeMonthInterest(balance: bigint, monthlyRate: Ratio): bigint {
  assertPgBigInt(balance, "balance");
  const r = normalizeMonthlyRate(monthlyRate);
  if (balance <= 0n || r.n === 0n) {
    return 0n;
  }
  return roundRatio(balance * r.n, r.d);
}

/**
 * Returns `true` when `payment` strictly exceeds first-month accrued interest
 * (or when `balance <= 0n`) so principal actually amortizes downward.
 */
export function isAmortizingPayment(
  balance: bigint,
  monthlyRate: Ratio,
  payment: bigint,
): boolean {
  if (balance <= 0n) {
    return true;
  }
  return payment > computeMonthInterest(balance, monthlyRate);
}

/**
 * Validates that a positive-balance loan's scheduled payment strictly exceeds
 * first-month interest so amortization can proceed without stalling.
 */
export function assertAmortizingScheduledPayment(
  balance: bigint,
  monthlyRate: Ratio,
  scheduledPayment: bigint,
): void {
  if (balance <= 0n) {
    return;
  }
  const month1Interest = computeMonthInterest(balance, monthlyRate);
  if (scheduledPayment <= month1Interest) {
    throw new ValidationError(
      `Scheduled payment (${scheduledPayment.toString()}) must exceed first-month interest (${month1Interest.toString()}) so principal amortizes`,
      { code: "DEBT_AMORTIZATION_STALLED" },
    );
  }
}

/**
 * Computes the equal periodic annuity installment for `principal` over
 * `periods` periods at exact monthly rational `monthlyRate`:
 * - For `r > 0`: `roundRatio(P * n * (d + n)^k, d * ((d + n)^k - d^k))`
 * - For `r = 0`: `roundRatio(P, k)`
 */
export function computeAnnuityPayment(
  principal: bigint,
  monthlyRate: Ratio,
  periods: number,
): bigint {
  if (typeof principal !== "bigint") {
    throw new TypeError("principal must be a bigint");
  }
  assertPgBigInt(principal, "principal");
  if (principal < 0n) {
    throw new ValidationError("Loan principal cannot be negative", {
      code: "INVALID_LOAN_PRINCIPAL",
    });
  }
  if (!Number.isSafeInteger(periods) || periods < 1 || periods > MAX_LOAN_TERM_MONTHS) {
    throw new ValidationError(
      `Loan periods must be an integer between 1 and ${MAX_LOAN_TERM_MONTHS}`,
      { code: "INVALID_LOAN_TERM" },
    );
  }
  if (principal === 0n) {
    return 0n;
  }

  const r = normalizeMonthlyRate(monthlyRate);
  if (r.n === 0n) {
    return roundRatio(principal, BigInt(periods));
  }

  const dPow = powBigInt(r.d, periods);
  const onePlusNPow = powBigInt(r.d + r.n, periods);
  const numerator = principal * r.n * onePlusNPow;
  const denominator = r.d * (onePlusNPow - dPow);
  return roundRatio(numerator, denominator);
}

/**
 * Computes an auto-scheduled periodic payment and guarantees for any positive
 * balance that the payment is at least `max(1n, month1Interest + 1n)`.
 */
export function ensureAmortizingScheduledPayment(
  balance: bigint,
  monthlyRate: Ratio,
  periods: number,
): bigint {
  const annuity = computeAnnuityPayment(balance, monthlyRate, periods);
  if (balance <= 0n) {
    return annuity > 0n ? annuity : 1n;
  }
  const minAmortizing = computeMonthInterest(balance, monthlyRate) + 1n;
  return maxBigInt(1n, maxBigInt(annuity, minAmortizing));
}

/**
 * Computes a single monthly loan installment from opening balance, monthly rate,
 * scheduled payment, remaining periods, and optional extra prepayment, ensuring
 * balance never goes negative and excess prepayments are trimmed cleanly.
 */
export function computeSingleInstallment(params: {
  readonly openingBalance: bigint;
  readonly monthlyRate: Ratio;
  readonly scheduledPayment: bigint;
  readonly remainingMonths: number;
  readonly extraRequested?: bigint;
  readonly paymentOverride?: bigint;
  readonly extraOnly?: boolean;
}): {
  readonly interest: bigint;
  readonly principal: bigint;
  readonly extra: bigint;
  readonly payment: bigint;
  readonly outstanding: bigint;
} {
  if (typeof params.openingBalance !== "bigint") {
    throw new TypeError("openingBalance must be a bigint");
  }
  assertPgBigInt(params.openingBalance, "openingBalance");
  if (params.openingBalance <= 0n) {
    throw new ValidationError("Loan balance is already closed (0)", {
      code: "LOAN_ALREADY_CLOSED",
    });
  }

  const r = normalizeMonthlyRate(params.monthlyRate);
  const extraReq = params.extraRequested ?? 0n;
  assertPgBigInt(extraReq, "extraRequested");
  if (extraReq < 0n) {
    throw new ValidationError("Extra prepayment cannot be negative", {
      code: "INVALID_EXTRA_PAYMENT",
    });
  }

  if (params.extraOnly) {
    const extra = minBigInt(extraReq, params.openingBalance);
    if (extra <= 0n) {
      throw new ValidationError("Extra-only payment must be strictly positive", {
        code: "INVALID_PAYMENT",
      });
    }
    const outstanding = params.openingBalance - extra;
    return {
      interest: 0n,
      principal: 0n,
      extra,
      payment: extra,
      outstanding,
    };
  }

  const interest = computeMonthInterest(params.openingBalance, r);

  let regularPrincipal: bigint;
  if (params.paymentOverride !== undefined) {
    assertPgBigInt(params.paymentOverride, "paymentOverride");
    if (params.paymentOverride < 0n) {
      throw new ValidationError("Payment amount cannot be negative", {
        code: "INVALID_PAYMENT",
      });
    }
    if (params.paymentOverride < interest) {
      throw new ValidationError(
        `Payment override (${params.paymentOverride.toString()}) cannot be less than accrued interest (${interest.toString()})`,
        { code: "PAYMENT_BELOW_INTEREST" },
      );
    }
    regularPrincipal = minBigInt(
      params.openingBalance,
      params.paymentOverride - interest,
    );
  } else if (params.remainingMonths <= 1) {
    regularPrincipal = params.openingBalance;
  } else {
    assertPgBigInt(params.scheduledPayment, "scheduledPayment");
    regularPrincipal = minBigInt(
      params.openingBalance,
      maxBigInt(0n, params.scheduledPayment - interest),
    );
  }

  const afterRegular = params.openingBalance - regularPrincipal;
  const extra = minBigInt(extraReq, afterRegular);
  const outstanding = afterRegular - extra;
  const payment = assertPgBigInt(
    interest + regularPrincipal + extra,
    "installment payment",
  );

  return {
    interest,
    principal: regularPrincipal,
    extra,
    payment,
    outstanding,
  };
}

/**
 * Generates an exact integer-minor-unit loan amortization schedule with zero
 * floating-point arithmetic, supporting mid-term rate changes, extra prepayments
 * with excess trimming, and `"shorten"` (keep payment, shorten term) vs `"reduce"`
 * (recalculate lower payment over remaining periods) modes.
 */
export function schedule(
  principal: bigint,
  rates: readonly Ratio[],
  extras: readonly bigint[],
  mode: LoanScheduleMode,
): Installment[] {
  if (typeof principal !== "bigint") {
    throw new TypeError("principal must be a bigint");
  }
  assertPgBigInt(principal, "principal");
  if (principal < 0n) {
    throw new ValidationError("Loan principal cannot be negative", {
      code: "INVALID_LOAN_PRINCIPAL",
    });
  }
  if (!isLoanScheduleMode(mode)) {
    throw new ValidationError(
      `Invalid loan schedule mode "${String(mode)}"; expected "shorten" or "reduce"`,
      { code: "INVALID_LOAN_MODE" },
    );
  }
  if (!Array.isArray(rates)) {
    throw new TypeError("rates must be an array of Ratio");
  }
  if (!Array.isArray(extras)) {
    throw new TypeError("extras must be an array of bigint");
  }

  if (principal === 0n) {
    return [];
  }
  if (rates.length === 0 || rates.length > MAX_LOAN_TERM_MONTHS) {
    throw new ValidationError(
      `rates length must be between 1 and ${MAX_LOAN_TERM_MONTHS}`,
      { code: "INVALID_LOAN_TERM" },
    );
  }

  const normalizedRates = rates.map((r) => normalizeMonthlyRate(r));
  for (let i = 0; i < extras.length; i += 1) {
    const ex = extras[i];
    if (typeof ex !== "bigint") {
      throw new TypeError(`extras[${i}] must be a bigint`);
    }
    assertPgBigInt(ex, `extras[${i}]`);
    if (ex < 0n) {
      throw new ValidationError("Extra prepayment cannot be negative", {
        code: "INVALID_EXTRA_PAYMENT",
      });
    }
  }

  const totalMonths = normalizedRates.length;
  const result: Installment[] = [];
  let opening = principal;
  let scheduledPayment = 0n;
  let prevExtra = 0n;

  for (let i = 0; i < totalMonths && opening > 0n; i += 1) {
    const r = normalizedRates[i]!;
    const remainingPeriods = totalMonths - i;
    const rateChanged = i > 0 && !ratiosEqual(r, normalizedRates[i - 1]!);

    if (i === 0 || rateChanged || (mode === "reduce" && prevExtra > 0n)) {
      scheduledPayment = computeAnnuityPayment(opening, r, remainingPeriods);
    }

    const extraRequested = i < extras.length ? extras[i]! : 0n;
    const step = computeSingleInstallment({
      openingBalance: opening,
      monthlyRate: r,
      scheduledPayment,
      remainingMonths: remainingPeriods,
      extraRequested,
    });

    result.push({
      month: i + 1,
      openingBalance: opening,
      interest: step.interest,
      principal: step.principal,
      extra: step.extra,
      payment: step.payment,
      outstanding: step.outstanding,
      rate: r,
    });

    opening = step.outstanding;
    prevExtra = step.extra;
  }

  return result;
}

/**
 * Computes the remaining forward amortization forecast starting from the current
 * persisted loan state (`currentBalance`, `scheduledPayment`, `remainingMonths`).
 * Strictly forward-only: actual historical installments are stored separately.
 */
export function forecastRemainingSchedule(params: {
  readonly currentBalance: bigint;
  readonly monthlyRate: Ratio;
  readonly remainingMonths: number;
  readonly scheduledPayment: bigint;
  readonly mode: LoanScheduleMode;
}): Installment[] {
  if (typeof params.currentBalance !== "bigint") {
    throw new TypeError("currentBalance must be a bigint");
  }
  assertPgBigInt(params.currentBalance, "currentBalance");
  if (params.currentBalance < 0n) {
    throw new ValidationError("Loan currentBalance cannot be negative", {
      code: "INVALID_LOAN_PRINCIPAL",
    });
  }
  if (!isLoanScheduleMode(params.mode)) {
    throw new ValidationError(
      `Invalid loan schedule mode "${String(params.mode)}"; expected "shorten" or "reduce"`,
      { code: "INVALID_LOAN_MODE" },
    );
  }
  const r = normalizeMonthlyRate(params.monthlyRate);
  if (params.currentBalance === 0n || params.remainingMonths <= 0) {
    return [];
  }
  if (
    !Number.isSafeInteger(params.remainingMonths) ||
    params.remainingMonths > MAX_LOAN_TERM_MONTHS
  ) {
    throw new ValidationError(
      `remainingMonths must be between 0 and ${MAX_LOAN_TERM_MONTHS}`,
      { code: "INVALID_LOAN_TERM" },
    );
  }

  assertPgBigInt(params.scheduledPayment, "scheduledPayment");
  const baseScheduled =
    params.mode === "reduce" || params.scheduledPayment <= 0n
      ? computeAnnuityPayment(params.currentBalance, r, params.remainingMonths)
      : params.scheduledPayment;

  const result: Installment[] = [];
  let opening = params.currentBalance;
  for (let i = 0; i < params.remainingMonths && opening > 0n; i += 1) {
    const periodsLeft = params.remainingMonths - i;
    const step = computeSingleInstallment({
      openingBalance: opening,
      monthlyRate: r,
      scheduledPayment: baseScheduled,
      remainingMonths: periodsLeft,
      extraRequested: 0n,
    });
    result.push({
      month: i + 1,
      openingBalance: opening,
      interest: step.interest,
      principal: step.principal,
      extra: step.extra,
      payment: step.payment,
      outstanding: step.outstanding,
      rate: r,
    });
    opening = step.outstanding;
  }
  return result;
}
