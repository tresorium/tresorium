import type { AccountKind, View, Visibility } from "@tresorium/core";
import { formatMoney } from "@tresorium/ui";

export interface DrillDownFilterDto {
  readonly view: View;
  readonly from: string;
  readonly to: string;
  readonly categoryId: string | null;
  readonly uncategorized?: boolean;
  readonly direction?: "inflow" | "outflow";
}

export interface CategoryGroupChildDto {
  readonly key: string;
  readonly categoryId: string | null;
  readonly parentCategoryId: string | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly amountMinor: string;
  readonly directAmountMinor: string;
  readonly shareBps: number | null;
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
  readonly drillDown: DrillDownFilterDto | null;
}

export interface CategoryGroupDto extends CategoryGroupChildDto {
  readonly children: readonly CategoryGroupChildDto[];
}

export type SankeyNodeKindDto =
  | "income"
  | "refund_inflow"
  | "deficit"
  | "pool"
  | "expense"
  | "transfer_fees"
  | "savings";

export interface SankeyNodeDto {
  readonly id: string;
  readonly label: string;
  readonly kind: SankeyNodeKindDto;
  readonly categoryId: string | null;
  readonly parentCategoryId: string | null;
  readonly isUncategorized: boolean;
  readonly isDirectLeaf: boolean;
  readonly depth: number;
  readonly amountMinor: string;
  readonly shareBps: number | null;
  readonly drillDown: DrillDownFilterDto | null;
}

export interface SankeyFlowDto {
  readonly source: string;
  readonly target: string;
  readonly amountMinor: string;
  readonly normalizedWeight: number;
  readonly kind: "inflow" | "deficit" | "outflow" | "subcategory" | "savings";
  readonly categoryId: string | null;
  readonly drillDown: DrillDownFilterDto | null;
}

export interface AccountBalanceDto {
  readonly accountId: string;
  readonly name: string;
  readonly kind: AccountKind;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly balanceMinor: string;
  readonly baseCurrency: string;
  readonly baseBalanceMinor: string | null;
  readonly fxAsOf: string | null;
}

export interface CurrencyBalanceTotalDto {
  readonly currency: string;
  readonly totalMinor: string;
  readonly accountCount: number;
  readonly baseTotalMinor: string | null;
}

export interface CashflowReportDto {
  readonly view: View;
  readonly from: string;
  readonly to: string;
  readonly baseCurrency: string;
  readonly income: string;
  readonly expense: string;
  readonly net: string;
  readonly economicExpense?: string;
  readonly economicNet?: string;
  readonly writeOffExpense?: string;
  readonly bankIncome?: string;
  readonly bankExpense?: string;
  readonly bankNet?: string;
  readonly bankSavings?: string;
  readonly bankDeficit?: string;
  readonly bankGroups?: readonly CategoryGroupDto[];
  readonly bankNodes?: readonly SankeyNodeDto[];
  readonly bankFlows?: readonly SankeyFlowDto[];
  readonly savings: string;
  readonly deficit: string;
  readonly inflow: string;
  readonly outflow: string;
  readonly transferFees: string;
  readonly transferVolume: string;
  readonly groups: readonly CategoryGroupDto[];
  readonly nodes: readonly SankeyNodeDto[];
  readonly flows: readonly SankeyFlowDto[];
  readonly balanceAsOf: string;
  readonly accountBalances: readonly AccountBalanceDto[];
  readonly balancesByCurrency: readonly CurrencyBalanceTotalDto[];
}

export interface MetricComparisonDto {
  readonly referenceMinor: string;
  readonly currentMinor: string;
  readonly deltaMinor: string;
  readonly deltaPercentBps: number | null;
}

export interface CategoryComparisonRowDto {
  readonly key: string;
  readonly categoryId: string | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
  readonly referenceMinor: string;
  readonly currentMinor: string;
  readonly deltaMinor: string;
  readonly deltaPercentBps: number | null;
  readonly referenceShareBps: number | null;
  readonly currentShareBps: number | null;
}

export interface PeriodComparisonDto {
  readonly view: View;
  readonly baseCurrency: string;
  readonly periodA: { readonly from: string; readonly to: string };
  readonly periodB: { readonly from: string; readonly to: string };
  readonly reportA: CashflowReportDto;
  readonly reportB: CashflowReportDto;
  readonly totals: {
    readonly income: MetricComparisonDto;
    readonly expense: MetricComparisonDto;
    readonly net: MetricComparisonDto;
    readonly savings: MetricComparisonDto;
    readonly deficit: MetricComparisonDto;
  };
  readonly categories: readonly CategoryComparisonRowDto[];
}

export interface MonthlyCategoryBreakdownDto {
  readonly key: string;
  readonly categoryId: string | null;
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly isUncategorized: boolean;
  readonly isRefundSurplus: boolean;
  readonly isTransferFees: boolean;
  readonly amountMinor: string;
  readonly shareBps: number | null;
}

export interface MonthlyTrendPointDto {
  readonly month: string;
  readonly from: string;
  readonly to: string;
  readonly income: string;
  readonly expense: string;
  readonly net: string;
  readonly economicExpense?: string;
  readonly economicNet?: string;
  readonly writeOffExpense?: string;
  readonly bankIncome?: string;
  readonly bankExpense?: string;
  readonly bankNet?: string;
  readonly bankSavings?: string;
  readonly bankDeficit?: string;
  readonly bankGroups?: readonly CategoryGroupDto[];
  readonly bankNodes?: readonly SankeyNodeDto[];
  readonly bankFlows?: readonly SankeyFlowDto[];
  readonly savings: string;
  readonly deficit: string;
  readonly transferFees: string;
  readonly momIncomeDeltaPercentBps: number | null;
  readonly momExpenseDeltaPercentBps: number | null;
  readonly categories: readonly MonthlyCategoryBreakdownDto[];
}

