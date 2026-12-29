import {
  assertNoCardSecretsInText,
  type DueState,
  filterScenarioForHorizon,
  FORECAST_HORIZONS,
  type ForecastHistoryBasisKind,
  type ForecastHorizon,
  formatMinorDecimal,
  formatRatioPercentExact,
  minor,
  reduceSignedRatio,
  SCHEDULED_FLOW_CADENCES,
  type ScheduledFlowCadence,
  type ScheduledFlowKind,
  type ScheduledFlowStatus,
  SUPPORTED_CURRENCIES,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDestructiveDialog,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import { LineChart, type LineSeriesOption } from "echarts/charts";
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
  CalendarClock,
  CheckCircle2,
  FlaskConical,
  Info,
  Link2,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  TrendingUp,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  formatMinorString,
  readChartThemeColors,
} from "./analyticsClient.js";
import {
  applyPersistedOccurrenceToList,
  applyPersistedOccurrenceToSelection,
  MatchDialogSessionGuard,
  openMatchDialogLifecycle,
  resolveForecastOccurrenceLabel,
  submitMatchDialogLifecycle,
} from "./forecastMatchController.js";

export { resolveForecastOccurrenceLabel } from "./forecastMatchController.js";

use([
  LineChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);

type ForecastLineOption = ComposeOption<
  | LineSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
>;

export interface ForecastHistoryBasisPayload {
  readonly kind: ForecastHistoryBasisKind;
  readonly fullMonthsCount: number;
  readonly from: string | null;
  readonly to: string | null;
  readonly months: string[];
  readonly totalVariableExpenseMinor: string;
  readonly monthlyVariableExpenseMinor: string | null;
  readonly excludedTransferCount: number;
  readonly excludedRecurringCount: number;
  readonly excludeTypicalProjects?: boolean;
  readonly excludedProjectExpenseMinor?: string;
  readonly withProjectsMonthlyVariableExpenseMinor?: string | null;
}

export interface ForecastMonthPointPayload {
  readonly month: number;
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly subscriptionsMinor: string;
  readonly loanInstallmentsMinor: string;
  readonly scheduledIncomeMinor: string;
  readonly scheduledExpenseMinor: string;
  readonly variableExpenseMinor: string;
  readonly baseNetMinor: string;
  readonly scenarioDeltaMinor: string;
  readonly whatIfNetMinor: string;
  readonly baseBalanceMinor: string;
  readonly whatIfBalanceMinor: string;
}

export interface ForecastOccurrencePayload {
  readonly id: string | null;
  readonly scopeId: string;
  readonly source: string;
  readonly sourceId: string;
  readonly key: string;
  readonly due: string;
  readonly month: number;
  readonly label: string;
  readonly amount: {
    readonly minor: string;
    readonly currency: string;
  };
  readonly baseAmountMinor: string | null;
  readonly state: DueState;
  readonly scheduledFlowId: string | null;
  readonly subscriptionId: string | null;
  readonly loanId: string | null;
  readonly okiStatementId?: string | null;
  readonly okiTaxYear?: number | null;
  readonly contractPaymentId?: string | null;
  readonly transactionId: string | null;
  readonly revision: string | null;
}

export interface ForecastPayload {
  readonly view: View;
  readonly months: ForecastHorizon;
  readonly valuationDate: string;
  readonly fxEffectiveDay: string;
  readonly baseCurrency: string;
  readonly moduleEnabled: boolean;
  readonly persisted: false;
  readonly openingBalanceMinor: string;
  readonly base: string[];
  readonly whatIf: string[];
  readonly deltaFinalMinor: string;
  readonly historyBasis: ForecastHistoryBasisPayload;
  readonly points: ForecastMonthPointPayload[];
  readonly occurrences: ForecastOccurrencePayload[];
  readonly activeSubscriptionCount: number;
  readonly activeScheduledFlowCount: number;
  readonly activeLoanCount: number;
  readonly excludeTypicalProjects?: boolean;
  readonly withProjectsBase?: string[];
  readonly scenarioInflation?: {
    readonly applied: boolean;
    readonly annualRate: { readonly n: string; readonly d: string } | null;
    readonly target: "variable_expense_only";
    readonly fixedFlowsIndexed: false;
    readonly monthlyDeltasMinor: string[];
  };
}

interface TransactionOption {
  readonly id: string;
  readonly scopeId: string;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly status: "posted" | "voided";
  readonly postingKind?: "ordinary" | "balance_adjustment";
}

export interface ScheduledFlowItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly accountId: string | null;
  readonly accountName: string | null;
  readonly label: string;
  readonly kind: ScheduledFlowKind;
  readonly amountMinor: string;
  readonly currency: string;
  readonly cadence: ScheduledFlowCadence;
  readonly anchorDay: number | null;
  readonly startOn: string;
  readonly endOn: string | null;
  readonly status: ScheduledFlowStatus;
  readonly notes: string | null;
  readonly revision: string;
}

interface AccountOption {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly visibility: Visibility;
  readonly archivedAt: string | null;
}

interface ScenarioPayloadItem {
  readonly label?: string;
  readonly month: number;
  readonly minor: string;
  readonly recurring: boolean;
}

export interface ForecastProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly subscriptionsCardsEnabled: boolean;
  readonly projectsEnabled?: boolean;
  readonly personalInflationEnabled?: boolean;
  readonly initialInflationRate?: { readonly n: string; readonly d: string } | null;
  readonly onOpenSetup: () => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(signal?: AbortSignal): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error("CSRF_FETCH_FAILED");
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF_MISSING");
  return data.csrfToken;
}

function parseOptionalSignedMinor(
  raw: string,
  currency: string,
): bigint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return minor(trimmed, currency);
}

