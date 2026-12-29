import { useQuery } from "@tanstack/react-query";
import { computeNormalizedWeight, type View } from "@tresorium/core";
import {
  AnimatedMoney,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CoinGlintBurst,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  formatHumanDateRange,
  formatMoney,
  getLocaleDecimalSeparator,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  StatePanel,
  TresoAvatar,
  useUiPrivacyMask,
} from "@tresorium/ui";
import { BarChart, type BarSeriesOption } from "echarts/charts";
import {
  GridComponent,
  type GridComponentOption,
  LegendComponent,
  type LegendComponentOption,
  TooltipComponent,
  type TooltipComponentOption,
} from "echarts/components";
import { type ComposeOption, type ECharts, init, use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Bell,
  Briefcase,
  CalendarClock,
  Camera,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  GitBranch,
  Globe2,
  Landmark,
  PlusCircle,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import {
  shouldDisableChartAnimation,
  useChartVisible,
  useManagedEChart,
  useThemeRevision,
} from "../lib/charts.js";
import { presentIssue } from "../lib/presentIssue.js";
import { computeDashboardWealthBreakdown } from "../lib/wealthBreakdown.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { STALE_TIME_MS } from "../queryClient.js";
import {
  type CashflowReportDto,
  type CategoryGroupDto,
  type DrillDownFilterDto,
  formatBps,
  formatMinorString,
  type MonthlyTrendPointDto,
  type PeriodPreset,
  readChartThemeColors,
  resolvePresetRange,
  type TrendReportDto,
} from "./analyticsClient.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";
import type { WorkspacePreferencesDto } from "./Onboarding.js";

const DataHealthInlineCard = React.lazy(() =>
  Promise.all([
    import("./DataHealth.js"),
    ensureNamespacesLoaded(["dataHealth"]),
  ]).then(([mod]) => ({ default: mod.DataHealthInlineCard })),
);

const InboxPendingWidget = React.lazy(() =>
  Promise.all([
    import("./Inbox.js"),
    ensureNamespacesLoaded(["inbox"]),
  ]).then(([mod]) => ({ default: mod.InboxPendingWidget })),
);

const ExpiringContractsWidget = React.lazy(() =>
  Promise.all([
    import("./Contracts.js"),
    ensureNamespacesLoaded(["contracts"]),
  ]).then(([mod]) => ({ default: mod.ExpiringContractsWidget })),
);

interface DashboardSummaryNetWorthDto {
  readonly latestDay: string | null;
  readonly latestMinor: string | null;
  readonly assetsMinor: string | null;
  readonly liabilitiesMinor: string | null;
  readonly cashMinor: string | null;
  readonly investmentsMinor: string | null;
  readonly missingCount: number;
  readonly sparkline: readonly {
    readonly day: string;
    readonly totalMinor: string;
  }[];
}

interface DashboardUpcomingItemDto {
  readonly id: string;
  readonly kind: "subscription" | "contract";
  readonly title: string;
  readonly dueOn: string;
  readonly amountMinor: string | null;
  readonly currency: string | null;
}

interface DashboardBudgetTileDto {
  readonly budgetId: string;
  readonly name: string;
  readonly limitMinor: string;
  readonly spentMinor: string;
  readonly percentUsed: number;
  readonly exceeded: boolean;
  readonly currency: string;
}

interface DashboardGoalTileDto {
  readonly goalId: string;
  readonly name: string;
  readonly targetMinor: string;
  readonly savedMinor: string;
  readonly percentComplete: number;
  readonly currency: string;
}

interface DashboardSummaryPayloadDto {
  readonly report: CashflowReportDto;
  readonly trend: TrendReportDto;
  readonly netWorth?: DashboardSummaryNetWorthDto | null;
  readonly upcoming7d?: readonly DashboardUpcomingItemDto[];
  readonly topBudgets?: readonly DashboardBudgetTileDto[];
  readonly topGoals?: readonly DashboardGoalTileDto[];
  readonly attention?: {
    readonly dataHealthCount: number;
    readonly pendingInboxCount: number;
    readonly expiringContractsCount: number;
  };
}

interface DashboardWealthGapDto {
  readonly kind: string;
  readonly day: string;
  readonly instrument: string;
  readonly currency: string;
  readonly reason: string;
}

interface DashboardWealthDayDto {
  readonly day: string;
  readonly baseCurrency: string;
  readonly cashMinor: string;
  readonly brokerMinor: string;
  readonly walletMinor: string | null;
  readonly manualCryptoMinor: string;
  readonly metalsMinor: string;
  readonly propertyMinor: string;
  readonly bondsMinor: string;
  readonly receivablesMinor?: string;
  readonly liabilitiesMinor: string;
  readonly totalMinor: string;
  readonly isComplete: boolean;
  readonly missing: readonly DashboardWealthGapDto[];
}

interface DashboardWealthHistoryDto {
  readonly days: readonly DashboardWealthDayDto[];
  readonly missingCount: number;
}

interface DashboardPerformanceDto {
  readonly from: string | null;
  readonly to: string | null;
  readonly twr: {
    readonly bps: string | null;
    readonly warning: string | null;
  };
  readonly xirr: {
    readonly bps: string | null;
    readonly warning: string | null;
  };
  readonly incompleteDaysCount: number;
}

function formatReturnBps(bpsStr: string | null, locale: string): string {
  if (bpsStr === null) return "—";
  const bps = BigInt(bpsStr);
  const sign = bps < 0n ? "−" : bps > 0n ? "+" : "";
  const abs = bps < 0n ? -bps : bps;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, "0");
  const wholeFmt = new Intl.NumberFormat(locale).format(whole);
  const decSep = getLocaleDecimalSeparator(locale);
  return `${sign}${wholeFmt}${decSep}${frac}%`;
}

