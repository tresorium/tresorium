import {
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  type SortingState,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { computeNormalizedWeight, type View } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  formatMoney,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  StatePanel,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  BarChart,
  type BarSeriesOption,
  SankeyChart,
  type SankeySeriesOption,
} from "echarts/charts";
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
import {
  shouldDisableChartAnimation,
  useManagedEChart,
  useThemeRevision,
} from "../lib/charts.js";
import type { TFunction } from "i18next";
import {
  ArrowDown,
  ArrowDownLeft,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  CalendarRange,
  ChevronDown,
  ExternalLink,
  GitBranch,
  Scale,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  type CashflowReportDto,
  type DrillDownFilterDto,
  formatBps,
  formatMinorString,
  getCurrentYearMonth,
  getPreviousYearMonth,
  isValidYearMonth,
  type MonthlyTrendPointDto,
  type PeriodComparisonDto,
  type PeriodPreset,
  readChartThemeColors,
  resolvePresetRange,
  type SankeyNodeDto,
  type SankeyNodeKindDto,
  type TrendReportDto,
  tryGetMonthRange,
} from "./analyticsClient.js";

use([
  SankeyChart,
  BarChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);

type CashflowSankeyOption = ComposeOption<
  SankeySeriesOption | TooltipComponentOption
>;

type CashflowYearlyBarOption = ComposeOption<
  | BarSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
>;

export interface CashflowProps {
  readonly baseCurrency: string;
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly onViewChange?: (nextView: View) => void;
  readonly onDrillDown: (filter: DrillDownFilterDto) => void;
}

type CashflowMode = "sankey" | "compare" | "yearly";

const MODE_OPTIONS: readonly CashflowMode[] = ["sankey", "compare", "yearly"];
const PRESET_OPTIONS: readonly PeriodPreset[] = [
  "this_month",
  "last_month",
  "ytd",
  "full_year",
  "custom",
];

interface AccessibleFlowRow {
  readonly id: string;
  readonly label: string;
  readonly parentLabel: string | null;
  readonly kind: SankeyNodeKindDto;
  readonly directionLabel: string;
  readonly amountMinor: bigint;
  readonly amountText: string;
  readonly shareBps: number | null;
  readonly shareText: string;
  readonly drillDown: DrillDownFilterDto | null;
}

const flowTableFeatures = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    basic: sortFn_basic,
  },
});

const flowColumnHelper = createColumnHelper<
  typeof flowTableFeatures,
  AccessibleFlowRow
>();

function localizeCategoryLabel(
  item: {
    readonly name: string;
    readonly kind: "income" | "expense";
    readonly isUncategorized: boolean;
    readonly isTransferFees: boolean;
  },
  t: TFunction,
): string {
  if (item.isTransferFees) return t("cashflow.specialLabels.transferFees");
  if (item.isUncategorized) {
    return item.kind === "income"
      ? t("cashflow.specialLabels.uncategorizedIncome")
      : t("cashflow.specialLabels.uncategorizedExpense");
  }
  return item.name;
}

function localizeNodeLabel(
  node: SankeyNodeDto,
  t: TFunction,
): string {
  if (node.kind === "pool") return t("cashflow.specialLabels.pool");
  if (node.kind === "deficit") return t("cashflow.specialLabels.deficit");
  if (node.kind === "savings") return t("cashflow.specialLabels.savings");
  if (node.kind === "transfer_fees")
    return t("cashflow.specialLabels.transferFees");
  if (node.isUncategorized) {
    return node.kind === "income" || node.kind === "refund_inflow"
      ? t("cashflow.specialLabels.uncategorizedIncome")
      : t("cashflow.specialLabels.uncategorizedExpense");
  }
  if (node.isDirectLeaf) {
    const cleanBase = node.label.replace(/\s+\(direct\)$/, "");
    return t("cashflow.specialLabels.directSuffix", { name: cleanBase });
  }
  return node.label;
}

function getSignPrefix(kind: SankeyNodeKindDto): string {
  if (kind === "income" || kind === "refund_inflow" || kind === "deficit") {
    return "+";
  }
  if (kind === "expense" || kind === "transfer_fees") {
    return "−";
  }
  return "";
}

function getDirectionBadgeVariant(
  kind: SankeyNodeKindDto,
): "warn" | "danger" | "accent" | "default" {
  switch (kind) {
    case "income":
    case "refund_inflow":
    case "savings":
      return "accent";
    case "deficit":
      return "warn";
    case "expense":
    case "transfer_fees":
      return "danger";
    default:
      return "default";
  }
}

function DirectionIcon({
  kind,
}: {
  readonly kind: SankeyNodeKindDto;
}): React.JSX.Element {
  switch (kind) {
    case "income":
    case "refund_inflow":
      return <ArrowDownLeft className="h-3 w-3" aria-hidden="true" />;
    case "deficit":
      return <TrendingDown className="h-3 w-3" aria-hidden="true" />;
    case "expense":
    case "transfer_fees":
      return <ArrowUpRight className="h-3 w-3" aria-hidden="true" />;
    case "savings":
      return <TrendingUp className="h-3 w-3" aria-hidden="true" />;
    default:
      return <Scale className="h-3 w-3" aria-hidden="true" />;
  }
}

const createCanvasChart = (el: HTMLDivElement): ECharts =>
  init(el, undefined, { renderer: "canvas" });

