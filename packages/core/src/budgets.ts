import {
  assertView,
  type Report,
  report,
} from "./analytics.js";
import type { CategoryKind, LedgerTx } from "./ledger.js";
import type { SqlQueryClient } from "./modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  normalizeCurrency,
  roundRatio,
  type SupportedCurrency,
} from "./money.js";
import {
  applyPersonalLoanAdjustmentsToLines,
  applyPersonalSettlementAdjustmentsToLines,
  type PersonalLoanKind,
  type PersonalLoanLineAdjustmentInput,
  type PersonalSettlementLineAdjustmentInput,
} from "./personalLoans.js";
import {
  ConflictError,
  type Day,
  ForbiddenError,
  type Id,
  type Instant,
  isUuid,
  NotFoundError,
  type Scope,
  ValidationError,
  type View,
  type Visibility,
} from "./types.js";

export const BUDGET_PERIOD_KINDS = [
  "monthly",
  "quarterly",
  "yearly",
  "custom",
] as const;

export type BudgetPeriodKind = (typeof BUDGET_PERIOD_KINDS)[number];

export const BUDGET_THRESHOLDS = [80, 100] as const;

export type BudgetThreshold = (typeof BUDGET_THRESHOLDS)[number];

export const MAX_BUDGET_CATEGORIES = 50;
/** Extreme safety ceiling (1,000 years of monthly periods) without truncating real histories. */
const MAX_ROLLOVER_SAFETY_PERIODS = 12_000;

const PERIOD_KIND_SET: ReadonlySet<string> = new Set(BUDGET_PERIOD_KINDS);
const THRESHOLD_SET: ReadonlySet<number> = new Set(BUDGET_THRESHOLDS);

export interface BudgetMathResult {
  readonly left: bigint;
  readonly thresholds: number[];
}

export interface ResolvedBudgetPeriod {
  readonly periodKind: BudgetPeriodKind;
  readonly periodKey: string;
  readonly from: Day;
  readonly to: Day;
  readonly activeInPeriod: boolean;
}

export interface BudgetCategorySummary {
  readonly id: Id;
  readonly name: string;
  readonly parentCategoryId: Id | null;
}

export interface BudgetRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly periodKind: BudgetPeriodKind;
  readonly limitMinor: bigint;
  readonly rollover: boolean;
  readonly startsOn: Day;
  readonly endsOn: Day | null;
  readonly thresholds: readonly BudgetThreshold[];
  readonly categoryIds: readonly Id[];
  readonly categories: readonly BudgetCategorySummary[];
  readonly archivedAt: Instant | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface BudgetAlertRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly budgetId: Id;
  readonly budgetName: string;
  readonly periodKey: string;
  readonly threshold: BudgetThreshold;
  readonly spentMinor: bigint;
  readonly effectiveLimitMinor: bigint;
  readonly triggeredAt: Instant;
  readonly acknowledgedAt: Instant | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface EvaluatedBudget extends BudgetRecord {
  readonly periodKey: string;
  readonly periodFrom: Day;
  readonly periodTo: Day;
  readonly activeInPeriod: boolean;
  readonly carryMinor: bigint;
  readonly effectiveLimitMinor: bigint;
  readonly spentMinor: bigint;
  readonly leftMinor: bigint;
  readonly usedPercentBps: number;
  readonly crossedThresholds: readonly BudgetThreshold[];
  readonly alerts: readonly BudgetAlertRecord[];
}

export interface EvaluateBudgetsOptions {
  readonly includeArchived?: boolean;
  /** Only callers with write roles (`owner`/`member`) should persist new alerts. */
  readonly persistAlerts?: boolean;
  /** Optional pre-resolved visible scope IDs strictly narrowing RLS for `view`. */
  readonly scopeIds?: readonly Id[];
  /** Cautious personal-expense perspective (§12.2): keeps unrepaid shared expenses in spent. */
  readonly cautious?: boolean;
  /**
   * Optional transaction IDs to exclude from budget actuals & rollover history
   * (used strictly by read-only AI/MCP views to isolate guardian-only child
   * allowance transactions without altering normal ledger accounting).
   */
  readonly excludeTransactionIds?: readonly Id[];
}

export interface EvaluateBudgetsResult {
  readonly view: View;
  readonly date: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly budgets: readonly EvaluatedBudget[];
  readonly alerts: readonly BudgetAlertRecord[];
  readonly newAlerts: readonly BudgetAlertRecord[];
}

export interface CreateBudgetCoreInput {
  readonly name: string;
  readonly periodKind: BudgetPeriodKind;
  readonly limitMinor: bigint;
  readonly rollover?: boolean;
  readonly startsOn: Day;
  readonly endsOn?: Day | null;
  readonly thresholds?: readonly number[];
  readonly categoryIds: readonly Id[];
}

export interface UpdateBudgetCoreInput {
  readonly expectedRevision: bigint;
  readonly name?: string;
  readonly periodKind?: BudgetPeriodKind;
  readonly limitMinor?: bigint;
  readonly rollover?: boolean;
  readonly startsOn?: Day;
  readonly endsOn?: Day | null;
  readonly thresholds?: readonly number[];
  readonly categoryIds?: readonly Id[];
  readonly archived?: boolean;
}

export interface ListBudgetAlertsOptions {
  readonly view?: View;
  readonly budgetId?: Id;
  readonly periodKey?: string;
  readonly unacknowledgedOnly?: boolean;
  readonly scopeIds?: readonly Id[];
}

interface NativePlainDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  add(duration: {
    readonly months?: number;
    readonly years?: number;
  }): NativePlainDate;
  subtract(duration: {
    readonly months?: number;
    readonly years?: number;
  }): NativePlainDate;
  toString(): string;
}

interface NativeTemporalNamespace {
  readonly PlainDate: {
    from(isoDay: string): NativePlainDate;
    compare(a: NativePlainDate, b: NativePlainDate): number;
  };
}

function getOptionalTemporalPlainDate():
  | NativeTemporalNamespace["PlainDate"]
  | null {
  const temporal = (
    globalThis as unknown as { readonly Temporal?: NativeTemporalNamespace }
  ).Temporal;
  return temporal?.PlainDate ?? null;
}