use([
  BarChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);

type DashboardBarOption = ComposeOption<
  | BarSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
>;

export interface DashboardProps {
  readonly prefs: WorkspacePreferencesDto;
  readonly userName?: string | null;
  readonly view?: View;
  readonly investmentsModuleEnabled?: boolean;
  readonly dataHealthEnabled?: boolean;
  readonly inboxModuleEnabled?: boolean;
  readonly contractsModuleEnabled?: boolean;
  readonly onViewChange?: (nextView: View) => void;
  readonly onOpenTransactions: () => void;
  readonly onOpenCashflow: () => void;
  readonly onOpenAccounts: () => void;
  readonly onOpenNetWorth?: () => void;
  readonly onOpenDataHealth?: (path?: string) => void;
  readonly onOpenInbox?: () => void;
  readonly onOpenContracts?: () => void;
  readonly onOpenTreso?: (topic?: string) => void;
  readonly onNavigate?: (path: string) => void;
  readonly onEditSetup: () => void;
  readonly onOpenSecurity: () => void;
  readonly onDrillDown: (filter: DrillDownFilterDto) => void;
}

const PRESET_OPTIONS: readonly PeriodPreset[] = [
  "this_month",
  "last_month",
  "ytd",
  "full_year",
  "custom",
];

function computeBarScale(
  months: readonly MonthlyTrendPointDto[],
): {
  readonly maxMinor: bigint;
  readonly incomeWeights: number[];
  readonly expenseWeights: number[];
} {
  let maxMinor = 0n;
  for (const m of months) {
    const inc = BigInt(m.income);
    const exp = BigInt(m.expense);
    if (inc > maxMinor) maxMinor = inc;
    if (exp > maxMinor) maxMinor = exp;
  }
  const incomeWeights = months.map((m) => {
    const val = BigInt(m.income);
    return val > 0n && maxMinor > 0n
      ? computeNormalizedWeight(val, maxMinor)
      : 0;
  });
  const expenseWeights = months.map((m) => {
    const val = BigInt(m.expense);
    return val > 0n && maxMinor > 0n
      ? computeNormalizedWeight(val, maxMinor)
      : 0;
  });
  return { maxMinor, incomeWeights, expenseWeights };
}

function buildSparklineGeometry(values: readonly bigint[]): {
  readonly linePath: string;
  readonly areaPath: string;
  readonly lastX: number;
  readonly lastY: number;
} {
  const width = 280;
  const height = 56;
  const padX = 8;
  const padY = 8;

  if (values.length < 2) {
    const y = height - 18;
    return {
      linePath: `M ${padX} ${y} L ${width - padX} ${y}`,
      areaPath: `M ${padX} ${height} L ${padX} ${y} L ${width - padX} ${y} L ${width - padX} ${height} Z`,
      lastX: width - padX,
      lastY: y,
    };
  }

  let minVal = values[0]!;
  let maxVal = values[0]!;
  for (const v of values) {
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const span = maxVal - minVal;
  const usableW = width - padX * 2;
  const usableH = height - padY * 2;

  const points = values.map((v, idx) => {
    const x = padX + (idx / (values.length - 1)) * usableW;
    let ratio = 0.5;
    if (span > 0n) {
      const scaled = ((v - minVal) * 1000n) / span;
      ratio = Number(scaled) / 1000;
    }
    const y = padY + (1 - ratio) * usableH;
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
  });

  const linePath = points
    .map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.x} ${pt.y}`)
    .join(" ");
  const last = points[points.length - 1]!;
  const first = points[0]!;
  const areaPath = `${linePath} L ${last.x} ${height} L ${first.x} ${height} Z`;

  return { linePath, areaPath, lastX: last.x, lastY: last.y };
}

function VaultSparkline({
  values,
  ariaLabel,
}: {
  readonly values: readonly bigint[];
  readonly ariaLabel: string;
}): React.JSX.Element {
  const gradId = React.useId();
  const { linePath, areaPath, lastX, lastY } = React.useMemo(
    () => buildSparklineGeometry(values),
    [values],
  );

  return (
    <svg
      viewBox="0 0 280 56"
      role="img"
      aria-label={ariaLabel}
      data-testid="dashboard-vault-sparkline"
      className="h-14 w-full max-w-[280px] overflow-visible"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--tr-spark)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--tr-spark)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke="var(--tr-spark)"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle
        cx={lastX}
        cy={lastY}
        r="6"
        fill="var(--tr-spark)"
        fillOpacity="0.32"
        className="tr-spark-pulse"
      />
      <circle cx={lastX} cy={lastY} r="3.2" fill="var(--tr-spark)" />
    </svg>
  );
}

const createDashboardCanvasChart = (el: HTMLDivElement): ECharts =>
  init(el, undefined, { renderer: "canvas" });

function MonthlyBarChart({
  months,
  baseCurrency,
  fmtLocale,
  view,
  onDrillDown,
}: {
  readonly months: readonly MonthlyTrendPointDto[];
  readonly baseCurrency: string;
  readonly fmtLocale: string;
  readonly view: View;
  readonly onDrillDown: (filter: DrillDownFilterDto) => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const themeRevision = useThemeRevision();
  const isVisible = useChartVisible(containerRef);
  const chart = useManagedEChart(
    containerRef,
    createDashboardCanvasChart,
    isVisible,
  );

  React.useEffect(() => {
    const instance = chart;
    if (!instance) return;

    const colors = readChartThemeColors();
    const { incomeWeights, expenseWeights } = computeBarScale(months);
    const incomeLabel = t("cashflow.directions.income");
    const expenseLabel = t("cashflow.directions.expense");

    const disableAnim = shouldDisableChartAnimation();
    const option: DashboardBarOption = {
      animation: !disableAnim,
      animationDuration: disableAnim ? 0 : 260,
      grid: {
        top: 38,
        right: 16,
        bottom: 28,
        left: 16,
        containLabel: false,
      },
      legend: {
        top: 4,
        left: 0,
        textStyle: {
          color: colors.fgMuted,
          fontFamily: colors.fontSans,
          fontSize: 12,
        },
        data: [incomeLabel, expenseLabel],
      },
      tooltip: {
        trigger: "axis",
        renderMode: "richText",
        confine: true,
        backgroundColor: colors.surface,
        borderColor: colors.border,
        textStyle: {
          color: colors.fg,
          fontFamily: colors.fontMono,
          fontSize: 12,
        },
        axisPointer: { type: "shadow" },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex ?? -1;
          const point = months[idx];
          if (!point) return "";
          const incFmt = privacyMasked
            ? PRIVACY_MASK_TEXT
            : formatMinorString(point.income, baseCurrency, fmtLocale);
          const expFmt = privacyMasked
            ? PRIVACY_MASK_TEXT
            : formatMinorString(point.expense, baseCurrency, fmtLocale);
          const defVal = BigInt(point.deficit);
          const balLine =
            defVal > 0n
              ? `${t("cashflow.kpi.deficit")}: ${privacyMasked ? PRIVACY_MASK_TEXT : formatMinorString(point.deficit, baseCurrency, fmtLocale)}`
              : `${t("cashflow.kpi.savings")}: ${privacyMasked ? PRIVACY_MASK_TEXT : formatMinorString(point.savings, baseCurrency, fmtLocale)}`;
          return [
            point.month,
            `${incomeLabel}: ${incFmt}`,
            `${expenseLabel}: ${expFmt}`,
            balLine,
          ].join("\n");
        },
      },
      xAxis: {
        type: "category",
        data: months.map((m) => m.month.slice(5)),
        axisLine: { lineStyle: { color: colors.border } },
        axisLabel: {
          color: colors.fgMuted,
          fontFamily: colors.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        show: false,
        max: 10000,
      },
      series: [
        {
          name: incomeLabel,
          type: "bar",
          barMaxWidth: 18,
          itemStyle: {
            color: colors.success,
            borderRadius: [4, 4, 0, 0],
          },
          data: incomeWeights,
        },
        {
          name: expenseLabel,
          type: "bar",
          barMaxWidth: 18,
          itemStyle: {
            color: colors.danger,
            borderRadius: [4, 4, 0, 0],
          },
          data: expenseWeights,
        },
      ],
    };

    instance.setOption(option, true);
    instance.off("click");
    instance.on("click", (params: { dataIndex?: number }) => {
      const idx = params.dataIndex;
      if (typeof idx === "number" && months[idx]) {
        const pt = months[idx]!;
        onDrillDown({
          view,
          from: pt.from,
          to: pt.to,
          categoryId: null,
        });
      }
    });
  }, [chart, months, baseCurrency, fmtLocale, view, onDrillDown, privacyMasked, t, themeRevision]);

  const yearLabel = months[0]?.month.slice(0, 4) ?? "";

  return (
    <div className="space-y-2">
      <div
        ref={containerRef}
        role="img"
        aria-label={t("cashflow.yearly.chartAriaLabel", { year: yearLabel })}
        data-testid="dashboard-monthly-chart"
        className="h-56 w-full cursor-pointer"
      />
      <ul className="sr-only">
        {months.map((m) => (
          <li key={m.month}>
            {m.month}: {t("cashflow.directions.income")}{" "}
            {privacyMasked
              ? PRIVACY_MASK_TEXT
              : formatMinorString(m.income, baseCurrency, fmtLocale)}
            , {t("cashflow.directions.expense")}{" "}
            {privacyMasked
              ? PRIVACY_MASK_TEXT
              : formatMinorString(m.expense, baseCurrency, fmtLocale)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function localizeGroupName(
  group: CategoryGroupDto,
  t: TFunction,
): string {
  if (group.isTransferFees) return t("cashflow.specialLabels.transferFees");
  if (group.isUncategorized) {
    return group.kind === "income"
      ? t("cashflow.specialLabels.uncategorizedIncome")
      : t("cashflow.specialLabels.uncategorizedExpense");
  }
  return group.name;
}

export function Dashboard({
  prefs,
  userName,
  view: controlledView,
  investmentsModuleEnabled: controlledInvestmentsEnabled,
  dataHealthEnabled: controlledDataHealthEnabled,
  inboxModuleEnabled: controlledInboxEnabled,
  contractsModuleEnabled: controlledContractsEnabled,
  onOpenTransactions,
  onOpenCashflow,
  onOpenAccounts,
  onOpenNetWorth,
  onOpenDataHealth,
  onOpenInbox,
  onOpenContracts,
  onOpenTreso,
  onNavigate,
  onEditSetup,
  onOpenSecurity,
  onDrillDown,
}: DashboardProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(prefs.locale);
  const investmentsModuleEnabled =
    controlledInvestmentsEnabled ??
    prefs.enabledModules.includes("investments_net_worth");
  const dataHealthEnabled =
    controlledDataHealthEnabled ??
    prefs.enabledModules.includes("data_health");
  const inboxModuleEnabled =
    controlledInboxEnabled ?? prefs.enabledModules.includes("inbox");
  const contractsModuleEnabled =
    controlledContractsEnabled ?? prefs.enabledModules.includes("contracts");
  const receiptsModuleEnabled = prefs.enabledModules.includes("receipts_invoices");
  const budgetsModuleEnabled = prefs.enabledModules.includes("budgets");
  const goalsModuleEnabled = prefs.enabledModules.includes("goals");
  const isBusinessWorkspace = prefs.workspaceKind === "business";
  const businessModuleEnabled =
    isBusinessWorkspace && prefs.enabledModules.includes("business");
  const currentYm = React.useMemo(
    () => new Date().toISOString().slice(0, 7),
    [],
  );
  const handleOpenContracts =
    onOpenContracts ?? (onNavigate ? () => onNavigate("/contracts") : undefined);

  const view: View = controlledView ?? "all";
  const [preset, setPreset] = React.useState<PeriodPreset>("this_month");
  const initialRange = React.useMemo(() => resolvePresetRange("this_month"), []);
  const [range, setRange] = React.useState<{
    readonly from: string;
    readonly to: string;
  }>(initialRange);
  const [customFrom, setCustomFrom] = React.useState(initialRange.from);
  const [customTo, setCustomTo] = React.useState(initialRange.to);
  const [rangeError, setRangeError] = React.useState<string | null>(null);
  const [todoOpen, setTodoOpen] = React.useState(false);

  const activeYear = range.from.slice(0, 4);

  const summaryQuery = useQuery({
    queryKey: [
      "financial",
      prefs.workspaceId,
      view,
      "dashboard-summary",
      range.from,
      range.to,
      activeYear,
      prefs.baseCurrency,
    ],
    staleTime: STALE_TIME_MS.liveBalance,
    queryFn: async ({ signal }) => {
      const qs = new URLSearchParams({
        view,
        from: range.from,
        to: range.to,
        year: activeYear,
        baseCurrency: prefs.baseCurrency,
      });
      const res = await fetch(`/api/v1/dashboard/summary?${qs.toString()}`, {
        credentials: "include",
        signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP_${res.status}`);
      }
      return (await res.json()) as DashboardSummaryPayloadDto;
    },
  });

  const reportData = summaryQuery.data?.report ?? null;

  const businessReservesQuery = useQuery({
    queryKey: [
      "financial",
      prefs.workspaceId,
      "dashboard-business-reserves",
      currentYm,
    ],
    enabled: businessModuleEnabled,
    staleTime: STALE_TIME_MS.liveBalance,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/business/reserves?period=${encodeURIComponent(currentYm)}`,
        {
          credentials: "include",
          signal,
        },
      );
      if (!res.ok) return null;
      return (await res.json()) as {
        readonly report?: {
          readonly value?: {
            readonly balance: string;
            readonly unpaid: {
              readonly zus: string;
              readonly pit: string;
              readonly vat: string;
            };
            readonly known: string;
            readonly available: string;
            readonly pendingDocuments: number;
          } | null;
          readonly currency?: string;
        };
      };
    },
  });

  const businessReportValue = businessReservesQuery.data?.report?.value ?? null;
  const businessReportCurrency =
    businessReservesQuery.data?.report?.currency ?? prefs.baseCurrency;
  const businessAvailableMinor = businessReportValue
    ? BigInt(businessReportValue.available)
    : null;
  const businessUnpaidReservesMinor = businessReportValue
    ? BigInt(businessReportValue.unpaid.zus) +
      BigInt(businessReportValue.unpaid.pit) +
      BigInt(businessReportValue.unpaid.vat)
    : null;
  const businessBalanceMinor = businessReportValue
    ? BigInt(businessReportValue.balance)
    : null;
  const isBusinessCashNegative =
    isBusinessWorkspace &&
    businessAvailableMinor !== null &&
    businessAvailableMinor < 0n;
  const trendData = summaryQuery.data?.trend ?? null;
  const summaryNetWorth = summaryQuery.data?.netWorth ?? null;
  const upcoming7d = summaryQuery.data?.upcoming7d ?? [];
  const topBudgets = summaryQuery.data?.topBudgets ?? [];
  const topGoals = summaryQuery.data?.topGoals ?? [];
  const attention = summaryQuery.data?.attention ?? {
    dataHealthCount: 0,
    pendingInboxCount: 0,
    expiringContractsCount: 0,
  };
  const totalAttentionCount =
    attention.dataHealthCount +
    attention.pendingInboxCount +
    attention.expiringContractsCount;

  const status: "loading" | "ready" | "error" = summaryQuery.isError
    ? "error"
    : summaryQuery.isPending && !reportData
      ? "loading"
      : "ready";

  const dashboardSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || reportData === null) return [];
    const sigs: TresoSignalId[] = [];
    if (reportData.accountBalances.length === 0) {
      sigs.push("day0_no_accounts");
    }
    if (
      isBusinessWorkspace &&
      businessUnpaidReservesMinor !== null &&
      businessUnpaidReservesMinor > 0n
    ) {
      sigs.push("jdg_unpaid_reserves");
    }
    if (isBusinessCashNegative) {
      sigs.push("jdg_negative_available");
    }
    if (attention.dataHealthCount > 0) {
      sigs.push("data_health_warnings");
    }
    if (attention.pendingInboxCount > 0) {
      sigs.push("inbox_unprocessed_items");
    }
    if (attention.expiringContractsCount > 0) {
      sigs.push("contracts_expiring_soon");
    }
    return sigs;
  }, [
    status,
    reportData,
    isBusinessWorkspace,
    businessUnpaidReservesMinor,
    isBusinessCashNegative,
    attention.dataHealthCount,
    attention.pendingInboxCount,
    attention.expiringContractsCount,
  ]);

  const dashboardSubTab =
    status === "ready" &&
    reportData !== null &&
    reportData.accountBalances.length === 0
      ? "day0"
      : isBusinessWorkspace
        ? "business"
        : "overview";

  useTresoScreen({
    screenId: "dashboard",
    subTab: dashboardSubTab,
    periodPreset: preset,
    realSignals: dashboardSignals,
    dataState:
      status === "error"
        ? "error"
        : status === "loading"
          ? "loading"
          : reportData && reportData.accountBalances.length === 0
            ? "empty"
            : "ready",
  });

  const loadDashboard = React.useCallback(async () => {
    await summaryQuery.refetch();
  }, [summaryQuery]);

  const [wealthStatus, setWealthStatus] = React.useState<
    "disabled" | "loading" | "ready" | "error"
  >(investmentsModuleEnabled ? "loading" : "disabled");
  const [wealthHistory, setWealthHistory] =
    React.useState<DashboardWealthHistoryDto | null>(null);
  const [wealthPerf, setWealthPerf] =
    React.useState<DashboardPerformanceDto | null>(null);
  const [wealthErrorCode, setWealthErrorCode] = React.useState<string | null>(
    null,
  );
  const wealthAbortRef = React.useRef<AbortController | null>(null);
  const wealthSeqRef = React.useRef(0);

  const loadWealthSummary = React.useCallback(async () => {
    wealthAbortRef.current?.abort();
    if (!investmentsModuleEnabled) {
      setWealthStatus("disabled");
      setWealthHistory(null);
      setWealthPerf(null);
      setWealthErrorCode(null);
      return;
    }

    const controller = new AbortController();
    wealthAbortRef.current = controller;
    const seq = ++wealthSeqRef.current;

    setWealthStatus("loading");
    setWealthErrorCode(null);
    try {
      const qs = new URLSearchParams({
        view,
        baseCurrency: prefs.baseCurrency,
      }).toString();
      const [histRes, perfRes] = await Promise.all([
        fetch(`/api/v1/net-worth/history?${qs}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch(`/api/v1/net-worth/performance?${qs}`, {
          credentials: "include",
          signal: controller.signal,
        }),
      ]);
      if (seq !== wealthSeqRef.current || controller.signal.aborted) return;
      if (!histRes.ok || !perfRes.ok) {
        const failedRes = !histRes.ok ? histRes : perfRes;
        let errBody: unknown = null;
        try {
          errBody = await failedRes.json();
        } catch {
          errBody = null;
        }
        if (seq !== wealthSeqRef.current || controller.signal.aborted) return;
        const code = extractApiErrorCode(errBody);
        if (code === "MODULE_DISABLED") {
          setWealthStatus("disabled");
          setWealthHistory(null);
          setWealthPerf(null);
          setWealthErrorCode(null);
          return;
        }
        setWealthErrorCode(code ?? `HTTP_${failedRes.status}`);
        setWealthStatus("error");
        return;
      }
      const [histJson, perfJson] = (await Promise.all([
        histRes.json(),
        perfRes.json(),
      ])) as [DashboardWealthHistoryDto, DashboardPerformanceDto];
      if (seq !== wealthSeqRef.current || controller.signal.aborted) return;
      setWealthHistory(histJson);
      setWealthPerf(perfJson);
      setWealthStatus("ready");
    } catch (err) {
      if (
        seq !== wealthSeqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setWealthErrorCode("NETWORK_ERROR");
      setWealthStatus("error");
    }
  }, [investmentsModuleEnabled, view, prefs.baseCurrency]);

  React.useEffect(() => {
    void loadWealthSummary();
    return () => {
      wealthAbortRef.current?.abort();
    };
  }, [loadWealthSummary]);

  const handleSelectPreset = (nextPreset: PeriodPreset) => {
    setPreset(nextPreset);
    setRangeError(null);
    if (nextPreset !== "custom") {
      const resolved = resolvePresetRange(nextPreset);
      setRange(resolved);
      setCustomFrom(resolved.from);
      setCustomTo(resolved.to);
    }
  };

  const handleApplyCustom = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customFrom || !customTo || customFrom >= customTo) {
      setRangeError(t("cashflow.invalidRange"));
      return;
    }
    setRangeError(null);
    setRange({ from: customFrom, to: customTo });
  };

  const baseCurrency = reportData?.baseCurrency ?? prefs.baseCurrency;

  const incomeMinor = reportData ? BigInt(reportData.income) : 0n;
  const expenseMinor = reportData ? BigInt(reportData.expense) : 0n;
  const savingsMinor = reportData ? BigInt(reportData.savings) : 0n;
  const deficitMinor = reportData ? BigInt(reportData.deficit) : 0n;
  const transferVolumeMinor = reportData ? BigInt(reportData.transferVolume) : 0n;
  const transferFeesMinor = reportData ? BigInt(reportData.transferFees) : 0n;

  const {
    totalBaseBalanceMinor,
    unconvertedAccountCount,
    allAccountsUnconverted,
  } = React.useMemo(() => {
    if (!reportData || reportData.accountBalances.length === 0) {
      return {
        totalBaseBalanceMinor: 0n,
        unconvertedAccountCount: 0,
        allAccountsUnconverted: false,
      };
    }
    let sum = 0n;
    let missing = 0;
    for (const acc of reportData.accountBalances) {
      if (acc.baseBalanceMinor !== null) {
        sum += BigInt(acc.baseBalanceMinor);
      } else {
        missing += 1;
      }
    }
    return {
      totalBaseBalanceMinor: sum,
      unconvertedAccountCount: missing,
      allAccountsUnconverted: missing === reportData.accountBalances.length,
    };
  }, [reportData]);

  const heroNetWorthMinor = React.useMemo(() => {
    if (
      investmentsModuleEnabled &&
      summaryNetWorth &&
      summaryNetWorth.latestMinor !== null
    ) {
      return BigInt(summaryNetWorth.latestMinor);
    }
    return totalBaseBalanceMinor;
  }, [investmentsModuleEnabled, summaryNetWorth, totalBaseBalanceMinor]);

  const sparklineValues = React.useMemo<readonly bigint[]>(() => {
    if (summaryNetWorth && summaryNetWorth.sparkline.length >= 2) {
      return summaryNetWorth.sparkline.map((pt) => BigInt(pt.totalMinor));
    }
    if (trendData && trendData.months.length >= 2) {
      let running = 0n;
      const pts: bigint[] = [];
      for (const m of trendData.months) {
        running += BigInt(m.income) - BigInt(m.expense);
        pts.push(running);
      }
      return pts;
    }
    return [];
  }, [summaryNetWorth, trendData]);

  const expenseGroups = React.useMemo(
    () =>
      (reportData?.groups ?? [])
        .filter((g) => g.kind === "expense")
        .slice(0, 6),
    [reportData],
  );

  const [day0Ready, setDay0Ready] = React.useState(false);
  const [starterProgressDismissed, setStarterProgressDismissed] =
    React.useState(false);

  React.useEffect(() => {
    let active = true;
    void ensureNamespacesLoaded(["day0"]).then(() => {
      if (active) setDay0Ready(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const hasAccounts = (reportData?.accountBalances.length ?? 0) > 0;
  const isDay0 = status === "ready" && !hasAccounts;
  const hasAnyLedgerFlows =
    incomeMinor > 0n || expenseMinor > 0n || transferVolumeMinor > 0n;
  const hasBudgetsOrGoals = topBudgets.length > 0 || topGoals.length > 0;

  const day0CompletedCount =
    (hasAccounts ? 1 : 0) +
    (hasAnyLedgerFlows ? 1 : 0) +
    (hasBudgetsOrGoals ? 1 : 0);

  const openAddFirstAccount = () => {
    if (onNavigate) {
      onNavigate("/accounts?create=1&returnTo=%2Fdashboard");
    } else {
      onOpenAccounts();
    }
  };

  const openStep3Target = () => {
    if (onNavigate && budgetsModuleEnabled) {
      onNavigate("/budgets");
    } else if (onNavigate && goalsModuleEnabled) {
      onNavigate("/goals");
    } else {
      onEditSetup();
    }
  };

  const humanRangeLabel = React.useMemo(
    () => formatHumanDateRange(range.from, range.to, fmtLocale),
    [range.from, range.to, fmtLocale],
  );

  const trimmedFirstName = React.useMemo(() => {
    if (!userName) return null;
    const first = userName.trim().split(/\s+/)[0];
    return first && first.length > 0 ? first : null;
  }, [userName]);

  const tresoNoteMessage = isBusinessCashNegative
    ? t("dashboard.business.tresoNoteNegativeCash")
    : !hasAccounts
      ? isBusinessWorkspace
        ? t("dashboard.business.tresoNoteDay0")
        : t("dashboard.tresoNoteDay0")
      : totalAttentionCount > 0
        ? t("dashboard.tresoNoteAttention", { count: totalAttentionCount })
        : savingsMinor > 0n
          ? t("dashboard.tresoNoteSurplus")
          : t("dashboard.tresoNoteCalm");

  const hasTodoSources =
    (dataHealthEnabled && Boolean(onOpenDataHealth)) ||
    (inboxModuleEnabled && Boolean(onOpenInbox)) ||
    (contractsModuleEnabled && Boolean(handleOpenContracts));

  const formatSignedIncome = (value: bigint) =>
    value > 0n
      ? `+${formatMoney({ minor: value, currency: baseCurrency }, fmtLocale)}`
      : formatMoney({ minor: value, currency: baseCurrency }, fmtLocale);

  const formatSignedExpense = (value: bigint) =>
    value > 0n
      ? `−${formatMoney({ minor: value, currency: baseCurrency }, fmtLocale)}`
      : formatMoney({ minor: value, currency: baseCurrency }, fmtLocale);

  return (
    <div data-testid="dashboard-view" className="mx-auto max-w-6xl space-y-6">
      {/* Row 0: Greeting + Single Consolidated Attention Pill */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
              {trimmedFirstName
                ? t("dashboard.greetingPersonal", { name: trimmedFirstName })
                : t("dashboard.greeting")}
            </h1>
            <Badge
              variant="accent"
              data-testid="dashboard-country-pack"
              className="tr-tabular"
            >
              <Globe2 className="h-3.5 w-3.5" aria-hidden="true" />
              {prefs.countryPack
                ? t("dashboard.countryPackBadge", {
                    pack: prefs.countryPack.toUpperCase(),
                  })
                : t("dashboard.noCountryPackBadge")}
            </Badge>
          </div>
          <p className="tr-muted text-xs">
            {isDay0
              ? t("dashboard.day0Vault.subtitle")
              : t("dashboard.periodSummaryLine", {
                  period: humanRangeLabel,
                })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {totalAttentionCount > 0 && hasTodoSources ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setTodoOpen(true)}
              data-testid="dashboard-attention-pill"
            >
              <Bell className="h-3.5 w-3.5 text-[var(--tr-warn)]" aria-hidden="true" />
              <span className="tr-tabular">
                {t("dashboard.attentionPill", { count: totalAttentionCount })}
              </span>
            </Button>
          ) : null}
          {!isDay0 ? (
            <Button
              variant="primary"
              size="sm"
              onClick={onOpenCashflow}
              data-testid="dashboard-open-cashflow"
            >
              <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("dashboard.openCashflow")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {status === "error" ? (
        <StatePanel
          state="error"
          testId="dashboard-report-error"
          title={t("dashboard.reportErrorTitle")}
          description={t("dashboard.reportErrorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadDashboard()}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : null}

      {/* Dedicated JDG Business KPI Panel (Available Cash After Reserves + Tax Alert) */}
      {isBusinessWorkspace && businessModuleEnabled ? (
        <Card
          data-testid="business-dashboard-panel"
          className={
            isBusinessCashNegative
              ? "border-[var(--tr-danger)] bg-[var(--tr-danger-soft)]/30"
              : "border-[var(--tr-border-strong)]/40"
          }
        >
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="flex items-center gap-2">
                  <Briefcase className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                  <span>{t("dashboard.business.title")}</span>
                </CardTitle>
                <Badge variant={isBusinessCashNegative ? "danger" : "accent"}>
                  {isBusinessCashNegative
                    ? t("dashboard.business.negativeCashBadge")
                    : currentYm}
                </Badge>
              </div>
              {onNavigate ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid="dashboard-business-open-reserves"
                    onClick={() => onNavigate("/business")}
                  >
                    <span>{t("dashboard.business.openReservesCta")}</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="dashboard-business-open-accountant"
                    onClick={() => onNavigate("/business/accountant")}
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("nav.businessAccountant")}</span>
                  </Button>
                </div>
              ) : null}
            </div>
            <CardDescription>{t("dashboard.business.subtitle")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {isBusinessCashNegative ? (
              <div
                role="alert"
                data-testid="dashboard-business-negative-cash-alert"
                className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2.5 text-sm font-medium text-[var(--tr-danger-fg)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t("dashboard.business.negativeCashAlert")}</span>
              </div>
            ) : null}
            {businessReportValue ? (
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
                  <p className="tr-muted text-xs">{t("dashboard.business.availableCashLabel")}</p>
                  <MoneyAmount
                    as="p"
                    data-testid="dashboard-business-available-cash"
                    className={`mt-1 font-mono text-base font-bold tr-tabular ${
                      isBusinessCashNegative ? "text-[var(--tr-danger)]" : ""
                    }`}
                  >
                    {formatMoney(
                      {
                        minor: businessAvailableMinor ?? 0n,
                        currency: businessReportCurrency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
                  <p className="tr-muted text-xs">{t("dashboard.business.unpaidReservesLabel")}</p>
                  <MoneyAmount
                    as="p"
                    data-testid="dashboard-business-unpaid-reserves"
                    className="mt-1 font-mono text-base font-semibold tr-tabular"
                  >
                    {formatMoney(
                      {
                        minor: businessUnpaidReservesMinor ?? 0n,
                        currency: businessReportCurrency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
                  <p className="tr-muted text-xs">{t("dashboard.business.balanceLabel")}</p>
                  <MoneyAmount
                    as="p"
                    className="mt-1 font-mono text-base font-semibold tr-tabular"
                  >
                    {formatMoney(
                      {
                        minor: businessBalanceMinor ?? 0n,
                        currency: businessReportCurrency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
                  <p className="tr-muted text-xs">{t("dashboard.business.pendingDocsLabel")}</p>
                  <p className="mt-1 font-mono text-base font-semibold tr-tabular">
                    {businessReportValue.pendingDocuments}
                  </p>
                </div>
              </div>
            ) : (
              <p className="tr-muted text-xs">{t("dashboard.business.noReservesYet")}</p>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* TRUE DAY-0 MODE: Calm Starter Vault first, zero empty charts or false-positive diagnostics */}
      {isDay0 ? (
        <div className="space-y-5">
          <section
            role="status"
            data-state="empty"
            data-testid="dashboard-empty-state"
            className="space-y-4"
          >
            <div
              data-testid="dashboard-vault-hero"
              className="tr-hero space-y-5"
            >
              <div
                data-testid="dashboard-day0-vault"
                className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="tr-hero-pill text-xs font-semibold">
                      {t("dashboard.day0Vault.badge")}
                    </span>
                    <span className="tr-hero-muted text-xs font-semibold tr-tabular">
                      {t("dashboard.day0Vault.progressLabel", {
                        done: day0CompletedCount,
                        total: 3,
                      })}
                    </span>
                  </div>
                  <h2 className="text-xl font-bold tracking-tight text-[var(--tr-hero-fg)] sm:text-2xl">
                    {t("dashboard.day0Vault.title")}
                  </h2>
                  <p className="tr-hero-muted max-w-2xl text-sm leading-relaxed">
                    {t("dashboard.day0Vault.description")}
                  </p>
                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <Button
                      variant="secondary"
                      size="md"
                      onClick={openAddFirstAccount}
                      data-testid="dashboard-day0-add-account"
                      className="min-h-[44px]"
                    >
                      <Wallet className="h-4 w-4" aria-hidden="true" />
                      <span>{t("accounts.createFirst")}</span>
                    </Button>
                    {onNavigate ? (
                      <Button
                        variant="ghost"
                        size="md"
                        onClick={() => onNavigate("/import")}
                        data-testid="dashboard-day0-import-cta"
                        className="min-h-[44px] border border-[var(--tr-hero-rim)] text-[var(--tr-hero-fg)] hover:bg-white/10"
                      >
                        <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {day0Ready
                            ? t("day0.firstPreview.dashboardCta")
                            : t("dashboard.quickActions.import")}
                        </span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 flex-row items-center justify-between gap-4 border-t border-[var(--tr-hero-rim)] pt-3 sm:flex-col sm:items-end sm:border-t-0 sm:pt-0">
                  <div className="sm:text-right">
                    <span className="tr-hero-muted block text-xs font-medium">
                      {t("dashboard.netWorthLabel")}
                    </span>
                    <p
                      data-testid="dashboard-net-worth"
                      className="tr-balance-hero break-words tr-tabular text-2xl sm:text-3xl"
                    >
                      <AnimatedMoney
                        minor={0n}
                        currency={baseCurrency}
                        locale={fmtLocale}
                      />
                    </p>
                  </div>
                  <TresoAvatar
                    pose="wave"
                    size={64}
                    breathing
                    alt={t("dashboard.day0Vault.badge")}
                  />
                </div>
              </div>

              <div className="tr-hero-divider grid gap-3 pt-4 md:grid-cols-3">
                <div className="tr-hero-stat flex flex-col justify-between gap-2.5">
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-[var(--tr-hero-fg)]">
                      {t("dashboard.day0Vault.step1Title")}
                    </p>
                    <p className="tr-hero-muted text-xs leading-relaxed">
                      {t("dashboard.day0Vault.step1Desc")}
                    </p>
                  </div>
                </div>

                <div className="tr-hero-stat flex flex-col justify-between gap-2.5">
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-[var(--tr-hero-fg)]">
                      {t("dashboard.day0Vault.step2Title")}
                    </p>
                    <p className="tr-hero-muted text-xs leading-relaxed">
                      {t("dashboard.day0Vault.step2Desc")}
                    </p>
                  </div>
                </div>

                <div className="tr-hero-stat flex flex-col justify-between gap-2.5">
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-[var(--tr-hero-fg)]">
                      {t("dashboard.day0Vault.step3Title")}
                    </p>
                    <p className="tr-hero-muted text-xs leading-relaxed">
                      {t("dashboard.day0Vault.step3Desc")}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Compact Treso & Workspace Controls Row */}
          <Card data-testid="dashboard-treso-note">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <TresoAvatar
                  pose="calm"
                  size={48}
                  decorative
                />
                <div className="min-w-0">
                  <p className="text-xs font-bold uppercase tracking-wider text-[var(--tr-accent-soft-fg)]">
                    {t("dashboard.tresoNoteTitle")}
                  </p>
                  <p className="text-sm text-[var(--tr-fg)]">
                    {tresoNoteMessage}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {onOpenTreso ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onOpenTreso()}
                    data-testid="dashboard-treso-open"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("dashboard.tresoAskCta")}</span>
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onEditSetup}
                  data-testid="dashboard-edit-setup"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("dashboard.customizeSetup")}</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onOpenSecurity}
                  data-testid="dashboard-open-security"
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("dashboard.openSecurity")}</span>
                </Button>
              </div>
            </div>
          </Card>

          {/* Compact honest wealth readiness cards when Investments module is enabled on Day-0 */}
          {investmentsModuleEnabled && wealthStatus !== "disabled" ? (
            <div className="grid gap-4 md:grid-cols-2">
              <Card data-testid="dashboard-wealth-summary">
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle>{t("dashboard.wealthTitle")}</CardTitle>
                    {onOpenNetWorth ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={onOpenNetWorth}
                        data-testid="dashboard-open-net-worth"
                      >
                        <span>{t("dashboard.wealthOpen")}</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent>
                  <p className="tr-muted text-xs">{t("dashboard.wealthEmpty")}</p>
                </CardContent>
              </Card>

              <Card data-testid="dashboard-missing-data-gaps">
                <CardHeader>
                  <CardTitle>{t("dashboard.gapsTitle")}</CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="tr-muted text-xs">{t("dashboard.gapsNoAssets")}</p>
                </CardContent>
              </Card>
            </div>
          ) : null}
        </div>
      ) : (
        <>
      {/* Completable Starter Progress Strip (stays visible after 1st account until 3/3 or dismissed) */}
      {status === "ready" &&
      hasAccounts &&
      day0CompletedCount < 3 &&
      !starterProgressDismissed ? (
        <Card
          data-testid="dashboard-starter-progress"
          className="border-[var(--tr-border-strong)]/40 bg-[var(--tr-surface)]"
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative flex flex-wrap items-center gap-2">
                <Badge variant="accent">{t("dashboard.day0Vault.badge")}</Badge>
                <CoinGlintBurst active={day0CompletedCount >= 3} />
                <span className="text-xs font-bold tr-tabular">
                  {t("dashboard.day0Vault.progressLabel", {
                    done: day0CompletedCount,
                    total: 3,
                  })}
                </span>
              </div>
              <button
                type="button"
                aria-label={t("common.close")}
                data-testid="dashboard-starter-progress-dismiss"
                onClick={() => setStarterProgressDismissed(true)}
                className="tr-btn tr-btn-ghost tr-btn-sm min-h-[36px] min-w-[36px] p-1"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <progress
              className="tr-progress w-full"
              value={day0CompletedCount}
              max={3}
              aria-label={t("dashboard.day0Vault.badge")}
            />
            <div className="grid gap-2.5 md:grid-cols-3">
              <div className="tr-surface-subtle flex items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <span className="font-semibold">
                  {t("dashboard.day0Vault.step1Title")}
                </span>
                <CheckCircle2
                  className="h-4 w-4 shrink-0 text-[var(--tr-success)]"
                  aria-hidden="true"
                />
              </div>
              <div className="tr-surface-subtle flex items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <span className="font-semibold">
                  {t("dashboard.day0Vault.step2Title")}
                </span>
                {hasAnyLedgerFlows ? (
                  <CheckCircle2
                    className="h-4 w-4 shrink-0 text-[var(--tr-success)]"
                    aria-hidden="true"
                  />
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onOpenTransactions}
                  >
                    {t("dashboard.openTransactions")}
                  </Button>
                )}
              </div>
              <div className="tr-surface-subtle flex items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <span className="font-semibold">
                  {t("dashboard.day0Vault.step3Title")}
                </span>
                {hasBudgetsOrGoals ? (
                  <CheckCircle2
                    className="h-4 w-4 shrink-0 text-[var(--tr-success)]"
                    aria-hidden="true"
                  />
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="dashboard-starter-step3-cta"
                    onClick={openStep3Target}
                  >
                    {budgetsModuleEnabled
                      ? t("nav.budgets")
                      : goalsModuleEnabled
                        ? t("nav.goals")
                        : t("dashboard.customizeSetup")}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </Card>
      ) : null}

      {/* Row 1: Single Luminous Vault Hero + Compact Treso Note */}
      <div className="grid gap-4 lg:grid-cols-12">
        <section
          data-testid="dashboard-vault-hero"
          className="tr-hero flex flex-col justify-between gap-5 lg:col-span-8"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="tr-hero-muted text-xs font-semibold uppercase tracking-wider">
                  {t("dashboard.netWorthLabel")}
                </span>
                {isBusinessCashNegative ? (
                  <span
                    className="tr-hero-pill border-[var(--tr-danger)] text-[var(--tr-danger-fg)]"
                    data-testid="dashboard-status-badge"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("dashboard.business.negativeCashBadge")}</span>
                  </span>
                ) : !hasAnyLedgerFlows ? (
                  <span
                    className="tr-hero-pill"
                    data-testid="dashboard-status-badge"
                  >
                    <span>{t("dashboard.noFlowsBadge")}</span>
                  </span>
                ) : deficitMinor > 0n ? (
                  <span
                    className="tr-hero-pill"
                    data-testid="dashboard-status-badge"
                  >
                    <TrendingDown className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("dashboard.deficitBadge")}</span>
                  </span>
                ) : savingsMinor > 0n ? (
                  <span
                    className="tr-hero-pill"
                    data-testid="dashboard-status-badge"
                  >
                    <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("dashboard.surplusBadge")}</span>
                  </span>
                ) : (
                  <span
                    className="tr-hero-pill"
                    data-testid="dashboard-status-badge"
                  >
                    <Scale className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("dashboard.balancedBadge")}</span>
                  </span>
                )}
              </div>

              <div className="flex min-h-[3.9rem] flex-wrap items-baseline gap-2.5">
                {status === "loading" && !reportData ? (
                  <div
                    data-testid="dashboard-net-worth-skeleton"
                    aria-busy="true"
                    className="tr-skeleton h-[3.5rem] w-60 rounded-[var(--tr-radius-sm)] opacity-40"
                  />
                ) : status === "error" && !reportData ? (
                  <div
                    data-testid="dashboard-net-worth-error"
                    className="flex flex-wrap items-center gap-2 text-sm font-medium"
                  >
                    <span>{t("dashboard.netWorthUnavailable")}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void loadDashboard()}
                    >
                      {t("common.retry")}
                    </Button>
                  </div>
                ) : (
                  <p
                    data-testid="dashboard-net-worth"
                    className="tr-balance-hero break-words tr-tabular"
                  >
                    {allAccountsUnconverted ? (
                      t("dashboard.netWorthUnavailable")
                    ) : (
                      <AnimatedMoney
                        minor={heroNetWorthMinor}
                        currency={baseCurrency}
                        locale={fmtLocale}
                      />
                    )}
                  </p>
                )}
                {unconvertedAccountCount > 0 ? (
                  <span
                    className="tr-hero-pill"
                    data-testid="dashboard-partial-fx-badge"
                  >
                    {t("dashboard.netWorthPartialFxBadge", {
                      count: unconvertedAccountCount,
                    })}
                  </span>
                ) : null}
              </div>

              <p className="tr-hero-muted text-xs">
                {allAccountsUnconverted
                  ? t("dashboard.netWorthUnavailableHint", {
                      currency: baseCurrency,
                    })
                  : unconvertedAccountCount > 0
                    ? t("dashboard.netWorthPartialFxHint", {
                        count: unconvertedAccountCount,
                      })
                    : t("dashboard.netWorthHint")}
              </p>
            </div>

            <div className="flex w-full shrink-0 flex-col items-start justify-center sm:w-56 sm:items-end md:w-64">
              <VaultSparkline
                values={sparklineValues}
                ariaLabel={t("dashboard.sparklineAriaLabel")}
              />
            </div>
          </div>

          <div className="tr-hero-divider grid gap-2.5 pt-4 sm:grid-cols-3">
            <div className="tr-hero-stat min-w-0">
              <span className="tr-hero-muted block text-[11px] font-medium">
                {t("dashboard.vaultLiquidLabel")}
              </span>
              {!reportData ? (
                <span className="block truncate text-sm font-bold tr-tabular">
                  —
                </span>
              ) : (
                <MoneyAmount className="block truncate text-sm font-bold tr-tabular">
                  {formatMoney(
                    {
                      minor:
                        investmentsModuleEnabled &&
                        summaryNetWorth?.cashMinor != null
                          ? BigInt(summaryNetWorth.cashMinor)
                          : totalBaseBalanceMinor,
                      currency: baseCurrency,
                    },
                    fmtLocale,
                  )}
                </MoneyAmount>
              )}
            </div>

            <div className="tr-hero-stat min-w-0">
              <span className="tr-hero-muted block text-[11px] font-medium">
                {investmentsModuleEnabled &&
                summaryNetWorth?.investmentsMinor != null
                  ? t("dashboard.vaultInvestedLabel")
                  : t("dashboard.incomeLabel")}
              </span>
              {!reportData ? (
                <span className="block truncate text-sm font-bold tr-tabular">
                  —
                </span>
              ) : (
                <MoneyAmount className="block truncate text-sm font-bold tr-tabular">
                  {investmentsModuleEnabled &&
                  summaryNetWorth?.investmentsMinor != null
                    ? formatMoney(
                        {
                          minor: BigInt(summaryNetWorth.investmentsMinor),
                          currency: baseCurrency,
                        },
                        fmtLocale,
                      )
                    : formatSignedIncome(incomeMinor)}
                </MoneyAmount>
              )}
            </div>

            <div className="tr-hero-stat min-w-0">
              <span className="tr-hero-muted block text-[11px] font-medium">
                {investmentsModuleEnabled &&
                summaryNetWorth?.liabilitiesMinor != null
                  ? t("dashboard.vaultLiabilitiesLabel")
                  : t("dashboard.expensesLabel")}
              </span>
              {!reportData ? (
                <span className="block truncate text-sm font-bold tr-tabular">
                  —
                </span>
              ) : (
                <MoneyAmount className="block truncate text-sm font-bold tr-tabular">
                  {investmentsModuleEnabled &&
                  summaryNetWorth?.liabilitiesMinor != null
                    ? formatMoney(
                        {
                          minor: BigInt(summaryNetWorth.liabilitiesMinor),
                          currency: baseCurrency,
                        },
                        fmtLocale,
                      )
                    : formatSignedExpense(expenseMinor)}
                </MoneyAmount>
              )}
            </div>
          </div>
        </section>

        {/* Compact Treso Note Card */}
        <Card
          data-testid="dashboard-treso-note"
          className="flex flex-col justify-between gap-4 lg:col-span-4"
        >
          <div className="flex items-start gap-3.5">
            <TresoAvatar
              pose={!hasAccounts ? "wave" : totalAttentionCount > 0 ? "pointing" : "calm"}
              size={64}
              breathing
              alt={t("dashboard.tresoNoteTitle")}
            />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-bold uppercase tracking-wider text-[var(--tr-accent-soft-fg)]">
                {t("dashboard.tresoNoteTitle")}
              </p>
              <p className="text-sm leading-relaxed text-[var(--tr-fg)]">
                {tresoNoteMessage}
              </p>
            </div>
          </div>

          <div className="space-y-2.5 border-t border-[var(--tr-border)] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {onOpenTreso ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenTreso()}
                  data-testid="dashboard-treso-open"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("dashboard.tresoAskCta")}</span>
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                onClick={onEditSetup}
                data-testid="dashboard-edit-setup"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("dashboard.customizeSetup")}</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={onOpenSecurity}
                data-testid="dashboard-open-security"
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("dashboard.openSecurity")}</span>
              </Button>
            </div>
          </div>
        </Card>
      </div>

      {/* Row 2: Quick Action Dock */}
      <div
        role="toolbar"
        aria-label={t("dashboard.quickActions.ariaLabel")}
        data-testid="dashboard-quick-actions"
        className="flex flex-wrap items-center gap-2"
      >
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            onNavigate
              ? onNavigate("/transactions?kind=expense")
              : onOpenTransactions()
          }
          data-testid="dashboard-open-transactions"
        >
          <PlusCircle className="h-3.5 w-3.5 text-[var(--tr-danger)]" aria-hidden="true" />
          <span>{t("dashboard.quickActions.expense")}</span>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          data-testid="dashboard-quick-income"
          onClick={() =>
            onNavigate ? onNavigate("/transactions?kind=income") : onOpenTransactions()
          }
        >
          <ArrowDownLeft className="h-3.5 w-3.5 text-[var(--tr-success)]" aria-hidden="true" />
          <span>{t("dashboard.quickActions.income")}</span>
        </Button>
        {receiptsModuleEnabled && onNavigate ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onNavigate("/capture")}
          >
            <Camera className="h-3.5 w-3.5 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("dashboard.quickActions.receipt")}</span>
          </Button>
        ) : null}
        {onNavigate ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onNavigate("/import")}
          >
            <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("dashboard.quickActions.import")}</span>
          </Button>
        ) : null}
        {onNavigate ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onNavigate("/wealth")}
          >
            <Landmark className="h-3.5 w-3.5 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("dashboard.quickActions.wealth")}</span>
          </Button>
        ) : null}
      </div>

      {/* Day-0 Import prompt when accounts exist but zero flows yet */}
      {status === "ready" &&
      hasAccounts &&
      !hasAnyLedgerFlows &&
      onNavigate &&
      day0Ready ? (
        <Card
          data-testid="dashboard-day0-prompt"
          className="border-[var(--tr-border)] bg-[var(--tr-surface-2)]"
        >
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-bold text-[var(--tr-fg)]">
                {t("day0.firstPreview.dashboardTitle")}
              </p>
              <p className="tr-muted text-xs leading-relaxed">
                {t("day0.firstPreview.dashboardDescription")}
              </p>
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={() => onNavigate("/import")}
              data-testid="dashboard-day0-import-cta"
            >
              <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
              <span>{t("day0.firstPreview.dashboardCta")}</span>
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {/* Row 3+: Hold variable-height lower rows behind a reserved skeleton while initial summary is loading so zero cards shift downward (CLS < 0.02) */}
      {status === "loading" && !reportData ? (
        <div className="grid gap-4 lg:grid-cols-12" aria-hidden="true">
          <div className="tr-skeleton h-80 rounded-[var(--tr-radius)] lg:col-span-8" />
          <div className="tr-skeleton h-80 rounded-[var(--tr-radius)] lg:col-span-4" />
        </div>
      ) : (
        <>
      {/* Row 3: Spending & Cashflow Pulse + Upcoming 7 Days */}
      <div className="grid gap-4 lg:grid-cols-12">
        <Card className="space-y-4 lg:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="tr-heading text-base font-bold">
                {t("dashboard.pulseTitle")}
              </h2>
              <p className="tr-muted text-xs">
                {t("dashboard.monthlyTrendDescription")}
              </p>
            </div>

            <div
              role="group"
              aria-label={t("cashflow.modes.label")}
              className="flex flex-wrap gap-1.5"
            >
              {PRESET_OPTIONS.map((p) => {
                const labelKey =
                  p === "this_month"
                    ? "cashflow.presets.thisMonth"
                    : p === "last_month"
                      ? "cashflow.presets.lastMonth"
                      : p === "ytd"
                        ? "cashflow.presets.ytd"
                        : p === "full_year"
                          ? "cashflow.presets.fullYear"
                          : "cashflow.presets.custom";
                return (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={preset === p}
                    data-testid={`dashboard-preset-${p}`}
                    onClick={() => handleSelectPreset(p)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      preset === p
                        ? "border-[var(--tr-accent)] bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                        : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {t(labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {preset === "custom" ? (
            <form
              onSubmit={handleApplyCustom}
              className="flex flex-wrap items-center gap-2"
            >
              <label className="sr-only" htmlFor="dash-from">
                {t("cashflow.fromLabel")}
              </label>
              <input
                id="dash-from"
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs tr-mono text-[var(--tr-fg)]"
              />
              <span className="tr-muted text-xs" aria-hidden="true">
                →
              </span>
              <label className="sr-only" htmlFor="dash-to">
                {t("cashflow.toLabel")}
              </label>
              <input
                id="dash-to"
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs tr-mono text-[var(--tr-fg)]"
              />
              <Button type="submit" size="sm" variant="secondary">
                {t("cashflow.applyRange")}
              </Button>
            </form>
          ) : null}

          {rangeError ? (
            <div
              role="alert"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--tr-danger-fg)]"
            >
              {rangeError}
            </div>
          ) : null}

          {/* Period KPI Strip */}
          <div className="grid gap-3 border-y border-[var(--tr-border)] py-3.5 sm:grid-cols-3">
            <div className="min-w-0 space-y-0.5">
              <p className="tr-muted flex items-center gap-1 text-[11px] font-semibold">
                <ArrowDownLeft
                  className="h-3.5 w-3.5 text-[var(--tr-success)]"
                  aria-hidden="true"
                />
                <span>{t("dashboard.incomeLabel")}</span>
              </p>
              <p
                data-testid="dashboard-kpi-income"
                className="tr-balance-kpi truncate tr-tabular"
              >
                {!reportData ? (
                  <span className="inline-block h-5 w-24 rounded-[var(--tr-radius-xs)] bg-[var(--tr-surface-2)] align-middle" />
                ) : (
                  <MoneyAmount>
                    {formatSignedIncome(incomeMinor)}
                  </MoneyAmount>
                )}
              </p>
            </div>

            <div className="min-w-0 space-y-0.5">
              <p className="tr-muted flex items-center gap-1 text-[11px] font-semibold">
                <ArrowUpRight
                  className="h-3.5 w-3.5 text-[var(--tr-danger)]"
                  aria-hidden="true"
                />
                <span>{t("dashboard.expensesLabel")}</span>
              </p>
              <p
                data-testid="dashboard-kpi-expense"
                className="tr-balance-kpi truncate tr-tabular"
              >
                {!reportData ? (
                  <span className="inline-block h-5 w-24 rounded-[var(--tr-radius-xs)] bg-[var(--tr-surface-2)] align-middle" />
                ) : (
                  <MoneyAmount>
                    {formatSignedExpense(expenseMinor)}
                  </MoneyAmount>
                )}
              </p>
            </div>

            <div className="min-w-0 space-y-0.5">
              <p className="tr-muted flex items-center gap-1 text-[11px] font-semibold">
                {deficitMinor > 0n ? (
                  <TrendingDown
                    className="h-3.5 w-3.5 text-[var(--tr-warn)]"
                    aria-hidden="true"
                  />
                ) : (
                  <TrendingUp
                    className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                )}
                <span>
                  {deficitMinor > 0n
                    ? t("dashboard.deficitLabel")
                    : t("dashboard.savingsLabel")}
                </span>
              </p>
              <p
                data-testid="dashboard-kpi-balance"
                className="tr-balance-kpi truncate tr-tabular text-[var(--tr-accent-soft-fg)]"
              >
                {!reportData ? (
                  <span className="inline-block h-5 w-24 rounded-[var(--tr-radius-xs)] bg-[var(--tr-surface-2)] align-middle" />
                ) : deficitMinor > 0n ? (
                  <span className="inline-flex items-baseline gap-1">
                    <span>{t("cashflow.yearly.statusDeficit")}:</span>
                    <MoneyAmount>
                      {formatMoney({ minor: deficitMinor, currency: baseCurrency }, fmtLocale)}
                    </MoneyAmount>
                  </span>
                ) : (
                  <MoneyAmount>
                    {formatSignedIncome(savingsMinor)}
                  </MoneyAmount>
                )}
              </p>
            </div>
          </div>

          {transferVolumeMinor > 0n || transferFeesMinor > 0n ? (
            <div className="flex flex-wrap gap-2 text-xs tr-muted">
              {transferVolumeMinor > 0n ? (
                <Badge variant="default" className="tr-tabular">
                  {t("dashboard.transfersExcludedHint", {
                    volume: privacyMasked
                      ? PRIVACY_MASK_TEXT
                      : formatMoney(
                          { minor: transferVolumeMinor, currency: baseCurrency },
                          fmtLocale,
                        ),
                  })}
                </Badge>
              ) : null}
              {transferFeesMinor > 0n ? (
                <Badge variant="warn" className="tr-tabular">
                  {t("dashboard.transferFeesIncludedHint", {
                    fees: privacyMasked
                      ? PRIVACY_MASK_TEXT
                      : formatMoney(
                          { minor: transferFeesMinor, currency: baseCurrency },
                          fmtLocale,
                        ),
                  })}
                </Badge>
              ) : null}
            </div>
          ) : null}

          {trendData ? (
            <MonthlyBarChart
              months={trendData.months}
              baseCurrency={trendData.baseCurrency}
              fmtLocale={fmtLocale}
              view={view}
              onDrillDown={onDrillDown}
            />
          ) : (
            <div className="tr-skeleton h-56 rounded-[var(--tr-radius-sm)]" />
          )}
        </Card>

        {/* Upcoming 7 Days + Expiring Contracts */}
        <div className="space-y-4 lg:col-span-4">
          <Card data-testid="dashboard-upcoming-card">
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-1.5">
                  <CalendarClock className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                  <span>{t("dashboard.upcomingTitle")}</span>
                </CardTitle>
                {upcoming7d.length > 0 ? (
                  <Badge variant="accent" className="tr-tabular">
                    {upcoming7d.length}
                  </Badge>
                ) : null}
              </div>
            </CardHeader>
            <CardContent className="space-y-2.5">
              {upcoming7d.length === 0 ? (
                <p className="tr-muted text-xs">{t("dashboard.upcomingEmpty")}</p>
              ) : (
                <ul className="space-y-2">
                  {upcoming7d.slice(0, 5).map((item) => (
                    <li
                      key={`${item.kind}-${item.id}`}
                      className="tr-surface-subtle flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-semibold">{item.title}</p>
                        <p className="tr-muted text-[11px] tr-tabular">
                          {item.kind === "contract"
                            ? t("dashboard.upcomingContract")
                            : t("dashboard.upcomingSubscription")}{" "}
                          · {item.dueOn}
                        </p>
                      </div>
                      {item.amountMinor !== null && item.currency ? (
                        <MoneyAmount className="shrink-0 font-bold tr-tabular">
                          {formatMinorString(item.amountMinor, item.currency, fmtLocale)}
                        </MoneyAmount>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {contractsModuleEnabled && handleOpenContracts ? (
            <React.Suspense fallback={null}>
              <ExpiringContractsWidget
                locale={prefs.locale}
                workspaceTimeZone={prefs.timezone}
                view={view}
                onOpenContracts={handleOpenContracts}
              />
            </React.Suspense>
          ) : null}

          <Card data-testid="dashboard-top-categories">
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>{t("dashboard.topCategoriesTitle")}</CardTitle>
                <Button variant="ghost" size="sm" onClick={onOpenCashflow}>
                  <span>{t("cashflow.modes.sankey")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {expenseGroups.length === 0 ? (
                <p className="tr-muted text-xs">
                  {t("dashboard.topCategoriesEmpty")}
                </p>
              ) : (
                <ul className="space-y-2">
                  {expenseGroups.slice(0, 5).map((group) => {
                    const shareText = formatBps(group.shareBps, fmtLocale);
                    const displayName = localizeGroupName(group, t);
                    return (
                      <li
                        key={group.key}
                        className="tr-surface-subtle space-y-1.5 p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-bold">
                            {displayName}
                          </span>
                          <MoneyAmount className="shrink-0 text-xs font-bold tr-tabular">
                            {`−${formatMinorString(
                              group.amountMinor,
                              baseCurrency,
                              fmtLocale,
                            )}`}
                          </MoneyAmount>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <progress
                              value={group.shareBps ?? 0}
                              max={10000}
                              aria-label={`${displayName} ${shareText ?? "0%"}`}
                              className="tr-progress h-1.5 w-24"
                            />
                            <span className="tr-muted text-[11px] tr-tabular">
                              {shareText ?? "—"}
                            </span>
                          </div>
                          {group.drillDown ? (
                            <button
                              type="button"
                              onClick={() => onDrillDown(group.drillDown!)}
                              className="text-[11px] font-semibold text-[var(--tr-accent-soft-fg)] underline-offset-2 hover:underline"
                            >
                              {t("dashboard.viewFiltered")}
                            </button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Row 4: Budgets & Goals Highlights (only when active items exist) */}
      {hasBudgetsOrGoals ? (
        <div className="grid gap-4 md:grid-cols-2">
          {budgetsModuleEnabled && topBudgets.length > 0 ? (
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle>{t("dashboard.budgetsSection")}</CardTitle>
                  {onNavigate ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onNavigate("/budgets")}
                    >
                      <span>{t("dashboard.openBudgets")}</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent className="space-y-2.5">
                {topBudgets.map((b) => (
                  <div key={b.budgetId} className="tr-surface-subtle space-y-1.5 p-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-bold">{b.name}</span>
                      <MoneyAmount className="shrink-0 tr-tabular">
                        {`${formatMinorString(b.spentMinor, b.currency, fmtLocale)} / ${formatMinorString(b.limitMinor, b.currency, fmtLocale)}`}
                      </MoneyAmount>
                    </div>
                    <progress
                      className={
                        b.exceeded ? "tr-progress tr-progress-danger" : "tr-progress"
                      }
                      value={Math.min(100, b.percentUsed)}
                      max={100}
                      aria-label={b.name}
                    />
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : null}

          {goalsModuleEnabled && topGoals.length > 0 ? (
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="flex items-center gap-1.5">
                    <Target className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                    <span>{t("dashboard.goalsSection")}</span>
                  </CardTitle>
                  {onNavigate ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onNavigate("/goals")}
                    >
                      <span>{t("dashboard.openGoals")}</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent className="space-y-2.5">
                {topGoals.map((g) => (
                  <div key={g.goalId} className="tr-surface-subtle space-y-1.5 p-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-bold">{g.name}</span>
                      <MoneyAmount className="shrink-0 tr-tabular">
                        {`${formatMinorString(g.savedMinor, g.currency, fmtLocale)} / ${formatMinorString(g.targetMinor, g.currency, fmtLocale)}`}
                      </MoneyAmount>
                    </div>
                    <progress
                      className="tr-progress"
                      value={Math.min(100, g.percentComplete)}
                      max={100}
                      aria-label={g.name}
                    />
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : null}
        </div>
      ) : null}

      {/* Account Balances */}
      {reportData && hasAccounts ? (
        <Card data-testid="dashboard-account-balances">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>{t("dashboard.currentBalancesTitle")}</CardTitle>
                <CardDescription>
                  {t("dashboard.currentBalancesSubtitle", {
                    day: reportData.balanceAsOf,
                  })}
                </CardDescription>
              </div>
              <Button variant="secondary" size="sm" onClick={onOpenAccounts}>
                <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("dashboard.openAccounts")}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {reportData.balancesByCurrency.map((item) => (
                <div
                  key={item.currency}
                  className="tr-surface-subtle flex items-center gap-2 px-3 py-2"
                >
                  <Badge variant="accent">{item.currency}</Badge>
                  <MoneyAmount className="text-sm font-bold tr-tabular">
                    {formatMinorString(item.totalMinor, item.currency, fmtLocale)}
                  </MoneyAmount>
                  {item.currency !== baseCurrency &&
                  item.baseTotalMinor !== null ? (
                    <MoneyAmount className="tr-muted text-xs tr-tabular">
                      {`≈ ${formatMinorString(
                        item.baseTotalMinor,
                        baseCurrency,
                        fmtLocale,
                      )}`}
                    </MoneyAmount>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {reportData.accountBalances.map((acc) => (
                <div
                  key={acc.accountId}
                  className="tr-surface-subtle flex flex-col justify-between gap-2 p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold">{acc.name}</p>
                      <p className="tr-muted text-[11px]">
                        {t(`accounts.kinds.${acc.kind}`)} ·{" "}
                        {t(`accounts.scopes.${acc.visibility}`)}
                      </p>
                    </div>
                    <Badge variant="default" className="shrink-0">
                      {acc.currency}
                    </Badge>
                  </div>
                  <div className="space-y-0.5">
                    <MoneyAmount as="p" className="text-base font-bold tr-tabular">
                      {formatMinorString(
                        acc.balanceMinor,
                        acc.currency,
                        fmtLocale,
                      )}
                    </MoneyAmount>
                    {acc.currency !== acc.baseCurrency ? (
                      <p className="tr-muted text-[11px] tr-tabular">
                        {acc.baseBalanceMinor !== null ? (
                          <span className="inline-flex items-baseline gap-1">
                            <span>
                              {t("dashboard.currentBalancesBaseHint", {
                                fxDay: acc.fxAsOf ?? reportData.balanceAsOf,
                              })}
                              :
                            </span>
                            <MoneyAmount>
                              {formatMinorString(
                                acc.baseBalanceMinor,
                                acc.baseCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </span>
                        ) : (
                          t("dashboard.currentBalancesNoFx")
                        )}
                      </p>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Wealth Net Worth, Performance & Missing-Data Gaps (strictly gated on investments_net_worth) */}
      {investmentsModuleEnabled && wealthStatus !== "disabled" ? (
        (() => {
          const isWealthLoading = wealthStatus === "loading";
          const isWealthError = wealthStatus === "error";
          const isWealthReady = wealthStatus === "ready";
          const latestDay =
            isWealthReady && wealthHistory && wealthHistory.days.length > 0
              ? wealthHistory.days[wealthHistory.days.length - 1]!
              : null;
          const breakdown = latestDay
            ? computeDashboardWealthBreakdown(latestDay)
            : null;
          const liquidMinor = breakdown?.liquidMinor ?? 0n;
          const investedMinor = breakdown?.investedMinor ?? 0n;
          const illiquidMinor = breakdown?.illiquidMinor ?? 0n;
          const receivablesMinor = breakdown?.receivablesMinor ?? 0n;
          const liabilitiesMinor = breakdown?.liabilitiesMinor ?? 0n;

          const seenDayGaps = new Set<string>();
          const groupedGapMap = new Map<
            string,
            {
              readonly kind: string;
              readonly instrument: string;
              latestDay: string;
              count: number;
            }
          >();
          if (isWealthReady) {
            for (const d of wealthHistory?.days ?? []) {
              for (const g of d.missing) {
                const dayKey = `${g.kind}:${g.instrument}:${g.day}`;
                if (seenDayGaps.has(dayKey)) continue;
                seenDayGaps.add(dayKey);
                const groupKey = `${g.kind}:${g.instrument}`;
                const existing = groupedGapMap.get(groupKey);
                if (!existing) {
                  groupedGapMap.set(groupKey, {
                    kind: g.kind,
                    instrument: g.instrument,
                    latestDay: g.day,
                    count: 1,
                  });
                } else {
                  existing.count += 1;
                  if (g.day > existing.latestDay) {
                    existing.latestDay = g.day;
                  }
                }
              }
            }
          }
          const groupedGaps = [...groupedGapMap.values()].sort(
            (a, b) =>
              b.latestDay.localeCompare(a.latestDay) ||
              a.instrument.localeCompare(b.instrument),
          );

          const perfHasWarning =
            isWealthReady &&
            wealthPerf !== null &&
            (wealthPerf.twr.warning !== null ||
              wealthPerf.xirr.warning !== null ||
              wealthPerf.incompleteDaysCount > 0);
          const wealthCurrency = latestDay?.baseCurrency ?? prefs.baseCurrency;

          return (
            <div className="grid gap-4 lg:grid-cols-3">
              <Card data-testid="dashboard-wealth-summary">
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle>{t("dashboard.wealthTitle")}</CardTitle>
                    {onOpenNetWorth ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={onOpenNetWorth}
                        data-testid="dashboard-open-net-worth"
                      >
                        <span>{t("dashboard.wealthOpen")}</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                  {isWealthLoading || isWealthError || latestDay ? (
                    <CardDescription>
                      {isWealthLoading
                        ? t("dashboard.wealthLoading")
                        : isWealthError
                          ? presentIssue(wealthErrorCode, t).explanation
                          : t("dashboard.wealthAsOf", {
                              day: latestDay!.day,
                            })}
                    </CardDescription>
                  ) : null}
                </CardHeader>
                <CardContent className="space-y-3">
                  {isWealthLoading ? (
                    <div className="tr-skeleton h-20 rounded-[var(--tr-radius-sm)]" />
                  ) : isWealthError ? (
                    <p className="tr-muted text-xs">
                      {presentIssue(wealthErrorCode, t).explanation}
                    </p>
                  ) : latestDay ? (
                    <>
                      <MoneyAmount
                        as="p"
                        className="tr-balance-kpi truncate tr-tabular"
                      >
                        {formatMoney(
                          {
                            minor: BigInt(latestDay.totalMinor),
                            currency: wealthCurrency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                      <div className="grid grid-cols-2 gap-2 text-xs">
                        <div className="tr-surface-subtle p-2">
                          <span className="tr-muted block text-[11px]">
                            {t("dashboard.wealthLiquid")}
                          </span>
                          <MoneyAmount className="font-bold tr-tabular">
                            {formatMoney(
                              { minor: liquidMinor, currency: wealthCurrency },
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>
                        <div className="tr-surface-subtle p-2">
                          <span className="tr-muted block text-[11px]">
                            {t("dashboard.wealthInvested")}
                          </span>
                          <MoneyAmount className="font-bold tr-tabular">
                            {formatMoney(
                              { minor: investedMinor, currency: wealthCurrency },
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>
                        <div className="tr-surface-subtle p-2">
                          <span className="tr-muted block text-[11px]">
                            {t("dashboard.wealthIlliquid")}
                          </span>
                          <MoneyAmount className="font-bold tr-tabular">
                            {formatMoney(
                              { minor: illiquidMinor, currency: wealthCurrency },
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>
                        <div
                          className="tr-surface-subtle p-2"
                          data-testid="dashboard-wealth-receivables"
                        >
                          <span className="tr-muted block text-[11px]">
                            {t("dashboard.wealthReceivables")}
                          </span>
                          <MoneyAmount className="font-bold tr-tabular">
                            {formatMoney(
                              {
                                minor: receivablesMinor,
                                currency: wealthCurrency,
                              },
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>
                        <div className="tr-surface-subtle col-span-2 p-2">
                          <span className="tr-muted block text-[11px]">
                            {t("dashboard.wealthLiabilities")}
                          </span>
                          <MoneyAmount className="font-bold tr-tabular">
                            {formatMoney(
                              {
                                minor: liabilitiesMinor,
                                currency: wealthCurrency,
                              },
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>
                      </div>
                    </>
                  ) : (
                    <p className="tr-muted text-xs">{t("dashboard.wealthEmpty")}</p>
                  )}
                </CardContent>
              </Card>

              <Card data-testid="dashboard-performance-summary">
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle>{t("dashboard.perfTitle")}</CardTitle>
                    {isWealthError ? (
                      <Badge variant="warn">
                        {presentIssue(wealthErrorCode, t).title}
                      </Badge>
                    ) : isWealthReady && wealthPerf ? (
                      <Badge variant={perfHasWarning ? "warn" : "accent"}>
                        {perfHasWarning
                          ? t("dashboard.perfWarn")
                          : t("dashboard.perfComplete")}
                      </Badge>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  {isWealthLoading ? (
                    <div className="tr-skeleton h-20 rounded-[var(--tr-radius-sm)]" />
                  ) : isWealthError ? (
                    <p className="tr-muted text-xs">
                      {presentIssue(wealthErrorCode, t).explanation}
                    </p>
                  ) : wealthPerf &&
                    (wealthPerf.twr.bps !== null ||
                      wealthPerf.xirr.bps !== null) ? (
                    <div className="grid grid-cols-2 gap-3">
                      <div className="tr-surface-subtle p-3">
                        <span className="tr-muted block text-[11px]">
                          {t("dashboard.perfTwr")}
                        </span>
                        <span className="text-base font-bold tr-tabular">
                          {formatReturnBps(wealthPerf.twr.bps, fmtLocale)}
                        </span>
                      </div>
                      <div className="tr-surface-subtle p-3">
                        <span className="tr-muted block text-[11px]">
                          {t("dashboard.perfXirr")}
                        </span>
                        <span className="text-base font-bold tr-tabular">
                          {formatReturnBps(wealthPerf.xirr.bps, fmtLocale)}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <p className="tr-muted text-xs">{t("dashboard.perfEmpty")}</p>
                  )}
                </CardContent>
              </Card>

              <Card data-testid="dashboard-missing-data-gaps">
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle>{t("dashboard.gapsTitle")}</CardTitle>
                    {isWealthError ? (
                      <Badge variant="warn">
                        {presentIssue(wealthErrorCode, t).title}
                      </Badge>
                    ) : isWealthReady ? (
                      <Badge
                        variant={groupedGaps.length > 0 ? "warn" : "accent"}
                        className="tr-tabular"
                      >
                        {groupedGaps.length}
                      </Badge>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-2.5">
                  {isWealthLoading ? (
                    <div className="tr-skeleton h-20 rounded-[var(--tr-radius-sm)]" />
                  ) : isWealthError ? (
                    <p className="tr-muted text-xs">
                      {presentIssue(wealthErrorCode, t).explanation}
                    </p>
                  ) : !latestDay ? (
                    <p className="tr-muted text-xs">{t("dashboard.gapsNoAssets")}</p>
                  ) : groupedGaps.length === 0 ? (
                    <p className="tr-muted text-xs">{t("dashboard.gapsHealthy")}</p>
                  ) : (
                    <>
                      <p className="tr-muted text-xs">
                        {t("dashboard.gapsGuidance")}
                      </p>
                      <ul className="space-y-1.5 text-xs">
                        {groupedGaps.slice(0, 4).map((g) => (
                          <li
                            key={`${g.kind}:${g.instrument}`}
                            className="tr-surface-subtle flex items-center justify-between gap-2 px-2.5 py-1.5"
                          >
                            <span className="truncate font-semibold">
                              {g.instrument}
                            </span>
                            <span className="tr-muted shrink-0 tr-tabular">
                              {t("dashboard.gapsDays", {
                                count: g.count,
                                day: g.latestDay,
                              })}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </CardContent>
              </Card>
            </div>
          );
        })()
      ) : null}
        </>
      )}
        </>
      )}

      {/* Consolidated "Do zrobienia" Sheet (merges DataHealth, Inbox & Expiring Contracts) */}
      <Dialog open={todoOpen} onOpenChange={setTodoOpen}>
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="dashboard-todo-sheet"
        >
          <DialogHeader>
            <DialogTitle>{t("dashboard.todoSheetTitle")}</DialogTitle>
            <DialogDescription>
              {t("dashboard.todoSheetDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {dataHealthEnabled && onOpenDataHealth ? (
              <React.Suspense fallback={null}>
                <DataHealthInlineCard
                  view={view}
                  onOpenDataHealth={(path) => {
                    setTodoOpen(false);
                    onOpenDataHealth(path);
                  }}
                  onNavigate={(path) => {
                    setTodoOpen(false);
                    onNavigate?.(path);
                  }}
                />
              </React.Suspense>
            ) : null}

            {inboxModuleEnabled && onOpenInbox ? (
              <React.Suspense fallback={null}>
                <InboxPendingWidget
                  locale={prefs.locale}
                  onOpenInbox={() => {
                    setTodoOpen(false);
                    onOpenInbox();
                  }}
                />
              </React.Suspense>
            ) : null}

            {contractsModuleEnabled && handleOpenContracts ? (
              <React.Suspense fallback={null}>
                <ExpiringContractsWidget
                  locale={prefs.locale}
                  workspaceTimeZone={prefs.timezone}
                  view={view}
                  onOpenContracts={() => {
                    setTodoOpen(false);
                    handleOpenContracts();
                  }}
                />
              </React.Suspense>
            ) : null}

            {!hasTodoSources ? (
              <p className="tr-muted text-sm">{t("dashboard.todoEmpty")}</p>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
