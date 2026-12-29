import type { ScheduledFlowHorizonInput } from "./forecast.js";
import { assertIsoDay, assertPgBigInt, normalizeCurrency } from "./money.js";
import type { Period } from "./reports.js";
import {
  advanceAnchoredDate,
  nextDueOnOrAfter,
  type SubscriptionCadence,
} from "./subscriptions.js";
import {
  type Day,
  type Id,
  type Money,
  ValidationError,
} from "./types.js";
import { addMonthsToIsoDay } from "./wealth/debtPayoff.js";

export const DUE_STATES = ["planned", "paid", "cancelled"] as const;
export type DueState = (typeof DUE_STATES)[number];

const DUE_STATE_SET: ReadonlySet<string> = new Set(DUE_STATES);

const DUE_STATE_PRIORITY: Readonly<Record<DueState, number>> = {
  planned: 1,
  cancelled: 2,
  paid: 3,
};

const SOURCE_PRIORITY: Readonly<Record<string, number>> = {
  flow_occurrence: 5,
  oki: 4,
  contract: 3,
  subscription: 2,
  loan: 1,
  scheduled_flow: 0,
};

export interface Due {
  readonly source: string;
  readonly sourceId: Id;
  readonly key: string;
  readonly due: Day;
  readonly amount: Money;
  readonly state: DueState;
}

export function isDueState(value: unknown): value is DueState {
  return typeof value === "string" && DUE_STATE_SET.has(value);
}

/**
 * Builds a deterministic, collision-free default occurrence key for an
 * independent source instance and occurrence reference (e.g. ISO due day).
 */
export function buildOccurrenceKey(
  source: string,
  sourceId: Id,
  occurrenceRef: string,
): string {
  const s = source.trim();
  const id = sourceId.trim().toLowerCase();
  const ref = occurrenceRef.trim();
  if (!s || !id || !ref) {
    throw new ValidationError(
      "Occurrence key components (source, sourceId, occurrenceRef) must be non-empty",
      { code: "INVALID_OCCURRENCE_KEY" },
    );
  }
  const key = `${s}:${id}:${ref}`;
  if (key.length > 240) {
    throw new ValidationError(
      "Occurrence key must be at most 240 characters",
      { code: "INVALID_OCCURRENCE_KEY" },
    );
  }
  return key;
}

function compareTextAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeDue(item: Due, index: number): Due {
  if (!item || typeof item !== "object") {
    throw new ValidationError(`items[${index}] must be a Due object`, {
      code: "INVALID_DUE_ITEM",
    });
  }
  if (typeof item.source !== "string") {
    throw new ValidationError(`items[${index}].source must be a string`, {
      code: "INVALID_DUE_SOURCE",
    });
  }
  const source = item.source.trim();
  if (source.length === 0 || source.length > 64) {
    throw new ValidationError(
      `items[${index}].source must be between 1 and 64 characters`,
      { code: "INVALID_DUE_SOURCE" },
    );
  }
  if (typeof item.sourceId !== "string" || item.sourceId.trim().length === 0) {
    throw new ValidationError(`items[${index}].sourceId must be a non-empty string`, {
      code: "INVALID_DUE_SOURCE_ID",
    });
  }
  const sourceId = item.sourceId.trim();
  if (typeof item.key !== "string") {
    throw new ValidationError(`items[${index}].key must be a string`, {
      code: "INVALID_OCCURRENCE_KEY",
    });
  }
  const key = item.key.trim();
  if (key.length === 0 || key.length > 240) {
    throw new ValidationError(
      `items[${index}].key must be between 1 and 240 characters`,
      { code: "INVALID_OCCURRENCE_KEY" },
    );
  }
  const due = assertIsoDay(item.due);
  if (!item.amount || typeof item.amount !== "object") {
    throw new ValidationError(`items[${index}].amount must be a Money object`, {
      code: "INVALID_DUE_AMOUNT",
    });
  }
  if (typeof item.amount.minor !== "bigint") {
    throw new TypeError(`items[${index}].amount.minor must be bigint`);
  }
  const minorVal = assertPgBigInt(
    item.amount.minor,
    `items[${index}].amount.minor`,
  );
  const currency = normalizeCurrency(item.amount.currency);
  if (!isDueState(item.state)) {
    throw new ValidationError(
      `Invalid Due state "${String(item.state)}": expected planned, paid, or cancelled`,
      { code: "INVALID_DUE_STATE" },
    );
  }

  return {
    source,
    sourceId,
    key,
    due,
    amount: { minor: minorVal, currency },
    state: item.state,
  };
}

