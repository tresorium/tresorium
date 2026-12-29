import {
  addCalendarDays,
  assertIsoDay,
  assertPgBigInt,
  buildOccurrenceKey,
  type ContractDecision,
  type ContractNoticeUnit,
  type ContractPaymentCadence,
  type ContractReminderKind,
  type Day,
  type Deadline,
  DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS,
  DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS,
  daysInCalendarMonth,
  type Due,
  type DueState,
  enabled,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  mergeDue,
  normalizeCurrency,
  type Period,
  type Role,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  validateNoticeWindow,
  type Visibility,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import { getTodayInTimeZone } from "./accounts.js";
import {
  CONTRACT_REMIND_JOB_KIND,
  enqueueJob,
  getJobHandler,
  type JobHandler,
  type JobOutboxRecord,
  type JobRuntime,
  registerJobHandler,
} from "./jobs.js";
import { visibleScopes } from "./visibility.js";

export { CONTRACT_REMIND_JOB_KIND };

const MAX_REMINDER_OFFSETS = 12 as const;
const MAX_REMINDER_OFFSET_DAYS = 365 as const;

export interface ReminderOffsets {
  readonly open: readonly number[];
  readonly last: readonly number[];
}

export interface ContractReminderPlanEntry {
  readonly kind: ContractReminderKind;
  readonly offsetDays: number;
  readonly targetDay: Day;
  readonly remindOn: Day;
}

export interface ContractDueItem extends Due {
  readonly label: string;
  readonly contractId: Id;
  readonly contractPaymentId: Id;
  readonly linkedSubscriptionId: Id | null;
  readonly linkedScheduledFlowId: Id | null;
}

export interface EvaluateContractRemindersOptions {
  readonly asOf: Day;
  readonly scopeIds?: readonly Id[];
  readonly contractId?: Id;
  readonly expectedRevision?: bigint;
  readonly scheduleFuture?: boolean;
}

export interface EvaluateContractRemindersResult {
  readonly evaluatedAsOf: Day;
  readonly moduleEnabled: boolean;
  readonly cancelledStaleCount: number;
  readonly publishedCount: number;
  readonly scheduledCount: number;
  readonly staleRevisionSkipped: boolean;
}

export interface EnqueueContractReminderParams {
  readonly contractId: Id;
  readonly expectedRevision?: bigint;
  readonly asOfDay?: Day;
  readonly dedupeSuffix?: string;
}

export interface EnqueueContractReminderOptions {
  readonly runtime?: JobRuntime | null;
  readonly availableAt?: Date;
}

interface ContractForReminderRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly starts_on: string;
  readonly ends_on: string | null;
  readonly renewal_minor: string | null;
  readonly renewal_currency: string | null;
  readonly notice_opens: string | null;
  readonly notice_count: number | null;
  readonly notice_unit: ContractNoticeUnit;
  readonly notice_override: string | null;
  readonly notice_sent_on: string | null;
  readonly notice_confirmed_on: string | null;
  readonly decision: ContractDecision;
  readonly verified: boolean;
  readonly reminder_open_offsets: number[] | null;
  readonly reminder_last_offsets: number[] | null;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface ContractPaymentProjectionRow {
  readonly id: string;
  readonly contract_id: string;
  readonly scheduled_flow_id: string | null;
  readonly subscription_id: string | null;
  readonly inherit_contract_subscription: boolean;
  readonly label: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly cadence: ContractPaymentCadence;
  readonly starts_on: string;
  readonly ends_on: string | null;
  readonly next_due_on: string;
  readonly obligation_ends_on: string | null;
  readonly contract_ends_on: string | null;
  readonly contract_auto_renew: boolean;
  readonly contract_notice_sent_on: string | null;
  readonly contract_notice_confirmed_on: string | null;
  readonly contract_decision: ContractDecision;
  readonly contract_subscription_id: string | null;
}

const STATE_RANK: Readonly<Record<DueState, number>> = {
  planned: 1,
  cancelled: 2,
  paid: 3,
};

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return assertIsoDay(value.toISOString().slice(0, 10));
  return assertIsoDay(String(value).slice(0, 10));
}

function compareTextAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addAnchoredMonths(
  baseYear: number,
  baseMonth: number,
  deltaMonths: number,
  anchorDay: number,
): Day {
  const totalMonths = baseYear * 12 + (baseMonth - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths - targetYear * 12 + 1;
  if (targetYear < 1 || targetYear > 9999) {
    throw new ValidationError("Projected contract payment date out of range", {
      code: "INVALID_DAY",
    });
  }
  const clampedDay = Math.min(
    anchorDay,
    daysInCalendarMonth(targetYear, targetMonth),
  );
  return assertIsoDay(
    `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`,
  );
}

// =============================================================================
// 1. Pure Reminder Calendar Computation (`reminderDays`)
// =============================================================================

/**
 * Validates, deduplicates, and sorts reminder lead-day offsets descending
 * (e.g. `[30, 7, 0]`). Enforces integer range `[0, 365]` and max 12 entries.
 */
export function normalizeReminderOffsets(
  offsets: readonly number[],
  fieldLabel = "reminder offsets",
): number[] {
  if (!Array.isArray(offsets)) {
    throw new ValidationError(`${fieldLabel} must be an array of integers`, {
      code: "INVALID_REMINDER_OFFSETS",
    });
  }
  if (offsets.length > MAX_REMINDER_OFFSETS) {
    throw new ValidationError(
      `${fieldLabel} can contain at most ${MAX_REMINDER_OFFSETS} entries`,
      { code: "INVALID_REMINDER_OFFSETS" },
    );
  }
  const unique = new Set<number>();
  for (const raw of offsets) {
    if (
      typeof raw !== "number" ||
      !Number.isInteger(raw) ||
      raw < 0 ||
      raw > MAX_REMINDER_OFFSET_DAYS
    ) {
      throw new ValidationError(
        `${fieldLabel} entries must be integers between 0 and ${MAX_REMINDER_OFFSET_DAYS}`,
        { code: "INVALID_REMINDER_OFFSETS", details: { value: raw } },
      );
    }
    unique.add(raw);
  }
  return [...unique].sort((a, b) => b - a);
}

/**
 * Computes deterministic, deduplicated contract reminder entries sorted
 * ascending by `remindOn` using pure civil UTC calendar-day subtraction.
 *
 * When an `open` offset and a `last` offset land on the exact same calendar day,
 * the higher-urgency `'last'` deadline entry wins so each `(contract, window, day)`
 * produces at most one reminder alert.
 */
export function computeContractReminderPlan(
  d: Deadline,
  offsets: ReminderOffsets,
): ContractReminderPlanEntry[] {
  if (!d || typeof d !== "object") {
    throw new ValidationError("Deadline input must be an object", {
      code: "INVALID_DEADLINE",
    });
  }
  const opens = assertIsoDay(d.opens);
  const last = d.last !== null ? assertIsoDay(d.last) : null;
  const openOffsets = normalizeReminderOffsets(
    offsets?.open ?? [],
    "open offsets",
  );
  const lastOffsets = normalizeReminderOffsets(
    offsets?.last ?? [],
    "last offsets",
  );

  const byDay = new Map<Day, ContractReminderPlanEntry>();

  for (const offsetDays of openOffsets) {
    const remindOn = addCalendarDays(opens, -offsetDays);
    const candidate: ContractReminderPlanEntry = {
      kind: "open",
      offsetDays,
      targetDay: opens,
      remindOn,
    };
    const existing = byDay.get(remindOn);
    if (!existing || candidate.offsetDays < existing.offsetDays) {
      byDay.set(remindOn, candidate);
    }
  }

  if (last !== null) {
    for (const offsetDays of lastOffsets) {
      const remindOn = addCalendarDays(last, -offsetDays);
      const candidate: ContractReminderPlanEntry = {
        kind: "last",
        offsetDays,
        targetDay: last,
        remindOn,
      };
      const existing = byDay.get(remindOn);
      if (
        !existing ||
        existing.kind !== "last" ||
        candidate.offsetDays < existing.offsetDays
      ) {
        byDay.set(remindOn, candidate);
      }
    }
  }

  return [...byDay.values()].sort((a, b) => compareTextAsc(a.remindOn, b.remindOn));
}

/**
 * Public M3v2-26 pure contract: returns sorted, deduplicated calendar reminder
 * days for a contract notice deadline given `{ open, last }` lead-day offsets.
 */
export function reminderDays(
  d: Deadline,
  offsets: { open: readonly number[]; last: readonly number[] },
): Day[] {
  return computeContractReminderPlan(d, offsets).map((entry) => entry.remindOn);
}

/**
 * Builds a deterministic, trimmed `window_key` (`1..120` chars) identifying a
 * contract's concrete notice window so renewal into a new term gets fresh alerts
 * while duplicate runs within the same window collapse to 1 alert per day.
 */
export function buildContractWindowKey(
  opens: Day,
  last: Day | null,
  endsOn: Day | null,
): string {
  const safeOpens = assertIsoDay(opens);
  const safeLast = last !== null ? assertIsoDay(last) : "none";
  const safeEnds = endsOn !== null ? assertIsoDay(endsOn) : "open";
  return `${safeOpens}|${safeLast}|${safeEnds}`;
}

// =============================================================================
// 2. Contract Payment Obligation End & Forecast Due Projection (`contractDue`)
// =============================================================================

export function computeContractPaymentEffectiveEnd(params: {
  readonly obligationEndsOn: Day | null;
  readonly paymentEndsOn: Day | null;
  readonly contractEndsOn: Day | null;
  readonly autoRenew: boolean;
  readonly noticeSentOn: Day | null;
  readonly noticeConfirmedOn: Day | null;
  readonly decision: ContractDecision;
}): Day | null {
  if (params.obligationEndsOn !== null) {
    return params.obligationEndsOn;
  }
  const contractBound =
    params.contractEndsOn !== null &&
    (!params.autoRenew ||
      params.noticeSentOn !== null ||
      params.noticeConfirmedOn !== null ||
      params.decision === "cancel")
      ? params.contractEndsOn
      : null;
  if (params.paymentEndsOn !== null && contractBound !== null) {
    return params.paymentEndsOn <= contractBound
      ? params.paymentEndsOn
      : contractBound;
  }
  return params.paymentEndsOn ?? contractBound ?? null;
}

export function projectContractPaymentDates(
  period: Period,
  input: {
    readonly cadence: ContractPaymentCadence;
    readonly nextDueOn: Day;
    readonly effectiveEndOn: Day | null;
  },
): Day[] {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }

  const nextDueOn = assertIsoDay(input.nextDueOn);
  const effectiveEndOn =
    input.effectiveEndOn !== null ? assertIsoDay(input.effectiveEndOn) : null;

  if (effectiveEndOn !== null && nextDueOn > effectiveEndOn) {
    return [];
  }
  if (nextDueOn >= to) {
    return [];
  }
  if (effectiveEndOn !== null && effectiveEndOn < from) {
    return [];
  }

  if (input.cadence === "once") {
    if (nextDueOn >= from && nextDueOn < to) {
      return [nextDueOn];
    }
    return [];
  }

  const stepMonths =
    input.cadence === "monthly"
      ? 1
      : input.cadence === "quarterly"
        ? 3
        : input.cadence === "semiannual"
          ? 6
          : 12;

  const baseYear = Number.parseInt(nextDueOn.slice(0, 4), 10);
  const baseMonth = Number.parseInt(nextDueOn.slice(5, 7), 10);
  const anchorDay = Number.parseInt(nextDueOn.slice(8, 10), 10);

  const fromYear = Number.parseInt(from.slice(0, 4), 10);
  const fromMonth = Number.parseInt(from.slice(5, 7), 10);
  const monthDelta = (fromYear - baseYear) * 12 + (fromMonth - baseMonth);
  let step = Math.max(0, Math.floor(monthDelta / stepMonths) - 1);

  const dates: Day[] = [];
  let guard = 0;
  while (true) {
    guard += 1;
    if (guard > 450) {
      throw new Error("Contract payment projection exceeded iteration safety cap");
    }
    const cur = addAnchoredMonths(
      baseYear,
      baseMonth,
      step * stepMonths,
      anchorDay,
    );
    if (cur >= to) {
      break;
    }
    if (effectiveEndOn !== null && cur > effectiveEndOn) {
      break;
    }
    if (cur >= from) {
      dates.push(cur);
    }
    step += 1;
  }

  return dates;
}

