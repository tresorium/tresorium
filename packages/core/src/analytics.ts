import {
  allocateLargestRemainder,
  type CategoryKind,
  type LedgerTx,
} from "./ledger.js";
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
import { TYPICAL_SPEND_CALC_VERSION } from "./projects.js";
import type {
  CalculationReport,
  CalculationReportSource,
  Period,
} from "./reports.js";
import {
  type Day,
  ForbiddenError,
  type Id,
  isUuid,
  NotFoundError,
  ValidationError,
  VIEWS,
  type View,
  type Visibility,
} from "./types.js";

export const MAX_TREND_MONTHS = 60;

const VIEW_SET: ReadonlySet<string> = new Set(VIEWS);

export function isView(value: unknown): value is View {
  return typeof value === "string" && VIEW_SET.has(value);
}

export function assertView(value: unknown): View {
  if (!isView(value)) {
    throw new ValidationError(
      `Invalid view scope "${String(value)}": expected one of mine, ours, all`,
      { code: "INVALID_VIEW" },
    );
  }
  return value;
}

export interface PeriodRange {
  readonly from: Day;
  readonly to: Day;
}

export interface ReportOptions {
  /** Optional explicit date for current account balances (defaults to workspace today). */
  readonly balanceAsOf?: Day;
  /**
   * Optional pre-resolved visible scope IDs (e.g. from `visibleScopes(tx, view)`).
   * Always validated against caller's RLS-visible scopes for `view` so it can
   * strictly narrow — never widen — PostgreSQL RLS.
   */
  readonly scopeIds?: readonly Id[];
  /**
   * Cautious personal-expense perspective (§12.2): keeps unrepaid shared-expense
   * receivables in own consumption until actual repayment, while still excluding
   * private loan principals (`lent` / `borrowed`) from consumption and income.
   */
  readonly cautious?: boolean;
  /**
   * Optional transaction IDs to exclude from aggregation and account balances
   * (used strictly by read-only AI/MCP views to isolate guardian-only child
   * allowance transactions without altering normal ledger accounting).
   */
  readonly excludeTransactionIds?: readonly Id[];
}

export interface DrillDownFilter {
  readonly view: View;
  readonly from: Day;
  readonly to: Day;
  readonly categoryId: Id | null;
  readonly uncategorized?: boolean;
  readonly direction?: "inflow" | "outflow";
}

export interface CategoryGroupReport {
  readonly key: string;
  readonly categoryId: Id | null;
  readonly parentCategoryId: Id | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly amountMinor: bigint;
  readonly directAmountMinor: bigint;
  readonly shareBps: number | null;
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
  readonly children: readonly CategoryGroupReport[];
  readonly drillDown: DrillDownFilter | null;
}

export type SankeyNodeKind =
  | "income"
  | "refund_inflow"
  | "deficit"
  | "pool"
  | "expense"
  | "transfer_fees"
  | "savings";

export interface SankeyNode {
  readonly id: string;
  readonly label: string;
  readonly kind: SankeyNodeKind;
  readonly categoryId: Id | null;
  readonly parentCategoryId: Id | null;
  readonly isUncategorized: boolean;
  readonly isDirectLeaf: boolean;
  readonly depth: number;
  readonly amountMinor: bigint;
  readonly shareBps: number | null;
  readonly drillDown: DrillDownFilter | null;
}

export type SankeyFlowKind =
  | "inflow"
  | "deficit"
  | "outflow"
  | "subcategory"
  | "savings";

export interface SankeyFlow {
  readonly source: string;
  readonly target: string;
  readonly amountMinor: bigint;
  /** Strictly positive normalized weight for chart proportion scaling; display labels ALWAYS use `amountMinor`. */
  readonly normalizedWeight: number;
  readonly kind: SankeyFlowKind;
  readonly categoryId: Id | null;
  readonly drillDown: DrillDownFilter | null;
}

export interface AccountBalanceSummary {
  readonly accountId: Id;
  readonly name: string;
  readonly kind: string;
  readonly visibility: Visibility;
  readonly currency: SupportedCurrency;
  readonly balanceMinor: bigint;
  readonly baseCurrency: SupportedCurrency;
  readonly baseBalanceMinor: bigint | null;
  readonly fxAsOf: Day | null;
}

export interface CurrencyBalanceTotal {
  readonly currency: SupportedCurrency;
  readonly totalMinor: bigint;
  readonly accountCount: number;
  readonly baseTotalMinor: bigint | null;
}

export interface Report {
  readonly view: View;
  readonly from: Day;
  readonly to: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly income: bigint;
  readonly expense: bigint;
  readonly net: bigint;
  /** Economic/own consumption totals explicitly separated from raw bank cashflow. */
  readonly economicExpense: bigint;
  readonly economicNet: bigint;
  /** Non-cash dated personal-claim write-offs booked as economic cost in the period. */
  readonly writeOffExpense: bigint;
  /** True raw bank cashflow totals (before personal-loan/settlement separation and excluding non-cash write-offs). */
  readonly bankIncome: bigint;
  readonly bankExpense: bigint;
  readonly bankNet: bigint;
  readonly bankSavings: bigint;
  readonly bankDeficit: bigint;
  readonly bankGroups: readonly CategoryGroupReport[];
  readonly bankNodes: readonly SankeyNode[];
  readonly bankFlows: readonly SankeyFlow[];
  readonly savings: bigint;
  readonly deficit: bigint;
  /** Total inflow into the central pool: `income + deficit`. Always equals `outflow`. */
  readonly inflow: bigint;
  /** Total outflow from the central pool: `expense + savings`. Always equals `inflow`. */
  readonly outflow: bigint;
  readonly transferFees: bigint;
  readonly transferVolume: bigint;
  readonly groups: readonly CategoryGroupReport[];
  readonly nodes: readonly SankeyNode[];
  readonly flows: readonly SankeyFlow[];
  /** Current account balances strictly separated from period cashflow. */
  readonly balanceAsOf: Day;
  readonly accountBalances: readonly AccountBalanceSummary[];
  readonly balancesByCurrency: readonly CurrencyBalanceTotal[];
  /** Active visible accounts whose opening balance is intentionally unknown (excluded from balances). */
  readonly unknownBalanceAccountIds?: readonly Id[];
}

export interface MetricComparison {
  readonly referenceMinor: bigint;
  readonly currentMinor: bigint;
  readonly deltaMinor: bigint;
  /** Integer basis points (`10000` = `+100.00%`), or `null` whenever `referenceMinor === 0n`. */
  readonly deltaPercentBps: number | null;
}

export interface CategoryComparisonRow {
  readonly key: string;
  readonly categoryId: Id | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
  readonly referenceMinor: bigint;
  readonly currentMinor: bigint;
  readonly deltaMinor: bigint;
  readonly deltaPercentBps: number | null;
  readonly referenceShareBps: number | null;
  readonly currentShareBps: number | null;
}

export interface PeriodComparison {
  readonly view: View;
  readonly baseCurrency: SupportedCurrency;
  readonly periodA: PeriodRange;
  readonly periodB: PeriodRange;
  readonly reportA: Report;
  readonly reportB: Report;
  readonly totals: {
    readonly income: MetricComparison;
    readonly expense: MetricComparison;
    readonly net: MetricComparison;
    readonly savings: MetricComparison;
    readonly deficit: MetricComparison;
  };
  readonly categories: readonly CategoryComparisonRow[];
}

export interface MonthlyCategoryBreakdown {
  readonly key: string;
  readonly categoryId: Id | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
  readonly amountMinor: bigint;
  readonly shareBps: number | null;
}

export interface MonthlyTrendPoint {
  readonly month: string;
  readonly from: Day;
  readonly to: Day;
  readonly income: bigint;
  readonly expense: bigint;
  readonly net: bigint;
  readonly savings: bigint;
  readonly deficit: bigint;
  readonly transferFees: bigint;
  readonly momIncomeDeltaPercentBps: number | null;
  readonly momExpenseDeltaPercentBps: number | null;
  readonly categories: readonly MonthlyCategoryBreakdown[];
}

export interface TrendReport {
  readonly view: View;
  readonly from: Day;
  readonly to: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly months: readonly MonthlyTrendPoint[];
  readonly summary: Report;
}

interface NativePlainDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  add(duration: { readonly months?: number; readonly years?: number }): NativePlainDate;
  toString(): string;
}

interface NativeTemporalNamespace {
  readonly PlainDate: {
    from(isoDay: string): NativePlainDate;
    compare(a: NativePlainDate, b: NativePlainDate): number;
  };
}