function compareIsoDays(a: Day, b: Day): number {
  const PlainDate = getOptionalTemporalPlainDate();
  if (PlainDate) {
    return PlainDate.compare(PlainDate.from(a), PlainDate.from(b));
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseYearMonthDay(day: Day): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  const normalized = assertIsoDay(day);
  const PlainDate = getOptionalTemporalPlainDate();
  if (PlainDate) {
    const pd = PlainDate.from(normalized);
    return { year: pd.year, month: pd.month, day: pd.day };
  }
  return {
    year: Number.parseInt(normalized.slice(0, 4), 10),
    month: Number.parseInt(normalized.slice(5, 7), 10),
    day: Number.parseInt(normalized.slice(8, 10), 10),
  };
}

function formatYearMonth(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

function firstDayOfMonth(year: number, month: number): Day {
  return `${formatYearMonth(year, month)}-01`;
}

function shiftYearMonth(
  year: number,
  month: number,
  deltaMonths: number,
): { readonly year: number; readonly month: number } {
  const PlainDate = getOptionalTemporalPlainDate();
  if (PlainDate) {
    const base = PlainDate.from(firstDayOfMonth(year, month));
    const shifted =
      deltaMonths >= 0
        ? base.add({ months: deltaMonths })
        : base.subtract({ months: -deltaMonths });
    return { year: shifted.year, month: shifted.month };
  }
  const zeroBased = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(zeroBased / 12);
  const nextMonth = ((zeroBased % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

export function isBudgetPeriodKind(value: unknown): value is BudgetPeriodKind {
  return typeof value === "string" && PERIOD_KIND_SET.has(value);
}

export function assertBudgetPeriodKind(value: unknown): BudgetPeriodKind {
  if (!isBudgetPeriodKind(value)) {
    throw new ValidationError(
      `Invalid budget period kind "${String(value)}": expected monthly, quarterly, yearly, or custom`,
      { code: "INVALID_BUDGET_PERIOD" },
    );
  }
  return value;
}

export function normalizeBudgetThresholds(
  input?: readonly number[],
): BudgetThreshold[] {
  if (input === undefined) {
    return [...BUDGET_THRESHOLDS];
  }
  if (!Array.isArray(input) || input.length === 0) {
    throw new ValidationError(
      "Budget thresholds must include at least one threshold (80 or 100)",
      { code: "INVALID_BUDGET_THRESHOLDS" },
    );
  }
  const unique = new Set<BudgetThreshold>();
  for (const raw of input) {
    if (typeof raw !== "number" || !Number.isInteger(raw) || !THRESHOLD_SET.has(raw)) {
      throw new ValidationError(
        `Unsupported budget alert threshold "${String(raw)}": expected 80 or 100`,
        { code: "INVALID_BUDGET_THRESHOLDS" },
      );
    }
    unique.add(raw as BudgetThreshold);
  }
  return [...unique].sort((a, b) => a - b);
}

/**
 * Pure exact-bigint budget evaluator.
 *
 * - Validates `limit > 0n`
 * - Carries forward ONLY strictly positive `carry` (`carry > 0n ? carry : 0n`)
 * - Computes `effectiveLimit = limit + positiveCarry` and `left = effectiveLimit - spent`
 * - Evaluates `[80, 100]` thresholds using exact `bigint` cross-multiplication (zero floats)
 */
export function budget(
  limit: bigint,
  spent: bigint,
  carry: bigint,
): BudgetMathResult {
  const validLimit = assertPgBigInt(limit, "budget limit");
  const validSpent = assertPgBigInt(spent, "budget spent");
  const validCarry = assertPgBigInt(carry, "budget carry");

  if (validLimit <= 0n) {
    throw new ValidationError("Budget limit must be strictly positive", {
      code: "INVALID_BUDGET_LIMIT",
    });
  }

  const positiveCarry = validCarry > 0n ? validCarry : 0n;
  const effectiveLimit = assertPgBigInt(
    validLimit + positiveCarry,
    "budget effectiveLimit",
  );
  const left = assertPgBigInt(effectiveLimit - validSpent, "budget left");

  const thresholds: number[] = [];
  if (validSpent >= 0n) {
    for (const threshold of BUDGET_THRESHOLDS) {
      if (validSpent * 100n >= effectiveLimit * BigInt(threshold)) {
        thresholds.push(threshold);
      }
    }
  }

  return { left, thresholds };
}

/**
 * Pure positive-only rollover accumulator across chronologically ordered prior periods.
 * Any overspent period resets carry to `0n` so deficit never rolls over into future periods.
 */
export function computeRolloverCarry(
  limit: bigint,
  priorPeriodSpents: readonly bigint[],
): bigint {
  const validLimit = assertPgBigInt(limit, "rollover limit");
  if (validLimit <= 0n) {
    throw new ValidationError("Budget limit must be strictly positive", {
      code: "INVALID_BUDGET_LIMIT",
    });
  }

  let carry = 0n;
  for (const rawSpent of priorPeriodSpents) {
    const validSpent = assertPgBigInt(rawSpent, "rollover prior spent");
    const effectiveLimit = assertPgBigInt(
      validLimit + carry,
      "rollover effectiveLimit",
    );
    const effectiveSpent = validSpent > 0n ? validSpent : 0n;
    const unused = assertPgBigInt(
      effectiveLimit - effectiveSpent,
      "rollover unused",
    );
    carry = unused > 0n ? unused : 0n;
  }
  return carry;
}

/**
 * Resolves the canonical half-open `[from, to)` period window and stable
 * `periodKey` for a budget on `targetDate`.
 */
export function resolveBudgetPeriod(
  periodKind: BudgetPeriodKind,
  startsOn: Day,
  endsOn: Day | null,
  targetDate: Day,
): ResolvedBudgetPeriod {
  const validKind = assertBudgetPeriodKind(periodKind);
  const validStart = assertIsoDay(startsOn);
  const validEnd = endsOn !== null ? assertIsoDay(endsOn) : null;
  const validTarget = assertIsoDay(targetDate);

  if (validKind === "custom") {
    if (validEnd === null || compareIsoDays(validEnd, validStart) <= 0) {
      throw new ValidationError(
        "Custom budget requires endsOn strictly after startsOn",
        { code: "INVALID_BUDGET_DATES" },
      );
    }
    const activeInPeriod =
      compareIsoDays(validTarget, validStart) >= 0 &&
      compareIsoDays(validTarget, validEnd) < 0;
    return {
      periodKind: "custom",
      periodKey: `${validStart}..${validEnd}`,
      from: validStart,
      to: validEnd,
      activeInPeriod,
    };
  }

  if (validEnd !== null && compareIsoDays(validEnd, validStart) <= 0) {
    throw new ValidationError("Budget endsOn must be strictly after startsOn", {
      code: "INVALID_BUDGET_DATES",
    });
  }

  const targetParts = parseYearMonthDay(validTarget);

  let calFrom: Day;
  let calTo: Day;
  let periodKey: string;

  if (validKind === "monthly") {
    calFrom = firstDayOfMonth(targetParts.year, targetParts.month);
    const next = shiftYearMonth(targetParts.year, targetParts.month, 1);
    calTo = firstDayOfMonth(next.year, next.month);
    periodKey = formatYearMonth(targetParts.year, targetParts.month);
  } else if (validKind === "quarterly") {
    const targetQ = Math.floor((targetParts.month - 1) / 3); // 0..3
    const qStartMonth = targetQ * 3 + 1;
    calFrom = firstDayOfMonth(targetParts.year, qStartMonth);
    const next = shiftYearMonth(targetParts.year, qStartMonth, 3);
    calTo = firstDayOfMonth(next.year, next.month);
    periodKey = `${String(targetParts.year).padStart(4, "0")}-Q${targetQ + 1}`;
  } else {
    // yearly
    calFrom = `${String(targetParts.year).padStart(4, "0")}-01-01`;
    calTo = `${String(targetParts.year + 1).padStart(4, "0")}-01-01`;
    periodKey = String(targetParts.year).padStart(4, "0");
  }

  const activeInPeriod =
    compareIsoDays(validTarget, validStart) >= 0 &&
    (validEnd === null || compareIsoDays(validTarget, validEnd) < 0);

  if (!activeInPeriod) {
    return {
      periodKind: validKind,
      periodKey,
      from: calFrom,
      to: calTo,
      activeInPeriod: false,
    };
  }

  // Clip effective evaluation window to [max(calFrom, startsOn), min(calTo, endsOn))
  const effectiveFrom =
    compareIsoDays(validStart, calFrom) > 0 ? validStart : calFrom;
  const effectiveTo =
    validEnd !== null && compareIsoDays(validEnd, calTo) < 0 ? validEnd : calTo;

  return {
    periodKind: validKind,
    periodKey,
    from: effectiveFrom,
    to: effectiveTo,
    activeInPeriod: true,
  };
}

function calendarPeriodBoundsForDay(
  periodKind: Exclude<BudgetPeriodKind, "custom">,
  day: Day,
): { readonly periodKey: string; readonly from: Day; readonly to: Day } {
  const parts = parseYearMonthDay(day);
  if (periodKind === "monthly") {
    const from = firstDayOfMonth(parts.year, parts.month);
    const next = shiftYearMonth(parts.year, parts.month, 1);
    return {
      periodKey: formatYearMonth(parts.year, parts.month),
      from,
      to: firstDayOfMonth(next.year, next.month),
    };
  }
  if (periodKind === "quarterly") {
    const q = Math.floor((parts.month - 1) / 3);
    const qStartMonth = q * 3 + 1;
    const from = firstDayOfMonth(parts.year, qStartMonth);
    const next = shiftYearMonth(parts.year, qStartMonth, 3);
    return {
      periodKey: `${String(parts.year).padStart(4, "0")}-Q${q + 1}`,
      from,
      to: firstDayOfMonth(next.year, next.month),
    };
  }
  return {
    periodKey: String(parts.year).padStart(4, "0"),
    from: `${String(parts.year).padStart(4, "0")}-01-01`,
    to: `${String(parts.year + 1).padStart(4, "0")}-01-01`,
  };
}

function stepPriorCalendarPeriod(
  periodKind: Exclude<BudgetPeriodKind, "custom">,
  calFrom: Day,
): { readonly periodKey: string; readonly from: Day; readonly to: Day } {
  const parts = parseYearMonthDay(calFrom);
  if (periodKind === "monthly") {
    const prev = shiftYearMonth(parts.year, parts.month, -1);
    const from = firstDayOfMonth(prev.year, prev.month);
    return {
      periodKey: formatYearMonth(prev.year, prev.month),
      from,
      to: calFrom,
    };
  }
  if (periodKind === "quarterly") {
    const prev = shiftYearMonth(parts.year, parts.month, -3);
    const qIndex = Math.floor((prev.month - 1) / 3);
    const from = firstDayOfMonth(prev.year, qIndex * 3 + 1);
    return {
      periodKey: `${String(prev.year).padStart(4, "0")}-Q${qIndex + 1}`,
      from,
      to: calFrom,
    };
  }
  const prevYear = parts.year - 1;
  return {
    periodKey: String(prevYear).padStart(4, "0"),
    from: `${String(prevYear).padStart(4, "0")}-01-01`,
    to: calFrom,
  };
}

/**
 * Lists all chronologically ordered prior recurring periods between the budget's
 * `startsOn` anchor period and `targetPeriod` (exclusive), clipping the earliest
 * period's `from` to mid-period `startsOn` when applicable.
 */
export function listPriorBudgetPeriods(
  periodKind: BudgetPeriodKind,
  startsOn: Day,
  targetPeriod: ResolvedBudgetPeriod,
  maxLookback = MAX_ROLLOVER_SAFETY_PERIODS,
): ResolvedBudgetPeriod[] {
  if (periodKind === "custom" || !targetPeriod.activeInPeriod) {
    return [];
  }
  const validStart = assertIsoDay(startsOn);
  const anchorCal = calendarPeriodBoundsForDay(periodKind, validStart);
  const targetCal = calendarPeriodBoundsForDay(periodKind, targetPeriod.from);

  if (compareIsoDays(targetCal.from, anchorCal.from) <= 0) {
    return [];
  }

  const reversed: ResolvedBudgetPeriod[] = [];
  let cursorFrom = targetCal.from;
  for (let i = 0; i < maxLookback; i++) {
    const prev = stepPriorCalendarPeriod(periodKind, cursorFrom);
    if (compareIsoDays(prev.from, anchorCal.from) < 0) {
      break;
    }
    const clippedFrom =
      compareIsoDays(validStart, prev.from) > 0 ? validStart : prev.from;
    reversed.push({
      periodKind,
      periodKey: prev.periodKey,
      from: clippedFrom,
      to: prev.to,
      activeInPeriod: true,
    });
    if (compareIsoDays(prev.from, anchorCal.from) === 0) {
      break;
    }
    cursorFrom = prev.from;
  }

  return reversed.reverse();
}

/**
 * Enforces that no selected category in a budget is an ancestor or descendant
 * of another selected category, preventing double-counting between parent and child.
 */
export function assertNoCategoryOverlap(
  categoryIds: readonly Id[],
  categoriesById: ReadonlyMap<
    Id,
    { readonly id: Id; readonly parentCategoryId: Id | null }
  >,
): void {
  const selected = new Set<Id>(categoryIds);
  for (const catId of selected) {
    const start = categoriesById.get(catId);
    let ancestorId = start?.parentCategoryId ?? null;
    const visited = new Set<Id>([catId]);
    while (ancestorId !== null) {
      if (selected.has(ancestorId)) {
        throw new ValidationError(
          "Budget cannot include both a parent category and its subcategory",
          {
            code: "BUDGET_CATEGORY_OVERLAP",
            details: {
              parentCategoryId: ancestorId,
              childCategoryId: catId,
            },
          },
        );
      }
      if (visited.has(ancestorId)) {
        break;
      }
      visited.add(ancestorId);
      ancestorId = categoriesById.get(ancestorId)?.parentCategoryId ?? null;
    }
  }
}

/**
 * Extracts exact minor-unit net spending for a budget's non-overlapping
 * category set from a Task 17 `Report` (`report(tx, view, from, to)`).
 *
 * - Root category covers direct spending plus all of its subcategories.
 * - Subcategory covers strictly that subcategory's spending.
 * - Refund surpluses in a covered category offset spending within the group;
 *   final budget spent is floored at `0n`.
 */
export function extractBudgetSpentFromReport(
  rep: Report,
  categoryIds: readonly Id[],
  childrenByParentId: ReadonlyMap<Id, readonly Id[]>,
): bigint {
  const directNetExpense = new Map<Id, bigint>();

  for (const group of rep.groups) {
    if (
      group.kind === "expense" &&
      !group.isUncategorized &&
      !group.isTransferFees &&
      group.categoryId !== null
    ) {
      directNetExpense.set(
        group.categoryId,
        assertPgBigInt(
          (directNetExpense.get(group.categoryId) ?? 0n) +
            group.directAmountMinor,
          "budget direct expense",
        ),
      );
      for (const child of group.children) {
        if (child.categoryId !== null) {
          directNetExpense.set(
            child.categoryId,
            assertPgBigInt(
              (directNetExpense.get(child.categoryId) ?? 0n) + child.amountMinor,
              "budget child expense",
            ),
          );
        }
      }
    } else if (
      group.kind === "income" &&
      group.isRefundSurplus &&
      group.categoryId !== null
    ) {
      directNetExpense.set(
        group.categoryId,
        assertPgBigInt(
          (directNetExpense.get(group.categoryId) ?? 0n) - group.amountMinor,
          "budget refund offset",
        ),
      );
    }
  }

  // Deduplicated covered category set (defense-in-depth against double counting)
  const covered = new Set<Id>();
  const stack: Id[] = [...categoryIds];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (covered.has(id)) continue;
    covered.add(id);
    const children = childrenByParentId.get(id);
    if (children) {
      for (const childId of children) {
        if (!covered.has(childId)) {
          stack.push(childId);
        }
      }
    }
  }

  let total = 0n;
  for (const id of covered) {
    total = assertPgBigInt(
      total + (directNetExpense.get(id) ?? 0n),
      "budget spent sum",
    );
  }

  return total > 0n ? total : 0n;
}

function getQueryClient(tx: LedgerTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError(
    "Invalid transaction handle: expected a SQL query client",
  );
}

function toIsoInstant(value: Date | string): Instant {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function getTodayInTimeZone(timeZone: string, now = new Date()): Day {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  if (!year || !month || !day) {
    throw new Error(`Unable to format date in timezone: ${timeZone}`);
  }
  return assertIsoDay(`${year}-${month}-${day}`);
}

async function resolveEffectiveScopeIds(
  client: SqlQueryClient,
  view: View,
  explicitScopeIds?: readonly Id[],
): Promise<Id[]> {
  let sql: string;
  if (view === "mine") {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'private'
             AND owner_user_id = app_rls.ctx_user_id()
           ORDER BY visibility ASC, id ASC`;
  } else if (view === "ours") {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           ORDER BY visibility ASC, id ASC`;
  } else {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND (
               visibility = 'shared'
               OR (visibility = 'private' AND owner_user_id = app_rls.ctx_user_id())
             )
           ORDER BY visibility ASC, id ASC`;
  }

  const res = await client.query(sql);
  const allowed = (res.rows as ReadonlyArray<{ readonly id: string }>).map(
    (row) => row.id,
  );

  if (explicitScopeIds === undefined) {
    return allowed;
  }

  const allowedByLower = new Map<string, Id>(
    allowed.map((id) => [id.toLowerCase(), id]),
  );
  const narrowed: Id[] = [];
  const seen = new Set<string>();
  for (const rawId of explicitScopeIds) {
    if (!isUuid(rawId)) {
      throw new ValidationError("Invalid scopeId: expected UUID", {
        code: "INVALID_SCOPE",
      });
    }
    const lower = rawId.toLowerCase();
    const canonical = allowedByLower.get(lower);
    if (!canonical) {
      throw new ForbiddenError(
        "Requested scope is outside caller's visible scopes for the active view",
        { code: "FORBIDDEN_SCOPE" },
      );
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      narrowed.push(canonical);
    }
  }
  return narrowed;
}

function parsePgThresholds(raw: unknown): BudgetThreshold[] {
  if (Array.isArray(raw)) {
    return normalizeBudgetThresholds(raw.map((v) => Number(v)));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [...BUDGET_THRESHOLDS];
      return normalizeBudgetThresholds(
        inner.split(",").map((part) => Number.parseInt(part.trim(), 10)),
      );
    }
  }
  return [...BUDGET_THRESHOLDS];
}

function computeUsedPercentBps(spent: bigint, effectiveLimit: bigint): number {
  if (spent <= 0n || effectiveLimit <= 0n) {
    return 0;
  }
  const bps = roundRatio(spent * 10000n, effectiveLimit);
  if (bps > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(bps);
}

async function acquireScopeDomainLock(
  client: SqlQueryClient,
  domain: "categories" | "budgets",
  workspaceId: Id,
  scopeId: Id,
): Promise<void> {
  await client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:' || $1::text || ':' || $2::text || ':' || $3::text, 0)
     )`,
    [domain, workspaceId.toLowerCase(), scopeId.toLowerCase()],
  );
}

interface BudgetDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly period_kind: BudgetPeriodKind;
  readonly limit_minor: string;
  readonly rollover: boolean;
  readonly starts_on: string;
  readonly ends_on: string | null;
  readonly thresholds: unknown;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface BudgetCategoryJoinRow {
  readonly budget_id: string;
  readonly category_id: string;
  readonly category_name: string;
  readonly parent_category_id: string | null;
}

interface BudgetAlertDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly budget_id: string;
  readonly budget_name: string;
  readonly period_key: string;
  readonly threshold: number | string;
  readonly spent_minor: string;
  readonly effective_limit_minor: string;
  readonly triggered_at: Date | string;
  readonly acknowledged_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface CategoryValidationRow {
  readonly id: string;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parent_category_id: string | null;
  readonly archived_at: Date | string | null;
}

function mapBudgetAlertRow(row: BudgetAlertDbRow): BudgetAlertRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    budgetId: row.budget_id,
    budgetName: row.budget_name,
    periodKey: row.period_key,
    threshold: Number(row.threshold) as BudgetThreshold,
    spentMinor: assertPgBigInt(BigInt(row.spent_minor), "alert spent_minor"),
    effectiveLimitMinor: assertPgBigInt(
      BigInt(row.effective_limit_minor),
      "alert effective_limit_minor",
    ),
    triggeredAt: toIsoInstant(row.triggered_at),
    acknowledgedAt: row.acknowledged_at
      ? toIsoInstant(row.acknowledged_at)
      : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

function mapBudgetRow(
  row: BudgetDbRow,
  categories: readonly BudgetCategorySummary[],
): BudgetRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    periodKind: row.period_kind,
    limitMinor: assertPgBigInt(BigInt(row.limit_minor), "budget limit_minor"),
    rollover: Boolean(row.rollover),
    startsOn: assertIsoDay(row.starts_on),
    endsOn: row.ends_on !== null ? assertIsoDay(row.ends_on) : null,
    thresholds: parsePgThresholds(row.thresholds),
    categoryIds: categories.map((c) => c.id),
    categories,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

function normalizeBudgetName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 120) {
    throw new ValidationError(
      "Budget name must be between 1 and 120 characters",
      { code: "INVALID_BUDGET_NAME" },
    );
  }
  return trimmed;
}

function normalizeCategoryIdList(rawIds: readonly Id[]): Id[] {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new ValidationError(
      "Budget must target at least one expense category",
      { code: "BUDGET_CATEGORIES_REQUIRED" },
    );
  }
  if (rawIds.length > MAX_BUDGET_CATEGORIES) {
    throw new ValidationError(
      `Budget cannot target more than ${MAX_BUDGET_CATEGORIES} categories`,
      { code: "TOO_MANY_BUDGET_CATEGORIES" },
    );
  }
  const unique: Id[] = [];
  const seen = new Set<Id>();
  for (const id of rawIds) {
    if (!isUuid(id)) {
      throw new ValidationError("Invalid categoryId: expected UUID", {
        code: "INVALID_CATEGORY",
      });
    }
    const lower = id.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(lower);
    }
  }
  return unique;
}

function validateBudgetPeriodDates(
  periodKind: BudgetPeriodKind,
  startsOn: Day,
  endsOn: Day | null,
): { readonly startsOn: Day; readonly endsOn: Day | null } {
  const validStart = assertIsoDay(startsOn);
  const validEnd = endsOn !== null ? assertIsoDay(endsOn) : null;

  if (periodKind === "custom") {
    if (validEnd === null || compareIsoDays(validEnd, validStart) <= 0) {
      throw new ValidationError(
        "Custom budget requires endsOn strictly after startsOn",
        { code: "INVALID_BUDGET_DATES" },
      );
    }
  } else if (validEnd !== null && compareIsoDays(validEnd, validStart) <= 0) {
    throw new ValidationError("Budget endsOn must be strictly after startsOn", {
      code: "INVALID_BUDGET_DATES",
    });
  }

  return { startsOn: validStart, endsOn: validEnd };
}

async function validateScopeBudgetCategories(
  client: SqlQueryClient,
  workspaceId: Id,
  scopeId: Id,
  categoryIds: readonly Id[],
): Promise<BudgetCategorySummary[]> {
  const normalizedIds = normalizeCategoryIdList(categoryIds);

  // Load all categories in the target scope so ancestor chains are checked completely
  const scopeCatsRes = await client.query(
    `SELECT id, name, kind, parent_category_id, archived_at
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     FOR SHARE`,
    [workspaceId, scopeId],
  );

  const byId = new Map<Id, CategoryValidationRow>();
  for (const row of scopeCatsRes.rows as unknown as CategoryValidationRow[]) {
    byId.set(row.id.toLowerCase(), row);
  }

  const summaries: BudgetCategorySummary[] = [];
  const overlapMap = new Map<
    Id,
    { readonly id: Id; readonly parentCategoryId: Id | null }
  >();
  for (const [key, row] of byId.entries()) {
    overlapMap.set(key, {
      id: key,
      parentCategoryId: row.parent_category_id
        ? row.parent_category_id.toLowerCase()
        : null,
    });
  }

  for (const catId of normalizedIds) {
    const cat = byId.get(catId);
    if (!cat) {
      throw new NotFoundError("Category not found in target scope", {
        code: "NOT_FOUND",
      });
    }
    if (cat.archived_at !== null) {
      throw new ValidationError(
        "Archived categories cannot be assigned to a budget",
        { code: "CATEGORY_ARCHIVED", details: { categoryId: cat.id } },
      );
    }
    if (cat.kind !== "expense") {
      throw new ValidationError(
        "Budgets can only target expense categories",
        {
          code: "INVALID_BUDGET_CATEGORY_KIND",
          details: { categoryId: cat.id, kind: cat.kind },
        },
      );
    }
    summaries.push({
      id: cat.id,
      name: cat.name,
      parentCategoryId: cat.parent_category_id,
    });
  }

  assertNoCategoryOverlap(normalizedIds, overlapMap);

  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

async function loadBudgetCategoriesMap(
  client: SqlQueryClient,
  budgetIds: readonly Id[],
): Promise<Map<Id, BudgetCategorySummary[]>> {
  const map = new Map<Id, BudgetCategorySummary[]>();
  if (budgetIds.length === 0) return map;

  const res = await client.query(
    `SELECT
       bc.budget_id,
       bc.category_id,
       c.name AS category_name,
       c.parent_category_id
     FROM public.budget_categories AS bc
     JOIN public.categories AS c
       ON c.workspace_id = bc.workspace_id
      AND c.scope_id = bc.scope_id
      AND c.id = bc.category_id
     WHERE bc.budget_id = ANY($1::uuid[])
     ORDER BY c.name ASC, bc.category_id ASC`,
    [budgetIds],
  );

  for (const row of res.rows as unknown as BudgetCategoryJoinRow[]) {
    const arr = map.get(row.budget_id) ?? [];
    arr.push({
      id: row.category_id,
      name: row.category_name,
      parentCategoryId: row.parent_category_id,
    });
    map.set(row.budget_id, arr);
  }
  return map;
}

export async function createBudgetCore(
  tx: LedgerTx,
  scope: Scope,
  input: CreateBudgetCoreInput,
): Promise<BudgetRecord> {
  const name = normalizeBudgetName(input.name);
  const periodKind = assertBudgetPeriodKind(input.periodKind);
  const limitMinor = assertPgBigInt(input.limitMinor, "budget limitMinor");
  if (limitMinor <= 0n) {
    throw new ValidationError("Budget limit must be strictly positive", {
      code: "INVALID_BUDGET_LIMIT",
    });
  }
  const dates = validateBudgetPeriodDates(
    periodKind,
    input.startsOn,
    input.endsOn ?? null,
  );
  const thresholds = normalizeBudgetThresholds(input.thresholds);
  const rollover = Boolean(input.rollover ?? false);

  const client = getQueryClient(tx);
  // Canonical acyclic lock order: "categories" -> "budgets" -> row locks
  await acquireScopeDomainLock(
    client,
    "categories",
    scope.workspace_id,
    scope.scope_id,
  );
  await acquireScopeDomainLock(
    client,
    "budgets",
    scope.workspace_id,
    scope.scope_id,
  );

  const categories = await validateScopeBudgetCategories(
    client,
    scope.workspace_id,
    scope.scope_id,
    input.categoryIds,
  );

  const insertRes = await client.query(
    `INSERT INTO public.budgets (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       period_kind,
       limit_minor,
       rollover,
       starts_on,
       ends_on,
       thresholds
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::text,
       $6::text,
       $7::bigint,
       $8::boolean,
       $9::date,
       $10::date,
       $11::smallint[]
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       period_kind,
       limit_minor::text AS limit_minor,
       rollover,
       to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
       to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
       thresholds,
       archived_at,
       created_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      name,
      periodKind,
      limitMinor.toString(10),
      rollover,
      dates.startsOn,
      dates.endsOn,
      thresholds,
    ],
  );
  const row = insertRes.rows[0] as unknown as BudgetDbRow;

  for (const cat of categories) {
    await client.query(
      `INSERT INTO public.budget_categories (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         budget_id,
         category_id
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid)`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        row.id,
        cat.id,
      ],
    );
  }

  return mapBudgetRow(row, categories);
}

export async function updateBudgetCore(
  tx: LedgerTx,
  id: Id,
  input: UpdateBudgetCoreInput,
): Promise<BudgetRecord> {
  if (!isUuid(id)) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }
  const expectedRevision = assertPgBigInt(
    input.expectedRevision,
    "expectedRevision",
  );
  if (expectedRevision < 1n) {
    throw new ValidationError("Revision must be a positive integer", {
      code: "INVALID_REVISION",
    });
  }

  const client = getQueryClient(tx);

  // Pre-read scope coordinates without row locks so advisory locks are acquired first (acyclic order)
  const coordsRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.budgets
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = coordsRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }

  // Canonical acyclic lock order: "categories" -> "budgets" -> row locks
  if (input.categoryIds !== undefined) {
    await acquireScopeDomainLock(
      client,
      "categories",
      coords.workspace_id,
      coords.scope_id,
    );
  }
  await acquireScopeDomainLock(
    client,
    "budgets",
    coords.workspace_id,
    coords.scope_id,
  );

  const currentRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       period_kind,
       limit_minor::text AS limit_minor,
       rollover,
       to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
       to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
       thresholds,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.budgets
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, id],
  );

  const current = currentRes.rows[0] as unknown as BudgetDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }

  if (BigInt(current.revision) !== expectedRevision) {
    throw new ConflictError("Budget revision conflict", {
      code: "REVISION_CONFLICT",
    });
  }

  const nextName =
    input.name !== undefined ? normalizeBudgetName(input.name) : current.name;
  const nextPeriodKind =
    input.periodKind !== undefined
      ? assertBudgetPeriodKind(input.periodKind)
      : current.period_kind;
  const nextLimitMinor =
    input.limitMinor !== undefined
      ? assertPgBigInt(input.limitMinor, "budget limitMinor")
      : BigInt(current.limit_minor);
  if (nextLimitMinor <= 0n) {
    throw new ValidationError("Budget limit must be strictly positive", {
      code: "INVALID_BUDGET_LIMIT",
    });
  }
  const nextRollover =
    input.rollover !== undefined ? Boolean(input.rollover) : current.rollover;
  const nextStartsOn =
    input.startsOn !== undefined ? input.startsOn : current.starts_on;
  const nextEndsOn =
    input.endsOn !== undefined ? input.endsOn : current.ends_on;
  const validatedDates = validateBudgetPeriodDates(
    nextPeriodKind,
    nextStartsOn,
    nextEndsOn,
  );
  const nextThresholds =
    input.thresholds !== undefined
      ? normalizeBudgetThresholds(input.thresholds)
      : parsePgThresholds(current.thresholds);

  let nextCategories: BudgetCategorySummary[];
  if (input.categoryIds !== undefined) {
    nextCategories = await validateScopeBudgetCategories(
      client,
      current.workspace_id,
      current.scope_id,
      input.categoryIds,
    );
    await client.query(
      `DELETE FROM public.budget_categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND budget_id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );
    for (const cat of nextCategories) {
      await client.query(
        `INSERT INTO public.budget_categories (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           budget_id,
           category_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid)`,
        [
          current.workspace_id,
          current.scope_id,
          current.owner_user_id,
          current.visibility,
          current.id,
          cat.id,
        ],
      );
    }
  } else {
    const existingMap = await loadBudgetCategoriesMap(client, [current.id]);
    nextCategories = existingMap.get(current.id) ?? [];
  }

  const archivedSql =
    input.archived === true
      ? "COALESCE(archived_at, now())"
      : input.archived === false
        ? "NULL"
        : "archived_at";

  const updatedRes = await client.query(
    `UPDATE public.budgets
     SET name = $1::text,
         period_kind = $2::text,
         limit_minor = $3::bigint,
         rollover = $4::boolean,
         starts_on = $5::date,
         ends_on = $6::date,
         thresholds = $7::smallint[],
         archived_at = ${archivedSql},
         revision = revision + 1
     WHERE id = $8::uuid
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       period_kind,
       limit_minor::text AS limit_minor,
       rollover,
       to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
       to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
       thresholds,
       archived_at,
       created_at,
       revision::text AS revision`,
    [
      nextName,
      nextPeriodKind,
      nextLimitMinor.toString(10),
      nextRollover,
      validatedDates.startsOn,
      validatedDates.endsOn,
      nextThresholds,
      current.id,
    ],
  );

  const updated = updatedRes.rows[0] as unknown as BudgetDbRow | undefined;
  if (!updated) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }
  return mapBudgetRow(updated, nextCategories);
}