/**
 * Loads finite obligation end dates for subscriptions linked to active, verified
 * contracts (including non-auto-renewing contracts, finite payment schedules,
 * cancelled/notice-sent contracts, and contract-level `c.subscription_id` links).
 *
 * - Strictly excludes unverified OCR/AI draft contracts (`c.verified = false`).
 * - Strictly excludes `scheduled_flow`-linked and detached (`inherit_contract_subscription = false`)
 *   contract payments from inheriting `c.subscription_id`.
 * - If ANY active verified obligation linked to a subscription is unbounded (`effectiveEnd === null`),
 *   that subscription is NOT cut off; otherwise the cutoff is `MAX(effectiveEnd)`.
 */
export async function loadContractObligationEndsBySubscription(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
): Promise<Map<Id, Day>> {
  const result = new Map<Id, Day>();
  if (!(await enabled(tx, "contracts"))) {
    return result;
  }

  const res = await tx.client.query<{
    subscription_id: string;
    obligation_ends_on: string | null;
    payment_ends_on: string | null;
    contract_ends_on: string | null;
    contract_auto_renew: boolean;
    contract_notice_sent_on: string | null;
    contract_notice_confirmed_on: string | null;
    contract_decision: ContractDecision;
  }>(
    `SELECT
       COALESCE(cp.subscription_id, c.subscription_id) AS subscription_id,
       cp.obligation_ends_on::text AS obligation_ends_on,
       cp.ends_on::text AS payment_ends_on,
       c.ends_on::text AS contract_ends_on,
       c.auto_renew AS contract_auto_renew,
       c.notice_sent_on::text AS contract_notice_sent_on,
       c.notice_confirmed_on::text AS contract_notice_confirmed_on,
       c.decision AS contract_decision
     FROM public.contract_payments AS cp
     JOIN public.contracts AS c
       ON c.workspace_id = cp.workspace_id
      AND c.scope_id = cp.scope_id
      AND c.id = cp.contract_id
     WHERE cp.workspace_id = $1::uuid
       AND cp.scope_id = $2::uuid
       AND cp.active = true
       AND c.archived_at IS NULL
       AND c.verified = true
       AND (
         cp.subscription_id IS NOT NULL
         OR (
           cp.scheduled_flow_id IS NULL
           AND cp.inherit_contract_subscription = true
           AND c.subscription_id IS NOT NULL
         )
       )
     UNION ALL
     SELECT
       c.subscription_id AS subscription_id,
       NULL::text AS obligation_ends_on,
       NULL::text AS payment_ends_on,
       c.ends_on::text AS contract_ends_on,
       c.auto_renew AS contract_auto_renew,
       c.notice_sent_on::text AS contract_notice_sent_on,
       c.notice_confirmed_on::text AS contract_notice_confirmed_on,
       c.decision AS contract_decision
     FROM public.contracts AS c
     WHERE c.workspace_id = $1::uuid
       AND c.scope_id = $2::uuid
       AND c.archived_at IS NULL
       AND c.verified = true
       AND c.subscription_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM public.contract_payments AS cp
         WHERE cp.workspace_id = c.workspace_id
           AND cp.scope_id = c.scope_id
           AND cp.contract_id = c.id
           AND cp.active = true
           AND (
             cp.subscription_id = c.subscription_id
             OR (
               cp.subscription_id IS NULL
               AND cp.scheduled_flow_id IS NULL
               AND cp.inherit_contract_subscription = true
             )
           )
       )`,
    [scope.workspace_id, scope.scope_id],
  );

  const unbounded = new Set<Id>();
  for (const row of res.rows) {
    if (unbounded.has(row.subscription_id)) continue;
    const endDay = computeContractPaymentEffectiveEnd({
      obligationEndsOn: toIsoDayOrNull(row.obligation_ends_on),
      paymentEndsOn: toIsoDayOrNull(row.payment_ends_on),
      contractEndsOn: toIsoDayOrNull(row.contract_ends_on),
      autoRenew: Boolean(row.contract_auto_renew),
      noticeSentOn: toIsoDayOrNull(row.contract_notice_sent_on),
      noticeConfirmedOn: toIsoDayOrNull(row.contract_notice_confirmed_on),
      decision: row.contract_decision,
    });
    if (endDay === null) {
      unbounded.add(row.subscription_id);
      result.delete(row.subscription_id);
      continue;
    }
    const prev = result.get(row.subscription_id);
    if (!prev || endDay > prev) {
      result.set(row.subscription_id, endDay);
    }
  }

  return result;
}

/**
 * Loads finite obligation end dates for `scheduled_flows` linked to active,
 * verified contract payments. If ANY active verified obligation linked to a
 * scheduled flow is ongoing (`effectiveEnd === null`), that scheduled flow is
 * NOT cut off; otherwise the cutoff is `MAX(effectiveEnd)`.
 */