function getOptionalTemporalPlainDate(): NativeTemporalNamespace["PlainDate"] | null {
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

/**
 * Validates a half-open calendar interval `[from, to)` requiring `from < to`.
 * Rejects invalid dates or `from >= to` with `422 INVALID_DATE_RANGE`.
 */
export function assertHalfOpenRange(from: Day, to: Day): PeriodRange {
  const normalizedFrom = assertIsoDay(from);
  const normalizedTo = assertIsoDay(to);
  if (compareIsoDays(normalizedFrom, normalizedTo) >= 0) {
    throw new ValidationError(
      `Invalid half-open date range [${normalizedFrom}, ${normalizedTo}): from must be strictly before to`,
      {
        code: "INVALID_DATE_RANGE",
        details: { from: normalizedFrom, to: normalizedTo },
      },
    );
  }
  return { from: normalizedFrom, to: normalizedTo };
}

function formatYearMonth(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

function firstDayOfMonth(year: number, month: number): Day {
  return `${formatYearMonth(year, month)}-01`;
}

function nextYearMonth(year: number, month: number): { year: number; month: number } {
  if (month === 12) {
    return { year: year + 1, month: 1 };
  }
  return { year, month: month + 1 };
}

/**
 * Splits a validated half-open interval `[from, to)` into calendar-month buckets
 * intersected with `[from, to)`.
 */
export function listMonthlyBuckets(
  from: Day,
  to: Day,
  maxMonths = MAX_TREND_MONTHS,
): Array<{ readonly month: string; readonly from: Day; readonly to: Day }> {
  const range = assertHalfOpenRange(from, to);
  let curYear = Number.parseInt(range.from.slice(0, 4), 10);
  let curMonth = Number.parseInt(range.from.slice(5, 7), 10);

  const buckets: Array<{
    readonly month: string;
    readonly from: Day;
    readonly to: Day;
  }> = [];

  while (true) {
    const monthStart = firstDayOfMonth(curYear, curMonth);
    const next = nextYearMonth(curYear, curMonth);
    const monthEnd = firstDayOfMonth(next.year, next.month);

    const bucketFrom = compareIsoDays(monthStart, range.from) < 0 ? range.from : monthStart;
    const bucketTo = compareIsoDays(monthEnd, range.to) > 0 ? range.to : monthEnd;

    if (compareIsoDays(bucketFrom, bucketTo) < 0) {
      buckets.push({
        month: formatYearMonth(curYear, curMonth),
        from: bucketFrom,
        to: bucketTo,
      });
      if (buckets.length > maxMonths) {
        throw new ValidationError(
          `Trend range cannot exceed ${maxMonths} months`,
          { code: "DATE_RANGE_TOO_LARGE", details: { maxMonths } },
        );
      }
    }

    if (compareIsoDays(monthEnd, range.to) >= 0) {
      break;
    }
    curYear = next.year;
    curMonth = next.month;
  }

  return buckets;
}

/**
 * Computes exact share in integer basis points (`0..10000`, where `10000` = `100.00%`).
 * Returns `null` when `total <= 0n`.
 */
export function computeShareBps(part: bigint, total: bigint): number | null {
  assertPgBigInt(part, "computeShareBps part");
  assertPgBigInt(total, "computeShareBps total");
  if (total <= 0n) {
    return null;
  }
  const absPart = part < 0n ? -part : part;
  if (absPart * 10000n > BigInt(Number.MAX_SAFE_INTEGER) * total) {
    return null;
  }
  const bps = roundRatio(part * 10000n, total);
  const asNum = Number(bps);
  return Number.isSafeInteger(asNum) ? asNum : null;
}

/**
 * Computes exact percentage delta in integer basis points (`10000` = `+100.00%`)
 * relative to `reference`. Strictly returns `null` when `reference === 0n`
 * ("Zero w miesiącu odniesienia -> brak procentu").
 */
export function computeDeltaPercentBps(
  reference: bigint,
  current: bigint,
): number | null {
  assertPgBigInt(reference, "computeDeltaPercentBps reference");
  assertPgBigInt(current, "computeDeltaPercentBps current");
  if (reference === 0n) {
    return null;
  }
  const delta = current - reference;
  const absDelta = delta < 0n ? -delta : delta;
  const absRef = reference < 0n ? -reference : reference;
  if (absDelta * 10000n > BigInt(Number.MAX_SAFE_INTEGER) * absRef) {
    return null;
  }
  const bps = roundRatio(delta * 10000n, absRef);
  if (
    bps > BigInt(Number.MAX_SAFE_INTEGER) ||
    bps < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    return null;
  }
  return Number(bps);
}

/**
 * Computes a strictly positive normalized chart weight (`0.01..10000`) from exact
 * `bigint` ratios so charting engines never suffer IEEE-754 overflow or precision
 * collapse on large minor-unit integers. Display labels ALWAYS format `amountMinor`.
 */
export function computeNormalizedWeight(
  amountMinor: bigint,
  totalFlowMinor: bigint,
): number {
  if (amountMinor <= 0n || totalFlowMinor <= 0n) {
    return 0;
  }
  const scaled = roundRatio(amountMinor * 1_000_000n, totalFlowMinor);
  const weight = Number(scaled) / 100;
  if (!Number.isFinite(weight) || weight <= 0) {
    return 0.01;
  }
  return Math.max(0.01, weight);
}

export interface BuildSankeyInput {
  readonly view: View;
  readonly from: Day;
  readonly to: Day;
  readonly incomeGroups: readonly CategoryGroupReport[];
  readonly expenseGroups: readonly CategoryGroupReport[];
  readonly income: bigint;
  readonly expense: bigint;
}

export interface BuiltSankeyGraph {
  readonly savings: bigint;
  readonly deficit: bigint;
  readonly inflow: bigint;
  readonly outflow: bigint;
  readonly nodes: readonly SankeyNode[];
  readonly flows: readonly SankeyFlow[];
}

/**
 * Pure deterministic Sankey graph builder enforcing:
 * - Exact flow conservation (`inflow = income + deficit === expense + savings = outflow`)
 * - Deficit financing source node on the left when `expense > income`
 * - Savings sink node on the right when `income > expense`
 * - Strictly positive edges (`amountMinor > 0n`), zero duplicate edges, strict DAG
 * - No double-counted parent categories (parents with direct + child amounts emit a dedicated direct leaf)
 */
export function buildSankeyGraph(input: BuildSankeyInput): BuiltSankeyGraph {
  const income = assertPgBigInt(input.income, "sankey income");
  const expense = assertPgBigInt(input.expense, "sankey expense");
  if (income < 0n || expense < 0n) {
    throw new ValidationError("Sankey income and expense must be non-negative", {
      code: "INVALID_SANKEY_TOTALS",
    });
  }

  const savings = income >= expense ? income - expense : 0n;
  const deficit = expense > income ? expense - income : 0n;
  const inflow = assertPgBigInt(income + deficit, "sankey inflow");
  const outflow = assertPgBigInt(expense + savings, "sankey outflow");

  if (inflow === 0n && outflow === 0n) {
    return {
      savings: 0n,
      deficit: 0n,
      inflow: 0n,
      outflow: 0n,
      nodes: [],
      flows: [],
    };
  }

  const hasIncomeChildren = input.incomeGroups.some(
    (g) => g.amountMinor > 0n && g.children.some((c) => c.amountMinor > 0n),
  );
  const incomeLeafDepth = 0;
  const incomeRootDepth = hasIncomeChildren ? 1 : 0;
  const poolDepth = incomeRootDepth + 1;
  const expenseRootDepth = poolDepth + 1;
  const expenseLeafDepth = expenseRootDepth + 1;

  const nodes: SankeyNode[] = [];
  const flows: SankeyFlow[] = [];
  const seenNodes = new Set<string>();

  const pushNode = (node: SankeyNode): void => {
    if (seenNodes.has(node.id)) return;
    seenNodes.add(node.id);
    nodes.push(node);
  };

  const pushFlow = (
    source: string,
    target: string,
    amountMinor: bigint,
    kind: SankeyFlowKind,
    categoryId: Id | null,
    drillDown: DrillDownFilter | null,
  ): void => {
    if (amountMinor <= 0n) return;
    flows.push({
      source,
      target,
      amountMinor,
      normalizedWeight: computeNormalizedWeight(amountMinor, inflow),
      kind,
      categoryId,
      drillDown,
    });
  };

  // Left side: Income sources (+ optional 2-level income subcategories)
  for (const group of input.incomeGroups) {
    if (group.amountMinor <= 0n) continue;
    const nodeKind: SankeyNodeKind = group.isRefundSurplus
      ? "refund_inflow"
      : "income";
    const positiveChildren = group.children.filter((c) => c.amountMinor > 0n);

    pushNode({
      id: group.key,
      label: group.name,
      kind: nodeKind,
      categoryId: group.categoryId,
      parentCategoryId: group.parentCategoryId,
      isUncategorized: group.isUncategorized,
      isDirectLeaf: false,
      depth: incomeRootDepth,
      amountMinor: group.amountMinor,
      shareBps: computeShareBps(group.amountMinor, inflow),
      drillDown: group.drillDown,
    });

    if (positiveChildren.length > 0) {
      for (const child of positiveChildren) {
        pushNode({
          id: child.key,
          label: child.name,
          kind: child.isRefundSurplus ? "refund_inflow" : "income",
          categoryId: child.categoryId,
          parentCategoryId: group.categoryId,
          isUncategorized: child.isUncategorized,
          isDirectLeaf: false,
          depth: incomeLeafDepth,
          amountMinor: child.amountMinor,
          shareBps: computeShareBps(child.amountMinor, inflow),
          drillDown: child.drillDown,
        });
        pushFlow(
          child.key,
          group.key,
          child.amountMinor,
          "subcategory",
          child.categoryId,
          child.drillDown,
        );
      }

      if (group.directAmountMinor > 0n) {
        const directId = `${group.key}:direct`;
        pushNode({
          id: directId,
          label: `${group.name} (direct)`,
          kind: nodeKind,
          categoryId: group.categoryId,
          parentCategoryId: group.categoryId,
          isUncategorized: false,
          isDirectLeaf: true,
          depth: incomeLeafDepth,
          amountMinor: group.directAmountMinor,
          shareBps: computeShareBps(group.directAmountMinor, inflow),
          drillDown: group.drillDown,
        });
        pushFlow(
          directId,
          group.key,
          group.directAmountMinor,
          "subcategory",
          group.categoryId,
          group.drillDown,
        );
      }
    }

    pushFlow(
      group.key,
      "pool",
      group.amountMinor,
      "inflow",
      group.categoryId,
      group.drillDown,
    );
  }

  // Deficit financing on left side when expenses exceed income
  if (deficit > 0n) {
    pushNode({
      id: "deficit",
      label: "Deficit financing",
      kind: "deficit",
      categoryId: null,
      parentCategoryId: null,
      isUncategorized: false,
      isDirectLeaf: false,
      depth: incomeRootDepth,
      amountMinor: deficit,
      shareBps: computeShareBps(deficit, inflow),
      drillDown: null,
    });
    pushFlow("deficit", "pool", deficit, "deficit", null, null);
  }

  // Center budget pool node
  pushNode({
    id: "pool",
    label: "Total budget",
    kind: "pool",
    categoryId: null,
    parentCategoryId: null,
    isUncategorized: false,
    isDirectLeaf: false,
    depth: poolDepth,
    amountMinor: inflow,
    shareBps: 10000,
    drillDown: {
      view: input.view,
      from: input.from,
      to: input.to,
      categoryId: null,
    },
  });

  // Right side: Expense root groups (+ optional 2-level subcategories without double-counting parent)
  for (const group of input.expenseGroups) {
    if (group.amountMinor <= 0n) continue;
    const nodeKind: SankeyNodeKind = group.isTransferFees
      ? "transfer_fees"
      : "expense";
    const positiveChildren = group.children.filter((c) => c.amountMinor > 0n);

    pushNode({
      id: group.key,
      label: group.name,
      kind: nodeKind,
      categoryId: group.categoryId,
      parentCategoryId: group.parentCategoryId,
      isUncategorized: group.isUncategorized,
      isDirectLeaf: false,
      depth: expenseRootDepth,
      amountMinor: group.amountMinor,
      shareBps: computeShareBps(group.amountMinor, outflow),
      drillDown: group.drillDown,
    });

    pushFlow(
      "pool",
      group.key,
      group.amountMinor,
      "outflow",
      group.categoryId,
      group.drillDown,
    );

    if (positiveChildren.length > 0) {
      for (const child of positiveChildren) {
        pushNode({
          id: child.key,
          label: child.name,
          kind: "expense",
          categoryId: child.categoryId,
          parentCategoryId: group.categoryId,
          isUncategorized: child.isUncategorized,
          isDirectLeaf: false,
          depth: expenseLeafDepth,
          amountMinor: child.amountMinor,
          shareBps: computeShareBps(child.amountMinor, outflow),
          drillDown: child.drillDown,
        });
        pushFlow(
          group.key,
          child.key,
          child.amountMinor,
          "subcategory",
          child.categoryId,
          child.drillDown,
        );
      }

      if (group.directAmountMinor > 0n) {
        const directId = `${group.key}:direct`;
        pushNode({
          id: directId,
          label: `${group.name} (direct)`,
          kind: "expense",
          categoryId: group.categoryId,
          parentCategoryId: group.categoryId,
          isUncategorized: false,
          isDirectLeaf: true,
          depth: expenseLeafDepth,
          amountMinor: group.directAmountMinor,
          shareBps: computeShareBps(group.directAmountMinor, outflow),
          drillDown: group.drillDown,
        });
        pushFlow(
          group.key,
          directId,
          group.directAmountMinor,
          "subcategory",
          group.categoryId,
          group.drillDown,
        );
      }
    }
  }

  // Savings sink on right side when income exceeds expenses
  if (savings > 0n) {
    pushNode({
      id: "savings",
      label: "Savings",
      kind: "savings",
      categoryId: null,
      parentCategoryId: null,
      isUncategorized: false,
      isDirectLeaf: false,
      depth: expenseRootDepth,
      amountMinor: savings,
      shareBps: computeShareBps(savings, outflow),
      drillDown: null,
    });
    pushFlow("pool", "savings", savings, "savings", null, null);
  }

  return {
    savings,
    deficit,
    inflow,
    outflow,
    nodes,
    flows,
  };
}

function getQueryClient(tx: LedgerTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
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

interface WorkspaceAnalyticsMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
}

interface CategoryRecord {
  readonly id: Id;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parentCategoryId: Id | null;
}

interface RawBucketRow {
  readonly month: string;
  readonly category_id: string | null;
  readonly sign_bucket: "cat" | "pos" | "neg" | "missing";
  readonly net_minor: string;
  readonly has_missing_base_fx: boolean;
}

interface RawTransferMonthRow {
  readonly month: string;
  readonly transfer_fees: string;
  readonly transfer_volume: string;
  readonly has_missing_base_fx: boolean;
}

interface RawAccountBalanceRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly opening_state: string;
  readonly balance_minor: string | null;
}

interface RawQuoteRow {
  readonly from_currency: string;
  readonly effective_day: string;
  readonly rate_n: string;
  readonly rate_d: string;
}

async function loadWorkspaceMeta(
  client: SqlQueryClient,
): Promise<WorkspaceAnalyticsMeta> {
  const res = await client.query(
    `SELECT base_currency, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0] as
    | { base_currency?: string; timezone?: string }
    | undefined;
  if (!row || typeof row.base_currency !== "string") {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: typeof row.timezone === "string" && row.timezone.trim() ? row.timezone : "UTC",
  };
}

async function loadCategoriesMap(
  client: SqlQueryClient,
  scopeIds: readonly Id[],
): Promise<Map<Id, CategoryRecord>> {
  const res = await client.query(
    `SELECT id, name, kind, parent_category_id
     FROM public.categories
     WHERE scope_id = ANY($1::uuid[])`,
    [[...scopeIds]],
  );
  const map = new Map<Id, CategoryRecord>();
  for (const row of res.rows as Array<{
    id: string;
    name: string;
    kind: CategoryKind;
    parent_category_id: string | null;
  }>) {
    map.set(row.id, {
      id: row.id,
      name: row.name,
      kind: row.kind,
      parentCategoryId: row.parent_category_id,
    });
  }
  return map;
}

interface RawEffectiveLineRow {
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly month: string;
  readonly category_id: string | null;
  readonly source_minor: string;
  readonly effective_base_minor: string | null;
}

interface RawLinkedPersonalLoanRow {
  readonly id?: string;
  readonly revision?: string;
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly kind: PersonalLoanKind;
  readonly principal_minor: string;
  readonly repaid_minor?: string;
}

interface RawLinkedPersonalSettlementRow {
  readonly id: string;
  readonly revision: string;
  readonly transaction_id: string;
  readonly claim_kind: PersonalLoanKind;
  readonly amount_minor: string;
}

interface RawPersonalWriteOffRow {
  readonly id: string;
  readonly revision: string;
  readonly claim_kind: PersonalLoanKind;
  readonly settled_on: string;
  readonly month: string;
  readonly settled_claim_minor: string;
  readonly base_minor: string | null;
  readonly currency: string;
  readonly category_id: string | null;
}

interface LoadedCashflowBuckets {
  readonly economicLines: RawBucketRow[];
  readonly bankLines: RawBucketRow[];
  readonly writeOffExpense: bigint;
}

function collapseMutableLinesToBuckets(
  lines: ReadonlyArray<{
    readonly month: string;
    readonly categoryId: Id | null;
    readonly signedBaseMinor: bigint;
  }>,
  options: { readonly directional?: boolean } = {},
): RawBucketRow[] {
  const grouped = new Map<
    string,
    {
      readonly month: string;
      readonly categoryId: Id | null;
      readonly signBucket: "cat" | "pos" | "neg";
      netMinor: bigint;
    }
  >();

  for (const line of lines) {
    if (line.signedBaseMinor === 0n) continue;
    const signBucket: "cat" | "pos" | "neg" =
      !options.directional && line.categoryId !== null
        ? "cat"
        : line.signedBaseMinor >= 0n
          ? "pos"
          : "neg";
    const key = `${line.month}|${line.categoryId ?? ""}|${signBucket}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        month: line.month,
        categoryId: line.categoryId,
        signBucket,
        netMinor: line.signedBaseMinor,
      });
    } else {
      existing.netMinor = assertPgBigInt(
        existing.netMinor + line.signedBaseMinor,
        "adjusted bucket netMinor",
      );
    }
  }

  return [...grouped.values()].map((entry) => ({
    month: entry.month,
    category_id: entry.categoryId,
    sign_bucket: entry.signBucket,
    net_minor: entry.netMinor.toString(10),
    has_missing_base_fx: false,
  }));
}