export async function deleteBudgetCore(tx: LedgerTx, id: Id): Promise<void> {
  if (!isUuid(id)) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }
  const client = getQueryClient(tx);

  // Pre-read scope coordinates without row locks, then acquire scope lock before locking row
  const coordsRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.budgets
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = coordsRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }

  await acquireScopeDomainLock(
    client,
    "budgets",
    coords.workspace_id,
    coords.scope_id,
  );

  const lockedRes = await client.query(
    `SELECT id
     FROM public.budgets
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, id],
  );
  if (lockedRes.rows.length === 0) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }

  // Delete child rows explicitly under FORCE RLS (ON DELETE RESTRICT FKs)
  await client.query(
    `DELETE FROM public.budget_alerts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND budget_id = $3::uuid`,
    [coords.workspace_id, coords.scope_id, id],
  );
  await client.query(
    `DELETE FROM public.budget_categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND budget_id = $3::uuid`,
    [coords.workspace_id, coords.scope_id, id],
  );
  const res = await client.query(
    `DELETE FROM public.budgets
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING id`,
    [coords.workspace_id, coords.scope_id, id],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Budget not found", { code: "NOT_FOUND" });
  }
}

export async function listBudgetAlertsCore(
  tx: LedgerTx,
  options: ListBudgetAlertsOptions = {},
): Promise<BudgetAlertRecord[]> {
  const client = getQueryClient(tx);
  const view = options.view !== undefined ? assertView(options.view) : "all";
  const scopeIds = await resolveEffectiveScopeIds(
    client,
    view,
    options.scopeIds,
  );
  const budgetId = options.budgetId ?? null;
  if (budgetId !== null && !isUuid(budgetId)) {
    throw new ValidationError("Invalid budgetId: expected UUID", {
      code: "INVALID_BUDGET_ID",
    });
  }
  const periodKey = options.periodKey?.trim() || null;
  const unacknowledgedOnly = Boolean(options.unacknowledgedOnly ?? false);

  const res = await client.query(
    `SELECT
       ba.id,
       ba.workspace_id,
       ba.scope_id,
       ba.owner_user_id,
       ba.visibility,
       ba.budget_id,
       b.name AS budget_name,
       ba.period_key,
       ba.threshold,
       ba.spent_minor::text AS spent_minor,
       ba.effective_limit_minor::text AS effective_limit_minor,
       ba.triggered_at,
       ba.acknowledged_at,
       ba.created_at,
       ba.revision::text AS revision
     FROM public.budget_alerts AS ba
     JOIN public.budgets AS b
       ON b.workspace_id = ba.workspace_id
      AND b.scope_id = ba.scope_id
      AND b.id = ba.budget_id
     WHERE ba.scope_id = ANY($1::uuid[])
       AND ($2::uuid IS NULL OR ba.budget_id = $2::uuid)
       AND ($3::text IS NULL OR ba.period_key = $3::text)
       AND ($4::boolean = false OR ba.acknowledged_at IS NULL)
     ORDER BY ba.triggered_at DESC, ba.threshold DESC, ba.id DESC`,
    [scopeIds, budgetId, periodKey, unacknowledgedOnly],
  );

  return (res.rows as unknown as BudgetAlertDbRow[]).map(mapBudgetAlertRow);
}

export async function acknowledgeBudgetAlertCore(
  tx: LedgerTx,
  alertId: Id,
): Promise<BudgetAlertRecord> {
  if (!isUuid(alertId)) {
    throw new NotFoundError("Budget alert not found", { code: "NOT_FOUND" });
  }
  const client = getQueryClient(tx);

  const res = await client.query(
    `UPDATE public.budget_alerts AS ba
     SET acknowledged_at = COALESCE(ba.acknowledged_at, now()),
         revision = CASE WHEN ba.acknowledged_at IS NULL THEN ba.revision + 1 ELSE ba.revision END
     FROM public.budgets AS b
     WHERE ba.id = $1::uuid
       AND b.workspace_id = ba.workspace_id
       AND b.scope_id = ba.scope_id
       AND b.id = ba.budget_id
     RETURNING
       ba.id,
       ba.workspace_id,
       ba.scope_id,
       ba.owner_user_id,
       ba.visibility,
       ba.budget_id,
       b.name AS budget_name,
       ba.period_key,
       ba.threshold,
       ba.spent_minor::text AS spent_minor,
       ba.effective_limit_minor::text AS effective_limit_minor,
       ba.triggered_at,
       ba.acknowledged_at,
       ba.created_at,
       ba.revision::text AS revision`,
    [alertId],
  );

  const row = res.rows[0] as unknown as BudgetAlertDbRow | undefined;
  if (!row) {
    throw new NotFoundError("Budget alert not found", { code: "NOT_FOUND" });
  }
  return mapBudgetAlertRow(row);
}

interface RawRolloverLineRow {
  readonly bucket_key: string;
  readonly category_id: string;
  readonly net_minor: string;
  readonly has_missing_base_fx: boolean;
}

interface RolloverBucketEntry {
  readonly bucketKey: string;
  readonly categoryId: Id;
  readonly netMinor: bigint;
}

/**
 * Loads all prior-period category spending across `[from, to)` in a SINGLE grouped
 * SQL query with identical ledger semantics to `report()` (posted, non-voided,
 * split-aware, excluding confirmed transfers and transfer categories, frozen base FX).
 * Months listed in `partialMonths` retain daily `YYYY-MM-DD` buckets so mid-period
 * `startsOn` boundaries are honored exactly without extra round-trips.
 */
interface RawRolloverEffectiveLineRow {
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly bucket_key: string;
  readonly category_id: string | null;
  readonly category_kind: CategoryKind | null;
  readonly source_minor: string;
  readonly effective_base_minor: string | null;
}

interface RawRolloverPersonalLoanRow {
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly kind: PersonalLoanKind;
  readonly principal_minor: string;
  readonly repaid_minor: string;
}

interface RawRolloverPersonalSettlementRow {
  readonly transaction_id: string;
  readonly claim_kind: PersonalLoanKind;
  readonly amount_minor: string;
}

interface RawRolloverWriteOffRow {
  readonly id: string;
  readonly claim_kind: PersonalLoanKind;
  readonly settled_on: string;
  readonly bucket_key: string;
  readonly settled_claim_minor: string;
  readonly base_minor: string | null;
  readonly currency: string;
  readonly category_id: string;
}

async function resolveBudgetWriteOffBaseMinor(
  client: SqlQueryClient,
  scopeIds: readonly Id[],
  amountMinor: bigint,
  currencyRaw: string,
  settledOn: Day,
  baseCurrency: SupportedCurrency,
): Promise<bigint | null> {
  const currency = normalizeCurrency(currencyRaw);
  if (currency === baseCurrency) {
    return amountMinor;
  }
  const mqRes = await client.query(
    `SELECT
       effective_day::text AS effective_day,
       value_n::text AS rate_n,
       value_d::text AS rate_d
     FROM public.market_quotes
     WHERE currency = $1::text
       AND instrument = ANY($2::text[])
       AND basis = 'fixing'
       AND is_current = true
       AND interval = '1day'
       AND effective_day <= $3::date
     ORDER BY effective_day DESC, quoted_at DESC
     LIMIT 1`,
    [baseCurrency, [`${currency}/${baseCurrency}`, currency], settledOn],
  );
  const mqRow = mqRes.rows[0] as
    | { effective_day: string; rate_n: string; rate_d: string }
    | undefined;
  if (mqRow) {
    const rateN = BigInt(mqRow.rate_n);
    const rateD = BigInt(mqRow.rate_d);
    if (rateN > 0n && rateD > 0n) {
      return convertMoney(
        { minor: amountMinor, currency },
        {
          instrument: `${currency}/${baseCurrency}`,
          currency: baseCurrency,
          value: { n: rateN, d: rateD },
          at: `${String(mqRow.effective_day).slice(0, 10)}T00:00:00.000Z`,
          source: "market_quotes",
          basis: "fixing",
        },
      ).minor;
    }
  }
  const snapRes = await client.query(
    `SELECT
       effective_day::text AS effective_day,
       rate_n::text AS rate_n,
       rate_d::text AS rate_d
     FROM public.fx_snapshots
     WHERE to_currency = $1::text
       AND from_currency = $2::text
       AND effective_day <= $3::date
       AND scope_id = ANY($4::uuid[])
     ORDER BY effective_day DESC, quoted_at DESC
     LIMIT 1`,
    [baseCurrency, currency, settledOn, [...scopeIds]],
  );
  const snapRow = snapRes.rows[0] as
    | { effective_day: string; rate_n: string; rate_d: string }
    | undefined;
  if (snapRow) {
    const rateN = BigInt(snapRow.rate_n);
    const rateD = BigInt(snapRow.rate_d);
    if (rateN > 0n && rateD > 0n) {
      return convertMoney(
        { minor: amountMinor, currency },
        {
          instrument: `${currency}/${baseCurrency}`,
          currency: baseCurrency,
          value: { n: rateN, d: rateD },
          at: `${String(snapRow.effective_day).slice(0, 10)}T00:00:00.000Z`,
          source: "fx_snapshots",
          basis: "fixing",
        },
      ).minor;
    }
  }
  return null;
}

async function loadRolloverLinesByMonth(
  client: SqlQueryClient,
  scopeIds: readonly Id[],
  from: Day,
  to: Day,
  baseCurrency: SupportedCurrency,
  partialMonths: readonly string[],
  cautious = false,
  excludeTransactionIds: readonly Id[] = [],
): Promise<Map<string, RolloverBucketEntry[]>> {
  if (scopeIds.length === 0) {
    return new Map<string, RolloverBucketEntry[]>();
  }
  const excludedTxIds = [
    ...new Set(excludeTransactionIds.filter((id) => isUuid(id))),
  ];

  // Check unconditionally (even when `personal_loans` module is disabled) whether any
  // posted ordinary transaction in [from, to) carries linked personal_loans claims,
  // linked personal_settlements repayments, or categorized write-offs.
  const loansRes = await client.query(
    `SELECT
       pl.transaction_id::text AS transaction_id,
       pl.split_id::text AS split_id,
       pl.kind,
       pl.principal_minor::text AS principal_minor,
       COALESCE(
         (
           SELECT SUM(
             CASE
               WHEN ps.claim_id = pl.id THEN ps.settled_claim_minor
               WHEN ps.counter_claim_id = pl.id THEN ps.amount_minor
               ELSE 0
             END
           )
           FROM public.personal_settlements AS ps
           WHERE ps.workspace_id = pl.workspace_id
             AND ps.scope_id = pl.scope_id
             AND ps.kind <> 'write_off'
             AND ps.settled_on < $3::date
             AND (ps.claim_id = pl.id OR ps.counter_claim_id = pl.id)
         ),
         0
       )::text AS repaid_minor
     FROM public.personal_loans AS pl
     JOIN public.transactions AS t
       ON t.workspace_id = pl.workspace_id
      AND t.scope_id = pl.scope_id
      AND t.id = pl.transaction_id
     WHERE pl.scope_id = ANY($1::uuid[])
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
       AND t.booked_on >= $2::date
       AND t.booked_on < $3::date
       AND NOT (t.id = ANY($4::uuid[]))
     ORDER BY pl.id ASC`,
    [[...scopeIds], from, to, excludedTxIds],
  );

  const rawLoans = loansRes.rows as unknown as RawRolloverPersonalLoanRow[];
  const activeLoans: PersonalLoanLineAdjustmentInput[] = [];
  for (const row of rawLoans) {
    const repaidMinor = assertPgBigInt(
      BigInt(row.repaid_minor ?? "0"),
      "rollover personal loan repaid_minor",
    );
    if (row.kind === "expense" && cautious && repaidMinor <= 0n) {
      continue;
    }
    activeLoans.push({
      transactionId: row.transaction_id,
      splitId: row.split_id,
      kind: row.kind,
      principalMinor: assertPgBigInt(
        BigInt(row.principal_minor),
        "rollover personal loan principal_minor",
      ),
      repaidMinor,
    });
  }

  const txSettleRes = await client.query(
    `SELECT
       ps.transaction_id::text AS transaction_id,
       pl.kind AS claim_kind,
       ps.amount_minor::text AS amount_minor
     FROM public.personal_settlements AS ps
     JOIN public.personal_loans AS pl
       ON pl.workspace_id = ps.workspace_id
      AND pl.scope_id = ps.scope_id
      AND pl.id = ps.claim_id
     JOIN public.transactions AS t
       ON t.workspace_id = ps.workspace_id
      AND t.scope_id = ps.scope_id
      AND t.id = ps.transaction_id
     WHERE ps.scope_id = ANY($1::uuid[])
       AND ps.transaction_id IS NOT NULL
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
       AND t.booked_on >= $2::date
       AND t.booked_on < $3::date
       AND NOT (t.id = ANY($4::uuid[]))
     ORDER BY ps.id ASC`,
    [[...scopeIds], from, to, excludedTxIds],
  );
  const activeTxSettlements: PersonalSettlementLineAdjustmentInput[] = (
    txSettleRes.rows as unknown as RawRolloverPersonalSettlementRow[]
  ).map((r) => ({
    transactionId: r.transaction_id,
    claimKind: r.claim_kind,
    amountMinor: assertPgBigInt(
      BigInt(r.amount_minor),
      "rollover personal settlement amount_minor",
    ),
  }));

  const writeOffRes = await client.query(
    `SELECT
       ps.id::text AS id,
       pl.kind AS claim_kind,
       to_char(ps.settled_on, 'YYYY-MM-DD') AS settled_on,
       CASE
         WHEN to_char(ps.settled_on, 'YYYY-MM') = ANY($4::text[])
         THEN to_char(ps.settled_on, 'YYYY-MM-DD')
         ELSE to_char(ps.settled_on, 'YYYY-MM')
       END AS bucket_key,
       ps.settled_claim_minor::text AS settled_claim_minor,
       ps.base_minor::text AS base_minor,
       pl.currency,
       ps.category_id::text AS category_id
     FROM public.personal_settlements AS ps
     JOIN public.personal_loans AS pl
       ON pl.workspace_id = ps.workspace_id
      AND pl.scope_id = ps.scope_id
      AND pl.id = ps.claim_id
     WHERE ps.scope_id = ANY($1::uuid[])
       AND ps.kind = 'write_off'
       AND ps.category_id IS NOT NULL
       AND ps.settled_on >= $2::date
       AND ps.settled_on < $3::date
     ORDER BY ps.settled_on ASC, ps.id ASC`,
    [[...scopeIds], from, to, [...partialMonths]],
  );
  const rawWriteOffs = (
    writeOffRes.rows as unknown as RawRolloverWriteOffRow[]
  ).filter((wo) => !cautious || wo.claim_kind === "lent");

  // Unconditionally exclude refundable rental deposits (received / refunded) from
  // budget actuals & rollovers even when `asset_costs` is disabled (M3v2-31).
  const rentalDepositsRes = await client.query(
    `SELECT
       rd.transaction_id::text AS transaction_id,
       rd.kind,
       rd.minor::text AS minor
     FROM public.rental_deposits AS rd
     JOIN public.transactions AS t
       ON t.workspace_id = rd.workspace_id
      AND t.scope_id = rd.scope_id
      AND t.id = rd.transaction_id
     WHERE rd.scope_id = ANY($1::uuid[])
       AND rd.transaction_id IS NOT NULL
       AND rd.kind IN ('received', 'refunded')
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
       AND t.booked_on >= $2::date
       AND t.booked_on < $3::date
       AND NOT (t.id = ANY($4::uuid[]))
     ORDER BY rd.id ASC`,
    [[...scopeIds], from, to, excludedTxIds],
  );
  const activeRentalDepositAdjustments: PersonalSettlementLineAdjustmentInput[] =
    (
      rentalDepositsRes.rows as unknown as ReadonlyArray<{
        readonly transaction_id: Id;
        readonly kind: "received" | "refunded";
        readonly minor: string;
      }>
    ).map((r) => ({
      transactionId: r.transaction_id,
      claimKind: r.kind === "refunded" ? "borrowed" : "lent",
      amountMinor: assertPgBigInt(
        BigInt(r.minor),
        "rollover rental_deposits.minor",
      ),
    }));

  if (
    activeLoans.length === 0 &&
    activeTxSettlements.length === 0 &&
    rawWriteOffs.length === 0 &&
    activeRentalDepositAdjustments.length === 0
  ) {
    const res = await client.query(
      `WITH eligible_tx AS (
         SELECT
           t.id,
           t.workspace_id,
           t.scope_id,
           t.booked_on,
           t.category_id,
           CASE
             WHEN t.base_amount_minor IS NOT NULL THEN t.base_amount_minor
             WHEN t.currency = $4::text THEN t.amount_minor
             ELSE NULL
           END AS effective_base_minor
         FROM public.transactions AS t
         WHERE t.status = 'posted'
           AND t.voided_at IS NULL
           AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
           AND t.booked_on >= $2::date
           AND t.booked_on < $3::date
           AND t.scope_id = ANY($1::uuid[])
           AND NOT (t.id = ANY($6::uuid[]))
           AND NOT EXISTS (
             SELECT 1
             FROM public.transfer_pairs AS tp
             JOIN public.transactions AS lt
               ON lt.workspace_id = tp.workspace_id
              AND lt.scope_id = tp.scope_id
              AND lt.id = tp.left_transaction_id
              AND lt.status = 'posted'
              AND lt.voided_at IS NULL
             JOIN public.transactions AS rt
               ON rt.workspace_id = tp.workspace_id
              AND rt.scope_id = tp.scope_id
              AND rt.id = tp.right_transaction_id
              AND rt.status = 'posted'
              AND rt.voided_at IS NULL
             WHERE tp.workspace_id = t.workspace_id
               AND tp.scope_id = t.scope_id
               AND tp.status = 'confirmed'
               AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
           )
       ),
       effective_lines AS (
         SELECT
           et.workspace_id,
           et.scope_id,
           et.booked_on,
           et.category_id,
           et.effective_base_minor
         FROM eligible_tx AS et
         WHERE NOT EXISTS (
           SELECT 1
           FROM public.splits AS s
           WHERE s.workspace_id = et.workspace_id
             AND s.scope_id = et.scope_id
             AND s.transaction_id = et.id
         )
         UNION ALL
         SELECT
           et.workspace_id,
           et.scope_id,
           et.booked_on,
           s.category_id,
           CASE
             WHEN et.effective_base_minor IS NULL THEN NULL
             ELSE s.base_amount_minor
           END AS effective_base_minor
         FROM eligible_tx AS et
         JOIN public.splits AS s
           ON s.workspace_id = et.workspace_id
          AND s.scope_id = et.scope_id
          AND s.transaction_id = et.id
       )
       SELECT
         CASE
           WHEN to_char(el.booked_on, 'YYYY-MM') = ANY($5::text[])
           THEN to_char(el.booked_on, 'YYYY-MM-DD')
           ELSE to_char(el.booked_on, 'YYYY-MM')
         END AS bucket_key,
         el.category_id,
         COALESCE(SUM(el.effective_base_minor), 0)::text AS net_minor,
         BOOL_OR(el.effective_base_minor IS NULL) AS has_missing_base_fx
       FROM effective_lines AS el
       JOIN public.categories AS c
         ON c.workspace_id = el.workspace_id
        AND c.scope_id = el.scope_id
        AND c.id = el.category_id
       WHERE el.category_id IS NOT NULL
         AND c.kind <> 'transfer'
       GROUP BY 1, 2`,
      [[...scopeIds], from, to, baseCurrency, [...partialMonths], excludedTxIds],
    );

    const rows = res.rows as unknown as RawRolloverLineRow[];
    if (rows.some((r) => r.has_missing_base_fx)) {
      throw new ValidationError(
        "Foreign-currency transaction is missing a frozen base-currency FX conversion",
        { code: "MISSING_BASE_FX" },
      );
    }

    const byMonth = new Map<string, RolloverBucketEntry[]>();
    for (const row of rows) {
      const netMinor = assertPgBigInt(BigInt(row.net_minor), "rollover net_minor");
      if (netMinor === 0n) continue;
      const monthKey = row.bucket_key.slice(0, 7);
      const list = byMonth.get(monthKey) ?? [];
      list.push({
        bucketKey: row.bucket_key,
        categoryId: row.category_id,
        netMinor,
      });
      byMonth.set(monthKey, list);
    }
    return byMonth;
  }

  // Line-level path when personal loan adjustments apply
  const lineRes = await client.query(
    `WITH eligible_tx AS (
       SELECT
         t.id,
         t.workspace_id,
         t.scope_id,
         t.booked_on,
         t.category_id,
         t.amount_minor AS source_minor,
         CASE
           WHEN t.base_amount_minor IS NOT NULL THEN t.base_amount_minor
           WHEN t.currency = $4::text THEN t.amount_minor
           ELSE NULL
         END AS effective_base_minor
       FROM public.transactions AS t
       WHERE t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
         AND t.booked_on >= $2::date
         AND t.booked_on < $3::date
         AND t.scope_id = ANY($1::uuid[])
         AND NOT (t.id = ANY($6::uuid[]))
         AND NOT EXISTS (
           SELECT 1
           FROM public.transfer_pairs AS tp
           JOIN public.transactions AS lt
             ON lt.workspace_id = tp.workspace_id
            AND lt.scope_id = tp.scope_id
            AND lt.id = tp.left_transaction_id
            AND lt.status = 'posted'
            AND lt.voided_at IS NULL
           JOIN public.transactions AS rt
             ON rt.workspace_id = tp.workspace_id
            AND rt.scope_id = tp.scope_id
            AND rt.id = tp.right_transaction_id
            AND rt.status = 'posted'
            AND rt.voided_at IS NULL
           WHERE tp.workspace_id = t.workspace_id
             AND tp.scope_id = t.scope_id
             AND tp.status = 'confirmed'
             AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
         )
     ),
     effective_lines AS (
       SELECT
         et.id AS transaction_id,
         NULL::uuid AS split_id,
         et.workspace_id,
         et.scope_id,
         et.booked_on,
         et.category_id,
         et.source_minor,
         et.effective_base_minor
       FROM eligible_tx AS et
       WHERE NOT EXISTS (
         SELECT 1
         FROM public.splits AS s
         WHERE s.workspace_id = et.workspace_id
           AND s.scope_id = et.scope_id
           AND s.transaction_id = et.id
       )
       UNION ALL
       SELECT
         et.id AS transaction_id,
         s.id AS split_id,
         et.workspace_id,
         et.scope_id,
         et.booked_on,
         s.category_id,
         s.amount_minor AS source_minor,
         CASE
           WHEN et.effective_base_minor IS NULL THEN NULL
           ELSE s.base_amount_minor
         END AS effective_base_minor
       FROM eligible_tx AS et
       JOIN public.splits AS s
         ON s.workspace_id = et.workspace_id
        AND s.scope_id = et.scope_id
        AND s.transaction_id = et.id
     )
     SELECT
       el.transaction_id::text AS transaction_id,
       el.split_id::text AS split_id,
       CASE
         WHEN to_char(el.booked_on, 'YYYY-MM') = ANY($5::text[])
         THEN to_char(el.booked_on, 'YYYY-MM-DD')
         ELSE to_char(el.booked_on, 'YYYY-MM')
       END AS bucket_key,
       el.category_id::text AS category_id,
       c.kind AS category_kind,
       el.source_minor::text AS source_minor,
       el.effective_base_minor::text AS effective_base_minor
     FROM effective_lines AS el
     LEFT JOIN public.categories AS c
       ON c.workspace_id = el.workspace_id
      AND c.scope_id = el.scope_id
      AND c.id = el.category_id
     ORDER BY el.transaction_id ASC, el.split_id ASC NULLS FIRST`,
    [[...scopeIds], from, to, baseCurrency, [...partialMonths], excludedTxIds],
  );

  const rawLines = lineRes.rows as unknown as RawRolloverEffectiveLineRow[];
  const mutableLines: Array<{
    readonly transactionId: Id;
    readonly splitId: Id | null;
    readonly bucketKey: string;
    readonly categoryId: Id | null;
    readonly categoryKind: CategoryKind | null;
    sourceMinor: bigint;
    signedBaseMinor: bigint;
  }> = [];

  for (const row of rawLines) {
    if (
      row.category_id !== null &&
      row.category_kind !== "transfer" &&
      row.effective_base_minor === null
    ) {
      throw new ValidationError(
        "Foreign-currency transaction is missing a frozen base-currency FX conversion",
        { code: "MISSING_BASE_FX" },
      );
    }
    if (row.effective_base_minor === null || row.category_kind === "transfer") {
      continue;
    }
    mutableLines.push({
      transactionId: row.transaction_id,
      splitId: row.split_id,
      bucketKey: row.bucket_key,
      categoryId: row.category_id,
      categoryKind: row.category_kind,
      sourceMinor: assertPgBigInt(
        BigInt(row.source_minor),
        "rollover line source_minor",
      ),
      signedBaseMinor: assertPgBigInt(
        BigInt(row.effective_base_minor),
        "rollover line effective_base_minor",
      ),
    });
  }

  applyPersonalLoanAdjustmentsToLines(mutableLines, activeLoans, { cautious });
  applyPersonalSettlementAdjustmentsToLines(mutableLines, activeTxSettlements);
  if (activeRentalDepositAdjustments.length > 0) {
    applyPersonalSettlementAdjustmentsToLines(
      mutableLines,
      activeRentalDepositAdjustments,
    );
  }

  for (const wo of rawWriteOffs) {
    const settledClaimMinor = assertPgBigInt(
      BigInt(wo.settled_claim_minor),
      "rollover write_off settled_claim_minor",
    );
    const baseWriteOff =
      wo.base_minor !== null
        ? assertPgBigInt(BigInt(wo.base_minor), "rollover write_off base_minor")
        : await resolveBudgetWriteOffBaseMinor(
            client,
            scopeIds,
            settledClaimMinor,
            wo.currency,
            assertIsoDay(wo.settled_on),
            baseCurrency,
          );
    if (baseWriteOff === null) {
      throw new ValidationError(
        "Foreign-currency write-off is missing a base-currency FX fixing",
        { code: "MISSING_BASE_FX" },
      );
    }
    mutableLines.push({
      transactionId: wo.id,
      splitId: null,
      bucketKey: wo.bucket_key,
      categoryId: wo.category_id,
      categoryKind: "expense",
      sourceMinor: -settledClaimMinor,
      signedBaseMinor: -baseWriteOff,
    });
  }

  const grouped = new Map<
    string,
    { readonly bucketKey: string; readonly categoryId: Id; netMinor: bigint }
  >();
  for (const line of mutableLines) {
    if (
      line.categoryId === null ||
      line.categoryKind === "transfer" ||
      line.signedBaseMinor === 0n
    ) {
      continue;
    }
    const key = `${line.bucketKey}|${line.categoryId}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        bucketKey: line.bucketKey,
        categoryId: line.categoryId,
        netMinor: line.signedBaseMinor,
      });
    } else {
      existing.netMinor = assertPgBigInt(
        existing.netMinor + line.signedBaseMinor,
        "rollover grouped netMinor",
      );
    }
  }

  const byMonth = new Map<string, RolloverBucketEntry[]>();
  for (const entry of grouped.values()) {
    if (entry.netMinor === 0n) continue;
    const monthKey = entry.bucketKey.slice(0, 7);
    const list = byMonth.get(monthKey) ?? [];
    list.push({
      bucketKey: entry.bucketKey,
      categoryId: entry.categoryId,
      netMinor: entry.netMinor,
    });
    byMonth.set(monthKey, list);
  }
  return byMonth;
}

