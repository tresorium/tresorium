import {
  assertIsoDay,
  assertPgBigInt,
  normalizeCurrency,
  roundRatio,
} from "./money.js";
import {
  addCalendarDays,
  advanceAnchoredDate,
  daysInCalendarMonth,
  nextDueOnOrAfter,
  normalizeRecurringPayee,
  type SubscriptionCadence,
} from "./subscriptions.js";
import {
  type Currency,
  type Day,
  type Id,
  ValidationError,
} from "./types.js";

export const FORECAST_HORIZONS = [1, 3, 6, 12] as const;
export type ForecastHorizon = (typeof FORECAST_HORIZONS)[number];

export const SCHEDULED_FLOW_KINDS = ["income", "expense"] as const;
export type ScheduledFlowKind = (typeof SCHEDULED_FLOW_KINDS)[number];

export const SCHEDULED_FLOW_CADENCES = [
  "once",
  "monthly",
  "quarterly",
  "yearly",
] as const;
export type ScheduledFlowCadence = (typeof SCHEDULED_FLOW_CADENCES)[number];

export const SCHEDULED_FLOW_STATUSES = [
  "active",
  "paused",
  "completed",
] as const;
export type ScheduledFlowStatus = (typeof SCHEDULED_FLOW_STATUSES)[number];

export const FORECAST_HISTORY_BASIS_KINDS = [
  "full_3_months",
  "partial",
  "insufficient",
] as const;
export type ForecastHistoryBasisKind =
  (typeof FORECAST_HISTORY_BASIS_KINDS)[number];

const HORIZON_SET: ReadonlySet<number> = new Set(FORECAST_HORIZONS);
const FLOW_KIND_SET: ReadonlySet<string> = new Set(SCHEDULED_FLOW_KINDS);
const FLOW_CADENCE_SET: ReadonlySet<string> = new Set(SCHEDULED_FLOW_CADENCES);
const FLOW_STATUS_SET: ReadonlySet<string> = new Set(SCHEDULED_FLOW_STATUSES);

export function isForecastHorizon(value: unknown): value is ForecastHorizon {
  return typeof value === "number" && HORIZON_SET.has(value);
}

export function isScheduledFlowKind(
  value: unknown,
): value is ScheduledFlowKind {
  return typeof value === "string" && FLOW_KIND_SET.has(value);
}

export function isScheduledFlowCadence(
  value: unknown,
): value is ScheduledFlowCadence {
  return typeof value === "string" && FLOW_CADENCE_SET.has(value);
}

export function isScheduledFlowStatus(
  value: unknown,
): value is ScheduledFlowStatus {
  return typeof value === "string" && FLOW_STATUS_SET.has(value);
}

export interface Flow {
  readonly month: number;
  readonly minor: bigint;
  readonly recurring: boolean;
}

function validateFlows(
  flows: readonly Flow[],
  label: string,
): void {
  if (!Array.isArray(flows)) {
    throw new ValidationError(`${label} must be an array`, {
      code: "INVALID_FLOWS",
    });
  }
  for (let i = 0; i < flows.length; i += 1) {
    const f = flows[i]!;
    if (
      !f ||
      typeof f !== "object" ||
      !Number.isInteger(f.month) ||
      f.month < 1
    ) {
      throw new ValidationError(
        `${label}[${i}].month must be an integer >= 1`,
        { code: "INVALID_FLOW_MONTH" },
      );
    }
    if (typeof f.minor !== "bigint") {
      throw new TypeError(`${label}[${i}].minor must be bigint`);
    }
    assertPgBigInt(f.minor, `${label}[${i}].minor`);
    if (typeof f.recurring !== "boolean") {
      throw new ValidationError(`${label}[${i}].recurring must be boolean`, {
        code: "INVALID_FLOW_RECURRING",
      });
    }
  }
}

/**
 * Pure exact `bigint` cashflow forecast over `months` (`1 | 3 | 6 | 12`).
 *
 * - Never mutates `flows` or `scenario`.
 * - A flow with `recurring: true` applies in every month `m` with `m >= flow.month && m <= months`.
 * - A flow with `recurring: false` applies strictly in month `m === flow.month`.
 */