function parsePercentStringToRatio(
  raw: string,
): { readonly n: string; readonly d: string } | null {
  const trimmed = raw.trim().replace(",", ".");
  if (!trimmed) return null;
  const match = /^([+-])?(\d+)(?:\.(\d{1,4}))?$/.exec(trimmed);
  if (!match) {
    throw new ValidationError("Invalid percent value", {
      code: "INVALID_INFLATION_RATE",
    });
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";
  const scale = 10n ** BigInt(fracPart.length);
  const pctAtoms = BigInt(`${intPart}${fracPart}`) * sign;
  const reduced = reduceSignedRatio(pctAtoms, 100n * scale);
  if (reduced.n <= -reduced.d || reduced.n > reduced.d * 10n) {
    throw new ValidationError("Inflation rate out of bounds", {
      code: "INVALID_INFLATION_RATE",
    });
  }
  return { n: reduced.n.toString(10), d: reduced.d.toString(10) };
}

function ForecastTrajectoryChart({
  data,
  hasWhatIf,
  fmtLocale,
}: {
  readonly data: ForecastPayload;
  readonly hasWhatIf: boolean;
  readonly fmtLocale: string;
}): React.JSX.Element {
  const { t } = useTranslation();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const chartRef = React.useRef<ECharts | null>(null);
  const [themeRevision, setThemeRevision] = React.useState(0);

  React.useEffect(() => {
    if (typeof document === "undefined") return;
    const observer = new MutationObserver(() => {
      setThemeRevision((v) => v + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-color-mode"],
    });
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const instance = init(el, undefined, { renderer: "canvas" });
    chartRef.current = instance;
    const resizeObserver = new ResizeObserver(() => {
      instance.resize();
    });
    resizeObserver.observe(el);
    return () => {
      resizeObserver.disconnect();
      instance.dispose();
      chartRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    const instance = chartRef.current;
    if (!instance) return;
    const colors = readChartThemeColors();

    const opening = BigInt(data.openingBalanceMinor);
    const xLabels = [
      data.valuationDate,
      ...data.points.map((p) => p.label),
    ];
    const baseBigInts = [opening, ...data.base.map((v) => BigInt(v))];
    const whatIfBigInts = [opening, ...data.whatIf.map((v) => BigInt(v))];

    let minVal = opening;
    let maxVal = opening;
    for (const v of [...baseBigInts, ...(hasWhatIf ? whatIfBigInts : [])]) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    const span = maxVal - minVal;
    const toPlot = (v: bigint): number => {
      if (span === 0n) return 5000;
      return Number(((v - minVal) * 10_000n) / span);
    };

    const baseLabel = t("forecast.chart.baseSeries");
    const whatIfLabel = t("forecast.chart.whatIfSeries");
    const deltaFinal = BigInt(data.deltaFinalMinor);
    const whatIfColor =
      deltaFinal < 0n
        ? colors.danger
        : deltaFinal > 0n
          ? colors.success
          : colors.warn;

    const series: LineSeriesOption[] = [
      {
        name: baseLabel,
        type: "line",
        smooth: 0.25,
        symbol: "circle",
        symbolSize: 7,
        lineStyle: { color: colors.accent, width: 2.5 },
        itemStyle: { color: colors.accent },
        areaStyle: { color: colors.accent, opacity: 0.08 },
        data: baseBigInts.map(toPlot),
      },
    ];

    if (hasWhatIf) {
      series.push({
        name: whatIfLabel,
        type: "line",
        smooth: 0.25,
        symbol: "diamond",
        symbolSize: 8,
        lineStyle: { color: whatIfColor, width: 2.5, type: "dashed" },
        itemStyle: { color: whatIfColor },
        data: whatIfBigInts.map(toPlot),
      });
    }

    const option: ForecastLineOption = {
      animationDuration: 260,
      grid: { top: 42, right: 20, bottom: 28, left: 16, containLabel: true },
      legend: {
        top: 4,
        left: 0,
        textStyle: {
          color: colors.fgMuted,
          fontFamily: colors.fontSans,
          fontSize: 12,
        },
        data: hasWhatIf ? [baseLabel, whatIfLabel] : [baseLabel],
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
        formatter: (rawParams: unknown) => {
          const list = Array.isArray(rawParams) ? rawParams : [rawParams];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = typeof first?.dataIndex === "number" ? first.dataIndex : -1;
          if (idx < 0 || idx >= xLabels.length) return "";
          const baseText = formatMoney(
            { minor: baseBigInts[idx]!, currency: data.baseCurrency },
            fmtLocale,
          );
          const lines = [xLabels[idx]!, `${baseLabel}: ${baseText}`];
          if (hasWhatIf) {
            const wiText = formatMoney(
              { minor: whatIfBigInts[idx]!, currency: data.baseCurrency },
              fmtLocale,
            );
            const diff = whatIfBigInts[idx]! - baseBigInts[idx]!;
            const diffText = formatMinorString(
              diff.toString(10),
              data.baseCurrency,
              fmtLocale,
              { signed: true },
            );
            lines.push(`${whatIfLabel}: ${wiText} (${diffText})`);
          }
          return lines.join("\n");
        },
      },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLine: { lineStyle: { color: colors.border } },
        axisLabel: {
          color: colors.fgMuted,
          fontFamily: colors.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: 10000,
        splitNumber: 4,
        splitLine: { lineStyle: { color: colors.border, opacity: 0.45 } },
        axisLabel: {
          color: colors.fgMuted,
          fontFamily: colors.fontMono,
          fontSize: 11,
          formatter: (val: number) => {
            const approxMinor =
              span === 0n
                ? minVal
                : minVal + (span * BigInt(Math.round(val))) / 10_000n;
            return formatMoney(
              { minor: approxMinor, currency: data.baseCurrency },
              fmtLocale,
            );
          },
        },
      },
      series,
    };

    instance.setOption(option, true);
  }, [data, hasWhatIf, fmtLocale, t, themeRevision]);

  const opening = BigInt(data.openingBalanceMinor);
  const finalBase = BigInt(data.base[data.base.length - 1] ?? data.openingBalanceMinor);
  let minBase = opening;
  let minLabel = data.valuationDate;
  data.points.forEach((pt, idx) => {
    const val = BigInt(data.base[idx] ?? pt.baseBalanceMinor);
    if (val < minBase) {
      minBase = val;
      minLabel = pt.label;
    }
  });
  const openingText = formatMoney(
    { minor: opening, currency: data.baseCurrency },
    fmtLocale,
  );
  const endText = formatMoney(
    { minor: finalBase, currency: data.baseCurrency },
    fmtLocale,
  );
  const minText = formatMoney(
    { minor: minBase, currency: data.baseCurrency },
    fmtLocale,
  );

  return (
    <div className="space-y-2">
      <div
        ref={containerRef}
        role="img"
        aria-label={t("forecast.chart.ariaLabel", { months: data.months })}
        data-testid="forecast-balance-chart"
        className="h-72 w-full sm:h-80"
      />
      <p
        data-testid="forecast-chart-summary"
        className="tr-muted tr-tabular text-xs"
      >
        {t("forecast.chart.verbalSummaryPrefix")}{" "}
        <MoneyAmount>{openingText}</MoneyAmount> →{" "}
        <MoneyAmount>{endText}</MoneyAmount> ·{" "}
        {t("forecast.chart.verbalSummaryLow", { period: minLabel })}{" "}
        <MoneyAmount>{minText}</MoneyAmount>
      </p>
    </div>
  );
}

export function Forecast({
  locale,
  baseCurrency,
  view = "all",
  subscriptionsCardsEnabled,
  projectsEnabled = false,
  personalInflationEnabled = false,
  initialInflationRate = null,
  onOpenSetup,
}: ForecastProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [horizon, setHorizon] = React.useState<ForecastHorizon>(3);
  const [excludeTypicalProjects, setExcludeTypicalProjects] =
    React.useState(true);
  const [status, setStatus] = React.useState<
    "loading" | "ready" | "disabled" | "missing_fx" | "error"
  >("loading");
  const [forecastData, setForecastData] = React.useState<ForecastPayload | null>(
    null,
  );
  const [flows, setFlows] = React.useState<ScheduledFlowItemDto[]>([]);
  const [accounts, setAccounts] = React.useState<AccountOption[]>([]);
  const [serverModuleEnabled, setServerModuleEnabled] = React.useState(
    subscriptionsCardsEnabled,
  );
  const [todayDay, setTodayDay] = React.useState("");

  const forecastSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (
      !subscriptionsCardsEnabled ||
      !serverModuleEnabled ||
      status !== "ready" ||
      !forecastData
    ) {
      return [];
    }
    const out: TresoSignalId[] = [];
    if (forecastData.historyBasis.kind === "insufficient") {
      out.push("forecast_insufficient_history");
    }
    if (
      forecastData.base.some((bal) => {
        try {
          return BigInt(bal) < 0n;
        } catch {
          return false;
        }
      })
    ) {
      out.push("forecast_negative_closing");
    }
    return out;
  }, [subscriptionsCardsEnabled, serverModuleEnabled, status, forecastData]);

  useTresoScreen({
    screenId: "forecast",
    subTab: String(horizon),
    realSignals: forecastSignals,
    dataState:
      !subscriptionsCardsEnabled ||
      !serverModuleEnabled ||
      status === "disabled"
        ? "disabled"
        : status === "missing_fx"
          ? "error"
          : status,
  });

  // Isolated what-if scenario inputs (strictly ephemeral, never persisted)
  const [salaryDeltaInput, setSalaryDeltaInput] = React.useState("");
  const [fixedExpenseDeltaInput, setFixedExpenseDeltaInput] = React.useState("");
  const [oneTimeDeltaInput, setOneTimeDeltaInput] = React.useState("");
  const [oneTimeMonth, setOneTimeMonth] = React.useState<number>(2);
  const [activeScenario, setActiveScenario] = React.useState<
    ScenarioPayloadItem[]
  >([]);
  const [useScenarioInflation, setUseScenarioInflation] = React.useState(
    Boolean(personalInflationEnabled && initialInflationRate),
  );
  const [inflationPercentInput, setInflationPercentInput] = React.useState(
    () =>
      initialInflationRate
        ? formatRatioPercentExact(
            {
              n: BigInt(initialInflationRate.n),
              d: BigInt(initialInflationRate.d),
            },
            2,
          ).replace(/%$/, "")
        : "",
  );
  const [activeInflationRate, setActiveInflationRate] = React.useState<{
    readonly n: string;
    readonly d: string;
  } | null>(() => (personalInflationEnabled ? initialInflationRate : null));
  const [loadingInflationL1, setLoadingInflationL1] = React.useState(false);
  const [scenarioError, setScenarioError] = React.useState<string | null>(null);
  const [simulating, setSimulating] = React.useState(false);

  // Scheduled-flow CRUD modal state
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingFlow, setEditingFlow] =
    React.useState<ScheduledFlowItemDto | null>(null);
  const [flowLabel, setFlowLabel] = React.useState("");
  const [flowKind, setFlowKind] = React.useState<ScheduledFlowKind>("income");
  const [flowAmount, setFlowAmount] = React.useState("");
  const [flowCurrency, setFlowCurrency] = React.useState(baseCurrency);
  const [flowCadence, setFlowCadence] =
    React.useState<ScheduledFlowCadence>("monthly");
  const [flowStartOn, setFlowStartOn] = React.useState("");
  const [flowEndOn, setFlowEndOn] = React.useState("");
  const [flowVisibility, setFlowVisibility] =
    React.useState<Visibility>("shared");
  const [flowAccountId, setFlowAccountId] = React.useState<string>("__none__");
  const [flowNotes, setFlowNotes] = React.useState("");
  const [savingFlow, setSavingFlow] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);

  // Occurrence payment-matching dialog state + monotonic generation & mount guards
  const mountedRef = React.useRef(true);
  const matchDialogGuardRef = React.useRef<MatchDialogSessionGuard | null>(
    null,
  );
  if (matchDialogGuardRef.current === null) {
    matchDialogGuardRef.current = new MatchDialogSessionGuard();
  }
  const [matchingOccurrence, setMatchingOccurrence] =
    React.useState<ForecastOccurrencePayload | null>(null);
  const [matchTxOptions, setMatchTxOptions] = React.useState<
    TransactionOption[]
  >([]);
  const [matchLoadingTxs, setMatchLoadingTxs] = React.useState(false);
  const [selectedMatchTxId, setSelectedMatchTxId] = React.useState<string>("");
  const [matchingBusy, setMatchingBusy] = React.useState(false);
  const [matchError, setMatchError] = React.useState<string | null>(null);

  React.useEffect(() => {
    mountedRef.current = true;
    const guard = matchDialogGuardRef.current;
    return () => {
      mountedRef.current = false;
      guard?.invalidate();
    };
  }, []);

  const effectiveModuleEnabled =
    subscriptionsCardsEnabled && serverModuleEnabled;

  React.useEffect(() => {
    setOneTimeMonth((prev) => Math.min(prev, horizon));
  }, [horizon]);

  const loadForecast = React.useCallback(
    async (
      targetMonths: ForecastHorizon,
      scenario: readonly ScenarioPayloadItem[],
      inflationRate: { readonly n: string; readonly d: string } | null = activeInflationRate,
      signal?: AbortSignal,
    ) => {
      setSimulating(true);
      try {
        let res: Response;
        const inHorizonScenario = filterScenarioForHorizon(
          scenario,
          targetMonths,
        );
        if (inHorizonScenario.length > 0 || inflationRate !== null) {
          const csrfToken = await fetchCsrfToken(signal);
          res = await fetch("/api/v1/forecast/simulate", {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
            },
            body: JSON.stringify({
              months: targetMonths,
              view,
              scenario: inHorizonScenario,
              excludeTypicalProjects,
              ...(inflationRate !== null
                ? { variableExpenseInflationRate: inflationRate }
                : {}),
            }),
            ...(signal ? { signal } : {}),
          });
        } else {
          const qs = new URLSearchParams({
            months: String(targetMonths),
            view,
            excludeTypicalProjects: excludeTypicalProjects ? "true" : "false",
          });
          res = await fetch(`/api/v1/forecast?${qs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          });
        }
        if (signal?.aborted) return;
        if (res.status === 403) {
          const errJson = (await res.json().catch(() => null)) as {
            code?: string;
          } | null;
          if (errJson?.code === "MODULE_DISABLED") {
            setServerModuleEnabled(false);
            setForecastData(null);
            setStatus("disabled");
            return;
          }
        }
        if (res.status === 422) {
          const errJson = (await res.json().catch(() => null)) as {
            code?: string;
          } | null;
          if (errJson?.code === "MISSING_FIX" || errJson?.code === "MISSING_BASE_FX") {
            setStatus("missing_fx");
            return;
          }
        }
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const data = (await res.json()) as ForecastPayload;
        if (signal?.aborted) return;
        setForecastData(data);
        setServerModuleEnabled(data.moduleEnabled);
        setTodayDay((prev) => prev || data.valuationDate);
        setStatus("ready");
      } catch {
        if (signal?.aborted) return;
        setStatus("error");
      } finally {
        if (!signal?.aborted) setSimulating(false);
      }
    },
    [view, excludeTypicalProjects, activeInflationRate],
  );

  const loadScheduledFlowsAndAccounts = React.useCallback(
    async (signal?: AbortSignal) => {
      try {
        const qs = new URLSearchParams({ view });
        const [flowsRes, accRes] = await Promise.all([
          fetch(`/api/v1/scheduled-flows?${qs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch(`/api/v1/accounts?${qs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
        ]);
        if (signal?.aborted) return;
        if (flowsRes.ok) {
          const json = (await flowsRes.json()) as {
            day?: string;
            moduleEnabled?: boolean;
            scheduledFlows?: ScheduledFlowItemDto[];
          };
          setFlows(json.scheduledFlows ?? []);
          if (typeof json.moduleEnabled === "boolean") {
            setServerModuleEnabled(json.moduleEnabled);
          }
          if (json.day) setTodayDay(json.day);
        }
        if (accRes.ok) {
          const json = (await accRes.json()) as {
            accounts?: AccountOption[];
          };
          setAccounts((json.accounts ?? []).filter((a) => a.archivedAt === null));
        }
      } catch {
        // Non-fatal; forecast panel handles primary error state
      }
    },
    [view],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    setServerModuleEnabled(subscriptionsCardsEnabled);
    if (!subscriptionsCardsEnabled) {
      setForecastData(null);
      setStatus("disabled");
      void loadScheduledFlowsAndAccounts(controller.signal);
      return () => controller.abort();
    }
    setStatus("loading");
    void Promise.all([
      loadForecast(horizon, activeScenario, activeInflationRate, controller.signal),
      loadScheduledFlowsAndAccounts(controller.signal),
    ]);
    return () => controller.abort();
  }, [
    horizon,
    activeScenario,
    activeInflationRate,
    subscriptionsCardsEnabled,
    loadForecast,
    loadScheduledFlowsAndAccounts,
  ]);

  const handleApplyScenario = (e: React.FormEvent) => {
    e.preventDefault();
    setScenarioError(null);
    const currency = forecastData?.baseCurrency ?? baseCurrency;
    const next: ScenarioPayloadItem[] = [];

    try {
      const salaryDelta = parseOptionalSignedMinor(salaryDeltaInput, currency);
      if (salaryDelta !== null && salaryDelta !== 0n) {
        next.push({
          label: "Salary change",
          month: 1,
          minor: salaryDelta.toString(10),
          recurring: true,
        });
      }
      const fixedExp = parseOptionalSignedMinor(
        fixedExpenseDeltaInput,
        currency,
      );
      if (fixedExp !== null && fixedExp !== 0n) {
        const signed = fixedExp > 0n ? -fixedExp : fixedExp;
        next.push({
          label: "Fixed expense",
          month: 1,
          minor: signed.toString(10),
          recurring: true,
        });
      }
      const oneOff = parseOptionalSignedMinor(oneTimeDeltaInput, currency);
      if (oneOff !== null && oneOff !== 0n) {
        const signed = oneOff > 0n ? -oneOff : oneOff;
        next.push({
          label: "One-off event",
          month: Math.max(1, Math.min(oneTimeMonth, horizon)),
          minor: signed.toString(10),
          recurring: false,
        });
      }
      let nextInflationRate: { readonly n: string; readonly d: string } | null =
        null;
      if (personalInflationEnabled && useScenarioInflation) {
        nextInflationRate = parsePercentStringToRatio(inflationPercentInput);
      }
      setActiveInflationRate(nextInflationRate);
    } catch {
      setScenarioError(t("forecast.errors.invalidAmount"));
      return;
    }

    setActiveScenario(next);
  };

  const inflationLoadAbortRef = React.useRef<AbortController | null>(null);
  const inflationLoadSeqRef = React.useRef(0);

  const cancelInflationLoad = React.useCallback(() => {
    inflationLoadAbortRef.current?.abort();
    inflationLoadAbortRef.current = null;
    inflationLoadSeqRef.current += 1;
    setLoadingInflationL1(false);
  }, []);

  React.useEffect(() => {
    cancelInflationLoad();
    return () => {
      inflationLoadAbortRef.current?.abort();
      inflationLoadAbortRef.current = null;
    };
  }, [view, cancelInflationLoad]);

  const handleLoadLevel1Inflation = async () => {
    inflationLoadAbortRef.current?.abort();
    const controller = new AbortController();
    inflationLoadAbortRef.current = controller;
    const seq = ++inflationLoadSeqRef.current;

    setLoadingInflationL1(true);
    setScenarioError(null);
    try {
      const qs = new URLSearchParams({ view, level: "1" });
      const res = await fetch(`/api/v1/personal-inflation?${qs.toString()}`, {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted || seq !== inflationLoadSeqRef.current) {
        return;
      }
      if (!res.ok) {
        setScenarioError(t("forecast.whatIf.inflationUnavailable"));
        return;
      }
      const json = (await res.json()) as {
        report?: {
          value?: { rate?: { n: string; d: string } | null } | null;
        };
      };
      if (controller.signal.aborted || seq !== inflationLoadSeqRef.current) {
        return;
      }
      const rate = json.report?.value?.rate;
      if (!rate) {
        setScenarioError(t("forecast.whatIf.inflationUnavailable"));
        return;
      }
      setUseScenarioInflation(true);
      setInflationPercentInput(
        formatRatioPercentExact(
          { n: BigInt(rate.n), d: BigInt(rate.d) },
          2,
        ).replace(/%$/, ""),
      );
      setActiveInflationRate(rate);
    } catch {
      if (controller.signal.aborted || seq !== inflationLoadSeqRef.current) {
        return;
      }
      setScenarioError(t("forecast.whatIf.inflationUnavailable"));
    } finally {
      if (seq === inflationLoadSeqRef.current) {
        setLoadingInflationL1(false);
      }
    }
  };

  const handleResetScenario = () => {
    cancelInflationLoad();
    setSalaryDeltaInput("");
    setFixedExpenseDeltaInput("");
    setOneTimeDeltaInput("");
    setUseScenarioInflation(false);
    setInflationPercentInput("");
    setActiveInflationRate(null);
    setScenarioError(null);
    setActiveScenario([]);
  };

  const openCreateFlowDialog = () => {
    setEditingFlow(null);
    setFlowLabel("");
    setFlowKind("income");
    setFlowAmount("");
    setFlowCurrency(forecastData?.baseCurrency ?? baseCurrency);
    setFlowCadence("monthly");
    setFlowStartOn(todayDay || new Date().toISOString().slice(0, 10));
    setFlowEndOn("");
    setFlowVisibility(view === "mine" ? "private" : "shared");
    setFlowAccountId("__none__");
    setFlowNotes("");
    setFormError(null);
    setDialogOpen(true);
  };

  const openEditFlowDialog = (item: ScheduledFlowItemDto) => {
    setEditingFlow(item);
    setFlowLabel(item.label);
    setFlowKind(item.kind);
    setFlowAmount(formatMinorDecimal(BigInt(item.amountMinor), item.currency));
    setFlowCurrency(item.currency);
    setFlowCadence(item.cadence);
    setFlowStartOn(item.startOn);
    setFlowEndOn(item.endOn ?? "");
    setFlowVisibility(item.visibility);
    setFlowAccountId(item.accountId ?? "__none__");
    setFlowNotes(item.notes ?? "");
    setFormError(null);
    setDialogOpen(true);
  };

  const handleSaveFlow = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedLabel = flowLabel.trim();
    if (!trimmedLabel || !flowStartOn) {
      setFormError(t("forecast.errors.required"));
      return;
    }
    try {
      assertNoCardSecretsInText(trimmedLabel, "label");
      if (flowNotes.trim()) assertNoCardSecretsInText(flowNotes.trim(), "notes");
    } catch (err) {
      if (err instanceof ValidationError) {
        setFormError(t("forecast.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    let parsedMinor: bigint;
    try {
      parsedMinor = minor(flowAmount.trim(), flowCurrency);
      if (parsedMinor <= 0n) throw new Error("NON_POSITIVE");
    } catch {
      setFormError(t("forecast.errors.invalidAmount"));
      return;
    }

    if (flowEndOn.trim() && flowEndOn.trim() < flowStartOn) {
      setFormError(t("forecast.errors.invalidDates"));
      return;
    }

    setSavingFlow(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const linkedAccount =
        flowAccountId !== "__none__" ? flowAccountId : null;
      const url = editingFlow
        ? `/api/v1/scheduled-flows/${editingFlow.id}`
        : "/api/v1/scheduled-flows";
      const method = editingFlow ? "PATCH" : "POST";
      const payload = editingFlow
        ? {
            revision: editingFlow.revision,
            accountId: linkedAccount,
            label: trimmedLabel,
            kind: flowKind,
            amountMinor: parsedMinor.toString(10),
            currency: flowCurrency,
            cadence: flowCadence,
            startOn: flowStartOn,
            endOn: flowEndOn.trim() || null,
            notes: flowNotes.trim() || null,
          }
        : {
            ...(linkedAccount ? { accountId: linkedAccount } : { visibility: flowVisibility }),
            label: trimmedLabel,
            kind: flowKind,
            amountMinor: parsedMinor.toString(10),
            currency: flowCurrency,
            cadence: flowCadence,
            startOn: flowStartOn,
            ...(flowEndOn.trim() ? { endOn: flowEndOn.trim() } : {}),
            ...(flowNotes.trim() ? { notes: flowNotes.trim() } : {}),
          };

      const res = await fetch(url, {
        method,
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("sf-save"),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (err?.code === "CARD_SECRET_FORBIDDEN") {
          setFormError(t("forecast.errors.cardSecretForbidden"));
        } else if (err?.code === "MODULE_DISABLED") {
          setFormError(t("forecast.errors.moduleDisabled"));
        } else if (res.status === 403) {
          setFormError(t("forecast.errors.forbidden"));
        } else if (err?.code === "REVISION_CONFLICT") {
          setFormError(t("forecast.errors.revisionConflict"));
        } else {
          setFormError(t("forecast.errors.generic"));
        }
        return;
      }

      setDialogOpen(false);
      setToastMessage(t("forecast.savedToast"));
      await Promise.all([
        loadScheduledFlowsAndAccounts(),
        loadForecast(horizon, activeScenario),
      ]);
    } catch {
      setFormError(t("forecast.errors.generic"));
    } finally {
      setSavingFlow(false);
    }
  };

  const handleToggleFlowStatus = async (item: ScheduledFlowItemDto) => {
    setActionBusyId(item.id);
    try {
      const csrfToken = await fetchCsrfToken();
      const nextStatus: ScheduledFlowStatus =
        item.status === "active" ? "paused" : "active";
      const res = await fetch(`/api/v1/scheduled-flows/${item.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("sf-toggle"),
        },
        body: JSON.stringify({
          revision: item.revision,
          status: nextStatus,
        }),
      });
      if (res.ok) {
        await Promise.all([
          loadScheduledFlowsAndAccounts(),
          loadForecast(horizon, activeScenario),
        ]);
      }
    } finally {
      setActionBusyId(null);
    }
  };

  const [pendingDeleteFlow, setPendingDeleteFlow] =
    React.useState<ScheduledFlowItemDto | null>(null);
  const [deleteFlowError, setDeleteFlowError] = React.useState<string | null>(
    null,
  );
  const { masked: forecastPrivacyMasked } = useUiPrivacyMask();

  const handleDeleteFlow = async (item: ScheduledFlowItemDto) => {
    setActionBusyId(item.id);
    setDeleteFlowError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/scheduled-flows/${item.id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("sf-del"),
        },
      });
      if (res.status === 204) {
        setPendingDeleteFlow(null);
        setToastMessage(t("forecast.deletedToast"));
        await Promise.all([
          loadScheduledFlowsAndAccounts(),
          loadForecast(horizon, activeScenario),
        ]);
      } else {
        const errBody = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (res.status === 409 || errBody?.code === "FLOW_HAS_PAID_OCCURRENCES") {
          setDeleteFlowError(t("forecast.errors.deleteHasPaidOccurrences"));
        } else if (res.status === 403) {
          setDeleteFlowError(t("forecast.errors.forbidden"));
        } else {
          setDeleteFlowError(t("forecast.errors.generic"));
        }
      }
    } catch {
      setDeleteFlowError(t("forecast.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const closeMatchDialog = () => {
    matchDialogGuardRef.current!.invalidate();
    setMatchingOccurrence(null);
    setMatchTxOptions([]);
    setMatchLoadingTxs(false);
    setSelectedMatchTxId("");
    setMatchingBusy(false);
    setMatchError(null);
  };

  const openMatchDialog = async (occ: ForecastOccurrencePayload) => {
    await openMatchDialogLifecycle({
      guard: matchDialogGuardRef.current!,
      occurrence: occ,
      view,
      setOccurrence: setMatchingOccurrence,
      setCandidates: setMatchTxOptions,
      setSelectedTxId: setSelectedMatchTxId,
      setError: setMatchError,
      setSubmitting: setMatchingBusy,
      setLoadingCandidates: setMatchLoadingTxs,
    });
  };

  const handleConfirmMatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matchingOccurrence) return;
    setMatchError(null);
    const txId = selectedMatchTxId.trim();
    if (!txId) {
      setMatchError(t("forecast.occurrences.errors.txRequired"));
      return;
    }

    await submitMatchDialogLifecycle({
      guard: matchDialogGuardRef.current!,
      occurrence: matchingOccurrence,
      transactionId: txId,
      view,
      fetchCsrfToken,
      createIdempotencyKey,
      resolveErrorMessage: (result) => {
        if (result.errorCode === "SCOPE_MISMATCH") {
          return t("forecast.occurrences.errors.scopeMismatch");
        }
        if (result.errorCode === "TRANSACTION_NOT_POSTED") {
          return t("forecast.occurrences.errors.txNotPosted");
        }
        if (result.errorCode === "BALANCE_ADJUSTMENT_FORBIDDEN") {
          return t("forecast.occurrences.errors.balanceAdjustment");
        }
        if (result.errorCode === "SIGN_MISMATCH") {
          return t("forecast.occurrences.errors.signMismatch");
        }
        if (result.errorCode === "OCCURRENCE_ALREADY_PAID") {
          return t("forecast.occurrences.errors.alreadyPaid");
        }
        if (result.errorCode === "OCCURRENCE_CANCELLED") {
          return t("forecast.occurrences.errors.cancelled");
        }
        if (result.errorCode === "REVISION_CONFLICT") {
          return t("forecast.errors.revisionConflict");
        }
        if (result.errorCode === "MODULE_DISABLED") {
          return t("forecast.occurrences.errors.moduleDisabled");
        }
        if (result.status === 403) {
          return t("forecast.occurrences.errors.forbidden");
        }
        return t("forecast.occurrences.errors.generic");
      },
      genericErrorMessage: t("forecast.occurrences.errors.generic"),
      setSubmitting: setMatchingBusy,
      setError: setMatchError,
      onListOccurrencePersisted: (targetSnapshot, persisted) => {
        setForecastData((prev) =>
          prev
            ? {
                ...prev,
                occurrences: applyPersistedOccurrenceToList(
                  prev.occurrences,
                  targetSnapshot,
                  persisted,
                ),
              }
            : prev,
        );
      },
      onDialogOccurrencePersisted: (targetSnapshot, persisted) => {
        setMatchingOccurrence((prev) =>
          applyPersistedOccurrenceToSelection(prev, targetSnapshot, persisted),
        );
      },
      closeDialog: closeMatchDialog,
      onSuccessToast: () =>
        setToastMessage(t("forecast.occurrences.matchedToast")),
      refreshForecast: () => loadForecast(horizon, activeScenario),
      isMounted: () => mountedRef.current,
    });
  };

  const resolveSourceLabel = (source: string): string => {
    const known = [
      "scheduled_flow",
      "subscription",
      "loan",
      "flow_occurrence",
      "contract",
      "oki",
    ];
    return known.includes(source)
      ? t(`forecast.sources.${source}`)
      : t("forecast.sources.other");
  };

  const inHorizonScenarioCount = filterScenarioForHorizon(
    activeScenario,
    horizon,
  ).length;
  const outOfHorizonScenarioCount =
    activeScenario.length - inHorizonScenarioCount;
  const hasWhatIf = inHorizonScenarioCount > 0 || activeInflationRate !== null;
  const hasVariableHistory =
    forecastData !== null &&
    forecastData.historyBasis.monthlyVariableExpenseMinor !== null;
  const activeCurrency = forecastData?.baseCurrency ?? baseCurrency;
  const finalBase = forecastData?.base[forecastData.base.length - 1] ?? "0";
  const finalWhatIf =
    forecastData?.whatIf[forecastData.whatIf.length - 1] ?? "0";
  const baseChangeMinor = forecastData
    ? (BigInt(finalBase) - BigInt(forecastData.openingBalanceMinor)).toString(10)
    : "0";

  return (
    <div className="space-y-6" data-testid="forecast-page">
      {/* Header & Horizon Selector */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <TrendingUp
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="text-2xl font-bold tracking-tight">
              {t("forecast.title")}
            </h1>
            {forecastData ? (
              <Badge variant="default">
                {forecastData.valuationDate} · {activeCurrency}
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted mt-1 text-sm">{t("forecast.description")}</p>
        </div>

        <div
          role="group"
          aria-label={t("forecast.horizonLabel")}
          className="inline-flex flex-wrap gap-1.5"
        >
          {FORECAST_HORIZONS.map((m) => (
            <Button
              key={m}
              type="button"
              size="sm"
              variant={horizon === m ? "primary" : "secondary"}
              aria-pressed={horizon === m}
              data-testid={`forecast-horizon-${m}`}
              onClick={() => setHorizon(m)}
            >
              {t("forecast.horizonOption", { months: m })}
            </Button>
          ))}
        </div>
      </div>

      {!effectiveModuleEnabled ? (
        <StatePanel
          state="empty"
          testId="forecast-module-disabled"
          title={t("forecast.disabledTitle")}
          description={t("forecast.disabledDescription")}
          action={
            <Button variant="primary" size="sm" onClick={onOpenSetup}>
              {t("forecast.enableModuleAction")}
            </Button>
          }
        />
      ) : null}

      {toastMessage ? (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-2.5 text-sm text-[var(--tr-success-fg)]"
        >
          {toastMessage}
        </div>
      ) : null}

      {status === "disabled" || !effectiveModuleEnabled ? null : status === "loading" && !forecastData ? (
        <StatePanel
          state="loading"
          testId="forecast-loading"
          title={t("forecast.loadingTitle")}
          description={t("forecast.loadingDescription")}
        />
      ) : status === "missing_fx" ? (
        <StatePanel
          state="error"
          testId="forecast-missing-fx"
          title={t("forecast.missingFxTitle")}
          description={t("forecast.missingFxDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadForecast(horizon, activeScenario)}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : status === "error" || !forecastData ? (
        <StatePanel
          state="error"
          testId="forecast-error"
          title={t("forecast.errorTitle")}
          description={t("forecast.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadForecast(horizon, activeScenario)}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : (
        <>
          {/* History-basis status banner */}
          <div
            data-testid="forecast-history-basis"
            className={
              forecastData.historyBasis.kind === "full_3_months"
                ? "flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-3 text-sm"
                : "flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-3 text-sm text-[var(--tr-warn-fg)]"
            }
          >
            <div className="flex items-center gap-2">
              <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {forecastData.historyBasis.kind === "full_3_months"
                  ? t("forecast.basisFull", {
                      from: forecastData.historyBasis.from,
                      to: forecastData.historyBasis.to,
                    })
                  : forecastData.historyBasis.kind === "partial"
                    ? t("forecast.basisPartial", {
                        count: forecastData.historyBasis.fullMonthsCount,
                        from: forecastData.historyBasis.from,
                        to: forecastData.historyBasis.to,
                      })
                    : t("forecast.basisInsufficient")}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {projectsEnabled ? (
                <Button
                  type="button"
                  size="sm"
                  variant={excludeTypicalProjects ? "secondary" : "ghost"}
                  aria-pressed={excludeTypicalProjects}
                  data-testid="forecast-exclude-projects-toggle"
                  onClick={() => setExcludeTypicalProjects((prev) => !prev)}
                >
                  {excludeTypicalProjects
                    ? t("forecast.projectsExcludeOn")
                    : t("forecast.projectsExcludeOff")}
                </Button>
              ) : null}
              {projectsEnabled &&
              excludeTypicalProjects &&
              forecastData.withProjectsBase &&
              forecastData.withProjectsBase.length > 0 &&
              forecastData.withProjectsBase[
                forecastData.withProjectsBase.length - 1
              ] !== finalBase ? (
                <Badge
                  variant="outline"
                  data-testid="forecast-projects-comparison-badge"
                >
                  {t("forecast.projectsComparisonBadge", {
                    withProjects: formatMinorString(
                      forecastData.withProjectsBase[
                        forecastData.withProjectsBase.length - 1
                      ]!,
                      activeCurrency,
                      fmtLocale,
                    ),
                  })}
                </Badge>
              ) : null}
              <Badge
                variant={
                  forecastData.historyBasis.kind === "full_3_months"
                    ? "accent"
                    : "warn"
                }
              >
                {forecastData.historyBasis.monthlyVariableExpenseMinor !== null
                  ? t("forecast.variableAvgBadge", {
                      amount: formatMinorString(
                        forecastData.historyBasis.monthlyVariableExpenseMinor,
                        activeCurrency,
                        fmtLocale,
                      ),
                    })
                  : t("forecast.noBasisBadge")}
              </Badge>
            </div>
          </div>

          {/* KPI Summary Row */}
          <div
            className={
              hasWhatIf
                ? "grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
                : "grid gap-4 sm:grid-cols-3"
            }
            data-testid="forecast-kpi-grid"
          >
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>{t("forecast.kpiOpening")}</CardDescription>
                <p className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl">
                  <MoneyAmount>
                    {formatMinorString(
                      forecastData.openingBalanceMinor,
                      activeCurrency,
                      fmtLocale,
                    )}
                  </MoneyAmount>
                </p>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <CardDescription>
                    {t("forecast.kpiBaseEnd", { months: forecastData.months })}
                  </CardDescription>
                  {!hasVariableHistory ? (
                    <Badge variant="warn" data-testid="forecast-partial-badge">
                      {t("forecast.partialForecastBadge")}
                    </Badge>
                  ) : null}
                </div>
                <p className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl">
                  <MoneyAmount>
                    {formatMinorString(finalBase, activeCurrency, fmtLocale)}
                  </MoneyAmount>
                </p>
                {!hasVariableHistory ? (
                  <p className="tr-muted mt-1 text-xs">
                    {t("forecast.partialForecastHint")}
                  </p>
                ) : null}
              </CardHeader>
            </Card>
            {hasWhatIf ? (
              <>
                <Card data-testid="forecast-kpi-whatif-end">
                  <CardHeader className="pb-2">
                    <CardDescription>{t("forecast.kpiWhatIfEnd")}</CardDescription>
                    <p className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl">
                      <MoneyAmount>
                        {formatMinorString(finalWhatIf, activeCurrency, fmtLocale)}
                      </MoneyAmount>
                    </p>
                  </CardHeader>
                </Card>
                <Card data-testid="forecast-kpi-whatif-delta">
                  <CardHeader className="pb-2">
                    <CardDescription>{t("forecast.kpiDelta")}</CardDescription>
                    <p className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl">
                      <MoneyAmount>
                        {formatMinorString(
                          forecastData.deltaFinalMinor,
                          activeCurrency,
                          fmtLocale,
                          { signed: true },
                        )}
                      </MoneyAmount>
                    </p>
                  </CardHeader>
                </Card>
              </>
            ) : (
              <Card data-testid="forecast-kpi-base-change">
                <CardHeader className="pb-2">
                  <CardDescription>{t("forecast.kpiBaseChange")}</CardDescription>
                  <p className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl">
                    <MoneyAmount>
                      {formatMinorString(baseChangeMinor, activeCurrency, fmtLocale, {
                        signed: true,
                      })}
                    </MoneyAmount>
                  </p>
                </CardHeader>
              </Card>
            )}
          </div>

          {/* Balance Trajectory Chart + Isolated What-If Simulator */}
          <div className="grid gap-6 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle>{t("forecast.chart.title")}</CardTitle>
                    <CardDescription>
                      {t("forecast.chart.description", {
                        subs: forecastData.activeSubscriptionCount,
                        flows: forecastData.activeScheduledFlowCount,
                        loans: forecastData.activeLoanCount,
                      })}
                    </CardDescription>
                  </div>
                  {hasWhatIf ? (
                    <Badge variant="warn">{t("forecast.previewOnlyBadge")}</Badge>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent>
                <ForecastTrajectoryChart
                  data={forecastData}
                  hasWhatIf={hasWhatIf}
                  fmtLocale={fmtLocale}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <FlaskConical
                      className="h-4 w-4 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                    <CardTitle>{t("forecast.whatIf.title")}</CardTitle>
                  </div>
                  <Badge variant="default">
                    {t("forecast.previewOnlyBadge")}
                  </Badge>
                </div>
                <CardDescription>
                  {t("forecast.whatIf.description")}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  onSubmit={handleApplyScenario}
                  className="space-y-3"
                  data-testid="forecast-whatif-form"
                >
                  <div>
                    <label
                      htmlFor="wi-salary"
                      className="mb-1 block text-xs font-medium"
                    >
                      {t("forecast.whatIf.salaryLabel", {
                        currency: activeCurrency,
                      })}
                    </label>
                    <input
                      id="wi-salary"
                      type="text"
                      inputMode="decimal"
                      value={salaryDeltaInput}
                      onChange={(e) => setSalaryDeltaInput(e.target.value)}
                      placeholder="+500.00"
                      className={INPUT_CLASS}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="wi-fixed"
                      className="mb-1 block text-xs font-medium"
                    >
                      {t("forecast.whatIf.fixedExpenseLabel", {
                        currency: activeCurrency,
                      })}
                    </label>
                    <input
                      id="wi-fixed"
                      type="text"
                      inputMode="decimal"
                      value={fixedExpenseDeltaInput}
                      onChange={(e) => setFixedExpenseDeltaInput(e.target.value)}
                      placeholder="100.00"
                      className={INPUT_CLASS}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label
                        htmlFor="wi-onetime"
                        className="mb-1 block text-xs font-medium"
                      >
                        {t("forecast.whatIf.oneTimeLabel", {
                          currency: activeCurrency,
                        })}
                      </label>
                      <input
                        id="wi-onetime"
                        type="text"
                        inputMode="decimal"
                        value={oneTimeDeltaInput}
                        onChange={(e) => setOneTimeDeltaInput(e.target.value)}
                        placeholder="200.00"
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="wi-month"
                        className="mb-1 block text-xs font-medium"
                      >
                        {t("forecast.whatIf.monthLabel")}
                      </label>
                      <Select
                        value={String(oneTimeMonth)}
                        onValueChange={(v) => setOneTimeMonth(Number(v))}
                      >
                        <SelectTrigger id="wi-month">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {forecastData.points.map((pt) => (
                              <SelectItem key={pt.month} value={String(pt.month)}>
                                M{pt.month} ({pt.label})
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  {personalInflationEnabled ? (
                    <div
                      className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      data-testid="forecast-whatif-inflation-section"
                    >
                      <label className="inline-flex items-center gap-2 text-xs font-medium">
                        <Switch
                          checked={useScenarioInflation}
                          onCheckedChange={(checked) => {
                            if (!checked) {
                              cancelInflationLoad();
                              setActiveInflationRate(null);
                            }
                            setUseScenarioInflation(checked);
                          }}
                          data-testid="forecast-whatif-inflation-toggle"
                        />
                        <span>{t("forecast.whatIf.inflationToggle")}</span>
                      </label>

                      {useScenarioInflation ? (
                        <div className="space-y-2 pt-1">
                          <div className="flex items-end gap-2">
                            <div className="flex-1">
                              <label
                                htmlFor="wi-inflation"
                                className="mb-1 block text-xs font-medium"
                              >
                                {t("forecast.whatIf.inflationRateLabel")}
                              </label>
                              <input
                                id="wi-inflation"
                                type="text"
                                inputMode="decimal"
                                value={inflationPercentInput}
                                onChange={(e) =>
                                  setInflationPercentInput(e.target.value)
                                }
                                placeholder="7.20"
                                className={INPUT_CLASS}
                                data-testid="forecast-whatif-inflation-input"
                              />
                            </div>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={loadingInflationL1}
                              onClick={() => void handleLoadLevel1Inflation()}
                              data-testid="forecast-whatif-load-l1-btn"
                            >
                              {t("forecast.whatIf.inflationLoadL1")}
                            </Button>
                          </div>
                          <p className="tr-muted text-[11px]">
                            {t("forecast.whatIf.inflationHint")}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {scenarioError ? (
                    <p role="alert" className="text-xs text-[var(--tr-danger)]">
                      {scenarioError}
                    </p>
                  ) : null}

                  {outOfHorizonScenarioCount > 0 ? (
                    <p
                      role="status"
                      data-testid="forecast-out-of-horizon-hint"
                      className="tr-muted text-xs"
                    >
                      {t("forecast.whatIf.outOfHorizonHint", {
                        count: outOfHorizonScenarioCount,
                        months: horizon,
                      })}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={simulating}
                      data-testid="forecast-simulate-btn"
                    >
                      {t("forecast.whatIf.apply")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={
                        activeScenario.length === 0 &&
                        activeInflationRate === null &&
                        !salaryDeltaInput &&
                        !fixedExpenseDeltaInput &&
                        !oneTimeDeltaInput &&
                        !inflationPercentInput
                      }
                      onClick={handleResetScenario}
                      data-testid="forecast-reset-btn"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("forecast.whatIf.reset")}</span>
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          </div>

          {/* Accessible Monthly Breakdown Table & Mobile Cards */}
          <Card>
            <CardHeader>
              <CardTitle>{t("forecast.table.title")}</CardTitle>
            </CardHeader>
            <CardContent>
              {/* Mobile cards (<640px) — zero horizontal scroll */}
              <div
                className="space-y-2.5 sm:hidden"
                data-testid="forecast-breakdown-mobile-cards"
              >
                {forecastData.points.map((pt) => (
                  <div
                    key={pt.month}
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="tr-mono font-semibold text-sm text-[var(--tr-fg)]">
                        M{pt.month} · {pt.label}
                      </span>
                      <span className="tr-mono tr-tabular font-semibold text-sm text-[var(--tr-fg)]">
                        <MoneyAmount>
                          {formatMinorString(
                            pt.baseBalanceMinor,
                            activeCurrency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </span>
                    </div>
                    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 tr-tabular">
                      <div>
                        <dt className="tr-muted">{t("forecast.table.income")}</dt>
                        <dd className="tr-mono">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.scheduledIncomeMinor,
                              activeCurrency,
                              fmtLocale,
                              { signed: true },
                            )}
                          </MoneyAmount>
                        </dd>
                      </div>
                      <div>
                        <dt className="tr-muted">{t("forecast.table.subscriptions")}</dt>
                        <dd className="tr-mono">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.subscriptionsMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </dd>
                      </div>
                      <div>
                        <dt className="tr-muted">{t("forecast.table.loans")}</dt>
                        <dd className="tr-mono">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.loanInstallmentsMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </dd>
                      </div>
                      <div>
                        <dt className="tr-muted">{t("forecast.table.scheduledExpense")}</dt>
                        <dd className="tr-mono">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.scheduledExpenseMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </dd>
                      </div>
                      <div>
                        <dt className="tr-muted">{t("forecast.table.variable")}</dt>
                        <dd className="tr-mono">
                          {hasVariableHistory ? (
                            <MoneyAmount>
                              {formatMinorString(
                                pt.variableExpenseMinor,
                                activeCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          ) : (
                            t("forecast.table.noVariableHistory")
                          )}
                        </dd>
                      </div>
                      {hasWhatIf ? (
                        <div>
                          <dt className="tr-muted">{t("forecast.table.whatIfBalance")}</dt>
                          <dd className="tr-mono font-semibold text-[var(--tr-accent)]">
                            <MoneyAmount>
                              {formatMinorString(
                                pt.whatIfBalanceMinor,
                                activeCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </dd>
                        </div>
                      ) : null}
                    </dl>
                  </div>
                ))}
              </div>

              {/* Desktop table (>=640px) */}
              <div className="hidden overflow-x-auto sm:block">
                <table
                  data-testid="forecast-breakdown-table"
                  className="w-full border-collapse text-left text-xs"
                >
                  <caption className="sr-only">{t("forecast.table.title")}</caption>
                  <thead>
                    <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                      <th scope="col" className="px-2 py-2 font-semibold">
                        {t("forecast.table.month")}
                      </th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">
                        {t("forecast.table.income")}
                      </th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">
                        {t("forecast.table.subscriptions")}
                      </th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">
                        {t("forecast.table.loans")}
                      </th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">
                        {t("forecast.table.scheduledExpense")}
                      </th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">
                        {t("forecast.table.variable")}
                      </th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">
                        {t("forecast.table.baseBalance")}
                      </th>
                      {hasWhatIf ? (
                        <th scope="col" className="px-2 py-2 text-right font-semibold">
                          {t("forecast.table.whatIfBalance")}
                        </th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody>
                    {forecastData.points.map((pt) => (
                      <tr
                        key={pt.month}
                        className="border-b border-[var(--tr-border)] last:border-b-0"
                      >
                        <td className="tr-mono px-2 py-2 font-medium">
                          M{pt.month} · {pt.label}
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 text-right">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.scheduledIncomeMinor,
                              activeCurrency,
                              fmtLocale,
                              { signed: true },
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 text-right">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.subscriptionsMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 text-right">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.loanInstallmentsMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 text-right">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.scheduledExpenseMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 text-right">
                          {hasVariableHistory ? (
                            <MoneyAmount>
                              {formatMinorString(
                                pt.variableExpenseMinor,
                                activeCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          ) : (
                            <span className="tr-muted">
                              {t("forecast.table.noVariableHistory")}
                            </span>
                          )}
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 text-right font-semibold">
                          <MoneyAmount>
                            {formatMinorString(
                              pt.baseBalanceMinor,
                              activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </td>
                        {hasWhatIf ? (
                          <td className="tr-mono tr-tabular px-2 py-2 text-right font-semibold text-[var(--tr-accent)]">
                            <MoneyAmount>
                              {formatMinorString(
                                pt.whatIfBalanceMinor,
                                activeCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>

          {/* Unified Deduplicated Due Occurrences */}
          <Card data-testid="forecast-occurrences-card">
            <CardHeader>
              <CardTitle>{t("forecast.occurrences.title")}</CardTitle>
              <CardDescription>
                {t("forecast.occurrences.description")}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {forecastData.occurrences.length === 0 ? (
                <p className="tr-muted text-sm">
                  {t("forecast.occurrences.empty")}
                </p>
              ) : (
                <div className="divide-y divide-[var(--tr-border)]">
                  {forecastData.occurrences.map((occ) => {
                    const occurrenceIdentity =
                      occ.id ?? `${occ.source}:${occ.sourceId}`;
                    const occurrenceReactKey = `${occ.scopeId}:${occurrenceIdentity}:${occ.key}:${occ.due}`;
                    const occurrenceTestIdSuffix = `${occ.scopeId}-${occ.id ?? `${occ.source}-${occ.sourceId}`}-${occ.due}`;
                    return (
                    <div
                      key={occurrenceReactKey}
                      data-testid={`forecast-occurrence-${occurrenceTestIdSuffix}`}
                      className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-semibold">
                            {resolveForecastOccurrenceLabel(occ, (year) =>
                              t("forecast.occurrences.okiTaxLabel", { year }),
                            )}
                          </span>
                          <Badge variant="outline">
                            {resolveSourceLabel(occ.source)}
                          </Badge>
                          <Badge
                            variant={
                              occ.state === "paid"
                                ? "accent"
                                : occ.state === "cancelled"
                                  ? "warn"
                                  : "default"
                            }
                          >
                            {t(`forecast.states.${occ.state}`)}
                          </Badge>
                        </div>
                        <p className="tr-muted tr-mono text-xs">
                          {occ.due} · M{occ.month}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <div className="text-right">
                          <span className="tr-mono tr-tabular block text-sm font-bold">
                            <MoneyAmount>
                              {formatMinorString(
                                occ.amount.minor,
                                occ.amount.currency,
                                fmtLocale,
                                { signed: true },
                              )}
                            </MoneyAmount>
                          </span>
                          {occ.amount.currency !== activeCurrency &&
                          occ.baseAmountMinor !== null ? (
                            <span className="tr-muted tr-mono tr-tabular block text-[11px]">
                              ≈{" "}
                              <MoneyAmount>
                                {formatMinorString(
                                  occ.baseAmountMinor,
                                  activeCurrency,
                                  fmtLocale,
                                  { signed: true },
                                )}
                              </MoneyAmount>
                            </span>
                          ) : null}
                        </div>

                        {occ.state === "planned" && effectiveModuleEnabled ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            aria-label={`${t("forecast.occurrences.matchButton")}: ${resolveForecastOccurrenceLabel(occ, (year) => t("forecast.occurrences.okiTaxLabel", { year }))} (${occ.due})`}
                            data-testid={`forecast-match-occ-${occurrenceTestIdSuffix}`}
                            onClick={() => void openMatchDialog(occ)}
                          >
                            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("forecast.occurrences.matchButton")}</span>
                          </Button>
                        ) : occ.state === "paid" ? (
                          <span className="inline-flex items-center gap-1 text-xs text-[var(--tr-fg-muted)]">
                            <CheckCircle2
                              className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                              aria-hidden="true"
                            />
                            <span>{t("forecast.occurrences.matchedLabel")}</span>
                          </span>
                        ) : null}
                      </div>
                    </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Scheduled Flows Management */}
          <Card>
            <CardHeader>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-2">
                  <CalendarClock
                    className="h-4 w-4 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <div>
                    <CardTitle>{t("forecast.flows.title")}</CardTitle>
                    <CardDescription>
                      {t("forecast.flows.description")}
                    </CardDescription>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={!effectiveModuleEnabled}
                  data-testid="forecast-add-flow-btn"
                  onClick={openCreateFlowDialog}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  <span>{t("forecast.flows.addButton")}</span>
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {flows.length === 0 ? (
                <p className="tr-muted text-sm">{t("forecast.flows.empty")}</p>
              ) : (
                <div className="divide-y divide-[var(--tr-border)]">
                  {flows.map((item) => (
                    <div
                      key={item.id}
                      data-testid={`scheduled-flow-row-${item.id}`}
                      className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{item.label}</span>
                          <Badge
                            variant={
                              item.kind === "income" ? "accent" : "danger"
                            }
                          >
                            {t(`forecast.kinds.${item.kind}`)}
                          </Badge>
                          <Badge variant="default">
                            {t(`forecast.cadences.${item.cadence}`)}
                          </Badge>
                          {item.status !== "active" ? (
                            <Badge variant="warn">
                              {t(`forecast.statuses.${item.status}`)}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="tr-muted text-xs">
                          {item.startOn}
                          {item.endOn ? ` → ${item.endOn}` : ""}
                          {item.accountName ? ` · ${item.accountName}` : ""}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <span className="tr-mono tr-tabular text-sm font-bold">
                          <MoneyAmount>
                            {item.kind === "income" ? "+" : "−"}
                            {formatMinorString(
                              item.amountMinor,
                              item.currency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </span>
                        {effectiveModuleEnabled ? (
                          <>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={actionBusyId === item.id}
                              aria-label={
                                item.status === "active"
                                  ? t("forecast.flows.pause")
                                  : t("forecast.flows.resume")
                              }
                              onClick={() => void handleToggleFlowStatus(item)}
                            >
                              {item.status === "active" ? (
                                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={actionBusyId === item.id}
                              aria-label={t("forecast.flows.edit")}
                              onClick={() => openEditFlowDialog(item)}
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={actionBusyId === item.id}
                              aria-label={t("forecast.flows.delete")}
                              data-testid={`forecast-delete-flow-${item.id}`}
                              onClick={() => {
                                setDeleteFlowError(null);
                                setPendingDeleteFlow(item);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      {/* Confirm Delete Scheduled Flow Dialog */}
      <ConfirmDestructiveDialog
        open={pendingDeleteFlow !== null}
        onOpenChange={(open) => {
          if (!open && actionBusyId === null) {
            setPendingDeleteFlow(null);
            setDeleteFlowError(null);
          }
        }}
        title={t("forecast.deleteDialog.title")}
        description={
          pendingDeleteFlow
            ? t("forecast.deleteDialog.description", {
                label: pendingDeleteFlow.label,
                amount: forecastPrivacyMasked
                  ? PRIVACY_MASK_TEXT
                  : formatMinorString(
                      pendingDeleteFlow.amountMinor,
                      pendingDeleteFlow.currency,
                      fmtLocale,
                    ),
                cadence: t(`forecast.cadences.${pendingDeleteFlow.cadence}`),
              })
            : ""
        }
        consequences={[t("forecast.deleteDialog.consequences")]}
        confirmLabel={t("forecast.deleteDialog.confirm")}
        confirmingLabel={t("forecast.deleteDialog.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={
          pendingDeleteFlow !== null && actionBusyId === pendingDeleteFlow.id
        }
        errorMessage={deleteFlowError}
        testId="forecast-delete-flow-dialog"
        confirmTestId="forecast-delete-flow-confirm"
        cancelTestId="forecast-delete-flow-cancel"
        secondaryAction={
          pendingDeleteFlow && pendingDeleteFlow.status === "active"
            ? {
                label: t("forecast.deleteDialog.pauseInstead"),
                testId: "forecast-delete-flow-pause-instead",
                onClick: async () => {
                  const target = pendingDeleteFlow;
                  if (!target) return;
                  await handleToggleFlowStatus(target);
                  setPendingDeleteFlow(null);
                  setDeleteFlowError(null);
                },
              }
            : undefined
        }
        onConfirm={async () => {
          if (pendingDeleteFlow) {
            await handleDeleteFlow(pendingDeleteFlow);
          }
        }}
      />

      {/* Match Occurrence to Transaction Dialog */}
      <Dialog
        open={matchingOccurrence !== null}
        onOpenChange={(open) => {
          if (!open) closeMatchDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("forecast.occurrences.dialogTitle")}</DialogTitle>
            <DialogDescription>
              {t("forecast.occurrences.dialogDescription")}
            </DialogDescription>
          </DialogHeader>

          {matchingOccurrence ? (
            <form onSubmit={handleConfirmMatch} className="space-y-3">
              <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-xs">
                <p className="font-semibold">
                  {resolveForecastOccurrenceLabel(matchingOccurrence, (year) =>
                    t("forecast.occurrences.okiTaxLabel", { year }),
                  )}
                </p>
                <p className="tr-muted tr-mono mt-0.5">
                  {matchingOccurrence.due} ·{" "}
                  {formatMinorString(
                    matchingOccurrence.amount.minor,
                    matchingOccurrence.amount.currency,
                    fmtLocale,
                    { signed: true },
                  )}
                </p>
              </div>

              <div>
                <label
                  htmlFor="occ-match-tx"
                  className="mb-1 block text-xs font-medium"
                >
                  {t("forecast.occurrences.txLabel")}
                </label>
                {matchLoadingTxs ? (
                  <p className="tr-muted text-xs">{t("common.loading")}</p>
                ) : matchTxOptions.length === 0 ? (
                  <p className="tr-muted text-xs">
                    {t("forecast.occurrences.noEligibleTx")}
                  </p>
                ) : (
                  <Select
                    value={selectedMatchTxId}
                    onValueChange={setSelectedMatchTxId}
                  >
                    <SelectTrigger id="occ-match-tx">
                      <SelectValue
                        placeholder={t("forecast.occurrences.selectTxPlaceholder")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {matchTxOptions.map((tx) => (
                          <SelectItem key={tx.id} value={tx.id}>
                            {tx.bookedOn} · {tx.payee} (
                            {formatMinorString(
                              tx.amountMinor,
                              tx.currency,
                              fmtLocale,
                              { signed: true },
                            )}
                            )
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                )}
              </div>

              {matchError ? (
                <p role="alert" className="text-xs text-[var(--tr-danger)]">
                  {matchError}
                </p>
              ) : null}

              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="secondary" size="sm">
                    {t("common.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={matchingBusy || !selectedMatchTxId}
                  data-testid="forecast-confirm-match-btn"
                >
                  {matchingBusy
                    ? t("forecast.occurrences.matching")
                    : t("forecast.occurrences.submitMatch")}
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Scheduled Flow Create/Edit Modal */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingFlow
                ? t("forecast.dialog.editTitle")
                : t("forecast.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("forecast.dialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveFlow} className="space-y-3">
            <div>
              <label htmlFor="sf-label" className="mb-1 block text-xs font-medium">
                {t("forecast.dialog.label")}
              </label>
              <input
                id="sf-label"
                type="text"
                maxLength={120}
                required
                value={flowLabel}
                onChange={(e) => setFlowLabel(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="sf-kind" className="mb-1 block text-xs font-medium">
                  {t("forecast.dialog.kind")}
                </label>
                <Select
                  value={flowKind}
                  onValueChange={(v) => setFlowKind(v as ScheduledFlowKind)}
                >
                  <SelectTrigger id="sf-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="income">
                        {t("forecast.kinds.income")}
                      </SelectItem>
                      <SelectItem value="expense">
                        {t("forecast.kinds.expense")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label
                  htmlFor="sf-cadence"
                  className="mb-1 block text-xs font-medium"
                >
                  {t("forecast.dialog.cadence")}
                </label>
                <Select
                  value={flowCadence}
                  onValueChange={(v) =>
                    setFlowCadence(v as ScheduledFlowCadence)
                  }
                >
                  <SelectTrigger id="sf-cadence">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {SCHEDULED_FLOW_CADENCES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {t(`forecast.cadences.${c}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="sf-amount"
                  className="mb-1 block text-xs font-medium"
                >
                  {t("forecast.dialog.amount")}
                </label>
                <input
                  id="sf-amount"
                  type="text"
                  inputMode="decimal"
                  required
                  value={flowAmount}
                  onChange={(e) => setFlowAmount(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div>
                <label
                  htmlFor="sf-currency"
                  className="mb-1 block text-xs font-medium"
                >
                  {t("forecast.dialog.currency")}
                </label>
                <Select value={flowCurrency} onValueChange={setFlowCurrency}>
                  <SelectTrigger id="sf-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {SUPPORTED_CURRENCIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="sf-start"
                  className="mb-1 block text-xs font-medium"
                >
                  {t("forecast.dialog.startOn")}
                </label>
                <input
                  id="sf-start"
                  type="date"
                  required
                  value={flowStartOn}
                  onChange={(e) => setFlowStartOn(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div>
                <label htmlFor="sf-end" className="mb-1 block text-xs font-medium">
                  {t("forecast.dialog.endOn")}
                </label>
                <input
                  id="sf-end"
                  type="date"
                  value={flowEndOn}
                  onChange={(e) => setFlowEndOn(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="sf-account"
                className="mb-1 block text-xs font-medium"
              >
                {t("forecast.dialog.account")}
              </label>
              <Select value={flowAccountId} onValueChange={setFlowAccountId}>
                <SelectTrigger id="sf-account">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="__none__">
                      {t("forecast.dialog.noAccount")}
                    </SelectItem>
                    {accounts
                      .filter(
                        (a) =>
                          !editingFlow || a.visibility === editingFlow.visibility,
                      )
                      .map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name} ({a.currency})
                        </SelectItem>
                      ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div>
              <label htmlFor="sf-notes" className="mb-1 block text-xs font-medium">
                {t("forecast.dialog.notes")}
              </label>
              <input
                id="sf-notes"
                type="text"
                maxLength={500}
                value={flowNotes}
                onChange={(e) => setFlowNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {formError ? (
              <p role="alert" className="text-xs text-[var(--tr-danger)]">
                {formError}
              </p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingFlow}
                data-testid="forecast-save-flow-btn"
              >
                {savingFlow ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