function collectCoveredCategorySet(
  categoryIds: readonly Id[],
  childrenByParentId: ReadonlyMap<Id, readonly Id[]>,
): Set<Id> {
  const covered = new Set<Id>();
  const stack: Id[] = [...categoryIds];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (covered.has(id)) continue;
    covered.add(id);
    const children = childrenByParentId.get(id);
    if (children) {
      for (const childId of children) {
        if (!covered.has(childId)) {
          stack.push(childId);
        }
      }
    }
  }
  return covered;
}

function listMonthKeysInWindow(from: Day, to: Day): string[] {
  const months: string[] = [];
  let parts = parseYearMonthDay(from);
  while (true) {
    const monthStart = firstDayOfMonth(parts.year, parts.month);
    if (compareIsoDays(monthStart, to) >= 0) {
      break;
    }
    months.push(formatYearMonth(parts.year, parts.month));
    const next = shiftYearMonth(parts.year, parts.month, 1);
    parts = { year: next.year, month: next.month, day: 1 };
  }
  return months;
}

function computePriorPeriodSpentFromBuckets(
  priorPeriod: ResolvedBudgetPeriod,
  coveredCategories: ReadonlySet<Id>,
  rolloverByMonth: ReadonlyMap<string, readonly RolloverBucketEntry[]>,
): bigint {
  let netSigned = 0n;
  const months = listMonthKeysInWindow(priorPeriod.from, priorPeriod.to);
  for (const monthKey of months) {
    const entries = rolloverByMonth.get(monthKey);
    if (!entries) continue;
    for (const entry of entries) {
      if (!coveredCategories.has(entry.categoryId)) continue;
      if (entry.bucketKey.length === 10) {
        if (
          compareIsoDays(entry.bucketKey, priorPeriod.from) < 0 ||
          compareIsoDays(entry.bucketKey, priorPeriod.to) >= 0
        ) {
          continue;
        }
      }
      netSigned = assertPgBigInt(
        netSigned + entry.netMinor,
        "rollover period netSigned",
      );
    }
  }
  // Expenses are negative in ledger lines, refunds positive; net expense = -netSigned floored at 0n
  return netSigned < 0n ? assertPgBigInt(-netSigned, "rollover spent") : 0n;
}