export async function loadContractObligationEndsByScheduledFlow(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
): Promise<Map<Id, Day>> {
  const result = new Map<Id, Day>();
  if (!(await enabled(tx, "contracts"))) {
    return result;
  }

  const res = await tx.client.query<{
    scheduled_flow_id: string;
    obligation_ends_on: string | null;
    payment_ends_on: string | null;
    contract_ends_on: string | null;
    contract_auto_renew: boolean;
    contract_notice_sent_on: string | null;
    contract_notice_confirmed_on: string | null;
    contract_decision: ContractDecision;
  }>(
    `SELECT
       cp.scheduled_flow_id,
       cp.obligation_ends_on::text AS obligation_ends_on,
       cp.ends_on::text AS payment_ends_on,
       c.ends_on::text AS contract_ends_on,
       c.auto_renew AS contract_auto_renew,
       c.notice_sent_on::text AS contract_notice_sent_on,
       c.notice_confirmed_on::text AS contract_notice_confirmed_on,
       c.decision AS contract_decision
     FROM public.contract_payments AS cp
     JOIN public.contracts AS c
       ON c.workspace_id = cp.workspace_id
      AND c.scope_id = cp.scope_id
      AND c.id = cp.contract_id
     WHERE cp.workspace_id = $1::uuid
       AND cp.scope_id = $2::uuid
       AND cp.active = true
       AND c.archived_at IS NULL
       AND c.verified = true
       AND cp.scheduled_flow_id IS NOT NULL`,
    [scope.workspace_id, scope.scope_id],
  );

  const unbounded = new Set<Id>();
  for (const row of res.rows) {
    if (unbounded.has(row.scheduled_flow_id)) continue;
    const endDay = computeContractPaymentEffectiveEnd({
      obligationEndsOn: toIsoDayOrNull(row.obligation_ends_on),
      paymentEndsOn: toIsoDayOrNull(row.payment_ends_on),
      contractEndsOn: toIsoDayOrNull(row.contract_ends_on),
      autoRenew: Boolean(row.contract_auto_renew),
      noticeSentOn: toIsoDayOrNull(row.contract_notice_sent_on),
      noticeConfirmedOn: toIsoDayOrNull(row.contract_notice_confirmed_on),
      decision: row.contract_decision,
    });
    if (endDay === null) {
      unbounded.add(row.scheduled_flow_id);
      result.delete(row.scheduled_flow_id);
      continue;
    }
    const prev = result.get(row.scheduled_flow_id);
    if (!prev || endDay > prev) {
      result.set(row.scheduled_flow_id, endDay);
    }
  }

  return result;
}

/**
 * Loads active contract payment due items inside `scope` and half-open `period`
 * (`[from, to)`), reusing the canonical `subscription` or `scheduled_flow`
 * occurrence key when linked so `mergeDue` collapses shared flows into a single
 * expense and respects persisted `paid`/`cancelled` `flow_occurrences`.
 */
