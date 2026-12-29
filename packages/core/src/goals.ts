import { assertIsoDay, assertPgBigInt, roundRatio } from "./money.js";
import { daysInCalendarMonth } from "./subscriptions.js";
import { type Day, ValidationError } from "./types.js";

export const GOAL_FUNDING_MODES = ["envelope", "dedicated_account"] as const;
export type GoalFundingMode = (typeof GOAL_FUNDING_MODES)[number];

export const GOAL_STATUSES = [
  "completed",
  "on_track",
  "behind",
  "overdue",
  "no_deadline",
] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

const GOAL_FUNDING_MODE_SET: ReadonlySet<string> = new Set(GOAL_FUNDING_MODES);
const GOAL_STATUS_SET: ReadonlySet<string> = new Set(GOAL_STATUSES);

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function isGoalFundingMode(value: unknown): value is GoalFundingMode {
  return typeof value === "string" && GOAL_FUNDING_MODE_SET.has(value);
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return typeof value === "string" && GOAL_STATUS_SET.has(value);
}

export interface GoalCalculationResult {
  readonly monthly: bigint | null;
  readonly etaMonths: number | null;
}

/**
 * Pure exact `bigint` savings goal calculator.
 *
 * - Completed goals (`saved >= target`) always return `{ monthly: 0n, etaMonths: 0 }`.
 * - Required monthly contribution (`monthly`) rounds strictly UP (`ceil(remaining / months)`)
 *   when `months > 0`, and returns `null` when `months <= 0` (past deadline or no deadline).
 * - Estimated time to completion (`etaMonths`) rounds strictly UP (`ceil(remaining / pace)`)
 *   when `pace > 0n`, and returns `null` when `pace <= 0n` (or exceeds `Number.MAX_SAFE_INTEGER`).
 */
export function goal(
  target: bigint,
  saved: bigint,
  months: number,
  pace: bigint,
): GoalCalculationResult {
  if (typeof target !== "bigint") {
    throw new TypeError("goal target must be bigint");
  }
  if (typeof saved !== "bigint") {
    throw new TypeError("goal saved must be bigint");
  }
  if (typeof pace !== "bigint") {
    throw new TypeError("goal pace must be bigint");
  }
  assertPgBigInt(target, "goal target");
  assertPgBigInt(saved, "goal saved");
  assertPgBigInt(pace, "goal pace");

  if (target <= 0n) {
    throw new ValidationError("Goal target must be strictly positive", {
      code: "INVALID_GOAL_TARGET",
    });
  }
  if (typeof months !== "number" || !Number.isInteger(months)) {
    throw new ValidationError("Goal remaining months must be a finite integer", {
      code: "INVALID_MONTHS",
    });
  }

  // Completed goal -> required contribution 0, ETA 0
  if (saved >= target) {
    return { monthly: 0n, etaMonths: 0 };
  }

  const effectiveSaved = saved < 0n ? 0n : saved;
  const remaining = assertPgBigInt(target - effectiveSaved, "goal remaining");

  let monthly: bigint | null = null;
  if (months > 0) {
    const monthsBig = BigInt(months);
    monthly = assertPgBigInt(
      (remaining + monthsBig - 1n) / monthsBig,
      "goal monthly",
    );
  }

  let etaMonths: number | null = null;
  if (pace > 0n) {
    const etaBig = (remaining + pace - 1n) / pace;
    if (etaBig <= MAX_SAFE_BIGINT) {
      etaMonths = Number(etaBig);
    }
  }

  return { monthly, etaMonths };
}

/**
 * Computes conservative calendar months remaining from `asOf` until `targetOn`.
 * - Returns `0` strictly when `targetOn < asOf` so past-due uncovered goals report
 *   `"overdue"` with `monthly: null`.
 * - Returns `1` when `targetOn === asOf` (due today, not yet past deadline), so
 *   `requiredMonthly` equals the full remaining shortfall and status resolves to
 *   `"on_track"` or `"behind"` (or `"completed"` when covered).
 */
export function monthsUntilTarget(asOf: Day, targetOn: Day): number {
  const from = assertIsoDay(asOf);
  const to = assertIsoDay(targetOn);
  if (to < from) {
    return 0;
  }
  if (to === from) {
    return 1;
  }
  const y1 = Number.parseInt(from.slice(0, 4), 10);
  const m1 = Number.parseInt(from.slice(5, 7), 10);
  const d1 = Number.parseInt(from.slice(8, 10), 10);
  const y2 = Number.parseInt(to.slice(0, 4), 10);
  const m2 = Number.parseInt(to.slice(5, 7), 10);
  const d2 = Number.parseInt(to.slice(8, 10), 10);

  const rawMonths = (y2 - y1) * 12 + (m2 - m1);
  const targetIsEndOfMonth = d2 === daysInCalendarMonth(y2, m2);
  const fullMonths = d2 < d1 && !targetIsEndOfMonth ? rawMonths - 1 : rawMonths;
  return Math.max(1, fullMonths);
}

/**
 * Computes average monthly savings increment across trailing completed months
 * using exact `bigint` division (`roundRatio`, halves away from zero).
 */
export function computeGoalTrailingPace(
  monthlyDeltas: readonly bigint[],
): bigint {
  if (monthlyDeltas.length === 0) {
    return 0n;
  }
  let sum = 0n;
  for (const delta of monthlyDeltas) {
    assertPgBigInt(delta, "goal trailing month delta");
    sum = assertPgBigInt(sum + delta, "goal trailing sum");
  }
  return roundRatio(sum, BigInt(monthlyDeltas.length));
}

/**
 * Computes exact goal completion ratio in integer basis points (`10000` = `100.00%`).
 */
export function computeGoalProgressBps(
  savedMinor: bigint,
  targetMinor: bigint,
): number {
  assertPgBigInt(savedMinor, "goal savedMinor");
  assertPgBigInt(targetMinor, "goal targetMinor");
  if (targetMinor <= 0n) {
    throw new ValidationError("Goal targetMinor must be strictly positive", {
      code: "INVALID_GOAL_TARGET",
    });
  }
  if (savedMinor <= 0n) {
    return 0;
  }
  const bps = roundRatio(savedMinor * 10000n, targetMinor);
  if (bps > MAX_SAFE_BIGINT) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(bps);
}

export interface ResolveGoalStatusInput {
  readonly targetMinor: bigint;
  readonly savedMinor: bigint;
  readonly asOf: Day;
  readonly targetOn: Day | null;
  readonly paceMonthlyMinor: bigint;
  readonly requiredMonthlyMinor: bigint | null;
}

/**
 * Classifies a goal into `"completed"`, `"overdue"` (past deadline without
 * coverage), `"no_deadline"`, `"on_track"`, or `"behind"`.
 */
export function resolveGoalStatus(input: ResolveGoalStatusInput): GoalStatus {
  const asOf = assertIsoDay(input.asOf);
  const targetOn =
    input.targetOn !== null ? assertIsoDay(input.targetOn) : null;

  if (input.savedMinor >= input.targetMinor) {
    return "completed";
  }
  if (targetOn === null) {
    return "no_deadline";
  }
  if (targetOn < asOf) {
    return "overdue";
  }
  if (
    input.requiredMonthlyMinor !== null &&
    input.paceMonthlyMinor >= input.requiredMonthlyMinor
  ) {
    return "on_track";
  }
  return "behind";
}