/**
 * Evaluates all visible budgets for `view` on `targetDate` by consuming Task 17's
 * `report(tx, view, from, to)` for target periods, computing positive-only rollover
 * across full history via a single grouped SQL query, and idempotently emitting
 * unique `(workspace_id, scope_id, budget_id, period_key, threshold)` alerts when
 * `options.persistAlerts === true`.
 */
export async function evaluateBudgets(
  tx: LedgerTx,
  view: View,
  targetDate?: Day,
  options: EvaluateBudgetsOptions = {},
): Promise<EvaluateBudgetsResult> {
  const validView = assertView(view);
  const includeArchived = Boolean(options.includeArchived ?? false);
  const persistAlerts = Boolean(options.persistAlerts ?? false);
  const cautious = Boolean(options.cautious ?? false);
  const client = getQueryClient(tx);
  const scopeIds = await resolveEffectiveScopeIds(
    client,
    validView,
    options.scopeIds,
  );

  const wsRes = await client.query(
    `SELECT base_currency, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const wsRow = wsRes.rows[0] as
    | { base_currency?: string; timezone?: string }
    | undefined;
  if (!wsRow || typeof wsRow.base_currency !== "string") {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const baseCurrency = normalizeCurrency(wsRow.base_currency);
  const timezone =
    typeof wsRow.timezone === "string" && wsRow.timezone.trim()
      ? wsRow.timezone
      : "UTC";
  const resolvedDate = targetDate
    ? assertIsoDay(targetDate)
    : getTodayInTimeZone(timezone);

  const budgetsRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       period_kind,
       limit_minor::text AS limit_minor,
       rollover,
       to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
       to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
       thresholds,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.budgets
     WHERE scope_id = ANY($1::uuid[])
       AND ($2::boolean = true OR archived_at IS NULL)
     ORDER BY archived_at NULLS FIRST, period_kind ASC, name ASC, id ASC`,
    [scopeIds, includeArchived],
  );
  const budgetRows = budgetsRes.rows as unknown as BudgetDbRow[];

  if (budgetRows.length === 0) {
    return {
      view: validView,
      date: resolvedDate,
      baseCurrency,
      budgets: [],
      alerts: [],
      newAlerts: [],
    };
  }

  const budgetIds = budgetRows.map((b) => b.id);
  const categoriesByBudget = await loadBudgetCategoriesMap(client, budgetIds);

  // Load all visible categories to build parent -> children lookup for root-category budgets
  const allCatsRes = await client.query(
    `SELECT id, parent_category_id
     FROM public.categories
     WHERE scope_id = ANY($1::uuid[])`,
    [scopeIds],
  );
  const childrenByParentId = new Map<Id, Id[]>();
  for (const row of allCatsRes.rows as Array<{
    id: string;
    parent_category_id: string | null;
  }>) {
    if (row.parent_category_id !== null) {
      const list = childrenByParentId.get(row.parent_category_id) ?? [];
      list.push(row.id);
      childrenByParentId.set(row.parent_category_id, list);
    }
  }

  // Pre-resolve periods and determine the single global prior-period span for rollover
  const preparedBudgets = budgetRows.map((row) => {
    const categories = categoriesByBudget.get(row.id) ?? [];
    const record = mapBudgetRow(row, categories);
    const period = resolveBudgetPeriod(
      record.periodKind,
      record.startsOn,
      record.endsOn,
      resolvedDate,
    );
    const priorPeriods =
      record.rollover &&
      record.periodKind !== "custom" &&
      period.activeInPeriod
        ? listPriorBudgetPeriods(record.periodKind, record.startsOn, period)
        : [];
    return { record, period, priorPeriods };
  });

  let minPriorFrom: Day | null = null;
  let maxPriorTo: Day | null = null;
  const partialStartMonths = new Set<string>();
  for (const item of preparedBudgets) {
    if (item.priorPeriods.length === 0) continue;
    const earliest = item.priorPeriods[0]!;
    const latest = item.priorPeriods[item.priorPeriods.length - 1]!;
    if (
      minPriorFrom === null ||
      compareIsoDays(earliest.from, minPriorFrom) < 0
    ) {
      minPriorFrom = earliest.from;
    }
    if (maxPriorTo === null || compareIsoDays(latest.to, maxPriorTo) > 0) {
      maxPriorTo = latest.to;
    }
    if (earliest.from.slice(8, 10) !== "01") {
      partialStartMonths.add(earliest.from.slice(0, 7));
    }
  }

  const excludedTxIds = options.excludeTransactionIds ?? [];
  const rolloverByMonth =
    minPriorFrom !== null &&
    maxPriorTo !== null &&
    compareIsoDays(minPriorFrom, maxPriorTo) < 0
      ? await loadRolloverLinesByMonth(
          client,
          scopeIds,
          minPriorFrom,
          maxPriorTo,
          baseCurrency,
          [...partialStartMonths],
          cautious,
          excludedTxIds,
        )
      : new Map<string, RolloverBucketEntry[]>();

  // Memoize Task 17 report(tx, validView, from, to) across identical active target windows
  const reportCache = new Map<string, Report>();
  const getCachedReport = async (from: Day, to: Day): Promise<Report> => {
    const cacheKey = `${from}..${to}`;
    const existing = reportCache.get(cacheKey);
    if (existing) return existing;
    const computed = await report(tx, validView, from, to, {
      balanceAsOf: resolvedDate,
      scopeIds,
      cautious,
      excludeTransactionIds: excludedTxIds,
    });
    reportCache.set(cacheKey, computed);
    return computed;
  };

  const newAlerts: BudgetAlertRecord[] = [];
  const evaluatedDrafts: Array<{
    readonly record: BudgetRecord;
    readonly period: ResolvedBudgetPeriod;
    readonly carryMinor: bigint;
    readonly effectiveLimitMinor: bigint;
    readonly spentMinor: bigint;
    readonly leftMinor: bigint;
    readonly usedPercentBps: number;
    readonly crossedThresholds: readonly BudgetThreshold[];
  }> = [];

  for (const { record, period, priorPeriods } of preparedBudgets) {
    if (!period.activeInPeriod) {
      evaluatedDrafts.push({
        record,
        period,
        carryMinor: 0n,
        effectiveLimitMinor: record.limitMinor,
        spentMinor: 0n,
        leftMinor: record.limitMinor,
        usedPercentBps: 0,
        crossedThresholds: [],
      });
      continue;
    }

    let carryMinor = 0n;
    if (priorPeriods.length > 0) {
      const covered = collectCoveredCategorySet(
        record.categoryIds,
        childrenByParentId,
      );
      const priorSpents = priorPeriods.map((prior) =>
        computePriorPeriodSpentFromBuckets(prior, covered, rolloverByMonth),
      );
      carryMinor = computeRolloverCarry(record.limitMinor, priorSpents);
    }

    const targetRep = await getCachedReport(period.from, period.to);
    const spentMinor = extractBudgetSpentFromReport(
      targetRep,
      record.categoryIds,
      childrenByParentId,
    );

    const math = budget(record.limitMinor, spentMinor, carryMinor);
    const configuredThresholdSet = new Set<number>(record.thresholds);
    const crossedThresholds = math.thresholds.filter((t) =>
      configuredThresholdSet.has(t),
    ) as BudgetThreshold[];

    const positiveCarry = carryMinor > 0n ? carryMinor : 0n;
    const effectiveLimitMinor = assertPgBigInt(
      record.limitMinor + positiveCarry,
      "evaluated effectiveLimitMinor",
    );
    const usedPercentBps = computeUsedPercentBps(
      spentMinor,
      effectiveLimitMinor,
    );

    if (
      persistAlerts &&
      record.archivedAt === null &&
      crossedThresholds.length > 0
    ) {
      for (const threshold of crossedThresholds) {
        const ins = await client.query(
          `INSERT INTO public.budget_alerts (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             budget_id,
             period_key,
             threshold,
             spent_minor,
             effective_limit_minor
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::uuid,
             $6::text,
             $7::smallint,
             $8::bigint,
             $9::bigint
           )
           ON CONFLICT (workspace_id, scope_id, budget_id, period_key, threshold)
           DO NOTHING
           RETURNING
             id,
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             budget_id,
             period_key,
             threshold,
             spent_minor::text AS spent_minor,
             effective_limit_minor::text AS effective_limit_minor,
             triggered_at,
             acknowledged_at,
             created_at,
             revision::text AS revision`,
          [
            record.workspaceId,
            record.scopeId,
            record.ownerUserId,
            record.visibility,
            record.id,
            period.periodKey,
            threshold,
            spentMinor.toString(10),
            effectiveLimitMinor.toString(10),
          ],
        );
        const inserted = ins.rows[0] as
          | Omit<BudgetAlertDbRow, "budget_name">
          | undefined;
        if (inserted) {
          newAlerts.push(
            mapBudgetAlertRow({
              ...inserted,
              budget_name: record.name,
            }),
          );
        }
      }
    }

    evaluatedDrafts.push({
      record,
      period,
      carryMinor: positiveCarry,
      effectiveLimitMinor,
      spentMinor,
      leftMinor: math.left,
      usedPercentBps,
      crossedThresholds,
    });
  }

  // Load persisted alerts for each evaluated (budgetId, periodKey) pair
  const periodKeysByBudget = new Map<Id, string>(
    evaluatedDrafts.map((d) => [d.record.id, d.period.periodKey]),
  );
  const allAlertsRes = await client.query(
    `SELECT
       ba.id,
       ba.workspace_id,
       ba.scope_id,
       ba.owner_user_id,
       ba.visibility,
       ba.budget_id,
       b.name AS budget_name,
       ba.period_key,
       ba.threshold,
       ba.spent_minor::text AS spent_minor,
       ba.effective_limit_minor::text AS effective_limit_minor,
       ba.triggered_at,
       ba.acknowledged_at,
       ba.created_at,
       ba.revision::text AS revision
     FROM public.budget_alerts AS ba
     JOIN public.budgets AS b
       ON b.workspace_id = ba.workspace_id
      AND b.scope_id = ba.scope_id
      AND b.id = ba.budget_id
     WHERE ba.budget_id = ANY($1::uuid[])
     ORDER BY ba.triggered_at DESC, ba.threshold DESC, ba.id DESC`,
    [budgetIds],
  );

  const alertsByBudget = new Map<Id, BudgetAlertRecord[]>();
  const periodAlerts: BudgetAlertRecord[] = [];
  for (const row of allAlertsRes.rows as unknown as BudgetAlertDbRow[]) {
    if (periodKeysByBudget.get(row.budget_id) !== row.period_key) {
      continue;
    }
    const mapped = mapBudgetAlertRow(row);
    periodAlerts.push(mapped);
    const list = alertsByBudget.get(mapped.budgetId) ?? [];
    list.push(mapped);
    alertsByBudget.set(mapped.budgetId, list);
  }

  const budgets: EvaluatedBudget[] = evaluatedDrafts.map((d) => ({
    ...d.record,
    periodKey: d.period.periodKey,
    periodFrom: d.period.from,
    periodTo: d.period.to,
    activeInPeriod: d.period.activeInPeriod,
    carryMinor: d.carryMinor,
    effectiveLimitMinor: d.effectiveLimitMinor,
    spentMinor: d.spentMinor,
    leftMinor: d.leftMinor,
    usedPercentBps: d.usedPercentBps,
    crossedThresholds: d.crossedThresholds,
    alerts: alertsByBudget.get(d.record.id) ?? [],
  }));

  return {
    view: validView,
    date: resolvedDate,
    baseCurrency,
    budgets,
    alerts: periodAlerts,
    newAlerts,
  };
}