export async function loadContractDueWithMeta(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  period: Period,
): Promise<ContractDueItem[]> {
  if (!isUuid(scope.workspace_id) || !isUuid(scope.scope_id)) {
    throw new ValidationError("Invalid scope identifiers for contractDue", {
      code: "INVALID_SCOPE",
    });
  }
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }

  if (!(await enabled(tx, "contracts"))) {
    return [];
  }

  const payRes = await tx.client.query<ContractPaymentProjectionRow>(
    `SELECT
       cp.id,
       cp.contract_id,
       cp.scheduled_flow_id,
       cp.subscription_id,
       cp.inherit_contract_subscription,
       cp.label,
       cp.amount_minor::text AS amount_minor,
       cp.currency,
       cp.cadence,
       cp.starts_on::text AS starts_on,
       cp.ends_on::text AS ends_on,
       cp.next_due_on::text AS next_due_on,
       cp.obligation_ends_on::text AS obligation_ends_on,
       c.ends_on::text AS contract_ends_on,
       c.auto_renew AS contract_auto_renew,
       c.notice_sent_on::text AS contract_notice_sent_on,
       c.notice_confirmed_on::text AS contract_notice_confirmed_on,
       c.decision AS contract_decision,
       c.subscription_id AS contract_subscription_id
     FROM public.contract_payments AS cp
     JOIN public.contracts AS c
       ON c.workspace_id = cp.workspace_id
      AND c.scope_id = cp.scope_id
      AND c.id = cp.contract_id
     WHERE cp.workspace_id = $1::uuid
       AND cp.scope_id = $2::uuid
       AND cp.active = true
       AND c.archived_at IS NULL
       AND c.verified = true
     ORDER BY cp.next_due_on ASC, cp.id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  if (payRes.rows.length === 0) {
    return [];
  }

  // Load persisted flow_occurrences in this scope & period so direct callers of
  // contractDue() observe matched ('paid') or 'cancelled' shared occurrences.
  const persistedRes = await tx.client.query<{
    occurrence_key: string;
    due_on: string;
    amount_minor: string;
    currency: string;
    state: DueState;
    contract_payment_id: string | null;
    subscription_id: string | null;
    scheduled_flow_id: string | null;
  }>(
    `SELECT
       occurrence_key,
       due_on::text AS due_on,
       amount_minor::text AS amount_minor,
       currency,
       state,
       contract_payment_id,
       subscription_id,
       scheduled_flow_id
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND due_on >= $3::date
       AND due_on < $4::date
     ORDER BY due_on ASC, occurrence_key ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, from, to],
  );

  type PersistedEntry = {
    readonly key: string;
    readonly state: DueState;
    readonly amountMinor: bigint;
    readonly currency: SupportedCurrency;
  };
  const persistedByCp = new Map<string, PersistedEntry>();
  const persistedBySub = new Map<string, PersistedEntry>();
  const persistedBySf = new Map<string, PersistedEntry>();
  const persistedByKey = new Map<string, PersistedEntry>();

  const recordPersisted = (
    map: Map<string, PersistedEntry>,
    k: string,
    entry: PersistedEntry,
  ): void => {
    const existing = map.get(k);
    if (!existing || STATE_RANK[entry.state] > STATE_RANK[existing.state]) {
      map.set(k, entry);
    }
  };

  for (const row of persistedRes.rows) {
    const due = assertIsoDay(String(row.due_on).slice(0, 10));
    const entry: PersistedEntry = {
      key: row.occurrence_key.trim(),
      state: row.state,
      amountMinor: assertPgBigInt(
        BigInt(row.amount_minor),
        "flow_occurrences.amount_minor",
      ),
      currency: normalizeCurrency(row.currency),
    };
    recordPersisted(persistedByKey, `${entry.key}\0${due}`, entry);
    if (row.contract_payment_id !== null) {
      recordPersisted(persistedByCp, `${row.contract_payment_id}\0${due}`, entry);
    }
    if (row.subscription_id !== null) {
      recordPersisted(persistedBySub, `${row.subscription_id}\0${due}`, entry);
    }
    if (row.scheduled_flow_id !== null) {
      recordPersisted(persistedBySf, `${row.scheduled_flow_id}\0${due}`, entry);
    }
  }

  const items: ContractDueItem[] = [];
  for (const row of payRes.rows) {
    const rawAmount = assertPgBigInt(
      BigInt(row.amount_minor),
      "contract_payments.amount_minor",
    );
    if (rawAmount <= 0n) continue;
    const currency = normalizeCurrency(row.currency);
    const signedMinor = assertPgBigInt(-rawAmount, "contract payment outflow");

    const effectiveEndOn = computeContractPaymentEffectiveEnd({
      obligationEndsOn: toIsoDayOrNull(row.obligation_ends_on),
      paymentEndsOn: toIsoDayOrNull(row.ends_on),
      contractEndsOn: toIsoDayOrNull(row.contract_ends_on),
      autoRenew: Boolean(row.contract_auto_renew),
      noticeSentOn: toIsoDayOrNull(row.contract_notice_sent_on),
      noticeConfirmedOn: toIsoDayOrNull(row.contract_notice_confirmed_on),
      decision: row.contract_decision,
    });
    const dates = projectContractPaymentDates(
      { from, to },
      {
        cadence: row.cadence,
        nextDueOn: assertIsoDay(String(row.next_due_on).slice(0, 10)),
        effectiveEndOn,
      },
    );

    const linkedSubscriptionId =
      row.subscription_id ??
      (row.scheduled_flow_id === null && row.inherit_contract_subscription
        ? row.contract_subscription_id
        : null);
    const linkedScheduledFlowId = row.scheduled_flow_id;

    for (const due of dates) {
      const defaultKey =
        linkedSubscriptionId !== null
          ? buildOccurrenceKey("subscription", linkedSubscriptionId, due)
          : linkedScheduledFlowId !== null
            ? buildOccurrenceKey("scheduled_flow", linkedScheduledFlowId, due)
            : buildOccurrenceKey("contract", row.id, due);

      // Pick highest STATE_RANK persisted occurrence across all matching FK/key
      // lookups (tie-broken deterministically by canonical key ASC) so a 'paid'
      // or 'cancelled' shared occurrence always beats a 'planned' sibling row.
      const candidates: PersistedEntry[] = [];
      const cpMatch = persistedByCp.get(`${row.id}\0${due}`);
      if (cpMatch) candidates.push(cpMatch);
      if (linkedSubscriptionId !== null) {
        const subMatch = persistedBySub.get(`${linkedSubscriptionId}\0${due}`);
        if (subMatch) candidates.push(subMatch);
      }
      if (linkedScheduledFlowId !== null) {
        const sfMatch = persistedBySf.get(`${linkedScheduledFlowId}\0${due}`);
        if (sfMatch) candidates.push(sfMatch);
      }
      const keyMatch = persistedByKey.get(`${defaultKey}\0${due}`);
      if (keyMatch) candidates.push(keyMatch);

      let persisted: PersistedEntry | undefined;
      for (const cand of candidates) {
        if (
          !persisted ||
          STATE_RANK[cand.state] > STATE_RANK[persisted.state] ||
          (STATE_RANK[cand.state] === STATE_RANK[persisted.state] &&
            cand.key < persisted.key)
        ) {
          persisted = cand;
        }
      }

      items.push({
        source: "contract",
        sourceId: row.id,
        key: persisted?.key ?? defaultKey,
        due,
        amount: persisted
          ? { minor: persisted.amountMinor, currency: persisted.currency }
          : { minor: signedMinor, currency },
        state: persisted?.state ?? "planned",
        label: row.label,
        contractId: row.contract_id,
        contractPaymentId: row.id,
        linkedSubscriptionId,
        linkedScheduledFlowId,
      });
    }
  }

  return items;
}

/**
 * Public M3v2-26 service contract: projects active contract payments in `scope`
 * across half-open `period` (`[from, to)`) up to each payment's effective
 * obligation end date, sharing canonical occurrence keys with linked
 * subscriptions or scheduled flows and deduplicating via `mergeDue`.
 */
export async function contractDue(
  tx: Tx,
  scope: Scope,
  period: Period,
): Promise<Due[]> {
  const items = await loadContractDueWithMeta(tx, scope, period);
  return mergeDue(
    items.map((item) => ({
      source: item.source,
      sourceId: item.sourceId,
      key: item.key,
      due: item.due,
      amount: item.amount,
      state: item.state,
    })),
  );
}

// =============================================================================
// 3. Revision-Aware Reminder Scheduling & `contracts.remind` pg-boss Worker
// =============================================================================