async function resolveWriteOffBaseMinor(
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

async function loadEffectiveLinesByMonth(
  client: SqlQueryClient,
  scopeIds: readonly Id[],
  from: Day,
  to: Day,
  baseCurrency: SupportedCurrency,
  categories: ReadonlyMap<Id, CategoryRecord>,
  cautious = false,
  excludeTransactionIds: readonly Id[] = [],
): Promise<LoadedCashflowBuckets> {
  if (scopeIds.length === 0) {
    return { economicLines: [], bankLines: [], writeOffExpense: 0n };
  }
  const excludedTxIds = [
    ...new Set(excludeTransactionIds.filter((id) => isUuid(id))),
  ];

  // Check unconditionally (even when `personal_loans` module is disabled) whether any
  // posted ordinary transaction in [from, to) carries linked personal_loans claims,
  // linked personal_settlements repayments, or dated personal_settlements write-offs.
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

  const rawLoans = loansRes.rows as unknown as RawLinkedPersonalLoanRow[];
  const activeLoans: PersonalLoanLineAdjustmentInput[] = [];
  for (const row of rawLoans) {
    const repaidMinor = assertPgBigInt(
      BigInt(row.repaid_minor ?? "0"),
      "personal loan repaid_minor",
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
        "personal loan principal_minor",
      ),
      repaidMinor,
    });
  }

  const txSettleRes = await client.query(
    `SELECT
       ps.id::text AS id,
       ps.revision::text AS revision,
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
  const rawTxSettlements =
    txSettleRes.rows as unknown as RawLinkedPersonalSettlementRow[];
  const activeTxSettlements: PersonalSettlementLineAdjustmentInput[] =
    rawTxSettlements.map((r) => ({
      transactionId: r.transaction_id,
      claimKind: r.claim_kind,
      amountMinor: assertPgBigInt(
        BigInt(r.amount_minor),
        "personal settlement amount_minor",
      ),
    }));

  const writeOffRes = await client.query(
    `SELECT
       ps.id::text AS id,
       ps.revision::text AS revision,
       pl.kind AS claim_kind,
       to_char(ps.settled_on, 'YYYY-MM-DD') AS settled_on,
       to_char(ps.settled_on, 'YYYY-MM') AS month,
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
       AND ps.settled_on >= $2::date
       AND ps.settled_on < $3::date
     ORDER BY ps.settled_on ASC, ps.id ASC`,
    [[...scopeIds], from, to],
  );
  const rawWriteOffs = (
    writeOffRes.rows as unknown as RawPersonalWriteOffRow[]
  ).filter((wo) => !cautious || wo.claim_kind === "lent");

  // Unconditionally exclude refundable rental deposits (received / refunded) and
  // pass-through tenant utility reimbursements from ordinary income/expense analytics
  // even when the `asset_costs` module is disabled (M3v2-31).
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
  const rawRentalDeposits = rentalDepositsRes.rows as unknown as ReadonlyArray<{
    readonly transaction_id: Id;
    readonly kind: "received" | "refunded";
    readonly minor: string;
  }>;
  const activeRentalDepositAdjustments: PersonalSettlementLineAdjustmentInput[] =
    rawRentalDeposits.map((r) => ({
      transactionId: r.transaction_id,
      // received = inflow to deduct from positive lines ('lent' -> 'borrowed' slot in applyPersonalSettlementAdjustmentsToLines);
      // refunded = outflow to deduct from negative lines ('borrowed' -> 'lent' slot).
      claimKind: r.kind === "refunded" ? "borrowed" : "lent",
      amountMinor: assertPgBigInt(BigInt(r.minor), "rental_deposits.minor"),
    }));

  const passThroughReceiptsRes = await client.query(
    `SELECT
       rr.transaction_id::text AS transaction_id,
       rr.split_id::text AS split_id,
       rr.minor::text AS minor
     FROM public.rent_receipts AS rr
     JOIN public.transactions AS t
       ON t.workspace_id = rr.workspace_id
      AND t.scope_id = rr.scope_id
      AND t.id = rr.transaction_id
     WHERE rr.scope_id = ANY($1::uuid[])
       AND rr.classification = 'pass_through'
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
       AND t.booked_on >= $2::date
       AND t.booked_on < $3::date
       AND NOT (t.id = ANY($4::uuid[]))
     ORDER BY rr.id ASC`,
    [[...scopeIds], from, to, excludedTxIds],
  );
  const rawPassThroughReceipts =
    passThroughReceiptsRes.rows as unknown as ReadonlyArray<{
      readonly transaction_id: Id;
      readonly split_id: Id | null;
      readonly minor: string;
    }>;
  const activePassThroughAdjustments: PersonalLoanLineAdjustmentInput[] =
    rawPassThroughReceipts.map((r) => ({
      transactionId: r.transaction_id,
      splitId: r.split_id,
      kind: "borrowed", // inflow deduction on positive line / split
      principalMinor: assertPgBigInt(BigInt(r.minor), "rent_receipts.minor"),
    }));

  if (
    activeLoans.length === 0 &&
    activeTxSettlements.length === 0 &&
    rawWriteOffs.length === 0 &&
    activeRentalDepositAdjustments.length === 0 &&
    activePassThroughAdjustments.length === 0
  ) {
    const res = await client.query(
      `WITH eligible_tx AS (
         SELECT
           t.id,
           t.workspace_id,
           t.scope_id,
           to_char(t.booked_on, 'YYYY-MM') AS month,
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
           AND NOT (t.id = ANY($5::uuid[]))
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
           et.month,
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
           et.month,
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
         month,
         category_id,
         CASE
           WHEN effective_base_minor IS NULL THEN 'missing'
           WHEN effective_base_minor >= 0 THEN 'pos'
           ELSE 'neg'
         END AS sign_bucket,
         COALESCE(SUM(effective_base_minor), 0)::text AS net_minor,
         BOOL_OR(effective_base_minor IS NULL) AS has_missing_base_fx
       FROM effective_lines
       GROUP BY 1, 2, 3`,
      [[...scopeIds], from, to, baseCurrency, excludedTxIds],
    );

    const rows = res.rows as unknown as RawBucketRow[];
    if (rows.some((row) => row.has_missing_base_fx)) {
      throw new ValidationError(
        "Foreign-currency transaction is missing a frozen base-currency FX conversion",
        { code: "MISSING_BASE_FX" },
      );
    }
    return { economicLines: rows, bankLines: rows, writeOffExpense: 0n };
  }

  // Line-level path when at least one active personal-loan adjustment applies
  const lineRes = await client.query(
    `WITH eligible_tx AS (
       SELECT
         t.id,
         t.workspace_id,
         t.scope_id,
         to_char(t.booked_on, 'YYYY-MM') AS month,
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
         AND NOT (t.id = ANY($5::uuid[]))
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
     )
     SELECT
       transaction_id,
       split_id,
       month,
       category_id,
       source_minor,
       effective_base_minor
     FROM (
       SELECT
         et.id::text AS transaction_id,
         NULL::text AS split_id,
         et.month,
         et.category_id::text AS category_id,
         et.source_minor::text AS source_minor,
         et.effective_base_minor::text AS effective_base_minor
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
         et.id::text AS transaction_id,
         s.id::text AS split_id,
         et.month,
         s.category_id::text AS category_id,
         s.amount_minor::text AS source_minor,
         CASE
           WHEN et.effective_base_minor IS NULL THEN NULL
           ELSE s.base_amount_minor::text
         END AS effective_base_minor
       FROM eligible_tx AS et
       JOIN public.splits AS s
         ON s.workspace_id = et.workspace_id
        AND s.scope_id = et.scope_id
        AND s.transaction_id = et.id
     ) AS effective_lines
     ORDER BY transaction_id ASC, split_id ASC NULLS FIRST`,
    [[...scopeIds], from, to, baseCurrency, excludedTxIds],
  );

  const rawLines = lineRes.rows as unknown as RawEffectiveLineRow[];
  const mutableLines: Array<{
    readonly transactionId: Id;
    readonly splitId: Id | null;
    readonly month: string;
    readonly categoryId: Id | null;
    sourceMinor: bigint;
    signedBaseMinor: bigint;
  }> = [];

  for (const row of rawLines) {
    if (row.effective_base_minor === null) {
      throw new ValidationError(
        "Foreign-currency transaction is missing a frozen base-currency FX conversion",
        { code: "MISSING_BASE_FX" },
      );
    }
    const cat = row.category_id ? categories.get(row.category_id) : undefined;
    if (cat?.kind === "transfer") {
      continue;
    }
    mutableLines.push({
      transactionId: row.transaction_id,
      splitId: row.split_id,
      month: row.month,
      categoryId: row.category_id,
      sourceMinor: assertPgBigInt(BigInt(row.source_minor), "line source_minor"),
      signedBaseMinor: assertPgBigInt(
        BigInt(row.effective_base_minor),
        "line effective_base_minor",
      ),
    });
  }

  // Preserve exact directional bank ledger buckets BEFORE personal-loan/settlement adjustments & write-offs
  const bankLines = collapseMutableLinesToBuckets(mutableLines, {
    directional: true,
  });

  applyPersonalLoanAdjustmentsToLines(mutableLines, activeLoans, { cautious });
  applyPersonalSettlementAdjustmentsToLines(mutableLines, activeTxSettlements);
  if (activeRentalDepositAdjustments.length > 0) {
    applyPersonalSettlementAdjustmentsToLines(
      mutableLines,
      activeRentalDepositAdjustments,
    );
  }
  if (activePassThroughAdjustments.length > 0) {
    applyPersonalLoanAdjustmentsToLines(
      mutableLines,
      activePassThroughAdjustments,
      { cautious: false },
    );
  }

  let writeOffExpense = 0n;
  for (const wo of rawWriteOffs) {
    const settledClaimMinor = assertPgBigInt(
      BigInt(wo.settled_claim_minor),
      "write_off settled_claim_minor",
    );
    const baseWriteOff =
      wo.base_minor !== null
        ? assertPgBigInt(BigInt(wo.base_minor), "write_off base_minor")
        : await resolveWriteOffBaseMinor(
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
    writeOffExpense = assertPgBigInt(
      writeOffExpense + baseWriteOff,
      "writeOffExpense sum",
    );
    mutableLines.push({
      transactionId: wo.id,
      splitId: null,
      month: wo.month,
      categoryId: wo.category_id,
      sourceMinor: -settledClaimMinor,
      signedBaseMinor: -baseWriteOff,
    });
  }

  return {
    economicLines: collapseMutableLinesToBuckets(mutableLines),
    bankLines,
    writeOffExpense,
  };
}

async function loadConfirmedTransfersByMonth(
  client: SqlQueryClient,
  scopeIds: readonly Id[],
  from: Day,
  to: Day,
  baseCurrency: SupportedCurrency,
  excludeTransactionIds: readonly Id[] = [],
): Promise<Map<string, { readonly fees: bigint; readonly volume: bigint }>> {
  const excludedTxIds = [
    ...new Set(excludeTransactionIds.filter((id) => isUuid(id))),
  ];
  const res = await client.query(
    `SELECT
       to_char(lt.booked_on, 'YYYY-MM') AS month,
       COALESCE(
         SUM(
           CASE
             WHEN tp.fee_minor IS NOT NULL AND tp.fee_minor > 0
             THEN tp.fee_minor
             ELSE 0
           END
         ),
         0
       )::text AS transfer_fees,
       COALESCE(
         SUM(
           ABS(
             CASE
               WHEN lt.base_amount_minor IS NOT NULL THEN lt.base_amount_minor
               WHEN lt.currency = $4::text THEN lt.amount_minor
               ELSE NULL
             END
           )
         ),
         0
       )::text AS transfer_volume,
       BOOL_OR(lt.base_amount_minor IS NULL AND lt.currency <> $4::text) AS has_missing_base_fx
     FROM public.transfer_pairs AS tp
     JOIN public.transactions AS lt
       ON lt.workspace_id = tp.workspace_id
      AND lt.scope_id = tp.scope_id
      AND lt.id = tp.left_transaction_id
      AND lt.status = 'posted'
      AND lt.voided_at IS NULL
      AND lt.posting_kind = 'ordinary' AND lt.owner_transfer = false
     JOIN public.transactions AS rt
       ON rt.workspace_id = tp.workspace_id
      AND rt.scope_id = tp.scope_id
      AND rt.id = tp.right_transaction_id
      AND rt.status = 'posted'
      AND rt.voided_at IS NULL
      AND rt.posting_kind = 'ordinary' AND rt.owner_transfer = false
     WHERE tp.status = 'confirmed'
       AND tp.scope_id = ANY($1::uuid[])
       AND lt.booked_on >= $2::date
       AND lt.booked_on < $3::date
       AND NOT (lt.id = ANY($5::uuid[]))
       AND NOT (rt.id = ANY($5::uuid[]))
     GROUP BY 1`,
    [[...scopeIds], from, to, baseCurrency, excludedTxIds],
  );

  const map = new Map<string, { readonly fees: bigint; readonly volume: bigint }>();
  for (const row of res.rows as unknown as RawTransferMonthRow[]) {
    if (row.has_missing_base_fx) {
      throw new ValidationError(
        "Foreign-currency transfer is missing a frozen base-currency FX conversion",
        { code: "MISSING_BASE_FX" },
      );
    }
    map.set(row.month, {
      fees: assertPgBigInt(BigInt(row.transfer_fees), "transfer_fees"),
      volume: assertPgBigInt(BigInt(row.transfer_volume), "transfer_volume"),
    });
  }
  return map;
}

async function loadCurrentAccountBalances(
  client: SqlQueryClient,
  scopeIds: readonly Id[],
  balanceAsOf: Day,
  baseCurrency: SupportedCurrency,
  excludeTransactionIds: readonly Id[] = [],
): Promise<{
  readonly accountBalances: readonly AccountBalanceSummary[];
  readonly balancesByCurrency: readonly CurrencyBalanceTotal[];
  readonly unknownBalanceAccountIds: readonly Id[];
}> {
  const excludedTxIds = [
    ...new Set(excludeTransactionIds.filter((id) => isUuid(id))),
  ];
  const accRes = await client.query(
    `SELECT
       a.id,
       a.name,
       a.kind,
       a.visibility,
       a.currency,
       a.opening_state,
       CASE
         WHEN a.opening_state = 'unknown' THEN NULL
         WHEN $2::date < a.opening_balance_on THEN 0::bigint
         ELSE a.opening_balance_minor + COALESCE(
           (
             SELECT SUM(t.amount_minor)
             FROM public.transactions AS t
             WHERE t.workspace_id = a.workspace_id
               AND t.scope_id = a.scope_id
               AND t.account_id = a.id
               AND t.status = 'posted'
               AND t.voided_at IS NULL
               AND t.booked_on >= a.opening_balance_on
               AND t.booked_on <= $2::date
               AND NOT (t.id = ANY($3::uuid[]))
           ),
           0::bigint
         )
       END::text AS balance_minor
     FROM public.accounts AS a
     WHERE a.archived_at IS NULL
       AND a.scope_id = ANY($1::uuid[])
     ORDER BY a.created_at ASC, a.id ASC`,
    [[...scopeIds], balanceAsOf, excludedTxIds],
  );

  const allRows = accRes.rows as unknown as RawAccountBalanceRow[];
  const unknownBalanceAccountIds: Id[] = [];
  const rows: RawAccountBalanceRow[] = [];
  for (const row of allRows) {
    if (row.opening_state === "unknown" || row.balance_minor === null) {
      unknownBalanceAccountIds.push(row.id);
    } else {
      rows.push(row);
    }
  }
  const foreignCurrencies = new Set<SupportedCurrency>();
  for (const row of rows) {
    const ccy = normalizeCurrency(row.currency);
    if (ccy !== baseCurrency) {
      foreignCurrencies.add(ccy);
    }
  }

  const quoteByCurrency = new Map<
    SupportedCurrency,
    { readonly effectiveDay: Day; readonly rateN: bigint; readonly rateD: bigint }
  >();

  if (foreignCurrencies.size > 0) {
    const foreignList = [...foreignCurrencies];
    const instruments: string[] = [];
    for (const ccy of foreignList) {
      instruments.push(`${ccy}/${baseCurrency}`, ccy);
    }

    const mqRes = await client.query(
      `SELECT DISTINCT ON (from_currency)
         from_currency,
         effective_day::text AS effective_day,
         value_n::text AS rate_n,
         value_d::text AS rate_d
       FROM (
         SELECT
           CASE
             WHEN position('/' in instrument) > 0
             THEN split_part(upper(instrument), '/', 1)
             ELSE upper(instrument)
           END AS from_currency,
           effective_day,
           quoted_at,
           value_n,
           value_d
         FROM public.market_quotes
         WHERE currency = $1::text
           AND instrument = ANY($2::text[])
           AND basis = 'fixing'
           AND is_current = true
           AND interval = '1day'
           AND effective_day <= $3::date
       ) AS q
       WHERE from_currency = ANY($4::text[])
       ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
      [baseCurrency, instruments, balanceAsOf, foreignList],
    );

    for (const qRow of mqRes.rows as unknown as RawQuoteRow[]) {
      const ccy = normalizeCurrency(qRow.from_currency);
      quoteByCurrency.set(ccy, {
        effectiveDay: assertIsoDay(String(qRow.effective_day).slice(0, 10)),
        rateN: BigInt(qRow.rate_n),
        rateD: BigInt(qRow.rate_d),
      });
    }

    const missingCurrencies = foreignList.filter(
      (ccy) => !quoteByCurrency.has(ccy),
    );
    if (missingCurrencies.length > 0) {
      const snapRes = await client.query(
        `SELECT DISTINCT ON (from_currency)
           from_currency,
           effective_day::text AS effective_day,
           rate_n::text AS rate_n,
           rate_d::text AS rate_d
         FROM public.fx_snapshots
         WHERE to_currency = $1::text
           AND from_currency = ANY($2::text[])
           AND effective_day <= $3::date
           AND scope_id = ANY($4::uuid[])
         ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
        [baseCurrency, missingCurrencies, balanceAsOf, [...scopeIds]],
      );

      for (const sRow of snapRes.rows as unknown as RawQuoteRow[]) {
        const ccy = normalizeCurrency(sRow.from_currency);
        quoteByCurrency.set(ccy, {
          effectiveDay: assertIsoDay(String(sRow.effective_day).slice(0, 10)),
          rateN: BigInt(sRow.rate_n),
          rateD: BigInt(sRow.rate_d),
        });
      }
    }
  }

  const accountBalances: AccountBalanceSummary[] = [];
  const totalsMap = new Map<
    SupportedCurrency,
    {
      totalMinor: bigint;
      accountCount: number;
      baseTotalMinor: bigint | null;
    }
  >();

  for (const row of rows) {
    const currency = normalizeCurrency(row.currency);
    const balanceMinor = assertPgBigInt(
      BigInt(row.balance_minor!),
      "account balance_minor",
    );

    let baseBalanceMinor: bigint | null = null;
    let fxAsOf: Day | null = null;

    if (currency === baseCurrency) {
      baseBalanceMinor = balanceMinor;
      fxAsOf = balanceAsOf;
    } else {
      const q = quoteByCurrency.get(currency);
      if (q && q.rateN > 0n && q.rateD > 0n) {
        const converted = convertMoney(
          { minor: balanceMinor, currency },
          {
            instrument: `${currency}/${baseCurrency}`,
            currency: baseCurrency,
            value: { n: q.rateN, d: q.rateD },
            at: `${q.effectiveDay}T00:00:00.000Z`,
            source: "latest-fx",
            basis: "fixing",
          },
        );
        baseBalanceMinor = converted.minor;
        fxAsOf = q.effectiveDay;
      }
    }

    accountBalances.push({
      accountId: row.id,
      name: row.name,
      kind: row.kind,
      visibility: row.visibility,
      currency,
      balanceMinor,
      baseCurrency,
      baseBalanceMinor,
      fxAsOf,
    });

    const cur = totalsMap.get(currency);
    if (!cur) {
      totalsMap.set(currency, {
        totalMinor: balanceMinor,
        accountCount: 1,
        baseTotalMinor: baseBalanceMinor,
      });
    } else {
      cur.totalMinor = assertPgBigInt(
        cur.totalMinor + balanceMinor,
        "balancesByCurrency totalMinor",
      );
      cur.accountCount += 1;
      if (cur.baseTotalMinor !== null && baseBalanceMinor !== null) {
        cur.baseTotalMinor = assertPgBigInt(
          cur.baseTotalMinor + baseBalanceMinor,
          "balancesByCurrency baseTotalMinor",
        );
      } else {
        cur.baseTotalMinor = null;
      }
    }
  }

  const balancesByCurrency: CurrencyBalanceTotal[] = [...totalsMap.entries()]
    .sort(([a], [b]) => {
      if (a === baseCurrency && b !== baseCurrency) return -1;
      if (b === baseCurrency && a !== baseCurrency) return 1;
      return a.localeCompare(b);
    })
    .map(([currency, entry]) => ({
      currency,
      totalMinor: entry.totalMinor,
      accountCount: entry.accountCount,
      baseTotalMinor: entry.baseTotalMinor,
    }));

  return { accountBalances, balancesByCurrency, unknownBalanceAccountIds };
}

interface AggregatedCashflowBuckets {
  readonly income: bigint;
  readonly expense: bigint;
  readonly net: bigint;
  readonly savings: bigint;
  readonly deficit: bigint;
  readonly transferFees: bigint;
  readonly transferVolume: bigint;
  readonly incomeGroups: readonly CategoryGroupReport[];
  readonly expenseGroups: readonly CategoryGroupReport[];
  readonly groups: readonly CategoryGroupReport[];
}

function compareGroupDesc(a: CategoryGroupReport, b: CategoryGroupReport): number {
  if (a.amountMinor > b.amountMinor) return -1;
  if (a.amountMinor < b.amountMinor) return 1;
  const nameCmp = a.name.localeCompare(b.name);
  if (nameCmp !== 0) return nameCmp;
  return a.key.localeCompare(b.key);
}

interface PendingLeaf {
  readonly key: string;
  readonly categoryId: Id | null;
  readonly parentCategoryId: Id | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly amountMinor: bigint;
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
}

function aggregateCashflowFromRows(params: {
  readonly view: View;
  readonly from: Day;
  readonly to: Day;
  readonly lines: readonly RawBucketRow[];
  readonly categories: ReadonlyMap<Id, CategoryRecord>;
  readonly transferFees: bigint;
  readonly transferVolume: bigint;
  readonly netByCategory?: boolean;
}): AggregatedCashflowBuckets {
  const netByCategory = params.netByCategory ?? true;
  // Collapse lines across months if building a multi-month period report
  const catSums = new Map<Id, bigint>();
  const catInflows = new Map<Id, bigint>();
  const catOutflows = new Map<Id, bigint>();
  let uncategorizedIncome = 0n;
  let uncategorizedExpense = 0n;

  for (const row of params.lines) {
    const netMinor = assertPgBigInt(BigInt(row.net_minor), "line net_minor");
    if (netMinor === 0n) continue;

    if (row.category_id !== null) {
      const cat = params.categories.get(row.category_id);
      // Exclude explicit internal transfer categories from income & expense cashflow
      if (cat?.kind === "transfer") {
        continue;
      }
      if (netByCategory) {
        catSums.set(
          row.category_id,
          assertPgBigInt(
            (catSums.get(row.category_id) ?? 0n) + netMinor,
            "category sum",
          ),
        );
      } else if (netMinor > 0n) {
        catInflows.set(
          row.category_id,
          assertPgBigInt(
            (catInflows.get(row.category_id) ?? 0n) + netMinor,
            "category inflow sum",
          ),
        );
      } else {
        catOutflows.set(
          row.category_id,
          assertPgBigInt(
            (catOutflows.get(row.category_id) ?? 0n) + -netMinor,
            "category outflow sum",
          ),
        );
      }
    } else if (row.sign_bucket === "pos" && netMinor > 0n) {
      uncategorizedIncome = assertPgBigInt(
        uncategorizedIncome + netMinor,
        "uncategorized income",
      );
    } else if (row.sign_bucket === "neg" && netMinor < 0n) {
      uncategorizedExpense = assertPgBigInt(
        uncategorizedExpense + -netMinor,
        "uncategorized expense",
      );
    } else if (netMinor > 0n) {
      uncategorizedIncome = assertPgBigInt(
        uncategorizedIncome + netMinor,
        "uncategorized income",
      );
    } else if (netMinor < 0n) {
      uncategorizedExpense = assertPgBigInt(
        uncategorizedExpense + -netMinor,
        "uncategorized expense",
      );
    }
  }

  const incomeLeaves: PendingLeaf[] = [];
  const expenseLeaves: PendingLeaf[] = [];

  if (netByCategory) {
    for (const [categoryId, netSigned] of catSums.entries()) {
      if (netSigned === 0n) continue;
      const cat = params.categories.get(categoryId);
      const name = cat?.name ?? "Category";
      const parentId = cat?.parentCategoryId ?? null;
      const catKind = cat?.kind ?? (netSigned >= 0n ? "income" : "expense");

      if (catKind === "expense") {
        if (netSigned < 0n) {
          expenseLeaves.push({
            key: `expense:cat:${categoryId}`,
            categoryId,
            parentCategoryId: parentId,
            name,
            kind: "expense",
            amountMinor: assertPgBigInt(-netSigned, "expense amount"),
            isUncategorized: false,
            isRefundSurplus: false,
            isTransferFees: false,
          });
        } else {
          // Refunds exceeded spending for this expense category in the period -> positive refund inflow
          incomeLeaves.push({
            key: `income:refund:${categoryId}`,
            categoryId,
            parentCategoryId: null,
            name,
            kind: "income",
            amountMinor: netSigned,
            isUncategorized: false,
            isRefundSurplus: true,
            isTransferFees: false,
          });
        }
      } else if (catKind === "income") {
        if (netSigned > 0n) {
          incomeLeaves.push({
            key: `income:cat:${categoryId}`,
            categoryId,
            parentCategoryId: parentId,
            name,
            kind: "income",
            amountMinor: netSigned,
            isUncategorized: false,
            isRefundSurplus: false,
            isTransferFees: false,
          });
        } else {
          // Income reversal/clawback exceeding income in the period -> positive outflow
          expenseLeaves.push({
            key: `expense:reversal:${categoryId}`,
            categoryId,
            parentCategoryId: null,
            name,
            kind: "expense",
            amountMinor: assertPgBigInt(-netSigned, "income reversal amount"),
            isUncategorized: false,
            isRefundSurplus: false,
            isTransferFees: false,
          });
        }
      }
    }
  } else {
    for (const [categoryId, inflowAmt] of catInflows.entries()) {
      if (inflowAmt <= 0n) continue;
      const cat = params.categories.get(categoryId);
      const name = cat?.name ?? "Category";
      const parentId = cat?.parentCategoryId ?? null;
      const catKind = cat?.kind ?? "income";
      if (catKind === "expense") {
        incomeLeaves.push({
          key: `income:refund:${categoryId}`,
          categoryId,
          parentCategoryId: null,
          name,
          kind: "income",
          amountMinor: inflowAmt,
          isUncategorized: false,
          isRefundSurplus: true,
          isTransferFees: false,
        });
      } else if (catKind === "income") {
        incomeLeaves.push({
          key: `income:cat:${categoryId}`,
          categoryId,
          parentCategoryId: parentId,
          name,
          kind: "income",
          amountMinor: inflowAmt,
          isUncategorized: false,
          isRefundSurplus: false,
          isTransferFees: false,
        });
      }
    }

    for (const [categoryId, outflowAmt] of catOutflows.entries()) {
      if (outflowAmt <= 0n) continue;
      const cat = params.categories.get(categoryId);
      const name = cat?.name ?? "Category";
      const parentId = cat?.parentCategoryId ?? null;
      const catKind = cat?.kind ?? "expense";
      if (catKind === "expense") {
        expenseLeaves.push({
          key: `expense:cat:${categoryId}`,
          categoryId,
          parentCategoryId: parentId,
          name,
          kind: "expense",
          amountMinor: outflowAmt,
          isUncategorized: false,
          isRefundSurplus: false,
          isTransferFees: false,
        });
      } else if (catKind === "income") {
        expenseLeaves.push({
          key: `expense:reversal:${categoryId}`,
          categoryId,
          parentCategoryId: null,
          name,
          kind: "expense",
          amountMinor: outflowAmt,
          isUncategorized: false,
          isRefundSurplus: false,
          isTransferFees: false,
        });
      }
    }
  }

  if (uncategorizedIncome > 0n) {
    incomeLeaves.push({
      key: "income:uncategorized",
      categoryId: null,
      parentCategoryId: null,
      name: "Uncategorized income",
      kind: "income",
      amountMinor: uncategorizedIncome,
      isUncategorized: true,
      isRefundSurplus: false,
      isTransferFees: false,
    });
  }

  if (uncategorizedExpense > 0n) {
    expenseLeaves.push({
      key: "expense:uncategorized",
      categoryId: null,
      parentCategoryId: null,
      name: "Uncategorized expenses",
      kind: "expense",
      amountMinor: uncategorizedExpense,
      isUncategorized: true,
      isRefundSurplus: false,
      isTransferFees: false,
    });
  }

  if (params.transferFees > 0n) {
    expenseLeaves.push({
      key: "expense:transfer_fees",
      categoryId: null,
      parentCategoryId: null,
      name: "Transfer fees",
      kind: "expense",
      amountMinor: params.transferFees,
      isUncategorized: false,
      isRefundSurplus: false,
      isTransferFees: true,
    });
  }

  const totalIncome = incomeLeaves.reduce(
    (acc, item) => assertPgBigInt(acc + item.amountMinor, "total income"),
    0n,
  );
  const totalExpense = expenseLeaves.reduce(
    (acc, item) => assertPgBigInt(acc + item.amountMinor, "total expense"),
    0n,
  );

  const buildHierarchy = (
    leaves: readonly PendingLeaf[],
    side: "income" | "expense",
    sideTotal: bigint,
  ): CategoryGroupReport[] => {
    interface MutableRoot {
      readonly key: string;
      readonly categoryId: Id | null;
      readonly name: string;
      readonly isUncategorized: boolean;
      readonly isRefundSurplus: boolean;
      readonly isTransferFees: boolean;
      directAmountMinor: bigint;
      readonly children: CategoryGroupReport[];
    }

    const rootsByKey = new Map<string, MutableRoot>();

    const makeDrillDown = (
      categoryId: Id | null,
      isUncategorized: boolean,
      isTransferFees: boolean,
    ): DrillDownFilter | null => {
      if (isTransferFees) return null;
      return {
        view: params.view,
        from: params.from,
        to: params.to,
        categoryId,
        ...(isUncategorized
          ? {
              uncategorized: true,
              direction: side === "income" ? "inflow" : "outflow",
            }
          : {}),
      };
    };

    for (const leaf of leaves) {
      const parentCat =
        leaf.parentCategoryId !== null
          ? params.categories.get(leaf.parentCategoryId)
          : undefined;

      if (
        parentCat &&
        parentCat.kind === side &&
        !leaf.isRefundSurplus &&
        !leaf.isUncategorized &&
        !leaf.isTransferFees
      ) {
        const parentKey = `${side}:cat:${parentCat.id}`;
        let root = rootsByKey.get(parentKey);
        if (!root) {
          root = {
            key: parentKey,
            categoryId: parentCat.id,
            name: parentCat.name,
            isUncategorized: false,
            isRefundSurplus: false,
            isTransferFees: false,
            directAmountMinor: 0n,
            children: [],
          };
          rootsByKey.set(parentKey, root);
        }

        root.children.push({
          key: leaf.key,
          categoryId: leaf.categoryId,
          parentCategoryId: parentCat.id,
          name: leaf.name,
          kind: side,
          amountMinor: leaf.amountMinor,
          directAmountMinor: leaf.amountMinor,
          shareBps: computeShareBps(leaf.amountMinor, sideTotal),
          isUncategorized: false,
          isRefundSurplus: false,
          isTransferFees: false,
          children: [],
          drillDown: makeDrillDown(leaf.categoryId, false, false),
        });
      } else {
        let root = rootsByKey.get(leaf.key);
        if (!root) {
          root = {
            key: leaf.key,
            categoryId: leaf.categoryId,
            name: leaf.name,
            isUncategorized: leaf.isUncategorized,
            isRefundSurplus: leaf.isRefundSurplus,
            isTransferFees: leaf.isTransferFees,
            directAmountMinor: 0n,
            children: [],
          };
          rootsByKey.set(leaf.key, root);
        }
        root.directAmountMinor = assertPgBigInt(
          root.directAmountMinor + leaf.amountMinor,
          "root directAmountMinor",
        );
      }
    }

    const result: CategoryGroupReport[] = [];
    for (const root of rootsByKey.values()) {
      const sortedChildren = [...root.children].sort(compareGroupDesc);
      const childrenSum = sortedChildren.reduce(
        (acc, c) => assertPgBigInt(acc + c.amountMinor, "childrenSum"),
        0n,
      );
      const totalAmount = assertPgBigInt(
        root.directAmountMinor + childrenSum,
        "root totalAmount",
      );
      if (totalAmount <= 0n) continue;

      result.push({
        key: root.key,
        categoryId: root.categoryId,
        parentCategoryId: null,
        name: root.name,
        kind: side,
        amountMinor: totalAmount,
        directAmountMinor: root.directAmountMinor,
        shareBps: computeShareBps(totalAmount, sideTotal),
        isUncategorized: root.isUncategorized,
        isRefundSurplus: root.isRefundSurplus,
        isTransferFees: root.isTransferFees,
        children: sortedChildren,
        drillDown: makeDrillDown(
          root.categoryId,
          root.isUncategorized,
          root.isTransferFees,
        ),
      });
    }

    return result.sort(compareGroupDesc);
  };

  const incomeGroups = buildHierarchy(incomeLeaves, "income", totalIncome);
  const expenseGroups = buildHierarchy(expenseLeaves, "expense", totalExpense);
  const net = assertPgBigInt(totalIncome - totalExpense, "cashflow net");
  const savings = totalIncome >= totalExpense ? totalIncome - totalExpense : 0n;
  const deficit = totalExpense > totalIncome ? totalExpense - totalIncome : 0n;

  return {
    income: totalIncome,
    expense: totalExpense,
    net,
    savings,
    deficit,
    transferFees: params.transferFees,
    transferVolume: params.transferVolume,
    incomeGroups,
    expenseGroups,
    groups: [...incomeGroups, ...expenseGroups],
  };
}

/**
 * Generates an exact minor-unit cashflow, category breakdown, Sankey DAG, and
 * separate current account balances report for `[from, to)` under active RLS.
 */
export async function report(
  tx: LedgerTx,
  view: View,
  from: Day,
  to: Day,
  options: ReportOptions = {},
): Promise<Report> {
  const validView = assertView(view);
  const range = assertHalfOpenRange(from, to);
  const client = getQueryClient(tx);
  const scopeIds = await resolveEffectiveScopeIds(
    client,
    validView,
    options.scopeIds,
  );

  const meta = await loadWorkspaceMeta(client);
  const balanceAsOf = options.balanceAsOf
    ? assertIsoDay(options.balanceAsOf)
    : getTodayInTimeZone(meta.timezone);

  const categories = await loadCategoriesMap(client, scopeIds);
  const excludedTxIds = options.excludeTransactionIds ?? [];
  const loadedLines = await loadEffectiveLinesByMonth(
    client,
    scopeIds,
    range.from,
    range.to,
    meta.baseCurrency,
    categories,
    Boolean(options.cautious ?? false),
    excludedTxIds,
  );
  const transfersByMonth = await loadConfirmedTransfersByMonth(
    client,
    scopeIds,
    range.from,
    range.to,
    meta.baseCurrency,
    excludedTxIds,
  );
  const balances = await loadCurrentAccountBalances(
    client,
    scopeIds,
    balanceAsOf,
    meta.baseCurrency,
    excludedTxIds,
  );

  let transferFees = 0n;
  let transferVolume = 0n;
  for (const t of transfersByMonth.values()) {
    transferFees = assertPgBigInt(transferFees + t.fees, "transferFees sum");
    transferVolume = assertPgBigInt(
      transferVolume + t.volume,
      "transferVolume sum",
    );
  }

  const aggregated = aggregateCashflowFromRows({
    view: validView,
    from: range.from,
    to: range.to,
    lines: loadedLines.economicLines,
    categories,
    transferFees,
    transferVolume,
  });

  const sankey = buildSankeyGraph({
    view: validView,
    from: range.from,
    to: range.to,
    incomeGroups: aggregated.incomeGroups,
    expenseGroups: aggregated.expenseGroups,
    income: aggregated.income,
    expense: aggregated.expense,
  });

  const bankAggregated = aggregateCashflowFromRows({
    view: validView,
    from: range.from,
    to: range.to,
    lines: loadedLines.bankLines,
    categories,
    transferFees,
    transferVolume,
    netByCategory: false,
  });

  const bankSankey = buildSankeyGraph({
    view: validView,
    from: range.from,
    to: range.to,
    incomeGroups: bankAggregated.incomeGroups,
    expenseGroups: bankAggregated.expenseGroups,
    income: bankAggregated.income,
    expense: bankAggregated.expense,
  });

  return {
    view: validView,
    from: range.from,
    to: range.to,
    baseCurrency: meta.baseCurrency,
    income: aggregated.income,
    expense: aggregated.expense,
    net: aggregated.net,
    economicExpense: aggregated.expense,
    economicNet: aggregated.net,
    writeOffExpense: loadedLines.writeOffExpense,
    bankIncome: bankAggregated.income,
    bankExpense: bankAggregated.expense,
    bankNet: bankAggregated.net,
    bankSavings: bankSankey.savings,
    bankDeficit: bankSankey.deficit,
    bankGroups: bankAggregated.groups,
    bankNodes: bankSankey.nodes,
    bankFlows: bankSankey.flows,
    savings: sankey.savings,
    deficit: sankey.deficit,
    inflow: sankey.inflow,
    outflow: sankey.outflow,
    transferFees: aggregated.transferFees,
    transferVolume: aggregated.transferVolume,
    groups: aggregated.groups,
    nodes: sankey.nodes,
    flows: sankey.flows,
    balanceAsOf,
    accountBalances: balances.accountBalances,
    balancesByCurrency: balances.balancesByCurrency,
    unknownBalanceAccountIds: balances.unknownBalanceAccountIds,
  };
}

function buildMetricComparison(
  referenceMinor: bigint,
  currentMinor: bigint,
): MetricComparison {
  return {
    referenceMinor,
    currentMinor,
    deltaMinor: assertPgBigInt(
      currentMinor - referenceMinor,
      "metric comparison delta",
    ),
    deltaPercentBps: computeDeltaPercentBps(referenceMinor, currentMinor),
  };
}

/**
 * Compares any two half-open periods `periodA` (baseline/reference) and
 * `periodB` (comparison/current). Whenever a baseline value is `0n`,
 * `deltaPercentBps` is strictly `null` (never `Infinity`, `NaN`, or fake `100%`).
 */
export async function comparePeriods(
  tx: LedgerTx,
  view: View,
  periodA: PeriodRange,
  periodB: PeriodRange,
  options: ReportOptions = {},
): Promise<PeriodComparison> {
  const validView = assertView(view);
  const rangeA = assertHalfOpenRange(periodA.from, periodA.to);
  const rangeB = assertHalfOpenRange(periodB.from, periodB.to);

  const reportA = await report(tx, validView, rangeA.from, rangeA.to, options);
  const reportB = await report(tx, validView, rangeB.from, rangeB.to, options);

  const mapA = new Map(reportA.groups.map((g) => [g.key, g]));
  const mapB = new Map(reportB.groups.map((g) => [g.key, g]));
  const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);

  const categories: CategoryComparisonRow[] = [];
  for (const key of allKeys) {
    const a = mapA.get(key);
    const b = mapB.get(key);
    const meta = b ?? a!;
    const referenceMinor = a?.amountMinor ?? 0n;
    const currentMinor = b?.amountMinor ?? 0n;

    categories.push({
      key,
      categoryId: meta.categoryId,
      name: meta.name,
      kind: meta.kind,
      isUncategorized: meta.isUncategorized,
      isRefundSurplus: meta.isRefundSurplus,
      isTransferFees: meta.isTransferFees,
      referenceMinor,
      currentMinor,
      deltaMinor: assertPgBigInt(
        currentMinor - referenceMinor,
        "category delta",
      ),
      deltaPercentBps: computeDeltaPercentBps(referenceMinor, currentMinor),
      referenceShareBps: a?.shareBps ?? null,
      currentShareBps: b?.shareBps ?? null,
    });
  }

  categories.sort((x, y) => {
    const maxX = x.currentMinor > x.referenceMinor ? x.currentMinor : x.referenceMinor;
    const maxY = y.currentMinor > y.referenceMinor ? y.currentMinor : y.referenceMinor;
    if (maxX > maxY) return -1;
    if (maxX < maxY) return 1;
    return x.name.localeCompare(y.name);
  });

  return {
    view: validView,
    baseCurrency: reportB.baseCurrency,
    periodA: rangeA,
    periodB: rangeB,
    reportA,
    reportB,
    totals: {
      income: buildMetricComparison(reportA.income, reportB.income),
      expense: buildMetricComparison(reportA.expense, reportB.expense),
      net: buildMetricComparison(reportA.net, reportB.net),
      savings: buildMetricComparison(reportA.savings, reportB.savings),
      deficit: buildMetricComparison(reportA.deficit, reportB.deficit),
    },
    categories,
  };
}

/**
 * Produces a monthly time-series with category structure over time, safe MoM
 * percentage deltas (`null` whenever the previous month is `0n`), and the
 * aggregated period summary report for `[from, to)`.
 */
export async function monthlyTrend(
  tx: LedgerTx,
  view: View,
  from: Day,
  to: Day,
  options: ReportOptions = {},
): Promise<TrendReport> {
  const validView = assertView(view);
  const range = assertHalfOpenRange(from, to);
  const buckets = listMonthlyBuckets(range.from, range.to, MAX_TREND_MONTHS);
  const client = getQueryClient(tx);
  const scopeIds = await resolveEffectiveScopeIds(
    client,
    validView,
    options.scopeIds,
  );

  const meta = await loadWorkspaceMeta(client);
  const balanceAsOf = options.balanceAsOf
    ? assertIsoDay(options.balanceAsOf)
    : getTodayInTimeZone(meta.timezone);

  const categories = await loadCategoriesMap(client, scopeIds);
  const excludedTxIds = options.excludeTransactionIds ?? [];
  const loadedLines = await loadEffectiveLinesByMonth(
    client,
    scopeIds,
    range.from,
    range.to,
    meta.baseCurrency,
    categories,
    Boolean(options.cautious ?? false),
    excludedTxIds,
  );
  const lines = loadedLines.economicLines;
  const transfersByMonth = await loadConfirmedTransfersByMonth(
    client,
    scopeIds,
    range.from,
    range.to,
    meta.baseCurrency,
    excludedTxIds,
  );
  const balances = await loadCurrentAccountBalances(
    client,
    scopeIds,
    balanceAsOf,
    meta.baseCurrency,
    excludedTxIds,
  );

  const linesByMonth = new Map<string, RawBucketRow[]>();
  for (const row of lines) {
    const arr = linesByMonth.get(row.month) ?? [];
    arr.push(row);
    linesByMonth.set(row.month, arr);
  }

  let totalTransferFees = 0n;
  let totalTransferVolume = 0n;
  for (const t of transfersByMonth.values()) {
    totalTransferFees = assertPgBigInt(
      totalTransferFees + t.fees,
      "trend transferFees",
    );
    totalTransferVolume = assertPgBigInt(
      totalTransferVolume + t.volume,
      "trend transferVolume",
    );
  }

  const months: MonthlyTrendPoint[] = [];
  let prevIncome: bigint | null = null;
  let prevExpense: bigint | null = null;

  for (const bucket of buckets) {
    const monthLines = linesByMonth.get(bucket.month) ?? [];
    const monthTransfers = transfersByMonth.get(bucket.month);
    const agg = aggregateCashflowFromRows({
      view: validView,
      from: bucket.from,
      to: bucket.to,
      lines: monthLines,
      categories,
      transferFees: monthTransfers?.fees ?? 0n,
      transferVolume: monthTransfers?.volume ?? 0n,
    });

    months.push({
      month: bucket.month,
      from: bucket.from,
      to: bucket.to,
      income: agg.income,
      expense: agg.expense,
      net: agg.net,
      savings: agg.savings,
      deficit: agg.deficit,
      transferFees: agg.transferFees,
      momIncomeDeltaPercentBps:
        prevIncome === null
          ? null
          : computeDeltaPercentBps(prevIncome, agg.income),
      momExpenseDeltaPercentBps:
        prevExpense === null
          ? null
          : computeDeltaPercentBps(prevExpense, agg.expense),
      categories: agg.groups.map((g) => ({
        key: g.key,
        categoryId: g.categoryId,
        name: g.name,
        kind: g.kind,
        isUncategorized: g.isUncategorized,
        isRefundSurplus: g.isRefundSurplus,
        isTransferFees: g.isTransferFees,
        amountMinor: g.amountMinor,
        shareBps: g.shareBps,
      })),
    });

    prevIncome = agg.income;
    prevExpense = agg.expense;
  }

  const summaryAgg = aggregateCashflowFromRows({
    view: validView,
    from: range.from,
    to: range.to,
    lines,
    categories,
    transferFees: totalTransferFees,
    transferVolume: totalTransferVolume,
  });
  const summarySankey = buildSankeyGraph({
    view: validView,
    from: range.from,
    to: range.to,
    incomeGroups: summaryAgg.incomeGroups,
    expenseGroups: summaryAgg.expenseGroups,
    income: summaryAgg.income,
    expense: summaryAgg.expense,
  });
  const summaryBankAgg = aggregateCashflowFromRows({
    view: validView,
    from: range.from,
    to: range.to,
    lines: loadedLines.bankLines,
    categories,
    transferFees: totalTransferFees,
    transferVolume: totalTransferVolume,
    netByCategory: false,
  });
  const summaryBankSankey = buildSankeyGraph({
    view: validView,
    from: range.from,
    to: range.to,
    incomeGroups: summaryBankAgg.incomeGroups,
    expenseGroups: summaryBankAgg.expenseGroups,
    income: summaryBankAgg.income,
    expense: summaryBankAgg.expense,
  });

  const summary: Report = {
    view: validView,
    from: range.from,
    to: range.to,
    baseCurrency: meta.baseCurrency,
    income: summaryAgg.income,
    expense: summaryAgg.expense,
    net: summaryAgg.net,
    economicExpense: summaryAgg.expense,
    economicNet: summaryAgg.net,
    writeOffExpense: loadedLines.writeOffExpense,
    bankIncome: summaryBankAgg.income,
    bankExpense: summaryBankAgg.expense,
    bankNet: summaryBankAgg.net,
    bankSavings: summaryBankSankey.savings,
    bankDeficit: summaryBankSankey.deficit,
    bankGroups: summaryBankAgg.groups,
    bankNodes: summaryBankSankey.nodes,
    bankFlows: summaryBankSankey.flows,
    savings: summarySankey.savings,
    deficit: summarySankey.deficit,
    inflow: summarySankey.inflow,
    outflow: summarySankey.outflow,
    transferFees: summaryAgg.transferFees,
    transferVolume: summaryAgg.transferVolume,
    groups: summaryAgg.groups,
    nodes: summarySankey.nodes,
    flows: summarySankey.flows,
    balanceAsOf,
    accountBalances: balances.accountBalances,
    balancesByCurrency: balances.balancesByCurrency,
    unknownBalanceAccountIds: balances.unknownBalanceAccountIds,
  };

  return {
    view: validView,
    from: range.from,
    to: range.to,
    baseCurrency: meta.baseCurrency,
    months,
    summary,
  };
}

/**
 * Full-year 12-month breakdown and annual summary for calendar year `year`
 * (`[YYYY-01-01, (YYYY+1)-01-01)`).
 */
export async function yearlyBreakdown(
  tx: LedgerTx,
  view: View,
  year: number,
  options: ReportOptions = {},
): Promise<TrendReport> {
  if (!Number.isInteger(year) || year < 1970 || year > 9998) {
    throw new ValidationError(
      `Invalid year "${String(year)}": expected integer between 1970 and 9998`,
      { code: "INVALID_YEAR" },
    );
  }
  const from = `${String(year).padStart(4, "0")}-01-01`;
  const to = `${String(year + 1).padStart(4, "0")}-01-01`;
  return monthlyTrend(tx, view, from, to, options);
}

interface TypicalSpendLedgerLineRow {
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly category_id: string | null;
  readonly source_minor: string;
  readonly effective_base_minor: string | null;
}

interface ExcludedProjectPartRow {
  readonly project_id: string;
  readonly project_revision: string;
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly part_kind: "expense" | "refund";
  readonly base_minor: string;
}

/**
 * Computes total consumption spending for `period` (`[from, to)`) in workspace
 * base currency under active RLS.
 *
 * - `includeProjects === true`: returns full period consumption including all
 *   project allocations (exact match with historical ledger `report().expense`).
 * - `includeProjects === false`: excludes allocated `base_minor` portions from
 *   projects flagged `exclude_typical = true`, leaving historical cashflow,
 *   account balances, annual totals, and asset histories completely untouched.
 *   Serves as the shared deterministic baseline for typical consumption,
 *   forecasting exclusion, and default FIRE calculations.
 */
export async function typicalSpend(
  tx: LedgerTx,
  view: View,
  period: Period,
  includeProjects: boolean,
  options: Pick<ReportOptions, "scopeIds" | "cautious"> = {},
): Promise<CalculationReport<bigint>> {
  const validView = assertView(view);
  const range = assertHalfOpenRange(period.from, period.to);
  const client = getQueryClient(tx);
  const scopeIds = await resolveEffectiveScopeIds(
    client,
    validView,
    options.scopeIds,
  );
  const meta = await loadWorkspaceMeta(client);

  const baseAssumptions = includeProjects
    ? [
        "Includes all posted ordinary expenses and project allocations in period",
        "Excludes confirmed internal transfer pairs and balance adjustment entries",
        "Preserves historical cashflow, account balances, and annual totals",
      ]
    : [
        "Excludes posted allocations belonging to projects marked exclude_typical=true",
        "Excludes confirmed internal transfer pairs and balance adjustment entries",
        "Preserves historical cashflow, account balances, annual totals, and asset history",
      ];

  if (scopeIds.length === 0) {
    return {
      value: 0n,
      period: range,
      currency: meta.baseCurrency,
      complete: true,
      missing: [],
      sources: [],
      asOf: range.to,
      version: TYPICAL_SPEND_CALC_VERSION,
      assumptions: baseAssumptions,
    };
  }

  const categories = await loadCategoriesMap(client, scopeIds);

  const linesRes = await client.query(
    `WITH eligible_tx AS (
       SELECT
         t.id,
         t.workspace_id,
         t.scope_id,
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
     )
     SELECT
       transaction_id,
       split_id,
       category_id,
       source_minor,
       effective_base_minor
     FROM (
       SELECT
         et.id::text AS transaction_id,
         NULL::text AS split_id,
         et.category_id::text AS category_id,
         et.source_minor::text AS source_minor,
         et.effective_base_minor::text AS effective_base_minor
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
         et.id::text AS transaction_id,
         s.id::text AS split_id,
         s.category_id::text AS category_id,
         s.amount_minor::text AS source_minor,
         CASE
           WHEN et.effective_base_minor IS NULL THEN NULL
           ELSE s.base_amount_minor::text
         END AS effective_base_minor
       FROM eligible_tx AS et
       JOIN public.splits AS s
         ON s.workspace_id = et.workspace_id
        AND s.scope_id = et.scope_id
        AND s.transaction_id = et.id
     ) AS effective_lines
     ORDER BY transaction_id ASC, split_id ASC NULLS FIRST`,
    [[...scopeIds], range.from, range.to, meta.baseCurrency],
  );

  const rawLines = linesRes.rows as unknown as TypicalSpendLedgerLineRow[];
  const missingFxTxIds = new Set<string>();
  const mutableLines: Array<{
    readonly transactionId: Id;
    readonly splitId: Id | null;
    readonly categoryId: Id | null;
    readonly initialSignedBaseMinor: bigint;
    sourceMinor: bigint;
    signedBaseMinor: bigint;
    remainingRawAbsBaseMinor: bigint;
  }> = [];

  for (const row of rawLines) {
    const cat = row.category_id ? categories.get(row.category_id) : undefined;
    if (cat?.kind === "transfer") {
      continue;
    }
    if (row.effective_base_minor === null) {
      missingFxTxIds.add(row.transaction_id);
      continue;
    }
    const baseSigned = assertPgBigInt(
      BigInt(row.effective_base_minor),
      "typicalSpend effective_base_minor",
    );
    mutableLines.push({
      transactionId: row.transaction_id,
      splitId: row.split_id,
      categoryId: row.category_id,
      initialSignedBaseMinor: baseSigned,
      sourceMinor: assertPgBigInt(
        BigInt(row.source_minor),
        "typicalSpend source_minor",
      ),
      signedBaseMinor: baseSigned,
      remainingRawAbsBaseMinor: baseSigned < 0n ? -baseSigned : baseSigned,
    });
  }

  const transfersByMonth = await loadConfirmedTransfersByMonth(
    client,
    scopeIds,
    range.from,
    range.to,
    meta.baseCurrency,
  );

  let transferFees = 0n;
  for (const t of transfersByMonth.values()) {
    transferFees = assertPgBigInt(
      transferFees + t.fees,
      "typicalSpend transferFees",
    );
  }

  if (missingFxTxIds.size > 0) {
    return {
      value: null,
      period: range,
      currency: meta.baseCurrency,
      complete: false,
      missing: [...missingFxTxIds]
        .sort()
        .map((txId) => `MISSING_BASE_FX:${txId}`),
      sources: [
        { id: "ledger:transactions", day: range.to, version: "1" },
      ],
      asOf: range.to,
      version: TYPICAL_SPEND_CALC_VERSION,
      assumptions: [
        ...baseAssumptions,
        "Report is incomplete because one or more foreign-currency transactions lack a frozen base FX conversion",
      ],
    };
  }

  const sources: CalculationReportSource[] = [
    { id: "ledger:transactions", day: range.to, version: "1" },
  ];

  // Unconditionally exclude personal loan principals, bank/cash repayments, and
  // include dated write-offs (even when the `personal_loans` module is disabled).
  const cautiousMode = Boolean(options.cautious ?? false);
  if (mutableLines.length > 0) {
    const eligibleTxIds = [
      ...new Set(mutableLines.map((l) => l.transactionId)),
    ].sort();
    const plRes = await client.query(
      `SELECT
         pl.id::text AS id,
         pl.revision::text AS revision,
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
       WHERE pl.scope_id = ANY($1::uuid[])
         AND pl.transaction_id = ANY($2::uuid[])
       ORDER BY pl.id ASC`,
      [[...scopeIds], eligibleTxIds, range.to],
    );
    const plRows = plRes.rows as unknown as RawLinkedPersonalLoanRow[];
    if (plRows.length > 0) {
      const loanInputs: PersonalLoanLineAdjustmentInput[] = [];
      for (const row of plRows) {
        if (row.id) {
          sources.push({
            id: `personal_loan:${row.id}`,
            day: range.to,
            version: row.revision ?? "1",
          });
        }
        loanInputs.push({
          transactionId: row.transaction_id,
          splitId: row.split_id,
          kind: row.kind,
          principalMinor: assertPgBigInt(
            BigInt(row.principal_minor),
            "typicalSpend personal loan principal_minor",
          ),
          repaidMinor: assertPgBigInt(
            BigInt(row.repaid_minor ?? "0"),
            "typicalSpend personal loan repaid_minor",
          ),
        });
      }
      applyPersonalLoanAdjustmentsToLines(mutableLines, loanInputs, {
        cautious: cautiousMode,
      });
    }

    const psTxRes = await client.query(
      `SELECT
         ps.id::text AS id,
         ps.revision::text AS revision,
         ps.transaction_id::text AS transaction_id,
         pl.kind AS claim_kind,
         ps.amount_minor::text AS amount_minor
       FROM public.personal_settlements AS ps
       JOIN public.personal_loans AS pl
         ON pl.workspace_id = ps.workspace_id
        AND pl.scope_id = ps.scope_id
        AND pl.id = ps.claim_id
       WHERE ps.scope_id = ANY($1::uuid[])
         AND ps.transaction_id = ANY($2::uuid[])
       ORDER BY ps.id ASC`,
      [[...scopeIds], eligibleTxIds],
    );
    const psTxRows =
      psTxRes.rows as unknown as RawLinkedPersonalSettlementRow[];
    if (psTxRows.length > 0) {
      const settleInputs: PersonalSettlementLineAdjustmentInput[] = [];
      for (const row of psTxRows) {
        sources.push({
          id: `personal_settlement:${row.id}`,
          day: range.to,
          version: row.revision,
        });
        settleInputs.push({
          transactionId: row.transaction_id,
          claimKind: row.claim_kind,
          amountMinor: assertPgBigInt(
            BigInt(row.amount_minor),
            "typicalSpend personal settlement amount_minor",
          ),
        });
      }
      applyPersonalSettlementAdjustmentsToLines(mutableLines, settleInputs);
    }

    // Unconditionally exclude refundable rental deposits from typical monthly spend
    const rdTxRes = await client.query(
      `SELECT
         rd.id::text AS id,
         rd.revision::text AS revision,
         rd.transaction_id::text AS transaction_id,
         rd.kind,
         rd.minor::text AS minor
       FROM public.rental_deposits AS rd
       WHERE rd.scope_id = ANY($1::uuid[])
         AND rd.transaction_id = ANY($2::uuid[])
         AND rd.kind IN ('received', 'refunded')
       ORDER BY rd.id ASC`,
      [[...scopeIds], eligibleTxIds],
    );
    const rdTxRows = rdTxRes.rows as unknown as ReadonlyArray<{
      readonly id: Id;
      readonly revision: string;
      readonly transaction_id: Id;
      readonly kind: "received" | "refunded";
      readonly minor: string;
    }>;
    if (rdTxRows.length > 0) {
      const depInputs: PersonalSettlementLineAdjustmentInput[] = [];
      for (const row of rdTxRows) {
        sources.push({
          id: `rental_deposit:${row.id}`,
          day: range.to,
          version: row.revision,
        });
        depInputs.push({
          transactionId: row.transaction_id,
          claimKind: row.kind === "refunded" ? "borrowed" : "lent",
          amountMinor: assertPgBigInt(
            BigInt(row.minor),
            "typicalSpend rental_deposits.minor",
          ),
        });
      }
      applyPersonalSettlementAdjustmentsToLines(mutableLines, depInputs);
    }
  }

  // Dated write-offs in [range.from, range.to) are economic consumption costs
  const tsWriteOffRes = await client.query(
    `SELECT
       ps.id::text AS id,
       ps.revision::text AS revision,
       pl.kind AS claim_kind,
       to_char(ps.settled_on, 'YYYY-MM-DD') AS settled_on,
       to_char(ps.settled_on, 'YYYY-MM') AS month,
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
       AND ps.settled_on >= $2::date
       AND ps.settled_on < $3::date
     ORDER BY ps.settled_on ASC, ps.id ASC`,
    [[...scopeIds], range.from, range.to],
  );
  const tsWriteOffs = (
    tsWriteOffRes.rows as unknown as RawPersonalWriteOffRow[]
  ).filter((wo) => !cautiousMode || wo.claim_kind === "lent");

  const missingWriteOffFxIds: string[] = [];
  for (const wo of tsWriteOffs) {
    const settledClaimMinor = assertPgBigInt(
      BigInt(wo.settled_claim_minor),
      "typicalSpend write_off settled_claim_minor",
    );
    const baseWriteOff =
      wo.base_minor !== null
        ? assertPgBigInt(
            BigInt(wo.base_minor),
            "typicalSpend write_off base_minor",
          )
        : await resolveWriteOffBaseMinor(
            client,
            scopeIds,
            settledClaimMinor,
            wo.currency,
            assertIsoDay(wo.settled_on),
            meta.baseCurrency,
          );
    if (baseWriteOff === null) {
      missingWriteOffFxIds.push(wo.id);
      continue;
    }
    sources.push({
      id: `personal_settlement:${wo.id}`,
      day: assertIsoDay(wo.settled_on),
      version: wo.revision,
    });
    mutableLines.push({
      transactionId: wo.id,
      splitId: null,
      categoryId: wo.category_id,
      initialSignedBaseMinor: -baseWriteOff,
      sourceMinor: -settledClaimMinor,
      signedBaseMinor: -baseWriteOff,
      remainingRawAbsBaseMinor: baseWriteOff,
    });
  }
  if (missingWriteOffFxIds.length > 0) {
    return {
      value: null,
      period: range,
      currency: meta.baseCurrency,
      complete: false,
      missing: missingWriteOffFxIds
        .sort()
        .map((id) => `MISSING_BASE_FX:personal_settlement:${id}`),
      sources,
      asOf: range.to,
      version: TYPICAL_SPEND_CALC_VERSION,
      assumptions: [
        ...baseAssumptions,
        "Report is incomplete because one or more foreign-currency write-offs lack a base FX fixing",
      ],
    };
  }

  if (!includeProjects && mutableLines.length > 0) {
    const eligibleTxIds = [
      ...new Set(mutableLines.map((l) => l.transactionId)),
    ].sort();
    const exclRes = await client.query(
      `SELECT
         pp.project_id::text AS project_id,
         p.revision::text AS project_revision,
         pp.transaction_id::text AS transaction_id,
         pp.split_id::text AS split_id,
         pp.part_kind,
         pp.base_minor::text AS base_minor
       FROM public.project_parts AS pp
       JOIN public.projects AS p
         ON p.workspace_id = pp.workspace_id
        AND p.scope_id = pp.scope_id
        AND p.id = pp.project_id
       WHERE p.exclude_typical = true
         AND p.scope_id = ANY($1::uuid[])
         AND pp.transaction_id = ANY($2::uuid[])
         AND pp.part_kind IN ('expense', 'refund')
         AND pp.base_minor IS NOT NULL
       ORDER BY pp.project_id ASC, pp.id ASC`,
      [[...scopeIds], eligibleTxIds],
    );

    const exclRows = exclRes.rows as unknown as ExcludedProjectPartRow[];
    const seenProjects = new Map<string, string>();
    const splitProjExcl = new Map<string, { expense: bigint; refund: bigint }>();
    const wholeTxProjExcl = new Map<string, { expense: bigint; refund: bigint }>();
    const splitProjSumByTx = new Map<string, bigint>();

    for (const row of exclRows) {
      seenProjects.set(row.project_id, row.project_revision);
      const baseMinor = assertPgBigInt(
        BigInt(row.base_minor),
        "excluded project part base_minor",
      );
      if (baseMinor <= 0n) continue;
      if (row.split_id !== null) {
        const key = `${row.transaction_id}|${row.split_id}`;
        const cur = splitProjExcl.get(key) ?? { expense: 0n, refund: 0n };
        if (row.part_kind === "expense") {
          cur.expense = assertPgBigInt(
            cur.expense + baseMinor,
            "split excl expense",
          );
          splitProjSumByTx.set(
            row.transaction_id,
            assertPgBigInt(
              (splitProjSumByTx.get(row.transaction_id) ?? 0n) + baseMinor,
              "split proj sum by tx",
            ),
          );
        } else {
          cur.refund = assertPgBigInt(
            cur.refund + baseMinor,
            "split excl refund",
          );
        }
        splitProjExcl.set(key, cur);
      } else {
        const cur = wholeTxProjExcl.get(row.transaction_id) ?? {
          expense: 0n,
          refund: 0n,
        };
        if (row.part_kind === "expense") {
          cur.expense = assertPgBigInt(
            cur.expense + baseMinor,
            "tx excl expense",
          );
        } else {
          cur.refund = assertPgBigInt(cur.refund + baseMinor, "tx excl refund");
        }
        wholeTxProjExcl.set(row.transaction_id, cur);
      }
    }

    for (const [projId, projRev] of [...seenProjects.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      sources.push({
        id: `project:${projId}`,
        day: range.to,
        version: projRev,
      });
    }

    // Also exclude standalone renovation / CAPEX asset_cost_parts from typical monthly spending
    // (even without a projects row), deduplicating cleanly against overlapping projects!
    const capexRes = await client.query(
      `SELECT
         acp.id::text AS id,
         acp.revision::text AS revision,
         acp.transaction_id::text AS transaction_id,
         acp.split_id::text AS split_id,
         acp.minor::text AS minor,
         t.amount_minor::text AS tx_amount_minor,
         CASE
           WHEN t.currency = $3::text THEN t.amount_minor::text
           WHEN t.base_currency = $3::text AND t.base_amount_minor IS NOT NULL THEN t.base_amount_minor::text
           ELSE NULL
         END AS tx_base_minor,
         s.amount_minor::text AS split_amount_minor,
         CASE
           WHEN s.id IS NULL THEN NULL
           WHEN t.currency = $3::text THEN s.amount_minor::text
           WHEN t.base_currency = $3::text AND s.base_amount_minor IS NOT NULL THEN s.base_amount_minor::text
           ELSE NULL
         END AS split_base_minor
       FROM public.asset_cost_parts AS acp
       JOIN public.transactions AS t
         ON t.workspace_id = acp.workspace_id
        AND t.scope_id = acp.scope_id
        AND t.id = acp.transaction_id
       LEFT JOIN public.splits AS s
         ON s.workspace_id = acp.workspace_id
        AND s.scope_id = acp.scope_id
        AND s.transaction_id = acp.transaction_id
        AND s.id = acp.split_id
       WHERE acp.scope_id = ANY($1::uuid[])
         AND acp.transaction_id = ANY($2::uuid[])
         AND acp.kind IN ('renovation', 'capex')
       ORDER BY acp.transaction_id ASC, acp.split_id ASC NULLS FIRST, acp.id ASC`,
      [[...scopeIds], eligibleTxIds, meta.baseCurrency],
    );

    const capexRows = capexRes.rows as unknown as ReadonlyArray<{
      readonly id: Id;
      readonly revision: string;
      readonly transaction_id: Id;
      readonly split_id: Id | null;
      readonly minor: string;
      readonly tx_amount_minor: string;
      readonly tx_base_minor: string | null;
      readonly split_amount_minor: string | null;
      readonly split_base_minor: string | null;
    }>;

    const splitCapexExcl = new Map<string, bigint>();
    const wholeTxCapexExcl = new Map<string, bigint>();
    const splitCapexSumByTx = new Map<string, bigint>();

    // Sum raw source-currency CAPEX parts per split / whole transaction FIRST, then convert
    // jointly via allocateLargestRemainder so multiple CAPEX parts on one foreign-currency
    // split or transaction never leave independent rounding residuals in ordinary spending.
    const splitCapexAgg = new Map<
      string,
      { txId: string; absSrc: bigint; absBase: bigint; rawSum: bigint }
    >();
    const wholeTxCapexAgg = new Map<
      string,
      { absSrc: bigint; absBase: bigint; rawSum: bigint }
    >();

    for (const row of capexRows) {
      sources.push({
        id: `asset_cost_part:${row.id}`,
        day: range.to,
        version: row.revision,
      });
      const rawMinor = assertPgBigInt(
        BigInt(row.minor),
        "typicalSpend capex minor",
      );
      if (rawMinor <= 0n) continue;
      if (row.split_id !== null) {
        if (row.split_amount_minor === null || row.split_base_minor === null) {
          continue;
        }
        const splitSrcRaw = BigInt(row.split_amount_minor);
        const splitBaseRaw = BigInt(row.split_base_minor);
        const absSrc = splitSrcRaw < 0n ? -splitSrcRaw : splitSrcRaw;
        const absBase = splitBaseRaw < 0n ? -splitBaseRaw : splitBaseRaw;
        if (absSrc <= 0n || absBase <= 0n) continue;
        const key = `${row.transaction_id}|${row.split_id}`;
        const existing = splitCapexAgg.get(key);
        splitCapexAgg.set(key, {
          txId: row.transaction_id,
          absSrc,
          absBase,
          rawSum: assertPgBigInt(
            (existing?.rawSum ?? 0n) + rawMinor,
            "split capex raw sum",
          ),
        });
      } else {
        if (row.tx_base_minor === null) continue;
        const txSrcRaw = BigInt(row.tx_amount_minor);
        const txBaseRaw = BigInt(row.tx_base_minor);
        const absSrc = txSrcRaw < 0n ? -txSrcRaw : txSrcRaw;
        const absBase = txBaseRaw < 0n ? -txBaseRaw : txBaseRaw;
        if (absSrc <= 0n || absBase <= 0n) continue;
        const existing = wholeTxCapexAgg.get(row.transaction_id);
        wholeTxCapexAgg.set(row.transaction_id, {
          absSrc,
          absBase,
          rawSum: assertPgBigInt(
            (existing?.rawSum ?? 0n) + rawMinor,
            "tx capex raw sum",
          ),
        });
      }
    }

    for (const [key, agg] of splitCapexAgg) {
      const cappedRaw = agg.rawSum <= agg.absSrc ? agg.rawSum : agg.absSrc;
      const capexBase =
        cappedRaw === agg.absSrc
          ? agg.absBase
          : allocateLargestRemainder(agg.absBase, [
              cappedRaw,
              agg.absSrc - cappedRaw,
            ])[0]!;
      splitCapexExcl.set(key, capexBase);
      splitCapexSumByTx.set(
        agg.txId,
        assertPgBigInt(
          (splitCapexSumByTx.get(agg.txId) ?? 0n) + capexBase,
          "split capex sum by tx",
        ),
      );
    }

    for (const [txId, agg] of wholeTxCapexAgg) {
      const cappedRaw = agg.rawSum <= agg.absSrc ? agg.rawSum : agg.absSrc;
      const capexBase =
        cappedRaw === agg.absSrc
          ? agg.absBase
          : allocateLargestRemainder(agg.absBase, [
              cappedRaw,
              agg.absSrc - cappedRaw,
            ])[0]!;
      wholeTxCapexExcl.set(txId, capexBase);
    }

    // Deduplicate project exclusions & CAPEX exclusions per split (take max so overlapping
    // renovation project + CAPEX asset_cost_part is NEVER double-subtracted!)
    const splitExcl = new Map<string, { expense: bigint; refund: bigint }>();
    const allSplitKeys = new Set<string>([
      ...splitProjExcl.keys(),
      ...splitCapexExcl.keys(),
    ]);
    for (const key of allSplitKeys) {
      const p = splitProjExcl.get(key) ?? { expense: 0n, refund: 0n };
      const c = splitCapexExcl.get(key) ?? 0n;
      splitExcl.set(key, {
        expense: p.expense >= c ? p.expense : c,
        refund: p.refund,
      });
    }

    // Deduplicate whole-tx exclusions across projects & CAPEX, accounting for any
    // split-level exclusion already applied from the other source on the same transaction.
    const wholeTxExcl = new Map<string, { expense: bigint; refund: bigint }>();
    const allWholeTxIds = new Set<string>([
      ...wholeTxProjExcl.keys(),
      ...wholeTxCapexExcl.keys(),
    ]);
    for (const txId of allWholeTxIds) {
      const p = wholeTxProjExcl.get(txId) ?? { expense: 0n, refund: 0n };
      const c = wholeTxCapexExcl.get(txId) ?? 0n;
      const splitP = splitProjSumByTx.get(txId) ?? 0n;
      const splitC = splitCapexSumByTx.get(txId) ?? 0n;
      const effP = p.expense > splitC ? p.expense - splitC : 0n;
      const effC = c > splitP ? c - splitP : 0n;
      const expense = effP >= effC ? effP : effC;
      if (expense > 0n || p.refund > 0n) {
        wholeTxExcl.set(txId, { expense, refund: p.refund });
      }
    }

    // 1. Apply split-level exclusions first (proportionally against raw base so
    //    overlapping personal-loan receivable exclusions are NEVER double-subtracted!)
    for (const line of mutableLines) {
      if (line.splitId === null) continue;
      const excl = splitExcl.get(`${line.transactionId}|${line.splitId}`);
      if (!excl) continue;
      if (
        excl.expense > 0n &&
        line.initialSignedBaseMinor < 0n &&
        line.remainingRawAbsBaseMinor > 0n
      ) {
        const rawAvail = line.remainingRawAbsBaseMinor;
        const projPortion = excl.expense <= rawAvail ? excl.expense : rawAvail;
        if (line.signedBaseMinor < 0n) {
          const ownAvail = -line.signedBaseMinor;
          const deduct =
            projPortion >= rawAvail
              ? ownAvail
              : allocateLargestRemainder(ownAvail, [
                  projPortion,
                  rawAvail - projPortion,
                ])[0]!;
          line.signedBaseMinor = assertPgBigInt(
            line.signedBaseMinor + deduct,
            "typicalSpend split expense adjust",
          );
        }
        line.remainingRawAbsBaseMinor = rawAvail - projPortion;
      }
      if (
        excl.refund > 0n &&
        line.initialSignedBaseMinor > 0n &&
        line.remainingRawAbsBaseMinor > 0n
      ) {
        const rawAvail = line.remainingRawAbsBaseMinor;
        const projPortion = excl.refund <= rawAvail ? excl.refund : rawAvail;
        if (line.signedBaseMinor > 0n) {
          const ownAvail = line.signedBaseMinor;
          const deduct =
            projPortion >= rawAvail
              ? ownAvail
              : allocateLargestRemainder(ownAvail, [
                  projPortion,
                  rawAvail - projPortion,
                ])[0]!;
          line.signedBaseMinor = assertPgBigInt(
            line.signedBaseMinor - deduct,
            "typicalSpend split refund adjust",
          );
        }
        line.remainingRawAbsBaseMinor = rawAvail - projPortion;
      }
    }

    // 2. Apply whole-transaction exclusions (works for unsplit AND split transactions,
    //    proportionally attributing excluded project share against pre-loan raw denominator!)
    if (wholeTxExcl.size > 0) {
      const linesByTx = new Map<Id, typeof mutableLines>();
      for (const line of mutableLines) {
        const arr = linesByTx.get(line.transactionId) ?? [];
        arr.push(line);
        linesByTx.set(line.transactionId, arr);
      }

      for (const [txId, excl] of wholeTxExcl.entries()) {
        const txLines = linesByTx.get(txId);
        if (!txLines || txLines.length === 0) continue;

        if (excl.expense > 0n) {
          const negLines = txLines.filter((l) => l.signedBaseMinor < 0n);
          const totalOwnAvail = negLines.reduce(
            (acc, l) => assertPgBigInt(acc + -l.signedBaseMinor, "neg own avail"),
            0n,
          );
          const totalRawAvail = txLines
            .filter((l) => l.initialSignedBaseMinor < 0n)
            .reduce(
              (acc, l) =>
                assertPgBigInt(acc + l.remainingRawAbsBaseMinor, "neg raw avail"),
              0n,
            );
          if (totalOwnAvail > 0n && totalRawAvail > 0n) {
            const cappedExcl =
              excl.expense <= totalRawAvail ? excl.expense : totalRawAvail;
            const targetOwn =
              cappedExcl >= totalRawAvail
                ? totalOwnAvail
                : allocateLargestRemainder(totalOwnAvail, [
                    cappedExcl,
                    totalRawAvail - cappedExcl,
                  ])[0]!;
            if (targetOwn > 0n) {
              const allocs = allocateLargestRemainder(
                targetOwn,
                negLines.map((l) => -l.signedBaseMinor),
              );
              for (let i = 0; i < negLines.length; i += 1) {
                negLines[i]!.signedBaseMinor = assertPgBigInt(
                  negLines[i]!.signedBaseMinor + allocs[i]!,
                  "typicalSpend tx expense adjust",
                );
              }
            }
          }
        }

        if (excl.refund > 0n) {
          const posLines = txLines.filter((l) => l.signedBaseMinor > 0n);
          const totalOwnAvail = posLines.reduce(
            (acc, l) => assertPgBigInt(acc + l.signedBaseMinor, "pos own avail"),
            0n,
          );
          const totalRawAvail = txLines
            .filter((l) => l.initialSignedBaseMinor > 0n)
            .reduce(
              (acc, l) =>
                assertPgBigInt(acc + l.remainingRawAbsBaseMinor, "pos raw avail"),
              0n,
            );
          if (totalOwnAvail > 0n && totalRawAvail > 0n) {
            const cappedExcl =
              excl.refund <= totalRawAvail ? excl.refund : totalRawAvail;
            const targetOwn =
              cappedExcl >= totalRawAvail
                ? totalOwnAvail
                : allocateLargestRemainder(totalOwnAvail, [
                    cappedExcl,
                    totalRawAvail - cappedExcl,
                  ])[0]!;
            if (targetOwn > 0n) {
              const allocs = allocateLargestRemainder(
                targetOwn,
                posLines.map((l) => l.signedBaseMinor),
              );
              for (let i = 0; i < posLines.length; i += 1) {
                posLines[i]!.signedBaseMinor = assertPgBigInt(
                  posLines[i]!.signedBaseMinor - allocs[i]!,
                  "typicalSpend tx refund adjust",
                );
              }
            }
          }
        }
      }
    }
  }

  // Collapse adjusted lines using the exact same category-netting semantics as report()
  const catSums = new Map<Id, bigint>();
  let uncategorizedExpense = 0n;

  for (const line of mutableLines) {
    if (line.signedBaseMinor === 0n) continue;
    if (line.categoryId !== null) {
      catSums.set(
        line.categoryId,
        assertPgBigInt(
          (catSums.get(line.categoryId) ?? 0n) + line.signedBaseMinor,
          "typicalSpend cat sum",
        ),
      );
    } else if (line.signedBaseMinor < 0n) {
      uncategorizedExpense = assertPgBigInt(
        uncategorizedExpense + -line.signedBaseMinor,
        "typicalSpend uncategorized expense",
      );
    }
  }

  let totalExpense = assertPgBigInt(
    uncategorizedExpense + transferFees,
    "typicalSpend base expense",
  );
  for (const [catId, netSigned] of catSums.entries()) {
    if (netSigned >= 0n) continue;
    const cat = categories.get(catId);
    if (cat?.kind === "transfer") continue;
    // Both expense-category net outflows and income reversals count as outflow in report()
    totalExpense = assertPgBigInt(
      totalExpense + -netSigned,
      "typicalSpend totalExpense",
    );
  }

  return {
    value: totalExpense,
    period: range,
    currency: meta.baseCurrency,
    complete: true,
    missing: [],
    sources,
    asOf: range.to,
    version: TYPICAL_SPEND_CALC_VERSION,
    assumptions: baseAssumptions,
  };
}