export interface ReconcileScopeBudgetAlertsResult {
  readonly deletedAlerts: number;
  readonly updatedAlerts: number;
}

function representativeDayForBudgetPeriodKey(
  periodKey: string,
  budgetStartsOn: Day,
): Day | null {
  const customMatch = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(
    periodKey,
  );
  if (customMatch) {
    return customMatch[1]!;
  }
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(periodKey);
  if (monthMatch) {
    const start = `${monthMatch[1]}-${monthMatch[2]}-01`;
    return compareIsoDays(budgetStartsOn, start) > 0 &&
      budgetStartsOn.startsWith(`${monthMatch[1]}-${monthMatch[2]}-`)
      ? budgetStartsOn
      : start;
  }
  const quarterMatch = /^(\d{4})-Q([1-4])$/.exec(periodKey);
  if (quarterMatch) {
    const qStartMonth = (Number(quarterMatch[2]) - 1) * 3 + 1;
    const start = `${quarterMatch[1]}-${String(qStartMonth).padStart(2, "0")}-01`;
    return compareIsoDays(budgetStartsOn, start) > 0 ? budgetStartsOn : start;
  }
  const yearMatch = /^(\d{4})$/.exec(periodKey);
  if (yearMatch) {
    const start = `${yearMatch[1]}-01-01`;
    return compareIsoDays(budgetStartsOn, start) > 0 ? budgetStartsOn : start;
  }
  return null;
}