async function readWorkerCallerRole(tx: Tx): Promise<{
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}> {
  const res = await tx.client.query<{
    workspace_id: string | null;
    user_id: string | null;
    role: string | null;
  }>(
    `SELECT
       app_rls.ctx_workspace_id()::text AS workspace_id,
       app_rls.ctx_user_id()::text AS user_id,
       app_rls.ctx_role() AS role`,
  );
  const row = res.rows[0];
  if (
    !row?.workspace_id ||
    !row.user_id ||
    !row.role ||
    !isUuid(row.workspace_id) ||
    !isUuid(row.user_id) ||
    !isRole(row.role)
  ) {
    throw new ForbiddenError("Invalid active workspace scope context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

function resolveContractDeadlineForReminders(row: ContractForReminderRow): {
  readonly deadline: Deadline;
  readonly windowKey: string;
  readonly offsets: ReminderOffsets;
} | null {
  const startsOn = assertIsoDay(String(row.starts_on).slice(0, 10));
  const endsOn = toIsoDayOrNull(row.ends_on);
  const noticeOpens = toIsoDayOrNull(row.notice_opens);
  const noticeOverride = toIsoDayOrNull(row.notice_override);
  const noticeSentOn = toIsoDayOrNull(row.notice_sent_on);
  const noticeConfirmedOn = toIsoDayOrNull(row.notice_confirmed_on);
  const noticeCount =
    row.notice_count !== null && row.notice_count !== undefined
      ? Number(row.notice_count)
      : null;

  if (noticeOpens === null && endsOn === null && noticeOverride === null) {
    return null;
  }

  const validated = validateNoticeWindow({
    startsOn,
    endsOn,
    noticeOpens,
    noticeCount,
    noticeUnit: row.notice_unit,
    noticeOverride,
    noticeSentOn,
    noticeConfirmedOn,
  });

  // Manual contracts without an explicit noticeOpens or noticeOverride have no
  // notice window and MUST NOT spuriously schedule/fire alerts off startsOn.
  if (noticeOpens === null && validated.last === null) {
    return null;
  }

  const effectiveOpens: Day =
    noticeOpens ??
    (validated.last !== null && validated.last < startsOn
      ? validated.last
      : startsOn);

  const renewal =
    row.renewal_minor !== null && row.renewal_currency !== null
      ? {
          minor: assertPgBigInt(
            BigInt(row.renewal_minor),
            "contracts.renewal_minor",
          ),
          currency: normalizeCurrency(row.renewal_currency),
        }
      : null;

  const openOffsets = Array.isArray(row.reminder_open_offsets)
    ? row.reminder_open_offsets.map((n) => Number(n))
    : [...DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS];
  const lastOffsets = Array.isArray(row.reminder_last_offsets)
    ? row.reminder_last_offsets.map((n) => Number(n))
    : [...DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS];

  return {
    deadline: {
      id: row.id,
      opens: effectiveOpens,
      last: validated.last,
      renewal,
    },
    windowKey: buildContractWindowKey(effectiveOpens, validated.last, endsOn),
    offsets: {
      open: normalizeReminderOffsets(openOffsets, "reminder_open_offsets"),
      last: normalizeReminderOffsets(lastOffsets, "reminder_last_offsets"),
    },
  };
}

function isContractEligibleForReminders(row: ContractForReminderRow): boolean {
  if (row.archived_at !== null) return false;
  if (!row.verified) return false;
  if (row.decision === "renewed") return false;
  if (row.decision === "cancel" && row.notice_confirmed_on !== null) {
    return false;
  }
  return true;
}

/**
 * Materializes `status = 'scheduled'` rows for the contract's current revision
 * and offsets without marking any alert `'sent'` (only the `contracts.remind`
 * worker publishes `'sent'` alerts). Safely skips days that already have an
 * active (`sent`/`dismissed`/`scheduled`) alert for the same window.
 */
export async function syncScheduledRemindersForContract(
  tx: Tx,
  contractId: Id,
): Promise<number> {
  const res = await tx.client.query<ContractForReminderRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       starts_on::text AS starts_on, ends_on::text AS ends_on,
       renewal_minor::text AS renewal_minor, renewal_currency,
       notice_opens::text AS notice_opens, notice_count, notice_unit,
       notice_override::text AS notice_override,
       notice_sent_on::text AS notice_sent_on,
       notice_confirmed_on::text AS notice_confirmed_on,
       decision, verified,
       reminder_open_offsets, reminder_last_offsets,
       archived_at, revision::text AS revision
     FROM public.contracts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [contractId],
  );
  const row = res.rows[0];
  if (!row) return 0;

  // Always cancel stale-revision scheduled reminders
  await tx.client.query(
    `UPDATE public.contract_reminders
     SET status = 'cancelled',
         cancelled_at = now(),
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND contract_id = $3::uuid
       AND status = 'scheduled'
       AND contract_revision < $4::bigint`,
    [row.workspace_id, row.scope_id, row.id, row.revision],
  );

  if (!isContractEligibleForReminders(row)) {
    return 0;
  }

  const resolved = resolveContractDeadlineForReminders(row);
  if (!resolved) {
    return 0;
  }

  const plan = computeContractReminderPlan(resolved.deadline, resolved.offsets);
  let inserted = 0;
  for (const entry of plan) {
    const ins = await tx.client.query<{ id: string }>(
      `INSERT INTO public.contract_reminders (
         workspace_id, scope_id, owner_user_id, visibility,
         contract_id, contract_revision, window_key,
         kind, offset_days, target_day, remind_on, status
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::bigint, $7::text,
         $8::text, $9::integer, $10::date, $11::date, 'scheduled'
       )
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        row.workspace_id,
        row.scope_id,
        row.owner_user_id,
        row.visibility,
        row.id,
        row.revision,
        resolved.windowKey,
        entry.kind,
        entry.offsetDays,
        entry.targetDay,
        entry.remindOn,
      ],
    );
    if (ins.rows.length > 0) {
      inserted += 1;
    }
  }
  return inserted;
}

/**
 * Idempotently evaluates contract notice reminders inside an active RLS-scoped
 * transaction (`tresorium_worker` or writer role):
 * - Blocks immediately if `contracts` module is disabled or caller is `viewer`.
 * - Cancels stale-revision `scheduled` reminders (`contract_revision < c.revision`).
 * - Skips publishing if `expectedRevision` no longer matches `c.revision`.
 * - Never auto-fires reminders for unverified (`verified = false`) OCR/AI dates.
 * - Guarantees at most 1 active alert per `(contract_id, window_key, remind_on)`.
 */
export async function evaluateContractReminders(
  tx: Tx,
  options: EvaluateContractRemindersOptions,
): Promise<EvaluateContractRemindersResult> {
  const evaluatedAsOf = assertIsoDay(options.asOf);
  const caller = await readWorkerCallerRole(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError("Viewers cannot publish contract reminders", {
      code: "FORBIDDEN",
    });
  }

  const moduleEnabled = await enabled(tx, "contracts");
  if (!moduleEnabled) {
    return {
      evaluatedAsOf,
      moduleEnabled: false,
      cancelledStaleCount: 0,
      publishedCount: 0,
      scheduledCount: 0,
      staleRevisionSkipped: false,
    };
  }

  const scopeIds = options.scopeIds
    ? [...options.scopeIds]
    : await visibleScopes(tx, "all");
  if (scopeIds.length === 0) {
    return {
      evaluatedAsOf,
      moduleEnabled: true,
      cancelledStaleCount: 0,
      publishedCount: 0,
      scheduledCount: 0,
      staleRevisionSkipped: false,
    };
  }

  const contractsRes = options.contractId
    ? await tx.client.query<ContractForReminderRow>(
        `SELECT
           id, workspace_id, scope_id, owner_user_id, visibility,
           starts_on::text AS starts_on, ends_on::text AS ends_on,
           renewal_minor::text AS renewal_minor, renewal_currency,
           notice_opens::text AS notice_opens, notice_count, notice_unit,
           notice_override::text AS notice_override,
           notice_sent_on::text AS notice_sent_on,
           notice_confirmed_on::text AS notice_confirmed_on,
           decision, verified,
           reminder_open_offsets, reminder_last_offsets,
           archived_at, revision::text AS revision
         FROM public.contracts
         WHERE id = $1::uuid
           AND scope_id = ANY($2::uuid[])
         LIMIT 1
         FOR UPDATE`,
        [options.contractId, scopeIds],
      )
    : await tx.client.query<ContractForReminderRow>(
        `SELECT
           id, workspace_id, scope_id, owner_user_id, visibility,
           starts_on::text AS starts_on, ends_on::text AS ends_on,
           renewal_minor::text AS renewal_minor, renewal_currency,
           notice_opens::text AS notice_opens, notice_count, notice_unit,
           notice_override::text AS notice_override,
           notice_sent_on::text AS notice_sent_on,
           notice_confirmed_on::text AS notice_confirmed_on,
           decision, verified,
           reminder_open_offsets, reminder_last_offsets,
           archived_at, revision::text AS revision
         FROM public.contracts
         WHERE scope_id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [scopeIds],
      );

  let cancelledStaleCount = 0;
  let publishedCount = 0;
  let scheduledCount = 0;
  let staleRevisionSkipped = false;
  const scheduleFuture = options.scheduleFuture ?? true;

  for (const row of contractsRes.rows) {
    const currentRev = BigInt(row.revision);

    // 1. Always cancel stale-revision scheduled reminders
    const staleRevRes = await tx.client.query<{ id: string }>(
      `UPDATE public.contract_reminders
       SET status = 'cancelled',
           cancelled_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND contract_id = $3::uuid
         AND status = 'scheduled'
         AND contract_revision < $4::bigint
       RETURNING id`,
      [row.workspace_id, row.scope_id, row.id, row.revision],
    );
    cancelledStaleCount += staleRevRes.rows.length;

    // 2. If job targeted an older contract revision, refuse to publish stale alerts
    if (
      options.expectedRevision !== undefined &&
      currentRev !== options.expectedRevision
    ) {
      staleRevisionSkipped = true;
      continue;
    }

    // 3. Ineligible (archived, unverified OCR/AI suggestion, confirmed cancel, renewed)
    if (!isContractEligibleForReminders(row)) {
      const cancelAllRes = await tx.client.query<{ id: string }>(
        `UPDATE public.contract_reminders
         SET status = 'cancelled',
             cancelled_at = now(),
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND contract_id = $3::uuid
           AND status = 'scheduled'
         RETURNING id`,
        [row.workspace_id, row.scope_id, row.id],
      );
      cancelledStaleCount += cancelAllRes.rows.length;
      continue;
    }

    const resolved = resolveContractDeadlineForReminders(row);
    if (!resolved) {
      continue;
    }

    const plan = computeContractReminderPlan(resolved.deadline, resolved.offsets);
    const validDays = plan.map((e) => e.remindOn);

    // Cancel any scheduled reminders that no longer belong to the active window or offset plan
    const stalePlanRes = await tx.client.query<{ id: string }>(
      `UPDATE public.contract_reminders
       SET status = 'cancelled',
           cancelled_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND contract_id = $3::uuid
         AND status = 'scheduled'
         AND (
           window_key <> $4::text
           OR NOT (remind_on = ANY($5::date[]))
         )
       RETURNING id`,
      [
        row.workspace_id,
        row.scope_id,
        row.id,
        resolved.windowKey,
        validDays,
      ],
    );
    cancelledStaleCount += stalePlanRes.rows.length;

    for (const entry of plan) {
      if (entry.remindOn <= evaluatedAsOf) {
        // Check existing active (non-cancelled) row for (contract, window, day)
        const existingRes = await tx.client.query<{
          id: string;
          status: string;
          contract_revision: string;
        }>(
          `SELECT id, status, contract_revision::text AS contract_revision
           FROM public.contract_reminders
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND contract_id = $3::uuid
             AND window_key = $4::text
             AND remind_on = $5::date
             AND status <> 'cancelled'
           LIMIT 1
           FOR UPDATE`,
          [
            row.workspace_id,
            row.scope_id,
            row.id,
            resolved.windowKey,
            entry.remindOn,
          ],
        );
        const existing = existingRes.rows[0];
        if (existing) {
          if (existing.status === "scheduled") {
            const promoted = await tx.client.query<{ id: string }>(
              `UPDATE public.contract_reminders
               SET status = 'sent',
                   sent_at = now(),
                   updated_at = now(),
                   revision = revision + 1
               WHERE id = $1::uuid
                 AND status = 'scheduled'
               RETURNING id`,
              [existing.id],
            );
            if (promoted.rows.length > 0) {
              publishedCount += 1;
            }
          }
          // Already 'sent' or 'dismissed' -> idempotent no-op (strictly 1 alert!)
          continue;
        }

        const insSent = await tx.client.query<{ id: string }>(
          `INSERT INTO public.contract_reminders (
             workspace_id, scope_id, owner_user_id, visibility,
             contract_id, contract_revision, window_key,
             kind, offset_days, target_day, remind_on,
             status, sent_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::bigint, $7::text,
             $8::text, $9::integer, $10::date, $11::date,
             'sent', now()
           )
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            row.workspace_id,
            row.scope_id,
            row.owner_user_id,
            row.visibility,
            row.id,
            row.revision,
            resolved.windowKey,
            entry.kind,
            entry.offsetDays,
            entry.targetDay,
            entry.remindOn,
          ],
        );
        if (insSent.rows.length > 0) {
          publishedCount += 1;
        }
      } else if (scheduleFuture) {
        const insSched = await tx.client.query<{ id: string }>(
          `INSERT INTO public.contract_reminders (
             workspace_id, scope_id, owner_user_id, visibility,
             contract_id, contract_revision, window_key,
             kind, offset_days, target_day, remind_on, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::bigint, $7::text,
             $8::text, $9::integer, $10::date, $11::date, 'scheduled'
           )
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            row.workspace_id,
            row.scope_id,
            row.owner_user_id,
            row.visibility,
            row.id,
            row.revision,
            resolved.windowKey,
            entry.kind,
            entry.offsetDays,
            entry.targetDay,
            entry.remindOn,
          ],
        );
        if (insSched.rows.length > 0) {
          scheduledCount += 1;
        }
      }
    }
  }

  return {
    evaluatedAsOf,
    moduleEnabled: true,
    cancelledStaleCount,
    publishedCount,
    scheduledCount,
    staleRevisionSkipped,
  };
}

function parseContractRemindEffectWindow(
  effectWindow: string,
  fallbackAsOf: Day,
): {
  readonly asOf: Day;
  readonly expectedRevision?: bigint;
} {
  const trimmed = effectWindow.trim();
  const revMatch = /^rev:(\d+):day:(\d{4}-\d{2}-\d{2})(?::.+)?$/.exec(trimmed);
  if (revMatch) {
    return {
      expectedRevision: BigInt(revMatch[1]!),
      asOf: assertIsoDay(revMatch[2]!),
    };
  }
  const dayPrefixMatch = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (dayPrefixMatch) {
    return { asOf: assertIsoDay(dayPrefixMatch[1]!) };
  }
  return { asOf: fallbackAsOf };
}

/**
 * Enqueues a durable `contracts.remind` pg-boss outbox job inside an active
 * transaction `tx`, capturing the caller's live membership epoch and optional
 * `expectedRevision` fence.
 */
export async function enqueueContractReminderJob(
  tx: Tx,
  scope: Scope,
  params: EnqueueContractReminderParams,
  options: EnqueueContractReminderOptions = {},
): Promise<JobOutboxRecord> {
  if (!isUuid(params.contractId)) {
    throw new ValidationError("contractId must be a valid UUID", {
      code: "INVALID_CONTRACT_ID",
    });
  }

  let asOf = params.asOfDay ? assertIsoDay(params.asOfDay) : null;
  if (!asOf) {
    const tzRes = await tx.client.query<{ timezone: string }>(
      `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
    );
    asOf = getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");
  }

  const suffix =
    params.dedupeSuffix && params.dedupeSuffix.trim().length > 0
      ? `:${params.dedupeSuffix.trim().slice(0, 40)}`
      : "";
  const effectWindow =
    params.expectedRevision !== undefined
      ? `rev:${params.expectedRevision.toString(10)}:day:${asOf}${suffix}`
      : `${asOf}${suffix}`;

  ensureContractRemindJobHandlerRegistered();

  return enqueueJob(CONTRACT_REMIND_JOB_KIND, params.contractId, effectWindow, {
    tx,
    scope,
    moduleKey: "contracts",
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    ...(options.availableAt ? { availableAt: options.availableAt } : {}),
  });
}

/**
 * M3v2-26 durable pg-boss background job handler for `contracts.remind`.
 * Module enablement (`contracts`), live membership epoch, and writer roles
 * (`owner`/`member`) are enforced by M2-04 `runJobWithResult` BEFORE commit
 * and re-checked inside the atomic `tresorium_worker` commit transaction.
 */
export function createContractRemindJobHandler(): JobHandler<void> {
  return {
    moduleKey: "contracts",
    allowedRoles: ["owner", "member"],
    commit: async (tx, exec) => {
      const tzRes = await tx.client.query<{ timezone: string }>(
        `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
      );
      const fallbackAsOf = getTodayInTimeZone(
        tzRes.rows[0]?.timezone?.trim() || "UTC",
      );
      const parsed = parseContractRemindEffectWindow(
        exec.effectWindow,
        fallbackAsOf,
      );
      const isScopeSweep =
        exec.resourceId.toLowerCase() === exec.scope.scope_id.toLowerCase();

      await evaluateContractReminders(tx, {
        asOf: parsed.asOf,
        scopeIds: [exec.scope.scope_id],
        ...(isScopeSweep ? {} : { contractId: exec.resourceId }),
        ...(parsed.expectedRevision !== undefined
          ? { expectedRevision: parsed.expectedRevision }
          : {}),
      });
    },
  };
}

export function ensureContractRemindJobHandlerRegistered(): void {
  if (!getJobHandler(CONTRACT_REMIND_JOB_KIND)) {
    registerJobHandler(
      CONTRACT_REMIND_JOB_KIND,
      createContractRemindJobHandler(),
    );
  }
}