function shouldReplaceWinner(existing: Due, candidate: Due): boolean {
  const existingStateRank = DUE_STATE_PRIORITY[existing.state];
  const candidateStateRank = DUE_STATE_PRIORITY[candidate.state];
  if (candidateStateRank !== existingStateRank) {
    return candidateStateRank > existingStateRank;
  }

  const existingSourceRank = SOURCE_PRIORITY[existing.source] ?? 0;
  const candidateSourceRank = SOURCE_PRIORITY[candidate.source] ?? 0;
  if (candidateSourceRank !== existingSourceRank) {
    return candidateSourceRank > existingSourceRank;
  }

  const sourceCmp = compareTextAsc(candidate.source, existing.source);
  if (sourceCmp !== 0) {
    return sourceCmp < 0;
  }

  const sourceIdCmp = compareTextAsc(candidate.sourceId, existing.sourceId);
  if (sourceIdCmp !== 0) {
    return sourceIdCmp < 0;
  }

  const currencyCmp = compareTextAsc(
    candidate.amount.currency,
    existing.amount.currency,
  );
  if (currencyCmp !== 0) {
    return currencyCmp < 0;
  }

  return candidate.amount.minor < existing.amount.minor;
}

/**
 * Pure deterministic deduplication of due cashflow occurrences strictly by
 * `(key, due)`:
 * - Amount coincidence NEVER merges two distinct keys.
 * - Same key on distinct due days remains distinct occurrences.
 * - State precedence within a `(key, due)` group: `'paid'` > `'cancelled'` > `'planned'`.
 * - Commutative, associative, idempotent, and never mutates the input array.
 * - Output is sorted deterministically by `due ASC, key ASC, source ASC, sourceId ASC`.
 */
export function mergeDue(items: readonly Due[]): Due[] {
  if (!Array.isArray(items)) {
    throw new ValidationError("mergeDue items must be an array", {
      code: "INVALID_DUE_ITEMS",
    });
  }

  const winners = new Map<string, Due>();
  for (let i = 0; i < items.length; i += 1) {
    const normalized = normalizeDue(items[i]!, i);
    const groupKey = `${normalized.key}\0${normalized.due}`;
    const existing = winners.get(groupKey);
    if (!existing || shouldReplaceWinner(existing, normalized)) {
      winners.set(groupKey, normalized);
    }
  }

  return [...winners.values()].sort((a, b) => {
    const dueCmp = compareTextAsc(a.due, b.due);
    if (dueCmp !== 0) return dueCmp;
    const keyCmp = compareTextAsc(a.key, b.key);
    if (keyCmp !== 0) return keyCmp;
    const srcCmp = compareTextAsc(a.source, b.source);
    if (srcCmp !== 0) return srcCmp;
    return compareTextAsc(a.sourceId, b.sourceId);
  });
}

/**
 * Returns only future open occurrences (`state === "planned"`), excluding
 * settled (`paid`) and `cancelled` occurrences from forward cashflow deltas.
 */
export function filterPlannedDue(items: readonly Due[]): Due[] {
  return items.filter((item) => item.state === "planned");
}

function assertValidPeriod(period: Period): { readonly from: Day; readonly to: Day } {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError("Period 'from' must strictly precede 'to' ([from, to))", {
      code: "INVALID_DATE_RANGE",
    });
  }
  return { from, to };
}

/**
 * Projects concrete due dates for a scheduled flow inside half-open `[period.from, period.to)`.
 */