export function forecast(
  opening: bigint,
  months: ForecastHorizon,
  flows: readonly Flow[],
  scenario: readonly Flow[] = [],
): bigint[] {
  if (typeof opening !== "bigint") {
    throw new TypeError("forecast opening balance must be bigint");
  }
  assertPgBigInt(opening, "forecast opening balance");
  if (!isForecastHorizon(months)) {
    throw new ValidationError(
      `Invalid forecast horizon "${String(months)}": expected 1, 3, 6, or 12`,
      { code: "INVALID_FORECAST_HORIZON" },
    );
  }
  validateFlows(flows, "flows");
  validateFlows(scenario, "scenario");

  const deltas = new Array<bigint>(months).fill(0n);

  const applyList = (list: readonly Flow[]): void => {
    for (const f of list) {
      if (f.month > months) continue;
      if (f.recurring) {
        for (let m = f.month; m <= months; m += 1) {
          deltas[m - 1] = assertPgBigInt(
            deltas[m - 1]! + f.minor,
            `forecast month ${m} delta`,
          );
        }
      } else {
        deltas[f.month - 1] = assertPgBigInt(
          deltas[f.month - 1]! + f.minor,
          `forecast month ${f.month} delta`,
        );
      }
    }
  };

  applyList(flows);
  applyList(scenario);

  const trajectory: bigint[] = [];
  let running = opening;
  for (let m = 1; m <= months; m += 1) {
    running = assertPgBigInt(
      running + deltas[m - 1]!,
      `forecast month ${m} balance`,
    );
    trajectory.push(running);
  }

  return trajectory;
}

// =============================================================================
// Calendar Window Helpers (UTC-only, zero DST drift)
// =============================================================================

export interface ForecastMonthWindow {
  readonly month: number; // 1..months
  readonly label: string; // YYYY-MM of period endInclusive
  readonly from: Day; // inclusive start
  readonly to: Day; // exclusive end
}

export interface CompletedHistoryMonthWindow {
  readonly month: string; // YYYY-MM
  readonly from: Day; // YYYY-MM-01 inclusive
  readonly to: Day; // next month YYYY-MM-01 exclusive
}

function parseIsoParts(day: Day): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  const safe = assertIsoDay(day);
  return {
    year: Number.parseInt(safe.slice(0, 4), 10),
    month: Number.parseInt(safe.slice(5, 7), 10),
    day: Number.parseInt(safe.slice(8, 10), 10),
  };
}