function SankeyCanvasChart({
  report,
  fmtLocale,
  onDrillDown,
  onFocusNode,
}: {
  readonly report: CashflowReportDto;
  readonly fmtLocale: string;
  readonly onDrillDown: (filter: DrillDownFilterDto) => void;
  readonly onFocusNode: (nodeId: string | null) => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const themeRevision = useThemeRevision();
  const chart = useManagedEChart(containerRef, createCanvasChart, true);

  const maxNodesPerDepth = React.useMemo(() => {
    const counts = new Map<number, number>();
    let max = 0;
    for (const n of report.nodes) {
      const next = (counts.get(n.depth) ?? 0) + 1;
      counts.set(n.depth, next);
      if (next > max) max = next;
    }
    return max;
  }, [report.nodes]);

  const sankeyHeightClass =
    maxNodesPerDepth > 12
      ? "h-[820px] sm:h-[880px]"
      : maxNodesPerDepth > 8
        ? "h-[660px] sm:h-[720px]"
        : maxNodesPerDepth > 5
          ? "h-[540px] sm:h-[600px]"
          : "h-[420px] sm:h-[460px]";

  React.useEffect(() => {
    const instance = chart;
    if (!instance) return;
    instance.resize();
  }, [chart, sankeyHeightClass]);

  React.useEffect(() => {
    const instance = chart;
    if (!instance) return;

    const colors = readChartThemeColors();
    const nodeMap = new Map(report.nodes.map((n) => [n.id, n]));
    const flowMap = new Map(
      report.flows.map((f) => [`${f.source}->${f.target}`, f]),
    );

    const pickNodeColor = (kind: SankeyNodeKindDto): string => {
      switch (kind) {
        case "income":
        case "refund_inflow":
          return colors.success;
        case "deficit":
          return colors.warn;
        case "pool":
          return colors.accent;
        case "savings":
          return colors.accent;
        case "expense":
        case "transfer_fees":
          return colors.danger;
      }
    };

    const containerWidth = containerRef.current?.clientWidth ?? 640;
    const isMasked = privacyMasked;

    // Compute dynamic right margin from the longest right-side node label/amount so
    // category names and full currency values never clip past the right canvas edge.
    let maxDepth = 0;
    for (const n of report.nodes) {
      if (n.depth > maxDepth) maxDepth = n.depth;
    }
    let maxRightLineChars = 14;
    for (const n of report.nodes) {
      if (n.depth === maxDepth) {
        const labelText = localizeNodeLabel(n, t);
        const sign = getSignPrefix(n.kind);
        const amtText = isMasked
          ? PRIVACY_MASK_TEXT
          : `${sign}${formatMinorString(n.amountMinor, report.baseCurrency, fmtLocale)}`;
        maxRightLineChars = Math.max(
          maxRightLineChars,
          Math.min(labelText.length, 28),
          amtText.length,
        );
      }
    }
    const desiredRight = Math.ceil(maxRightLineChars * 7.6) + 32;
    const rightMargin = Math.max(
      containerWidth < 680 ? 150 : 210,
      Math.min(desiredRight, Math.floor(containerWidth * 0.34)),
    );

    const disableAnim = shouldDisableChartAnimation();
    const option: CashflowSankeyOption = {
      animation: !disableAnim,
      animationDuration: disableAnim ? 0 : 280,
      tooltip: {
        trigger: "item",
        renderMode: "richText",
        confine: true,
        backgroundColor: colors.surface,
        borderColor: colors.border,
        textStyle: {
          color: colors.fg,
          fontFamily: colors.fontMono,
          fontSize: 12,
        },
        formatter: (rawParams: unknown) => {
          const p = rawParams as {
            dataType?: "node" | "edge";
            data?: { name?: string; source?: string; target?: string };
          };
          if (p.dataType === "node" && p.data?.name) {
            const node = nodeMap.get(p.data.name);
            if (!node) return "";
            const label = localizeNodeLabel(node, t);
            const sign = getSignPrefix(node.kind);
            const amt = isMasked
              ? PRIVACY_MASK_TEXT
              : `${sign}${formatMinorString(node.amountMinor, report.baseCurrency, fmtLocale)}`;
            const dir = t(`cashflow.directions.${node.kind}`);
            const share = formatBps(node.shareBps, fmtLocale);
            return [
              label,
              `${dir}: ${amt}`,
              ...(share ? [`${t("cashflow.table.colShare")}: ${share}`] : []),
            ].join("\n");
          }
          if (p.dataType === "edge" && p.data?.source && p.data?.target) {
            const flow = flowMap.get(`${p.data.source}->${p.data.target}`);
            const src = nodeMap.get(p.data.source);
            const dst = nodeMap.get(p.data.target);
            if (!flow || !src || !dst) return "";
            const amt = isMasked
              ? PRIVACY_MASK_TEXT
              : formatMinorString(
                  flow.amountMinor,
                  report.baseCurrency,
                  fmtLocale,
                );
            return `${localizeNodeLabel(src, t)} → ${localizeNodeLabel(dst, t)}\n${amt}`;
          }
          return "";
        },
      },
      series: [
        {
          type: "sankey",
          left: 16,
          right: rightMargin,
          top: 20,
          bottom: 20,
          nodeWidth: 16,
          nodeGap: maxNodesPerDepth >= 4 ? 30 : 22,
          layoutIterations: 0,
          draggable: false,
          emphasis: { focus: "adjacency" },
          lineStyle: {
            color: "source",
            curveness: 0.45,
            opacity: 0.35,
          },
          labelLayout: {
            moveOverlap: "shiftY",
          },
          label: {
            color: colors.fg,
            fontFamily: colors.fontSans,
            fontSize: 12,
            lineHeight: 15,
            distance: 8,
            formatter: (rawParams: unknown) => {
              const p = rawParams as { name?: string };
              const node = p.name ? nodeMap.get(p.name) : undefined;
              if (!node) return p.name ?? "";
              const rawLabel = localizeNodeLabel(node, t);
              const shortLabel =
                rawLabel.length > 26 ? `${rawLabel.slice(0, 25)}…` : rawLabel;
              const sign = getSignPrefix(node.kind);
              const amt = isMasked
                ? PRIVACY_MASK_TEXT
                : `${sign}${formatMinorString(node.amountMinor, report.baseCurrency, fmtLocale)}`;
              return `${shortLabel}\n${amt}`;
            },
          },
          data: report.nodes.map((node) => ({
            name: node.id,
            depth: node.depth,
            itemStyle: {
              color: pickNodeColor(node.kind),
              borderColor: colors.border,
              borderWidth: 1,
            },
          })),
          links: report.flows.map((flow) => ({
            source: flow.source,
            target: flow.target,
            value: flow.normalizedWeight,
          })),
        },
      ],
    };

    instance.setOption(option, true);
    instance.off("click");
    instance.off("mouseover");

    instance.on("mouseover", (rawParams: unknown) => {
      const p = rawParams as {
        dataType?: "node" | "edge";
        data?: { name?: string; source?: string; target?: string };
      };
      if (p.dataType === "node" && p.data?.name) {
        const node = nodeMap.get(p.data.name);
        if (node) {
          onFocusNode(node.id);
        }
      }
    });

    instance.on("click", (rawParams: unknown) => {
      const p = rawParams as {
        dataType?: "node" | "edge";
        data?: { name?: string; source?: string; target?: string };
      };
      if (p.dataType === "node" && p.data?.name) {
        const node = nodeMap.get(p.data.name);
        if (node?.drillDown) {
          onDrillDown(node.drillDown);
        }
      } else if (p.dataType === "edge" && p.data?.source && p.data?.target) {
        const flow = flowMap.get(`${p.data.source}->${p.data.target}`);
        if (flow?.drillDown) {
          onDrillDown(flow.drillDown);
        }
      }
    });
  }, [chart, report, fmtLocale, maxNodesPerDepth, onDrillDown, onFocusNode, privacyMasked, t, themeRevision]);

  return (
    <div
      data-testid="cashflow-sankey-scroll"
      className="w-full overflow-x-auto pb-1"
    >
      <div
        ref={containerRef}
        role="img"
        aria-label={t("cashflow.sankey.ariaLabel", {
          from: report.from,
          to: report.to,
        })}
        data-testid="cashflow-sankey-canvas"
        className={`${sankeyHeightClass} w-full min-w-[560px] cursor-pointer`}
      />
    </div>
  );
}

function MobileCashflowBars({
  report,
  fmtLocale,
  onDrillDown,
}: {
  readonly report: CashflowReportDto;
  readonly fmtLocale: string;
  readonly onDrillDown: (filter: DrillDownFilterDto) => void;
}): React.JSX.Element {
  const { t } = useTranslation();

  const { inflows, outflows, maxMinor } = React.useMemo(() => {
    const nodeById = new Map(report.nodes.map((n) => [n.id, n]));
    const parentNameByCatId = new Map<string, string>();
    for (const g of report.groups) {
      if (g.categoryId) parentNameByCatId.set(g.categoryId, g.name);
    }

    const mapped = report.nodes
      .filter((n) => n.kind !== "pool")
      .map((node) => {
        const amountMinor = BigInt(node.amountMinor);
        const label = localizeNodeLabel(node, t);
        const parentLabel =
          node.parentCategoryId && !node.isDirectLeaf
            ? (parentNameByCatId.get(node.parentCategoryId) ??
              nodeById.get(`expense:cat:${node.parentCategoryId}`)?.label ??
              nodeById.get(`income:cat:${node.parentCategoryId}`)?.label ??
              null)
            : null;
        return {
          id: node.id,
          kind: node.kind,
          label: parentLabel
            ? t("cashflow.table.subcategoryPrefix", {
                parent: parentLabel,
                child: label,
              })
            : label,
          amountMinor,
          amountText: `${getSignPrefix(node.kind)}${formatMoney({ minor: amountMinor, currency: report.baseCurrency }, fmtLocale)}`,
          shareBps: node.shareBps,
          shareText: formatBps(node.shareBps, fmtLocale),
          drillDown: node.drillDown,
        };
      })
      .sort((a, b) =>
        b.amountMinor > a.amountMinor ? 1 : b.amountMinor < a.amountMinor ? -1 : 0,
      );

    let max = 0n;
    for (const row of mapped) {
      if (row.amountMinor > max) max = row.amountMinor;
    }

    return {
      inflows: mapped.filter(
        (r) =>
          r.kind === "income" || r.kind === "refund_inflow" || r.kind === "deficit",
      ),
      outflows: mapped.filter(
        (r) =>
          r.kind === "expense" ||
          r.kind === "transfer_fees" ||
          r.kind === "savings",
      ),
      maxMinor: max,
    };
  }, [report, fmtLocale, t]);

  const renderGroup = (
    titleKey: string,
    items: typeof inflows,
    groupKey: string,
  ) =>
    items.length === 0 ? null : (
      <div key={groupKey} className="space-y-2.5">
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
          {t(titleKey)}
        </p>
        <div className="space-y-2">
          {items.map((item) => {
            const fallbackWeight =
              maxMinor > 0n
                ? computeNormalizedWeight(item.amountMinor, maxMinor)
                : 0;
            const barValue =
              item.shareBps !== null
                ? Math.max(0, Math.min(10000, item.shareBps))
                : fallbackWeight;
            return (
              <div
                key={item.id}
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-sm font-semibold text-[var(--tr-fg)] break-words">
                      {item.label}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant={getDirectionBadgeVariant(item.kind)}>
                        <DirectionIcon kind={item.kind} />
                        <span>{t(`cashflow.directions.${item.kind}`)}</span>
                      </Badge>
                      {item.shareText ? (
                        <span className="tr-muted tr-tabular">
                          {item.shareText} {t("cashflow.sankey.ofPoolShort")}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <MoneyAmount className="shrink-0 text-sm font-bold tr-mono tr-tabular">
                    {item.amountText}
                  </MoneyAmount>
                </div>
                <progress
                  className="tr-progress w-full"
                  max={10000}
                  value={barValue}
                  data-testid={`cashflow-mobile-bar-${item.id}`}
                  aria-hidden="true"
                />
                {item.drillDown ? (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      aria-label={`${t("cashflow.table.drillDown")}: ${item.label}`}
                      data-testid={`cashflow-mobile-drilldown-${item.id}`}
                      onClick={() => onDrillDown(item.drillDown!)}
                    >
                      <span>{t("cashflow.table.drillDown")}</span>
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    );

  return (
    <div data-testid="cashflow-mobile-flows" className="space-y-4">
      <p className="tr-muted text-xs">{t("cashflow.sankey.shareBasisNote")}</p>
      {renderGroup("cashflow.mobile.inflowsHeading", inflows, "inflows")}
      {renderGroup("cashflow.mobile.outflowsHeading", outflows, "outflows")}
    </div>
  );
}

function YearlyTrendBarChart({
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
  const chart = useManagedEChart(containerRef, createCanvasChart, true);

  React.useEffect(() => {
    const instance = chart;
    if (!instance) return;
    const colors = readChartThemeColors();

    let maxMinor = 0n;
    for (const m of months) {
      const inc = BigInt(m.income);
      const exp = BigInt(m.expense);
      if (inc > maxMinor) maxMinor = inc;
      if (exp > maxMinor) maxMinor = exp;
    }

    const incomeWeights = months.map((m) => {
      const v = BigInt(m.income);
      return v > 0n && maxMinor > 0n ? computeNormalizedWeight(v, maxMinor) : 0;
    });
    const expenseWeights = months.map((m) => {
      const v = BigInt(m.expense);
      return v > 0n && maxMinor > 0n ? computeNormalizedWeight(v, maxMinor) : 0;
    });

    const incLabel = t("cashflow.directions.income");
    const expLabel = t("cashflow.directions.expense");

    const disableAnim = shouldDisableChartAnimation();
    const option: CashflowYearlyBarOption = {
      animation: !disableAnim,
      animationDuration: disableAnim ? 0 : 260,
      grid: { top: 38, right: 16, bottom: 28, left: 16, containLabel: false },
      legend: {
        top: 4,
        left: 0,
        textStyle: {
          color: colors.fgMuted,
          fontFamily: colors.fontSans,
          fontSize: 12,
        },
        data: [incLabel, expLabel],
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
        formatter: (rawParams: unknown) => {
          const list = Array.isArray(rawParams) ? rawParams : [rawParams];
          const first = list[0] as { dataIndex?: number } | undefined;
          const pt =
            typeof first?.dataIndex === "number"
              ? months[first.dataIndex]
              : undefined;
          if (!pt) return "";
          return [
            pt.month,
            `${incLabel}: ${privacyMasked ? PRIVACY_MASK_TEXT : formatMinorString(pt.income, baseCurrency, fmtLocale)}`,
            `${expLabel}: ${privacyMasked ? PRIVACY_MASK_TEXT : formatMinorString(pt.expense, baseCurrency, fmtLocale)}`,
          ].join("\n");
        },
      },
      xAxis: {
        type: "category",
        data: months.map((m) => m.month),
        axisLine: { lineStyle: { color: colors.border } },
        axisLabel: {
          color: colors.fgMuted,
          fontFamily: colors.fontMono,
          fontSize: 11,
        },
      },
      yAxis: { type: "value", show: false, max: 10000 },
      series: [
        {
          name: incLabel,
          type: "bar",
          barMaxWidth: 20,
          itemStyle: { color: colors.success, borderRadius: [4, 4, 0, 0] },
          data: incomeWeights,
        },
        {
          name: expLabel,
          type: "bar",
          barMaxWidth: 20,
          itemStyle: { color: colors.danger, borderRadius: [4, 4, 0, 0] },
          data: expenseWeights,
        },
      ],
    };

    instance.setOption(option, true);
    instance.off("click");
    instance.on("click", (params: { dataIndex?: number }) => {
      if (typeof params.dataIndex === "number" && months[params.dataIndex]) {
        const pt = months[params.dataIndex]!;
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
    <div
      ref={containerRef}
      role="img"
      aria-label={t("cashflow.yearly.chartAriaLabel", { year: yearLabel })}
      data-testid="cashflow-yearly-chart"
      className="h-64 w-full cursor-pointer"
    />
  );
}

function AccessibleCashflowTable({
  report,
  fmtLocale,
  onDrillDown,
}: {
  readonly report: CashflowReportDto;
  readonly fmtLocale: string;
  readonly onDrillDown: (filter: DrillDownFilterDto) => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const [sorting, setSorting] = React.useState<SortingState>([
    { id: "amountMinor", desc: true },
  ]);

  const rows = React.useMemo<AccessibleFlowRow[]>(() => {
    const nodeById = new Map(report.nodes.map((n) => [n.id, n]));
    const parentNameByCatId = new Map<string, string>();
    for (const g of report.groups) {
      if (g.categoryId) {
        parentNameByCatId.set(g.categoryId, g.name);
      }
    }

    return report.nodes
      .filter((node) => node.kind !== "pool")
      .map((node) => {
        const amountMinor = BigInt(node.amountMinor);
        const sign = getSignPrefix(node.kind);
        const label = localizeNodeLabel(node, t);
        const parentLabel =
          node.parentCategoryId && !node.isDirectLeaf
            ? (parentNameByCatId.get(node.parentCategoryId) ??
              nodeById.get(`expense:cat:${node.parentCategoryId}`)?.label ??
              nodeById.get(`income:cat:${node.parentCategoryId}`)?.label ??
              null)
            : null;
        return {
          id: node.id,
          label,
          parentLabel,
          kind: node.kind,
          directionLabel: t(`cashflow.directions.${node.kind}`),
          amountMinor,
          amountText: `${sign}${formatMoney({ minor: amountMinor, currency: report.baseCurrency }, fmtLocale)}`,
          shareBps: node.shareBps,
          shareText: formatBps(node.shareBps, fmtLocale) ?? "—",
          drillDown: node.drillDown,
        };
      });
  }, [report, fmtLocale, t]);

  const columns = React.useMemo(
    () =>
      flowColumnHelper.columns([
        flowColumnHelper.accessor("label", {
          header: () => t("cashflow.table.colCategory"),
          sortFn: "alphanumeric",
          cell: (info) => {
            const row = info.row.original;
            return (
              <div className="min-w-0">
                <span className="font-semibold">
                  {row.parentLabel
                    ? t("cashflow.table.subcategoryPrefix", {
                        parent: row.parentLabel,
                        child: row.label,
                      })
                    : row.label}
                </span>
              </div>
            );
          },
        }),
        flowColumnHelper.accessor("directionLabel", {
          header: () => t("cashflow.table.colDirection"),
          sortFn: "alphanumeric",
          cell: (info) => {
            const row = info.row.original;
            return (
              <Badge variant={getDirectionBadgeVariant(row.kind)}>
                <DirectionIcon kind={row.kind} />
                <span>{row.directionLabel}</span>
              </Badge>
            );
          },
        }),
        flowColumnHelper.accessor("amountMinor", {
          header: () => t("cashflow.table.colAmount"),
          sortFn: (rowA, rowB) => {
            const a = rowA.original.amountMinor;
            const b = rowB.original.amountMinor;
            return a < b ? -1 : a > b ? 1 : 0;
          },
          cell: (info) => (
            <MoneyAmount className="font-bold tr-mono tr-tabular">
              {info.row.original.amountText}
            </MoneyAmount>
          ),
        }),
        flowColumnHelper.accessor((row) => row.shareBps ?? -1, {
          id: "shareBps",
          header: () => t("cashflow.table.colShare"),
          sortFn: "basic",
          cell: (info) => (
            <span className="tr-muted tr-tabular">
              {info.row.original.shareText}
            </span>
          ),
        }),
        flowColumnHelper.display({
          id: "actions",
          header: () => t("cashflow.table.colAction"),
          enableSorting: false,
          cell: (info) => {
            const row = info.row.original;
            if (!row.drillDown) {
              return (
                <span className="tr-muted text-xs">
                  {t("cashflow.table.nonDrillable")}
                </span>
              );
            }
            const displayLabel = row.parentLabel
              ? t("cashflow.table.subcategoryPrefix", {
                  parent: row.parentLabel,
                  child: row.label,
                })
              : row.label;
            return (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-label={`${t("cashflow.table.drillDown")}: ${displayLabel}`}
                data-testid={`cashflow-drilldown-${row.id}`}
                onClick={() => onDrillDown(row.drillDown!)}
              >
                <span>{t("cashflow.table.drillDown")}</span>
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </Button>
            );
          },
        }),
      ]),
    [onDrillDown, t],
  );

  const table = useTable({
    features: flowTableFeatures,
    data: rows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (rows.length === 0) {
    return (
      <p className="tr-muted text-sm">{t("cashflow.sankey.emptyTitle")}</p>
    );
  }

  return (
    <>
      {/* Mobile cards (<640px) — zero horizontal scroll */}
      <div className="space-y-2.5 sm:hidden" data-testid="cashflow-table-mobile-cards">
        {table.getRowModel().rows.map((r) => {
          const row = r.original;
          const displayLabel = row.parentLabel
            ? t("cashflow.table.subcategoryPrefix", {
                parent: row.parentLabel,
                child: row.label,
              })
            : row.label;
          return (
            <div
              key={row.id}
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-semibold text-sm text-[var(--tr-fg)]">
                  {displayLabel}
                </span>
                <MoneyAmount className="shrink-0 font-bold tr-mono tr-tabular text-sm">
                  {row.amountText}
                </MoneyAmount>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={getDirectionBadgeVariant(row.kind)}>
                    <DirectionIcon kind={row.kind} />
                    <span>{row.directionLabel}</span>
                  </Badge>
                  <span className="tr-muted tr-tabular">{row.shareText}</span>
                </div>
                {row.drillDown ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label={`${t("cashflow.table.drillDown")}: ${displayLabel}`}
                    onClick={() => onDrillDown(row.drillDown!)}
                  >
                    <span>{t("cashflow.table.drillDown")}</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </Button>
                ) : (
                  <span className="tr-muted text-xs">
                    {t("cashflow.table.nonDrillable")}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Desktop table (>=640px) */}
      <div className="hidden overflow-x-auto sm:block">
        <table
          data-testid="cashflow-accessible-table"
          className="w-full border-collapse text-left text-xs"
        >
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr
                key={headerGroup.id}
                className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]"
              >
                {headerGroup.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  const sorted = header.column.getIsSorted();
                  const ariaSort: "ascending" | "descending" | "none" =
                    sorted === "asc"
                      ? "ascending"
                      : sorted === "desc"
                        ? "descending"
                        : "none";
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={canSort ? ariaSort : undefined}
                      className="px-3 py-2.5 font-semibold"
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="inline-flex items-center gap-1 font-semibold hover:text-[var(--tr-fg)]"
                        >
                          <table.FlexRender header={header} />
                          {sorted === "asc" ? (
                            <ArrowUp className="h-3 w-3" aria-hidden="true" />
                          ) : sorted === "desc" ? (
                            <ArrowDown className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <ArrowUpDown
                              className="h-3 w-3 opacity-50"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      ) : (
                        <table.FlexRender header={header} />
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody className="divide-y divide-[var(--tr-border)]">
            {table.getRowModel().rows.map((row) => (
              <tr
                key={row.id}
                className="transition hover:bg-[var(--tr-surface-2)]"
              >
                {row.getAllCells().map((cell) => (
                  <td key={cell.id} className="px-3 py-2.5 align-middle">
                    <table.FlexRender cell={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function Cashflow({
  baseCurrency: fallbackCurrency,
  locale,
  view: controlledView,
  onDrillDown,
}: CashflowProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const view: View = controlledView ?? "all";
  const [mode, setMode] = React.useState<CashflowMode>("sankey");
  const [preset, setPreset] = React.useState<PeriodPreset>("this_month");
  const initialRange = React.useMemo(() => resolvePresetRange("this_month"), []);
  const [range, setRange] = React.useState<{
    readonly from: string;
    readonly to: string;
  }>(initialRange);
  const [customFrom, setCustomFrom] = React.useState(initialRange.from);
  const [customTo, setCustomTo] = React.useState(initialRange.to);
  const [rangeError, setRangeError] = React.useState<string | null>(null);

  const [monthA, setMonthA] = React.useState<string>(getPreviousYearMonth);
  const [monthADraft, setMonthADraft] = React.useState<string>(
    getPreviousYearMonth,
  );
  const [monthB, setMonthB] = React.useState<string>(getCurrentYearMonth);
  const [monthBDraft, setMonthBDraft] = React.useState<string>(
    getCurrentYearMonth,
  );
  const [year, setYear] = React.useState<number>(() => new Date().getFullYear());
  const [yearDraft, setYearDraft] = React.useState<string>(() =>
    String(new Date().getFullYear()),
  );

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [reportData, setReportData] = React.useState<CashflowReportDto | null>(
    null,
  );
  const [compareData, setCompareData] =
    React.useState<PeriodComparisonDto | null>(null);
  const [yearlyData, setYearlyData] = React.useState<TrendReportDto | null>(
    null,
  );
  const { masked: cashflowPrivacyMasked } = useUiPrivacyMask();
  const [focusedNodeId, setFocusedNodeId] = React.useState<string | null>(null);
  const [mobileFlowView, setMobileFlowView] = React.useState<"bars" | "sankey">(
    "bars",
  );
  const [conservationOpen, setConservationOpen] = React.useState(false);
  const abortRef = React.useRef<AbortController | null>(null);
  const reqSeqRef = React.useRef(0);

  const cashflowSubTab = React.useMemo(() => {
    if (mode !== "sankey") return mode;
    const isCompactViewport =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 639px)").matches;
    return isCompactViewport ? mobileFlowView : "sankey";
  }, [mode, mobileFlowView]);

  const cashflowSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || !reportData) return [];
    const hasUncategorized = reportData.nodes.some((n) => n.isUncategorized);
    return hasUncategorized ? ["transactions_uncategorized"] : [];
  }, [status, reportData]);

  useTresoScreen({
    screenId: "cashflow",
    subTab: cashflowSubTab,
    periodPreset: preset,
    realSignals: cashflowSignals,
    dataState: status,
  });

  // Immediately clear stale Sankey/comparison/trend totals when view changes
  React.useEffect(() => {
    setReportData(null);
    setCompareData(null);
    setYearlyData(null);
    setFocusedNodeId(null);
  }, [view]);

  const loadActiveMode = React.useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    setStatus("loading");
    setFocusedNodeId(null);
    try {
      if (mode === "sankey") {
        const qs = new URLSearchParams({
          view,
          from: range.from,
          to: range.to,
        });
        const res = await fetch(`/api/v1/reports/cashflow?${qs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        });
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const json = (await res.json()) as { report: CashflowReportDto };
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        setReportData(json.report);
        setStatus("ready");
      } else if (mode === "compare") {
        const rangeA = tryGetMonthRange(monthA);
        const rangeB = tryGetMonthRange(monthB);
        if (!rangeA || !rangeB) {
          setStatus("error");
          return;
        }
        const qs = new URLSearchParams({
          view,
          fromA: rangeA.from,
          toA: rangeA.to,
          fromB: rangeB.from,
          toB: rangeB.to,
        });
        const res = await fetch(`/api/v1/reports/compare?${qs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        });
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const json = (await res.json()) as { comparison: PeriodComparisonDto };
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        setCompareData(json.comparison);
        setStatus("ready");
      } else {
        const qs = new URLSearchParams({
          view,
          year: String(year),
        });
        const res = await fetch(`/api/v1/reports/trend?${qs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        });
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const json = (await res.json()) as { trend: TrendReportDto };
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        setYearlyData(json.trend);
        setReportData(json.trend.summary);
        setStatus("ready");
      }
    } catch (err) {
      if (
        seq !== reqSeqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setStatus("error");
    }
  }, [mode, view, range.from, range.to, monthA, monthB, year]);

  React.useEffect(() => {
    void loadActiveMode();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadActiveMode]);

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

  const activeCurrency =
    reportData?.baseCurrency ??
    compareData?.baseCurrency ??
    yearlyData?.baseCurrency ??
    fallbackCurrency;

  const activeReport = mode === "yearly" ? yearlyData?.summary ?? null : reportData;
  const incomeMinor = activeReport ? BigInt(activeReport.income) : 0n;
  const deficitMinor = activeReport ? BigInt(activeReport.deficit) : 0n;
  const savingsMinor = activeReport ? BigInt(activeReport.savings) : 0n;
  const savingsRateBps =
    incomeMinor > 0n
      ? savingsMinor > 0n
        ? Number((savingsMinor * 10_000n) / incomeMinor)
        : deficitMinor > 0n
          ? -Number((deficitMinor * 10_000n) / incomeMinor)
          : 0
      : null;

  return (
    <div data-testid="cashflow-view" className="mx-auto max-w-6xl space-y-6">
      {/* Header + View Switcher + Mode Switcher */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="tr-heading flex items-center gap-2 text-xl font-bold tracking-tight sm:text-2xl">
            <GitBranch className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("cashflow.title")}</span>
          </h1>
          <p className="tr-muted text-sm">{t("cashflow.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("cashflow.modes.label")}
            className="inline-flex rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-0.5"
          >
            {MODE_OPTIONS.map((opt) => (
              <button
                key={opt}
                type="button"
                aria-pressed={mode === opt}
                data-testid={`cashflow-mode-${opt}`}
                onClick={() => setMode(opt)}
                className={`rounded-[var(--tr-radius-sm)] px-2.5 py-1.5 text-xs font-semibold transition ${
                  mode === opt
                    ? "bg-[var(--tr-accent)] text-[var(--tr-accent-fg)] shadow-xs"
                    : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                }`}
              >
                {t(`cashflow.modes.${opt}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Mode-specific Date Controls */}
      {mode === "sankey" ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1.5">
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
                  data-testid={`cashflow-preset-${p}`}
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

          {preset === "custom" ? (
            <form
              onSubmit={handleApplyCustom}
              className="flex flex-wrap items-center gap-2"
            >
              <label htmlFor="cf-from" className="text-xs font-semibold">
                {t("cashflow.fromLabel")}
              </label>
              <input
                id="cf-from"
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs tr-mono text-[var(--tr-fg)]"
              />
              <label htmlFor="cf-to" className="text-xs font-semibold">
                {t("cashflow.toLabel")}
              </label>
              <input
                id="cf-to"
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
        </div>
      ) : mode === "compare" ? (
        <div className="flex flex-wrap items-center gap-4 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
          <div className="flex items-center gap-2">
            <CalendarRange className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
            <label htmlFor="cf-month-a" className="text-xs font-semibold">
              {t("cashflow.compare.monthALabel")}
            </label>
            <input
              id="cf-month-a"
              type="month"
              value={monthADraft}
              onChange={(e) => {
                const next = e.target.value;
                setMonthADraft(next);
                if (isValidYearMonth(next)) {
                  setMonthA(next);
                }
              }}
              onBlur={() => {
                if (!isValidYearMonth(monthADraft)) {
                  setMonthADraft(monthA);
                }
              }}
              data-testid="cashflow-compare-month-a"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 text-xs tr-mono text-[var(--tr-fg)]"
            />
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="cf-month-b" className="text-xs font-semibold">
              {t("cashflow.compare.monthBLabel")}
            </label>
            <input
              id="cf-month-b"
              type="month"
              value={monthBDraft}
              onChange={(e) => {
                const next = e.target.value;
                setMonthBDraft(next);
                if (isValidYearMonth(next)) {
                  setMonthB(next);
                }
              }}
              onBlur={() => {
                if (!isValidYearMonth(monthBDraft)) {
                  setMonthBDraft(monthB);
                }
              }}
              data-testid="cashflow-compare-month-b"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 text-xs tr-mono text-[var(--tr-fg)]"
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
          <CalendarRange className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
          <label htmlFor="cf-year" className="text-xs font-semibold">
            {t("cashflow.yearly.yearLabel")}
          </label>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                const nextYear = Math.max(1970, year - 1);
                setYear(nextYear);
                setYearDraft(String(nextYear));
              }}
            >
              −1
            </Button>
            <input
              id="cf-year"
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={yearDraft}
              onChange={(e) => {
                const digitsOnly = e.target.value.replace(/[^\d]/g, "").slice(0, 4);
                setYearDraft(digitsOnly);
                if (/^\d{4}$/.test(digitsOnly)) {
                  const parsed = Number.parseInt(digitsOnly, 10);
                  if (parsed >= 1970 && parsed <= 9998) {
                    setYear(parsed);
                  }
                }
              }}
              onBlur={() => {
                const parsed = Number.parseInt(yearDraft, 10);
                if (/^\d{4}$/.test(yearDraft) && parsed >= 1970 && parsed <= 9998) {
                  setYear(parsed);
                } else {
                  setYearDraft(String(year));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const parsed = Number.parseInt(yearDraft, 10);
                  if (/^\d{4}$/.test(yearDraft) && parsed >= 1970 && parsed <= 9998) {
                    setYear(parsed);
                  } else {
                    setYearDraft(String(year));
                  }
                }
              }}
              data-testid="cashflow-year-input"
              className="w-24 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 text-center text-xs font-bold tr-mono text-[var(--tr-fg)]"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                const nextYear = Math.min(9998, year + 1);
                setYear(nextYear);
                setYearDraft(String(nextYear));
              }}
            >
              +1
            </Button>
          </div>
        </div>
      )}

      {rangeError ? (
        <div
          role="alert"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--tr-danger-fg)]"
        >
          {rangeError}
        </div>
      ) : null}

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="cashflow-loading"
          title={t("cashflow.loadingTitle")}
          description={t("cashflow.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="cashflow-error"
          title={t("cashflow.errorTitle")}
          description={t("cashflow.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadActiveMode()}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : mode === "compare" && compareData ? (
        /* ==================== COMPARE TWO MONTHS ==================== */
        <div data-testid="cashflow-compare-panel" className="space-y-6">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {(
              [
                {
                  key: "income",
                  label: t("cashflow.kpi.income"),
                  metric: compareData.totals.income,
                },
                {
                  key: "expense",
                  label: t("cashflow.kpi.expense"),
                  metric: compareData.totals.expense,
                },
                {
                  key: "savings",
                  label: t("cashflow.kpi.savings"),
                  metric: compareData.totals.savings,
                },
                {
                  key: "deficit",
                  label: t("cashflow.kpi.deficit"),
                  metric: compareData.totals.deficit,
                },
              ] as const
            ).map(({ key, label, metric }) => {
              const pctText = formatBps(metric.deltaPercentBps, fmtLocale, {
                signed: true,
              });
              return (
                <Card key={key} data-testid={`compare-kpi-${key}`}>
                  <p className="tr-muted text-xs font-semibold">{label}</p>
                  <MoneyAmount as="p" className="tr-balance-kpi mt-1 tr-tabular">
                    {formatMinorString(
                      metric.currentMinor,
                      activeCurrency,
                      fmtLocale,
                    )}
                  </MoneyAmount>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-xs">
                    <span className="tr-muted tr-tabular">
                      {t("cashflow.compare.colDelta")}:{" "}
                      <MoneyAmount>
                        {formatMinorString(
                          metric.deltaMinor,
                          activeCurrency,
                          fmtLocale,
                          { signed: true },
                        )}
                      </MoneyAmount>
                    </span>
                    <Badge variant="default" className="tr-tabular">
                      {pctText ?? t("cashflow.compare.noBaselineShort")}
                    </Badge>
                  </div>
                  {pctText === null ? (
                    <p className="tr-muted mt-1 text-[11px]">
                      {t("cashflow.compare.noBaseline")}
                    </p>
                  ) : null}
                </Card>
              );
            })}
          </div>

          <Card>
            <CardHeader>
              <CardTitle>{t("cashflow.compare.title")}</CardTitle>
              <CardDescription>
                {t("cashflow.compare.description")}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {compareData.categories.length === 0 ? (
                <p className="tr-muted text-sm">
                  {t("cashflow.compare.empty")}
                </p>
              ) : (
                <>
                  {/* Mobile cards (<640px) */}
                  <div className="space-y-2.5 sm:hidden" data-testid="cashflow-compare-mobile-cards">
                    {compareData.categories.map((cat) => {
                      const pctText = formatBps(cat.deltaPercentBps, fmtLocale, {
                        signed: true,
                      });
                      const name = localizeCategoryLabel(cat, t);
                      return (
                        <div
                          key={cat.key}
                          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-sm text-[var(--tr-fg)]">
                              {name}
                            </span>
                            <Badge variant={cat.kind === "income" ? "accent" : "danger"}>
                              {cat.kind === "income"
                                ? t("cashflow.directions.income")
                                : t("cashflow.directions.expense")}
                            </Badge>
                          </div>
                          <dl className="grid grid-cols-3 gap-2 tr-tabular">
                            <div>
                              <dt className="tr-muted">{monthA}</dt>
                              <dd className="tr-mono">
                                <MoneyAmount>
                                  {formatMinorString(cat.referenceMinor, activeCurrency, fmtLocale)}
                                </MoneyAmount>
                              </dd>
                            </div>
                            <div>
                              <dt className="tr-muted">{monthB}</dt>
                              <dd className="tr-mono">
                                <MoneyAmount>
                                  {formatMinorString(cat.currentMinor, activeCurrency, fmtLocale)}
                                </MoneyAmount>
                              </dd>
                            </div>
                            <div className="text-right">
                              <dt className="tr-muted">{t("cashflow.compare.colDelta")}</dt>
                              <dd className="tr-mono font-semibold">
                                <MoneyAmount>
                                  {formatMinorString(cat.deltaMinor, activeCurrency, fmtLocale, {
                                    signed: true,
                                  })}
                                </MoneyAmount>
                                {pctText ? ` (${pctText})` : ""}
                              </dd>
                            </div>
                          </dl>
                        </div>
                      );
                    })}
                  </div>
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("cashflow.compare.colMetric")}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("cashflow.compare.colPeriodA", { month: monthA })}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("cashflow.compare.colPeriodB", { month: monthB })}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("cashflow.compare.colDelta")}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("cashflow.compare.colDeltaPct")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {compareData.categories.map((cat) => {
                          const pctText = formatBps(
                            cat.deltaPercentBps,
                            fmtLocale,
                            { signed: true },
                          );
                          const name = localizeCategoryLabel(cat, t);
                          return (
                            <tr
                              key={cat.key}
                              className="hover:bg-[var(--tr-surface-2)]"
                            >
                              <td className="px-3 py-2.5 font-semibold">
                                <div className="flex items-center gap-2">
                                  <span>{name}</span>
                                  <Badge
                                    variant={
                                      cat.kind === "income" ? "accent" : "danger"
                                    }
                                  >
                                    {cat.kind === "income"
                                      ? t("cashflow.directions.income")
                                      : t("cashflow.directions.expense")}
                                  </Badge>
                                </div>
                              </td>
                              <td className="px-3 py-2.5 tr-mono tr-tabular">
                                <MoneyAmount>
                                  {formatMinorString(
                                    cat.referenceMinor,
                                    activeCurrency,
                                    fmtLocale,
                                  )}
                                </MoneyAmount>
                              </td>
                              <td className="px-3 py-2.5 tr-mono tr-tabular">
                                <MoneyAmount>
                                  {formatMinorString(
                                    cat.currentMinor,
                                    activeCurrency,
                                    fmtLocale,
                                  )}
                                </MoneyAmount>
                              </td>
                              <td className="px-3 py-2.5 font-semibold tr-mono tr-tabular">
                                <MoneyAmount>
                                  {formatMinorString(
                                    cat.deltaMinor,
                                    activeCurrency,
                                    fmtLocale,
                                    { signed: true },
                                  )}
                                </MoneyAmount>
                              </td>
                              <td className="px-3 py-2.5 tr-tabular">
                                {pctText ?? (
                                  <span
                                    title={t("cashflow.compare.noBaseline")}
                                    className="tr-muted"
                                  >
                                    {t("cashflow.compare.noBaselineShort")}
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      ) : activeReport ? (
        /* ==================== SANKEY PERIOD OR FULL YEAR ==================== */
        <div className="space-y-6">
          {/* KPI Summary Strip with explicit direction labels */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Card>
              <p className="tr-muted flex items-center gap-1 text-xs font-semibold">
                <ArrowDownLeft
                  className="h-3.5 w-3.5 text-[var(--tr-success)]"
                  aria-hidden="true"
                />
                <span>{t("cashflow.kpi.income")}</span>
              </p>
              <MoneyAmount
                as="p"
                testId="cashflow-kpi-income"
                className="tr-balance-kpi mt-1 tr-tabular"
              >
                +{formatMinorString(activeReport.income, activeCurrency, fmtLocale)}
              </MoneyAmount>
            </Card>

            <Card>
              <p className="tr-muted flex items-center gap-1 text-xs font-semibold">
                <ArrowUpRight
                  className="h-3.5 w-3.5 text-[var(--tr-danger)]"
                  aria-hidden="true"
                />
                <span>{t("cashflow.kpi.expense")}</span>
              </p>
              <MoneyAmount
                as="p"
                testId="cashflow-kpi-expense"
                className="tr-balance-kpi mt-1 tr-tabular"
              >
                −{formatMinorString(activeReport.expense, activeCurrency, fmtLocale)}
              </MoneyAmount>
            </Card>

            <Card>
              <p className="tr-muted flex items-center gap-1 text-xs font-semibold">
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
                    ? t("cashflow.kpi.deficit")
                    : t("cashflow.kpi.savings")}
                </span>
              </p>
              <MoneyAmount
                as="p"
                testId="cashflow-kpi-balance"
                className="tr-balance-kpi mt-1 tr-tabular"
              >
                {deficitMinor > 0n
                  ? formatMoney(
                      { minor: deficitMinor, currency: activeCurrency },
                      fmtLocale,
                    )
                  : formatMoney(
                      { minor: savingsMinor, currency: activeCurrency },
                      fmtLocale,
                    )}
              </MoneyAmount>
            </Card>

            <Card>
              <p className="tr-muted flex items-center gap-1 text-xs font-semibold">
                <Scale
                  className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <span>{t("cashflow.kpi.savingsRate")}</span>
              </p>
              <p
                data-testid="cashflow-kpi-savings-rate"
                className="tr-balance-kpi mt-1 tr-tabular"
              >
                {savingsRateBps !== null
                  ? formatBps(savingsRateBps, fmtLocale)
                  : "—"}
              </p>
              <p className="tr-muted mt-0.5 text-[11px]">
                {t("cashflow.kpi.savingsRateHint")}
              </p>
            </Card>
          </div>

          {/* Yearly Bar Chart + 12-Month Breakdown Table when in Yearly Mode */}
          {mode === "yearly" && yearlyData ? (
            <Card data-testid="cashflow-yearly-panel">
              <CardHeader>
                <CardTitle>{t("cashflow.yearly.title")}</CardTitle>
                <CardDescription>
                  {t("cashflow.yearly.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <YearlyTrendBarChart
                  months={yearlyData.months}
                  baseCurrency={yearlyData.baseCurrency}
                  fmtLocale={fmtLocale}
                  view={view}
                  onDrillDown={onDrillDown}
                />

                {/* Mobile cards (<640px) for 12-month breakdown */}
                <div className="space-y-2 sm:hidden" data-testid="cashflow-yearly-mobile-cards">
                  {yearlyData.months.map((pt) => {
                    const netVal = BigInt(pt.net);
                    const statusLabel =
                      netVal > 0n
                        ? t("cashflow.yearly.statusSurplus")
                        : netVal < 0n
                          ? t("cashflow.yearly.statusDeficit")
                          : t("cashflow.yearly.statusEven");
                    const topExp = pt.categories.find((c) => c.kind === "expense");
                    return (
                      <div
                        key={`mobile-${pt.month}`}
                        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-bold tr-mono text-sm">{pt.month}</span>
                          <span className="tr-tabular font-semibold">
                            <MoneyAmount>
                              {formatMinorString(pt.net, activeCurrency, fmtLocale, {
                                signed: true,
                              })}
                            </MoneyAmount>{" "}
                            <span className="tr-muted font-normal">({statusLabel})</span>
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 tr-tabular">
                          <div>
                            <span className="tr-muted block">{t("cashflow.yearly.colIncome")}</span>
                            <MoneyAmount className="tr-mono">
                              +{formatMinorString(pt.income, activeCurrency, fmtLocale)}
                            </MoneyAmount>
                          </div>
                          <div className="text-right">
                            <span className="tr-muted block">{t("cashflow.yearly.colExpense")}</span>
                            <MoneyAmount className="tr-mono">
                              −{formatMinorString(pt.expense, activeCurrency, fmtLocale)}
                            </MoneyAmount>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="tr-muted">
                            {topExp
                              ? `${localizeCategoryLabel(topExp, t)} (${formatBps(topExp.shareBps, fmtLocale) ?? "—"})`
                              : t("cashflow.yearly.noCategory")}
                          </span>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            aria-label={`${t("cashflow.table.drillDown")}: ${pt.month}`}
                            onClick={() =>
                              onDrillDown({
                                view,
                                from: pt.from,
                                to: pt.to,
                                categoryId: null,
                              })
                            }
                          >
                            {t("cashflow.table.drillDown")}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop 12-month table (>=640px) */}
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colMonth")}
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colIncome")}
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colExpense")}
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colNet")}
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colMomExpense")}
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colTopCategory")}
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          {t("cashflow.yearly.colAction")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--tr-border)]">
                      {yearlyData.months.map((pt) => {
                        const netVal = BigInt(pt.net);
                        const statusLabel =
                          netVal > 0n
                            ? t("cashflow.yearly.statusSurplus")
                            : netVal < 0n
                              ? t("cashflow.yearly.statusDeficit")
                              : t("cashflow.yearly.statusEven");
                        const momPct = formatBps(
                          pt.momExpenseDeltaPercentBps,
                          fmtLocale,
                          { signed: true },
                        );
                        const topExp = pt.categories.find(
                          (c) => c.kind === "expense",
                        );
                        return (
                          <tr
                            key={pt.month}
                            className="hover:bg-[var(--tr-surface-2)]"
                          >
                            <td className="px-3 py-2 font-bold tr-mono">
                              {pt.month}
                            </td>
                            <td className="px-3 py-2 tr-mono tr-tabular">
                              <MoneyAmount>
                                +{formatMinorString(pt.income, activeCurrency, fmtLocale)}
                              </MoneyAmount>
                            </td>
                            <td className="px-3 py-2 tr-mono tr-tabular">
                              <MoneyAmount>
                                −{formatMinorString(pt.expense, activeCurrency, fmtLocale)}
                              </MoneyAmount>
                            </td>
                            <td className="px-3 py-2 tr-tabular">
                              <MoneyAmount className="font-semibold tr-mono">
                                {formatMinorString(pt.net, activeCurrency, fmtLocale, {
                                  signed: true,
                                })}
                              </MoneyAmount>{" "}
                              <span className="tr-muted">({statusLabel})</span>
                            </td>
                            <td className="px-3 py-2 tr-tabular">
                              {momPct ?? (
                                <span
                                  title={t("cashflow.compare.noBaseline")}
                                  className="tr-muted"
                                >
                                  {t("cashflow.compare.noBaselineShort")}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              {topExp
                                ? `${localizeCategoryLabel(topExp, t)} (${formatBps(topExp.shareBps, fmtLocale) ?? "—"})`
                                : t("cashflow.yearly.noCategory")}
                            </td>
                            <td className="px-3 py-2">
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() =>
                                  onDrillDown({
                                    view,
                                    from: pt.from,
                                    to: pt.to,
                                    categoryId: null,
                                  })
                                }
                              >
                                {t("cashflow.table.drillDown")}
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {/* Sankey Visualization Card (mobile vertical bars by default, desktop full Sankey) */}
          <Card data-testid="cashflow-sankey-card">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{t("cashflow.sankey.title")}</CardTitle>
                {activeReport.flows.length > 0 ? (
                  <div
                    role="group"
                    aria-label={t("cashflow.mobile.viewLabel")}
                    data-testid="cashflow-mobile-view-switcher"
                    className="inline-flex rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-0.5 sm:hidden"
                  >
                    <button
                      type="button"
                      aria-pressed={mobileFlowView === "bars"}
                      data-testid="cashflow-mobile-view-bars"
                      onClick={() => setMobileFlowView("bars")}
                      className={`rounded-[var(--tr-radius-sm)] px-2.5 py-1 text-xs font-semibold transition ${
                        mobileFlowView === "bars"
                          ? "bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                          : "text-[var(--tr-fg-muted)]"
                      }`}
                    >
                      {t("cashflow.mobile.viewBars")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={mobileFlowView === "sankey"}
                      data-testid="cashflow-mobile-view-sankey"
                      onClick={() => setMobileFlowView("sankey")}
                      className={`rounded-[var(--tr-radius-sm)] px-2.5 py-1 text-xs font-semibold transition ${
                        mobileFlowView === "sankey"
                          ? "bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                          : "text-[var(--tr-fg-muted)]"
                      }`}
                    >
                      {t("cashflow.mobile.viewSankey")}
                    </button>
                  </div>
                ) : null}
              </div>
              <CardDescription>
                {t("cashflow.sankey.description")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {activeReport.flows.length === 0 ? (
                <StatePanel
                  state="empty"
                  testId="cashflow-sankey-empty"
                  title={t("cashflow.sankey.emptyTitle")}
                  description={t("cashflow.sankey.emptyDescription")}
                />
              ) : (
                <>
                  {/* Mobile view (<640px): clean vertical bars by default (zero 2-axis scroll), Sankey on opt-in */}
                  {mobileFlowView === "bars" ? (
                    <div className="sm:hidden">
                      <MobileCashflowBars
                        report={activeReport}
                        fmtLocale={fmtLocale}
                        onDrillDown={onDrillDown}
                      />
                    </div>
                  ) : null}

                  {/* Single Sankey canvas instance: visible on desktop (>=640px) or when opted in on mobile */}
                  <div className={mobileFlowView === "sankey" ? "block" : "hidden sm:block"}>
                    <SankeyCanvasChart
                      report={activeReport}
                      fmtLocale={fmtLocale}
                      onDrillDown={onDrillDown}
                      onFocusNode={setFocusedNodeId}
                    />
                  </div>

                  {(() => {
                    const focusedNode = focusedNodeId
                      ? activeReport.nodes.find((n) => n.id === focusedNodeId)
                      : null;
                    const focusedReadoutText = focusedNode
                      ? t("cashflow.sankey.selectedReadout", {
                          label: localizeNodeLabel(focusedNode, t),
                          amount: cashflowPrivacyMasked
                            ? PRIVACY_MASK_TEXT
                            : `${getSignPrefix(focusedNode.kind)}${formatMinorString(focusedNode.amountMinor, activeReport.baseCurrency, fmtLocale)}`,
                          direction: t(`cashflow.directions.${focusedNode.kind}`),
                        })
                      : "";
                    return (
                      <p
                        aria-live="polite"
                        data-testid="cashflow-focus-readout"
                        className="tr-muted min-h-[1.25rem] text-xs font-medium"
                      >
                        {focusedReadoutText}
                      </p>
                    );
                  })()}

                  <Collapsible
                    open={conservationOpen}
                    onOpenChange={setConservationOpen}
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs"
                  >
                    <CollapsibleTrigger
                      data-testid="cashflow-conservation-toggle"
                      className="flex w-full items-center justify-between gap-2 font-medium text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    >
                      <span>{t("cashflow.sankey.howToReadTitle")}</span>
                      <ChevronDown
                        className={`h-3.5 w-3.5 transition-transform ${conservationOpen ? "rotate-180" : ""}`}
                        aria-hidden="true"
                      />
                    </CollapsibleTrigger>
                    <CollapsibleContent
                      data-testid="cashflow-conservation-content"
                      className="tr-muted mt-2 space-y-1 border-t border-[var(--tr-border)] pt-2"
                    >
                      <p>{t("cashflow.sankey.shareBasisNote")}</p>
                      <p
                        className="tr-tabular"
                        data-testid="cashflow-conservation-note"
                      >
                        {t("cashflow.sankey.conservationNote", {
                          inflow: cashflowPrivacyMasked
                            ? PRIVACY_MASK_TEXT
                            : formatMinorString(
                                activeReport.inflow,
                                activeCurrency,
                                fmtLocale,
                              ),
                          outflow: cashflowPrivacyMasked
                            ? PRIVACY_MASK_TEXT
                            : formatMinorString(
                                activeReport.outflow,
                                activeCurrency,
                                fmtLocale,
                              ),
                        })}
                      </p>
                    </CollapsibleContent>
                  </Collapsible>
                </>
              )}
            </CardContent>
          </Card>

          {/* Accessible TanStack Table v9 Mirroring Sankey Flows */}
          <Card data-testid="cashflow-table-card">
            <CardHeader>
              <CardTitle>{t("cashflow.table.title")}</CardTitle>
              <CardDescription>
                {t("cashflow.table.description")}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <AccessibleCashflowTable
                report={activeReport}
                fmtLocale={fmtLocale}
                onDrillDown={onDrillDown}
              />
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