export function projectScheduledFlowDates(
  period: Period,
  flow: ScheduledFlowHorizonInput,
): Day[] {
  const { from, to } = assertValidPeriod(period);
  const startOn = assertIsoDay(flow.startOn);
  const endOn = flow.endOn !== null ? assertIsoDay(flow.endOn) : null;
  if (endOn !== null && endOn < startOn) {
    throw new ValidationError("Scheduled flow endOn cannot precede startOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const dates: Day[] = [];
  if (flow.cadence === "once") {
    if (startOn >= from && startOn < to && (endOn === null || startOn <= endOn)) {
      dates.push(startOn);
    }
    return dates;
  }

  if (startOn >= to) return dates;
  if (endOn !== null && endOn < from) return dates;

  const startMonth = Number.parseInt(startOn.slice(5, 7), 10);
  const startDay = Number.parseInt(startOn.slice(8, 10), 10);
  const anchorDay = flow.anchorDay ?? startDay;
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
    throw new ValidationError("anchorDay must be an integer between 1 and 31", {
      code: "INVALID_ANCHOR_DAY",
    });
  }
  const anchorMonth = flow.cadence === "yearly" ? startMonth : null;
  const searchStart = startOn >= from ? startOn : from;

  let cur = nextDueOnOrAfter(
    startOn,
    searchStart,
    flow.cadence,
    anchorDay,
    anchorMonth,
  );
  let guard = 0;
  while (cur < to && (endOn === null || cur <= endOn)) {
    guard += 1;
    if (guard > 400) {
      throw new Error("Scheduled flow projection exceeded iteration safety cap");
    }
    if (cur >= from) {
      dates.push(cur);
    }
    cur = advanceAnchoredDate(cur, flow.cadence, anchorDay, anchorMonth);
  }
  return dates;
}

/**
 * Projects concrete due dates for an active subscription inside half-open `[period.from, period.to)`.
 */
export function projectSubscriptionDates(
  period: Period,
  sub: {
    readonly cadence: SubscriptionCadence;
    readonly anchorDay: number;
    readonly anchorMonth: number | null;
    readonly nextDueOn: Day;
  },
): Day[] {
  const { from, to } = assertValidPeriod(period);
  const dates: Day[] = [];
  let cur = nextDueOnOrAfter(
    assertIsoDay(sub.nextDueOn),
    from,
    sub.cadence,
    sub.anchorDay,
    sub.anchorMonth,
  );
  let guard = 0;
  while (cur < to) {
    guard += 1;
    if (guard > 400) {
      throw new Error("Subscription projection exceeded iteration safety cap");
    }
    if (cur >= from) {
      dates.push(cur);
    }
    cur = advanceAnchoredDate(cur, sub.cadence, sub.anchorDay, sub.anchorMonth);
  }
  return dates;
}

/**
 * Projects concrete due dates for remaining forward loan installments inside
 * half-open `[period.from, period.to)`, preserving the loan's monthly anchor day.
 */
export function projectLoanInstallmentDates(
  period: Period,
  loan: {
    readonly startedOn: Day;
    readonly termMonths: number;
    readonly remainingMonths: number;
    readonly scheduleLength: number;
  },
): Array<{ readonly installmentIndex: number; readonly due: Day }> {
  const { from, to } = assertValidPeriod(period);
  if (loan.scheduleLength <= 0 || loan.remainingMonths <= 0) {
    return [];
  }
  const startedOn = assertIsoDay(loan.startedOn);
  const anchorDay = Number.parseInt(startedOn.slice(8, 10), 10);
  const paidRegularCount = Math.max(0, loan.termMonths - loan.remainingMonths);
  const nominalFirstDue = addMonthsToIsoDay(startedOn, paidRegularCount + 1);

  let curDue =
    nominalFirstDue < from
      ? nextDueOnOrAfter(nominalFirstDue, from, "monthly", anchorDay, null)
      : nominalFirstDue;

  const projected: Array<{ readonly installmentIndex: number; readonly due: Day }> = [];
  for (let idx = 0; idx < loan.scheduleLength; idx += 1) {
    if (curDue >= to) {
      break;
    }
    if (curDue >= from) {
      projected.push({ installmentIndex: idx, due: curDue });
    }
    curDue = advanceAnchoredDate(curDue, "monthly", anchorDay, null);
  }
  return projected;
}