/**
 * Reconciles persisted `public.budget_alerts` rows in a single scope after
 * ledger mutations such as import rollback: deletes alerts whose thresholds
 * are no longer crossed and updates `spent_minor` / `effective_limit_minor`
 * on still-crossed alerts so budget state matches the current ledger.
 */
export async function reconcileScopeBudgetAlerts(
  tx: LedgerTx,
  scopeId: Id,
  affectedDays: readonly Day[],
): Promise<ReconcileScopeBudgetAlertsResult> {
  if (!isUuid(scopeId) || affectedDays.length === 0) {
    return { deletedAlerts: 0, updatedAlerts: 0 };
  }

  let earliestDay: Day | null = null;
  for (const raw of affectedDays) {
    const day = assertIsoDay(raw);
    if (earliestDay === null || compareIsoDays(day, earliestDay) < 0) {
      earliestDay = day;
    }
  }
  if (earliestDay === null) {
    return { deletedAlerts: 0, updatedAlerts: 0 };
  }

  const client = getQueryClient(tx);
  const alertsRes = await client.query(
    `SELECT
       ba.id,
       ba.workspace_id,
       ba.scope_id,
       ba.visibility,
       ba.budget_id,
       ba.period_key,
       ba.threshold,
       ba.spent_minor::text AS spent_minor,
       ba.effective_limit_minor::text AS effective_limit_minor,
       to_char(b.starts_on, 'YYYY-MM-DD') AS budget_starts_on
     FROM public.budget_alerts AS ba
     JOIN public.budgets AS b
       ON b.workspace_id = ba.workspace_id
      AND b.scope_id = ba.scope_id
      AND b.id = ba.budget_id
     WHERE ba.scope_id = $1::uuid
     ORDER BY ba.period_key ASC, ba.budget_id ASC, ba.threshold ASC, ba.id ASC`,
    [scopeId],
  );

  type ExistingAlertRow = {
    id: string;
    workspace_id: string;
    scope_id: string;
    visibility: Visibility;
    budget_id: string;
    period_key: string;
    threshold: number;
    spent_minor: string;
    effective_limit_minor: string;
    budget_starts_on: Day;
  };

  const existingAlerts = alertsRes.rows as unknown as ExistingAlertRow[];
  if (existingAlerts.length === 0) {
    return { deletedAlerts: 0, updatedAlerts: 0 };
  }

  const view: View = existingAlerts[0]!.visibility === "private" ? "mine" : "ours";

  // Group alerts by representative evaluation day so each distinct period is evaluated once
  const alertsByEvalDay = new Map<Day, ExistingAlertRow[]>();
  for (const alert of existingAlerts) {
    const repDay = representativeDayForBudgetPeriodKey(
      alert.period_key,
      alert.budget_starts_on,
    );
    if (repDay === null) continue;
    // Any period ending before earliestDay cannot be affected (even via rollover),
    // while periods containing or after earliestDay may change directly or via rollover carry.
    const list = alertsByEvalDay.get(repDay) ?? [];
    list.push(alert);
    alertsByEvalDay.set(repDay, list);
  }

  let deletedAlerts = 0;
  let updatedAlerts = 0;

  for (const [evalDay, dayAlerts] of alertsByEvalDay.entries()) {
    const evaluation = await evaluateBudgets(tx, view, evalDay, {
      scopeIds: [scopeId],
      persistAlerts: false,
      includeArchived: true,
    });
    const byBudgetAndPeriod = new Map<string, EvaluatedBudget>();
    for (const evaluated of evaluation.budgets) {
      byBudgetAndPeriod.set(`${evaluated.id}:${evaluated.periodKey}`, evaluated);
    }

    for (const alert of dayAlerts) {
      const evaluated = byBudgetAndPeriod.get(
        `${alert.budget_id}:${alert.period_key}`,
      );
      if (
        evaluated &&
        compareIsoDays(evaluated.periodTo, earliestDay) <= 0
      ) {
        // Strictly earlier period unaffected by rollback on or after earliestDay
        continue;
      }

      const stillCrossed =
        evaluated !== undefined &&
        evaluated.activeInPeriod &&
        evaluated.crossedThresholds.includes(
          Number(alert.threshold) as BudgetThreshold,
        );

      if (!stillCrossed) {
        const del = await client.query(
          `DELETE FROM public.budget_alerts
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           RETURNING id`,
          [alert.workspace_id, alert.scope_id, alert.id],
        );
        deletedAlerts += del.rows.length;
      } else if (
        BigInt(alert.spent_minor) !== evaluated.spentMinor ||
        BigInt(alert.effective_limit_minor) !== evaluated.effectiveLimitMinor
      ) {
        const upd = await client.query(
          `UPDATE public.budget_alerts
           SET spent_minor = $4::bigint,
               effective_limit_minor = $5::bigint,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           RETURNING id`,
          [
            alert.workspace_id,
            alert.scope_id,
            alert.id,
            evaluated.spentMinor.toString(10),
            evaluated.effectiveLimitMinor.toString(10),
          ],
        );
        updatedAlerts += upd.rows.length;
      }
    }
  }

  return { deletedAlerts, updatedAlerts };
}