function shiftYearMonth(
  year: number,
  month: number,
  deltaMonths: number,
): { readonly year: number; readonly month: number } {
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

function formatYearMonth(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

/**
 * Builds `months` consecutive half-open anchored 1-month windows starting at
 * `asOf`: `[w0, w1), [w1, w2), ...`. When `asOf` is the 1st of a month, windows
 * coincide exactly with calendar months.
 */
export function buildForecastMonthWindows(
  asOf: Day,
  months: ForecastHorizon,
): ForecastMonthWindow[] {
  const safeAsOf = assertIsoDay(asOf);
  if (!isForecastHorizon(months)) {
    throw new ValidationError(
      `Invalid forecast horizon "${String(months)}": expected 1, 3, 6, or 12`,
      { code: "INVALID_FORECAST_HORIZON" },
    );
  }
  const anchorDay = parseIsoParts(safeAsOf).day;
  const windows: ForecastMonthWindow[] = [];
  let currentStart = safeAsOf;

  for (let m = 1; m <= months; m += 1) {
    const nextStart = advanceAnchoredDate(currentStart, "monthly", anchorDay);
    const endInclusive = addCalendarDays(nextStart, -1);
    windows.push({
      month: m,
      label: endInclusive.slice(0, 7),
      from: currentStart,
      to: nextStart,
    });
    currentStart = nextStart;
  }

  return windows;
}

/**
 * Returns the `count` (default 3) full completed calendar months strictly
 * preceding `asOf`'s calendar month, in ascending chronological order.
 * E.g. for `asOf = "2026-04-15"`, returns `["2026-01", "2026-02", "2026-03"]`.
 */
export function getTrailingCompletedMonths(
  asOf: Day,
  count = 3,
): CompletedHistoryMonthWindow[] {
  const safeAsOf = assertIsoDay(asOf);
  if (!Number.isInteger(count) || count < 1 || count > 12) {
    throw new ValidationError("count must be an integer between 1 and 12", {
      code: "INVALID_MONTH_COUNT",
    });
  }
  const parts = parseIsoParts(safeAsOf);
  const windows: CompletedHistoryMonthWindow[] = [];
  for (let offset = -count; offset <= -1; offset += 1) {
    const startYm = shiftYearMonth(parts.year, parts.month, offset);
    const endYm = shiftYearMonth(parts.year, parts.month, offset + 1);
    const ymStr = formatYearMonth(startYm.year, startYm.month);
    windows.push({
      month: ymStr,
      from: assertIsoDay(`${ymStr}-01`),
      to: assertIsoDay(`${formatYearMonth(endYm.year, endYm.month)}-01`),
    });
  }
  return windows;
}

function findWindowMonth(
  windows: readonly ForecastMonthWindow[],
  day: Day,
): number | null {
  for (const w of windows) {
    if (day >= w.from && day < w.to) {
      return w.month;
    }
  }
  return null;
}

// =============================================================================
// Anchored Projections (Subscriptions & Scheduled Flows)
// =============================================================================

export interface ProjectableSubscription {
  readonly id: Id;
  readonly cadence: SubscriptionCadence;
  readonly anchorDay: number;
  readonly anchorMonth: number | null;
  readonly nextDueOn: Day;
  /** Strictly positive base-currency amount per occurrence (`> 0n`). */
  readonly baseAmountMinor: bigint;
}

/**
 * Projects active subscriptions into concrete monthly `Flow` occurrences across
 * `[asOf, horizonEnd)` while honoring anchored dates & cadence stepping.
 */
export function projectSubscriptionsToHorizon(
  asOf: Day,
  months: ForecastHorizon,
  subscriptions: readonly ProjectableSubscription[],
): Flow[] {
  const windows = buildForecastMonthWindows(asOf, months);
  const horizonStart = windows[0]!.from;
  const horizonEnd = windows[windows.length - 1]!.to;
  const projected: Flow[] = [];

  for (const sub of subscriptions) {
    const amount = assertPgBigInt(
      sub.baseAmountMinor,
      "subscription baseAmountMinor",
    );
    if (amount <= 0n) {
      throw new ValidationError(
        "Projected subscription baseAmountMinor must be strictly positive",
        { code: "INVALID_AMOUNT" },
      );
    }

    let cur = nextDueOnOrAfter(
      sub.nextDueOn,
      horizonStart,
      sub.cadence,
      sub.anchorDay,
      sub.anchorMonth,
    );
    let guard = 0;
    while (cur < horizonEnd) {
      guard += 1;
      if (guard > 400) {
        throw new Error("Subscription projection exceeded iteration safety cap");
      }
      const monthIdx = findWindowMonth(windows, cur);
      if (monthIdx !== null) {
        projected.push({
          month: monthIdx,
          minor: assertPgBigInt(-amount, "projected subscription outflow"),
          recurring: false,
        });
      }
      cur = advanceAnchoredDate(
        cur,
        sub.cadence,
        sub.anchorDay,
        sub.anchorMonth,
      );
    }
  }

  return projected;
}

export interface ProjectableScheduledFlow {
  readonly id: Id;
  readonly kind: ScheduledFlowKind;
  readonly cadence: ScheduledFlowCadence;
  readonly anchorDay: number | null;
  readonly startOn: Day;
  readonly endOn: Day | null;
  /** Strictly positive base-currency amount per occurrence (`> 0n`). */
  readonly baseAmountMinor: bigint;
}

export interface ScheduledFlowHorizonInput {
  readonly cadence: ScheduledFlowCadence;
  readonly anchorDay: number | null;
  readonly startOn: Day;
  readonly endOn: Day | null;
}

/**
 * Returns `true` iff a scheduled flow projects at least one occurrence within
 * the forecast horizon `[asOf, horizonEnd)` for `months`.
 */
export function scheduledFlowHasOccurrenceInHorizon(
  asOf: Day,
  months: ForecastHorizon,
  flow: ScheduledFlowHorizonInput,
): boolean {
  const windows = buildForecastMonthWindows(asOf, months);
  const horizonStart = windows[0]!.from;
  const horizonEnd = windows[windows.length - 1]!.to;
  const startOn = assertIsoDay(flow.startOn);
  const endOn = flow.endOn !== null ? assertIsoDay(flow.endOn) : null;
  if (endOn !== null && endOn < startOn) {
    throw new ValidationError("Scheduled flow endOn cannot precede startOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  if (flow.cadence === "once") {
    return (
      startOn >= horizonStart &&
      startOn < horizonEnd &&
      (endOn === null || startOn <= endOn)
    );
  }

  if (startOn >= horizonEnd) return false;
  if (endOn !== null && endOn < horizonStart) return false;

  const startParts = parseIsoParts(startOn);
  const anchorDay = flow.anchorDay ?? startParts.day;
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
    throw new ValidationError("anchorDay must be an integer between 1 and 31", {
      code: "INVALID_ANCHOR_DAY",
    });
  }
  const anchorMonth = flow.cadence === "yearly" ? startParts.month : null;
  const searchStart = startOn >= horizonStart ? startOn : horizonStart;
  const firstOccurrence = nextDueOnOrAfter(
    startOn,
    searchStart,
    flow.cadence,
    anchorDay,
    anchorMonth,
  );
  return (
    firstOccurrence < horizonEnd &&
    (endOn === null || firstOccurrence <= endOn)
  );
}

/**
 * Projects active scheduled flows (`once`, `monthly`, `quarterly`, `yearly`)
 * into concrete monthly `Flow` occurrences across `[asOf, horizonEnd)` while
 * respecting anchored days and optional `endOn` bounds.
 */
export function projectScheduledFlowsToHorizon(
  asOf: Day,
  months: ForecastHorizon,
  scheduledFlows: readonly ProjectableScheduledFlow[],
): Flow[] {
  const windows = buildForecastMonthWindows(asOf, months);
  const horizonStart = windows[0]!.from;
  const horizonEnd = windows[windows.length - 1]!.to;
  const projected: Flow[] = [];

  for (const sf of scheduledFlows) {
    const amount = assertPgBigInt(
      sf.baseAmountMinor,
      "scheduled flow baseAmountMinor",
    );
    if (amount <= 0n) {
      throw new ValidationError(
        "Projected scheduled flow baseAmountMinor must be strictly positive",
        { code: "INVALID_AMOUNT" },
      );
    }
    const startOn = assertIsoDay(sf.startOn);
    const endOn = sf.endOn !== null ? assertIsoDay(sf.endOn) : null;
    if (endOn !== null && endOn < startOn) {
      throw new ValidationError("Scheduled flow endOn cannot precede startOn", {
        code: "INVALID_DATE_RANGE",
      });
    }

    const signedMinor =
      sf.kind === "income"
        ? amount
        : assertPgBigInt(-amount, "projected scheduled expense");

    if (sf.cadence === "once") {
      if (
        startOn >= horizonStart &&
        startOn < horizonEnd &&
        (endOn === null || startOn <= endOn)
      ) {
        const monthIdx = findWindowMonth(windows, startOn);
        if (monthIdx !== null) {
          projected.push({
            month: monthIdx,
            minor: signedMinor,
            recurring: false,
          });
        }
      }
      continue;
    }

    const startParts = parseIsoParts(startOn);
    const anchorDay = sf.anchorDay ?? startParts.day;
    if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
      throw new ValidationError("anchorDay must be an integer between 1 and 31", {
        code: "INVALID_ANCHOR_DAY",
      });
    }
    const anchorMonth = sf.cadence === "yearly" ? startParts.month : null;
    const searchStart = startOn >= horizonStart ? startOn : horizonStart;

    let cur = nextDueOnOrAfter(
      startOn,
      searchStart,
      sf.cadence,
      anchorDay,
      anchorMonth,
    );
    let guard = 0;
    while (cur < horizonEnd && (endOn === null || cur <= endOn)) {
      guard += 1;
      if (guard > 400) {
        throw new Error(
          "Scheduled flow projection exceeded iteration safety cap",
        );
      }
      const monthIdx = findWindowMonth(windows, cur);
      if (monthIdx !== null) {
        projected.push({
          month: monthIdx,
          minor: signedMinor,
          recurring: false,
        });
      }
      cur = advanceAnchoredDate(cur, sf.cadence, anchorDay, anchorMonth);
    }
  }

  return projected;
}

// =============================================================================
// 3-Full-Month Variable Expense Baseline (Zero Transfer / Subscription Double-Counting)
// =============================================================================

export interface VariableExpenseCandidate {
  readonly id: Id;
  /** Underlying parent transaction ID (differs from `id` when candidate represents a split line). */
  readonly transactionId?: Id;
  readonly scopeId: Id;
  readonly bookedOn: Day;
  /** Signed base-currency amount (`< 0n` for expense outflows). */
  readonly baseAmountMinor: bigint;
  readonly currency: Currency;
  readonly payee: string;
  readonly isTransfer: boolean;
}

export interface RecurringExclusionKey {
  readonly scopeId: Id;
  readonly payee: string;
  readonly currency: Currency;
}

export interface VariableExpenseBaselineOptions {
  readonly activeSubscriptions?: readonly RecurringExclusionKey[];
  readonly activeRecurringExpenseFlows?: readonly {
    readonly scopeId: Id;
    readonly label: string;
    readonly currency: Currency;
  }[];
  /**
   * Transaction IDs already matched to persisted forecast occurrences (e.g. a
   * prepaid insurance premium) or loan installments so they are excluded from
   * the variable historical spending baseline without double-counting.
   */
  readonly excludedTransactionIds?: readonly Id[];
  /**
   * Optional flag indicating the caller already verified there is posted
   * variable-expense history strictly before the 3-month window start.
   */
  readonly hasPriorVariableHistory?: boolean;
}

export interface VariableExpenseBaselineResult {
  readonly kind: ForecastHistoryBasisKind;
  readonly fullMonthsCount: number; // 0 | 1 | 2 | 3
  readonly from: Day | null;
  readonly to: Day | null;
  readonly months: readonly string[];
  readonly totalVariableExpenseMinor: bigint; // non-negative magnitude
  /** Exact monthly average magnitude (`>= 0n`), or `null` when `kind === "insufficient"`. */
  readonly monthlyVariableExpenseMinor: bigint | null;
  readonly excludedTransferCount: number;
  readonly excludedRecurringCount: number;
}

/**
 * Computes the trailing 3-full-month average variable expense baseline strictly
 * preceding `asOf`'s calendar month:
 * - Excludes transfers (`isTransfer === true`), inflows (`baseAmountMinor >= 0n`),
 *   active subscription charges (zero double-counting), and active recurring
 *   expense scheduled-flow charges.
 * - Marks `"full_3_months"` when all 3 completed months are covered, `"partial"`
 *   with the exact `[from, to)` period when 1–2 completed months are covered, and
 *   `"insufficient"` (`monthlyVariableExpenseMinor: null`) when 0 completed
 *   months have variable expense history.
 */
export function computeVariableExpenseBaseline(
  asOf: Day,
  candidates: readonly VariableExpenseCandidate[],
  options: VariableExpenseBaselineOptions = {},
): VariableExpenseBaselineResult {
  const trailing = getTrailingCompletedMonths(asOf, 3);
  const windowFrom = trailing[0]!.from;
  const windowTo = trailing[trailing.length - 1]!.to;

  const excludedRecurringKeys = new Set<string>();
  for (const sub of options.activeSubscriptions ?? []) {
    const norm = normalizeRecurringPayee(sub.payee);
    if (!norm) continue;
    excludedRecurringKeys.add(
      `${sub.scopeId}|${norm}|${normalizeCurrency(sub.currency)}`,
    );
  }
  for (const sf of options.activeRecurringExpenseFlows ?? []) {
    const norm = normalizeRecurringPayee(sf.label);
    if (!norm) continue;
    excludedRecurringKeys.add(
      `${sf.scopeId}|${norm}|${normalizeCurrency(sf.currency)}`,
    );
  }

  const excludedTxIds = new Set<string>();
  for (const txId of options.excludedTransactionIds ?? []) {
    if (typeof txId === "string" && txId.length > 0) {
      excludedTxIds.add(txId.toLowerCase());
    }
  }

  const monthTotals: [bigint, bigint, bigint] = [0n, 0n, 0n];
  const monthCounts: [number, number, number] = [0, 0, 0];
  let totalEligibleCount = 0;
  let excludedTransferCount = 0;
  let excludedRecurringCount = 0;
  let hasPriorVariableHistory = Boolean(options.hasPriorVariableHistory);

  for (const tx of candidates) {
    const bookedOn = assertIsoDay(tx.bookedOn);
    if (bookedOn >= windowTo) {
      continue;
    }
    const inTrailingWindow = bookedOn >= windowFrom;

    if (tx.isTransfer) {
      if (inTrailingWindow) excludedTransferCount += 1;
      continue;
    }

    const baseAmt = assertPgBigInt(
      tx.baseAmountMinor,
      "variable expense baseAmountMinor",
    );
    if (baseAmt >= 0n) {
      continue;
    }

    const candidateTxId = (tx.transactionId ?? tx.id).toLowerCase();
    if (excludedTxIds.has(candidateTxId)) {
      if (inTrailingWindow) excludedRecurringCount += 1;
      continue;
    }

    const normPayee = normalizeRecurringPayee(tx.payee);
    if (normPayee.length > 0) {
      const recurringKey = `${tx.scopeId}|${normPayee}|${normalizeCurrency(tx.currency)}`;
      if (excludedRecurringKeys.has(recurringKey)) {
        if (inTrailingWindow) excludedRecurringCount += 1;
        continue;
      }
    }

    if (!inTrailingWindow) {
      hasPriorVariableHistory = true;
      continue;
    }

    const ym = bookedOn.slice(0, 7);
    const idx = trailing.findIndex((m) => m.month === ym);
    if (idx === -1) continue;

    const magnitude = assertPgBigInt(-baseAmt, "variable expense magnitude");
    monthTotals[idx] = assertPgBigInt(
      monthTotals[idx]! + magnitude,
      "variable expense month total",
    );
    monthCounts[idx] = monthCounts[idx]! + 1;
    totalEligibleCount += 1;
  }

  if (totalEligibleCount === 0) {
    return {
      kind: "insufficient",
      fullMonthsCount: 0,
      from: null,
      to: null,
      months: [],
      totalVariableExpenseMinor: 0n,
      monthlyVariableExpenseMinor: null,
      excludedTransferCount,
      excludedRecurringCount,
    };
  }

  let firstCoveredIdx = 2;
  if (hasPriorVariableHistory || monthCounts[0] > 0) {
    firstCoveredIdx = 0;
  } else if (monthCounts[1] > 0) {
    firstCoveredIdx = 1;
  }

  const covered = trailing.slice(firstCoveredIdx);
  const fullMonthsCount = covered.length;
  const totalVariableExpenseMinor = assertPgBigInt(
    monthTotals[0] + monthTotals[1] + monthTotals[2],
    "total variable expense",
  );
  const monthlyVariableExpenseMinor = roundRatio(
    totalVariableExpenseMinor,
    BigInt(fullMonthsCount),
  );

  return {
    kind: fullMonthsCount === 3 ? "full_3_months" : "partial",
    fullMonthsCount,
    from: covered[0]!.from,
    to: windowTo,
    months: covered.map((m) => m.month),
    totalVariableExpenseMinor,
    monthlyVariableExpenseMinor,
    excludedTransferCount,
    excludedRecurringCount,
  };
}

/**
 * Filters scenario items to those starting within `months` (`item.month <= months`),
 * preserving original item months without mutating the source array so switching
 * back to a longer horizon restores omitted items cleanly.
 */
export function filterScenarioForHorizon<
  T extends { readonly month: number },
>(scenario: readonly T[], months: ForecastHorizon): T[] {
  if (!isForecastHorizon(months)) {
    throw new ValidationError(
      `Invalid forecast horizon "${String(months)}": expected 1, 3, 6, or 12`,
      { code: "INVALID_FORECAST_HORIZON" },
    );
  }
  return scenario.filter((item) => item.month >= 1 && item.month <= months);
}

/**
 * Helper to clamp an anchor day into the valid range for `(year, month)`.
 */
export function clampAnchorDayForMonth(
  year: number,
  month: number,
  anchorDay: number,
): number {
  return Math.min(anchorDay, daysInCalendarMonth(year, month));
}