export interface TrendReportDto {
  readonly view: View;
  readonly from: string;
  readonly to: string;
  readonly baseCurrency: string;
  readonly months: readonly MonthlyTrendPointDto[];
  readonly summary: CashflowReportDto;
}

export type PeriodPreset =
  | "this_month"
  | "last_month"
  | "ytd"
  | "full_year"
  | "custom";

export function getLocalIsoDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export const YEAR_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isValidYearMonth(value: string): boolean {
  return YEAR_MONTH_RE.test(value);
}

export function tryGetMonthRange(
  yearMonth: string,
): { readonly from: string; readonly to: string } | null {
  if (!YEAR_MONTH_RE.test(yearMonth)) {
    return null;
  }
  const [yStr, mStr] = yearMonth.split("-");
  const y = Number.parseInt(yStr!, 10);
  const m = Number.parseInt(mStr!, 10);
  if (!Number.isInteger(y) || y < 1970 || y > 9998 || m < 1 || m > 12) {
    return null;
  }
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return {
    from: `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`,
    to: `${String(nextY).padStart(4, "0")}-${String(nextM).padStart(2, "0")}-01`,
  };
}

export function getMonthRange(yearMonth: string): {
  readonly from: string;
  readonly to: string;
} {
  const resolved = tryGetMonthRange(yearMonth);
  if (!resolved) {
    throw new RangeError(
      `Invalid year-month "${yearMonth}": expected YYYY-MM between 1970-01 and 9998-12`,
    );
  }
  return resolved;
}

export function getCurrentYearMonth(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function getPreviousYearMonth(now = new Date()): string {
  const y = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
  const m = now.getMonth() === 0 ? 12 : now.getMonth();
  return `${y}-${String(m).padStart(2, "0")}`;
}

export function resolvePresetRange(
  preset: Exclude<PeriodPreset, "custom">,
  now = new Date(),
): { readonly from: string; readonly to: string } {
  const y = now.getFullYear();
  if (preset === "this_month") {
    return getMonthRange(getCurrentYearMonth(now));
  }
  if (preset === "last_month") {
    return getMonthRange(getPreviousYearMonth(now));
  }
  if (preset === "full_year") {
    return {
      from: `${y}-01-01`,
      to: `${y + 1}-01-01`,
    };
  }
  // ytd: Jan 1 through tomorrow (half-open inclusive of today)
  const tomorrow = new Date(y, now.getMonth(), now.getDate() + 1);
  return {
    from: `${y}-01-01`,
    to: getLocalIsoDate(tomorrow),
  };
}

export function formatMinorString(
  minorText: string,
  currency: string,
  fmtLocale: string,
  options?: { readonly signed?: boolean },
): string {
  const value = BigInt(minorText);
  const formatted = formatMoney({ minor: value, currency }, fmtLocale);
  if (options?.signed && value > 0n && !formatted.startsWith("+")) {
    return `+${formatted}`;
  }
  return formatted;
}

export function formatBps(
  bps: number | null,
  fmtLocale: string,
  options?: { readonly signed?: boolean },
): string | null {
  if (bps === null || !Number.isFinite(bps)) {
    return null;
  }
  const pct = bps / 100;
  const formatted = new Intl.NumberFormat(fmtLocale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(Math.abs(pct));
  if (bps < 0) return `−${formatted}%`;
  if (options?.signed && bps > 0) return `+${formatted}%`;
  return `${formatted}%`;
}

export function buildTransactionsDrillDownUrl(filter: DrillDownFilterDto): string {
  const qs = new URLSearchParams();
  qs.set("view", filter.view);
  qs.set("from", filter.from);
  qs.set("to", filter.to);
  if (filter.categoryId) {
    qs.set("categoryId", filter.categoryId);
  }
  if (filter.uncategorized) {
    qs.set("uncategorized", "true");
  }
  if (filter.direction) {
    qs.set("direction", filter.direction);
  }
  return `/transactions?${qs.toString()}`;
}

export interface ChartThemeColors {
  readonly fg: string;
  readonly fgMuted: string;
  readonly surface: string;
  readonly surface2: string;
  readonly border: string;
  readonly accent: string;
  readonly success: string;
  readonly warn: string;
  readonly danger: string;
  readonly fontSans: string;
  readonly fontMono: string;
}

export function readChartThemeColors(): ChartThemeColors {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return {
      fg: "#0f172a",
      fgMuted: "#475569",
      surface: "#ffffff",
      surface2: "#f1f5f9",
      border: "#cbd5e1",
      accent: "#047857",
      success: "#047857",
      warn: "#b45309",
      danger: "#b91c1c",
      fontSans: "sans-serif",
      fontMono: "monospace",
    };
  }
  const styles = getComputedStyle(document.documentElement);
  const read = (prop: string, fallback: string): string => {
    const val = styles.getPropertyValue(prop).trim();
    return val.length > 0 ? val : fallback;
  };
  return {
    fg: read("--tr-fg", "#0f172a"),
    fgMuted: read("--tr-fg-muted", "#475569"),
    surface: read("--tr-surface", "#ffffff"),
    surface2: read("--tr-surface-2", "#f1f5f9"),
    border: read("--tr-border", "#cbd5e1"),
    accent: read("--tr-accent", "#047857"),
    success: read("--tr-success", "#047857"),
    warn: read("--tr-warn", "#b45309"),
    danger: read("--tr-danger", "#b91c1c"),
    fontSans: read("--tr-font-sans", "sans-serif"),
    fontMono: read("--tr-font-mono", "monospace"),
  };
}
