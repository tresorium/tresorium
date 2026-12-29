import { currencyScale, type View } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  formatMoney,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  StatePanel,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  createRafResizeCoalescer,
  useThemeRevision,
} from "../lib/charts.js";
import {
  AreaSeries,
  ColorType,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  TrendingUp,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { evaluateWealthHubStatus } from "../lib/wealthBreakdown.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { readChartThemeColors } from "./analyticsClient.js";
import { extractApiErrorCode, hexOrRgbWithAlpha } from "./metalsChartUtils.js";

const DataHealthInlineCard = React.lazy(() =>
  Promise.all([
    import("./DataHealth.js"),
    ensureNamespacesLoaded(["dataHealth"]),
  ]).then(([mod]) => ({ default: mod.DataHealthInlineCard })),
);

const FirePanel = React.lazy(() =>
  Promise.all([
    import("./Fire.js"),
    ensureNamespacesLoaded(["portfolioPlanning"]).catch(() => undefined),
  ]).then(([mod]) => ({ default: mod.Fire })),
);

export interface NetWorthProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly investmentsModuleEnabled: boolean;
  readonly portfolioPlanningEnabled?: boolean;
  readonly dataHealthEnabled?: boolean;
  readonly onOpenSetup: () => void;
  readonly onOpenDataHealth?: (path?: string) => void;
  readonly onNavigate?: (path: string) => void;
}

type RangeWindow = "1M" | "6M" | "1Y" | "3Y" | "ALL";

interface WealthGapDto {
  readonly kind:
    | "fx"
    | "broker_quote"
    | "crypto_quote"
    | "metal_quote"
    | "bond"
    | "opening_balance";
  readonly day: string;
  readonly instrument: string;
  readonly currency: string;
  readonly reason: string;
  readonly lastKnownDay: string | null;
}

interface WealthDayDto {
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
  readonly loansMinor: string;
  readonly payablesMinor?: string;
  readonly assetsMinor: string;
  readonly liabilitiesMinor: string;
  readonly totalMinor: string;
  readonly isComplete: boolean;
  readonly missing: readonly WealthGapDto[];
  readonly pricedAsOf: Readonly<Record<string, string>>;
}

interface ValuationRunDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: "private" | "shared";
  readonly generation: string;
  readonly state:
    | "pending"
    | "running"
    | "ready"
    | "published"
    | "superseded"
    | "failed"
    | "aborted";
  readonly baseCurrency: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly earliestDirtyDay: string | null;
  readonly sourceRevision: string;
  readonly membershipEpoch: string;
  readonly missingCount: number;
  readonly missingSummary: readonly WealthGapDto[];
  readonly isActive: boolean;
  readonly publishedAt: string | null;
  readonly createdAt: string;
  readonly revision: number;
}

interface NetWorthHistoryResponseDto {
  readonly view: View;
  readonly baseCurrency: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly days: readonly WealthDayDto[];
  readonly runs: readonly ValuationRunDto[];
  readonly missingCount: number;
}

type PerformanceWarningCode =
  | "EMPTY_PERIODS"
  | "MISSING_BOUNDARY_VALUATION"
  | "NON_POSITIVE_START"
  | "INSUFFICIENT_FLOWS"
  | "NO_SIGN_CHANGE"
  | "MULTIPLE_SIGN_CHANGES"
  | "UNRESOLVED_BRACKET"
  | "UNRESOLVED_CONVERGENCE";

interface NetWorthPerformanceResponseDto {
  readonly view: View;
  readonly baseCurrency: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly twr: {
    readonly ratio: { readonly n: string; readonly d: string } | null;
    readonly bps: string | null;
    readonly warning: PerformanceWarningCode | null;
    readonly periodsCount: number;
  };
  readonly xirr: {
    readonly ratio: { readonly n: string; readonly d: string } | null;
    readonly bps: string | null;
    readonly warning: PerformanceWarningCode | null;
    readonly iterations: number;
    readonly signChanges: number;
    readonly mergedFlowCount: number;
  };
  readonly externalFlowsCount: number;
  readonly excludedTransfersCount: number;
  readonly incompleteDaysCount: number;
}

const RANGE_OPTIONS: readonly RangeWindow[] = ["1M", "6M", "1Y", "3Y", "ALL"];

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `nw-bf-${crypto.randomUUID()}`;
  }
  return `nw-bf-${Date.now().toString(36)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error("CSRF_FAILED");
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF_MISSING");
  return data.csrfToken;
}

function minorToChartMajor(minorStr: string, currency: string): number {
  const scale = currencyScale(currency);
  const divisor = 10 ** scale;
  return Number(BigInt(minorStr)) / divisor;
}

function formatMinorMoney(
  minorStr: string,
  currency: string,
  fmtLocale: string,
): string {
  return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
}

function formatReturnBps(bpsStr: string | null, fmtLocale: string): string {
  if (bpsStr === null) return "—";
  const bps = BigInt(bpsStr);
  const abs = bps < 0n ? -bps : bps;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString(10).padStart(2, "0");
  const decSep =
    new Intl.NumberFormat(fmtLocale)
      .formatToParts(1.1)
      .find((p) => p.type === "decimal")?.value ?? ".";
  const wholeFmt = new Intl.NumberFormat(fmtLocale).format(whole);
  const sign = bps < 0n ? "−" : bps > 0n ? "+" : "";
  return `${sign}${wholeFmt}${decSep}${frac}%`;
}

function computeCutoffDay(latestDay: string, range: RangeWindow): string | null {
  if (range === "ALL") return null;
  const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(latestDay);
  if (!parsed) return null;
  const year = Number.parseInt(parsed[1]!, 10);
  const month = Number.parseInt(parsed[2]!, 10);
  const dom = Number.parseInt(parsed[3]!, 10);
  const d = new Date(Date.UTC(year, month - 1, dom));
  if (range === "1M") d.setUTCMonth(d.getUTCMonth() - 1);
  else if (range === "6M") d.setUTCMonth(d.getUTCMonth() - 6);
  else if (range === "1Y") d.setUTCFullYear(d.getUTCFullYear() - 1);
  else if (range === "3Y") d.setUTCFullYear(d.getUTCFullYear() - 3);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function mapNetWorthErrorKey(code: string | undefined, status: number): string {
  if (code === "MODULE_DISABLED") return "netWorth.errors.moduleDisabled";
  if (code === "FORBIDDEN" || status === 403) return "netWorth.errors.forbidden";
  if (code === "STALE_MEMBERSHIP_EPOCH") return "netWorth.errors.staleEpoch";
  if (code === "STALE_SOURCE_REVISION") return "netWorth.errors.staleRevision";
  return "netWorth.errors.generic";
}

export function NetWorth({
  locale,
  baseCurrency,
  view: externalView,
  investmentsModuleEnabled,
  portfolioPlanningEnabled = false,
  dataHealthEnabled = false,
  onOpenSetup,
  onOpenDataHealth,
  onNavigate,
}: NetWorthProps): React.ReactElement {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);
  const [day0Ready, setDay0Ready] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    void ensureNamespacesLoaded(["day0"]).then(() => {
      if (active) setDay0Ready(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const view: View = externalView ?? "all";
  const [activeTab, setActiveTab] = React.useState<
    "overview" | "daily" | "fire" | "diagnostics"
  >("overview");
  const [range, setRange] = React.useState<RangeWindow>("3Y");
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">("loading");
  const [moduleDisabled, setModuleDisabled] = React.useState(false);
  const [errorKey, setErrorKey] = React.useState<string | null>(null);
  const [actionErrorKey, setActionErrorKey] = React.useState<string | null>(null);
  const [recomputing, setRecomputing] = React.useState(false);
  const [history, setHistory] = React.useState<NetWorthHistoryResponseDto | null>(
    null,
  );
  const [perf, setPerf] = React.useState<NetWorthPerformanceResponseDto | null>(
    null,
  );

  const netWorthSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!investmentsModuleEnabled || moduleDisabled || status !== "ready" || !history) {
      return [];
    }
    return history.missingCount > 0 ? ["net_worth_incomplete_history"] : [];
  }, [investmentsModuleEnabled, moduleDisabled, status, history]);

  useTresoScreen({
    screenId: "net_worth",
    subTab: activeTab,
    realSignals: netWorthSignals,
    dataState: !investmentsModuleEnabled || moduleDisabled ? "disabled" : status,
  });

  const [chartHost, setChartHost] = React.useState<HTMLDivElement | null>(null);
  const chartRef = React.useRef<IChartApi | null>(null);
  const seriesRef = React.useRef<ISeriesApi<"Area"> | null>(null);

  const loadHistory = React.useCallback(
    async (opts?: { readonly signal?: AbortSignal; readonly background?: boolean }) => {
      if (!investmentsModuleEnabled) {
        setStatus("ready");
        setModuleDisabled(true);
        return;
      }
      if (!opts?.background) {
        setStatus("loading");
      }
      setErrorKey(null);
      setModuleDisabled(false);

      const qs = new URLSearchParams({ view, baseCurrency });
      try {
        const res = await fetch(`/api/v1/net-worth/history?${qs.toString()}`, {
          credentials: "include",
          headers: { accept: "application/json" },
          ...(opts?.signal ? { signal: opts.signal } : {}),
        });
        if (opts?.signal?.aborted) return;
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          const code = extractApiErrorCode(errBody);
          if (code === "MODULE_DISABLED") {
            setModuleDisabled(true);
            setStatus("ready");
            return;
          }
          setErrorKey(mapNetWorthErrorKey(code, res.status));
          setStatus("error");
          return;
        }
        const data = (await res.json()) as NetWorthHistoryResponseDto;
        if (opts?.signal?.aborted) return;
        setHistory(data);
        setStatus("ready");
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") return;
        setErrorKey("netWorth.errors.generic");
        setStatus("error");
      }
    },
    [investmentsModuleEnabled, view, baseCurrency],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    void loadHistory({ signal: controller.signal });
    return () => controller.abort();
  }, [loadHistory]);

  const handleRecompute = async (): Promise<void> => {
    setRecomputing(true);
    setActionErrorKey(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/net-worth/backfill", {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(),
        },
        body: JSON.stringify({ view, baseCurrency, publish: true }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        const code = extractApiErrorCode(errBody);
        setActionErrorKey(mapNetWorthErrorKey(code, res.status));
        return;
      }
      await loadHistory({ background: true });
    } catch {
      setActionErrorKey("netWorth.errors.generic");
    } finally {
      setRecomputing(false);
    }
  };

  const visibleDays = React.useMemo(() => {
    const all = history?.days ?? [];
    if (all.length === 0) return all;
    const latest = all[all.length - 1]!.day;
    const cutoff = computeCutoffDay(latest, range);
    if (!cutoff) return all;
    return all.filter((d) => d.day >= cutoff);
  }, [history, range]);

  const perfWindow = React.useMemo(() => {
    if (visibleDays.length === 0) return null;
    const to = visibleDays[visibleDays.length - 1]!.day;
    const firstActive = visibleDays.find(
      (d) =>
        BigInt(d.totalMinor) !== 0n ||
        BigInt(d.assetsMinor) !== 0n ||
        BigInt(d.liabilitiesMinor) !== 0n,
    );
    const first = visibleDays[0]!;
    const leadingZero =
      BigInt(first.totalMinor) === 0n &&
      BigInt(first.assetsMinor) === 0n &&
      BigInt(first.liabilitiesMinor) === 0n;
    const from =
      range === "ALL" || leadingZero
        ? (firstActive?.day ?? first.day)
        : first.day;
    return { from, to };
  }, [visibleDays, range]);

  React.useEffect(() => {
    if (!investmentsModuleEnabled || moduleDisabled || !perfWindow) {
      setPerf(null);
      return;
    }
    const controller = new AbortController();
    const qs = new URLSearchParams({
      view,
      baseCurrency,
      from: perfWindow.from,
      to: perfWindow.to,
    });
    void (async () => {
      try {
        const res = await fetch(`/api/v1/net-worth/performance?${qs.toString()}`, {
          credentials: "include",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          if (extractApiErrorCode(errBody) === "MODULE_DISABLED") {
            setModuleDisabled(true);
          }
          setPerf(null);
          return;
        }
        const data = (await res.json()) as NetWorthPerformanceResponseDto;
        if (!controller.signal.aborted) {
          setPerf(data);
        }
      } catch {
        // Non-fatal: clear stale metrics from prior range on non-abort failure
        if (!controller.signal.aborted) {
          setPerf(null);
        }
      }
    })();
    return () => controller.abort();
  }, [investmentsModuleEnabled, moduleDisabled, view, baseCurrency, perfWindow, history]);

  const displayCurrency = history?.baseCurrency ?? baseCurrency;

  const themeRevision = useThemeRevision();

  // Initialize Lightweight Charts whenever the chart container mounts (fixes empty chart after loading/tab switch)
  React.useEffect(() => {
    if (!chartHost) return;

    const colors = readChartThemeColors();
    const chart = createChart(chartHost, {
      height: 288,
      width: chartHost.clientWidth || 640,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: colors.fgMuted,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: colors.border },
        horzLines: { color: colors.border },
      },
      rightPriceScale: { borderColor: colors.border },
      timeScale: { borderColor: colors.border },
    });

    const areaSeries = chart.addSeries(AreaSeries, {
      lineColor: colors.accent,
      topColor: hexOrRgbWithAlpha(colors.accent, 0.32, "rgba(4,120,87,0.32)"),
      bottomColor: hexOrRgbWithAlpha(colors.accent, 0.02, "rgba(4,120,87,0.02)"),
      lineWidth: 2,
    });

    chartRef.current = chart;
    seriesRef.current = areaSeries;

    const coalescer = createRafResizeCoalescer(() => {
      const width = chartHost.clientWidth;
      if (width > 0) {
        chart.applyOptions({ width: Math.floor(width) });
      }
    });
    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            coalescer.trigger();
          })
        : null;
    ro?.observe(chartHost);

    return () => {
      coalescer.cancel();
      ro?.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [chartHost]);

  // Incrementally update series data and theme colors without destroying the canvas
  React.useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;

    const colors = readChartThemeColors();
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: colors.fgMuted,
      },
      grid: {
        vertLines: { color: colors.border },
        horzLines: { color: colors.border },
      },
      rightPriceScale: { borderColor: colors.border },
      timeScale: { borderColor: colors.border },
      localization: {
        priceFormatter: (price: number) =>
          privacyMasked
            ? PRIVACY_MASK_TEXT
            : new Intl.NumberFormat(fmtLocale, {
                maximumFractionDigits: 2,
              }).format(price),
      },
    });
    series.applyOptions({
      lineColor: colors.accent,
      topColor: hexOrRgbWithAlpha(colors.accent, 0.32, "rgba(4,120,87,0.32)"),
      bottomColor: hexOrRgbWithAlpha(colors.accent, 0.02, "rgba(4,120,87,0.02)"),
    });
    series.setData(
      visibleDays.map((d) => ({
        time: d.day as Time,
        value: minorToChartMajor(d.totalMinor, displayCurrency),
      })),
    );
    if (visibleDays.length > 0) {
      chart.timeScale().fitContent();
    }
  }, [chartHost, visibleDays, displayCurrency, fmtLocale, privacyMasked, themeRevision]);

  const allGaps = React.useMemo(
    () => visibleDays.flatMap((d) => d.missing),
    [visibleDays],
  );
  const groupedGaps = React.useMemo(() => {
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly kind: WealthGapDto["kind"];
        readonly instrument: string;
        readonly currency: string;
        readonly daysCount: number;
        readonly firstDay: string;
        readonly lastDay: string;
        readonly lastKnownDay: string | null;
      }
    >();
    for (const gap of allGaps) {
      const key = `${gap.kind}:${gap.instrument}:${gap.currency}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          key,
          kind: gap.kind,
          instrument: gap.instrument,
          currency: gap.currency,
          daysCount: 1,
          firstDay: gap.day,
          lastDay: gap.day,
          lastKnownDay: gap.lastKnownDay,
        });
      } else {
        byKey.set(key, {
          ...existing,
          daysCount: existing.daysCount + 1,
          firstDay: gap.day < existing.firstDay ? gap.day : existing.firstDay,
          lastDay: gap.day > existing.lastDay ? gap.day : existing.lastDay,
          lastKnownDay: existing.lastKnownDay ?? gap.lastKnownDay,
        });
      }
    }
    return [...byKey.values()].sort((a, b) => b.daysCount - a.daysCount);
  }, [allGaps]);

  if (!investmentsModuleEnabled || moduleDisabled) {
    return (
      <StatePanel
        state="empty"
        testId="net-worth-module-disabled"
        title={t("netWorth.disabledTitle")}
        description={t("netWorth.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("netWorth.openSetup")}
          </Button>
        }
      />
    );
  }

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="net-worth-loading"
        title={t("netWorth.loadingTitle")}
        description={t("netWorth.loadingDescription")}
      />
    );
  }

  if (status === "error" || !history) {
    return (
      <StatePanel
        state="error"
        testId="net-worth-error"
        title={t("netWorth.errorTitle")}
        description={t(errorKey ?? "netWorth.errors.generic")}
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadHistory()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const latestDay =
    visibleDays.length > 0 ? visibleDays[visibleDays.length - 1]! : null;
  const firstDay = visibleDays.length > 0 ? visibleDays[0]! : null;
  const periodDeltaMinor =
    latestDay && firstDay
      ? (BigInt(latestDay.totalMinor) - BigInt(firstDay.totalMinor)).toString(10)
      : null;

  const activeRuns = history.runs.filter((r) => r.isActive && r.state === "published");
  const openingGapAccountCount = new Set(
    allGaps
      .filter((g) => g.kind === "opening_balance")
      .map((g) => g.instrument),
  ).size;

  const recentRows = visibleDays.slice(-31).reverse();
  const suggestedLiquidMinor = latestDay
    ? (
        BigInt(latestDay.cashMinor) +
        BigInt(latestDay.brokerMinor) +
        BigInt(latestDay.bondsMinor)
      ).toString(10)
    : undefined;
  const resolvedActiveTab =
    activeTab === "fire" && !portfolioPlanningEnabled ? "overview" : activeTab;

  return (
    <div className="space-y-5" data-testid="net-worth-view">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="tr-heading text-2xl font-semibold tracking-tight text-[var(--tr-fg)]">
            {t("netWorth.title")}
          </h1>
          <p className="tr-muted text-sm text-[var(--tr-fg-muted)]">{t("netWorth.subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {allGaps.length > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setActiveTab("diagnostics")}
              data-testid="net-worth-open-diagnostics-btn"
            >
              <AlertTriangle className="mr-1.5 h-4 w-4 text-[var(--tr-warn)]" aria-hidden="true" />
              {t("netWorth.status.gaps", { count: allGaps.length })}
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            disabled={recomputing}
            onClick={() => void handleRecompute()}
            data-testid="net-worth-recompute"
          >
            <RefreshCw
              className={`mr-2 h-4 w-4 ${recomputing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {recomputing ? t("netWorth.recomputing") : t("netWorth.recompute")}
          </Button>
        </div>
      </div>

      {actionErrorKey ? (
        <div
          role="alert"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger-fg)]"
        >
          {t(actionErrorKey)}
        </div>
      ) : null}

      <Tabs
        value={resolvedActiveTab}
        onValueChange={(v) =>
          setActiveTab(v as "overview" | "daily" | "fire" | "diagnostics")
        }
        className="space-y-5"
        data-testid="net-worth-tabs"
      >
        <TabsList aria-label={t("netWorth.title")}>
          <TabsTrigger value="overview" data-testid="net-worth-tab-overview">
            {t("netWorth.tabs.overview")}
          </TabsTrigger>
          <TabsTrigger value="daily" data-testid="net-worth-tab-daily">
            {t("netWorth.tabs.daily")}
          </TabsTrigger>
          {portfolioPlanningEnabled ? (
            <TabsTrigger value="fire" data-testid="net-worth-tab-fire">
              {t("netWorth.tabs.fire")}
            </TabsTrigger>
          ) : null}
          <TabsTrigger value="diagnostics" data-testid="net-worth-tab-diagnostics">
            <span>{t("netWorth.tabs.diagnostics")}</span>
            {allGaps.length > 0 ? (
              <Badge variant="warn" className="ml-1 text-[10px]">
                {groupedGaps.length}
              </Badge>
            ) : null}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="space-y-5">
          {latestDay === null ? (
            <StatePanel
              state="empty"
              testId="net-worth-empty"
              title={t("netWorth.emptyTitle")}
              description={t("netWorth.emptyDescription")}
              action={
                <Button
                  variant="primary"
                  size="sm"
                  disabled={recomputing}
                  onClick={() => void handleRecompute()}
                >
                  {t("netWorth.recompute")}
                </Button>
              }
            />
          ) : (
            <>
              {openingGapAccountCount > 0 && day0Ready ? (
                <div
                  role="status"
                  data-testid="net-worth-opening-gap-notice"
                  className="flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-3.5 text-sm text-[var(--tr-fg)]"
                >
                  <AlertTriangle
                    className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warn)]"
                    aria-hidden="true"
                  />
                  <div className="space-y-1">
                    <p className="font-semibold">
                      {t("day0.opening.netWorthGapTitle")}
                    </p>
                    <p className="tr-muted text-xs">
                      {t("day0.opening.netWorthGapDescription", {
                        count: openingGapAccountCount,
                      })}
                    </p>
                  </div>
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Card className="p-3.5 sm:p-5">
                  <div className="space-y-1">
                    <p className="tr-muted text-xs">{t("netWorth.kpi.total")}</p>
                    <div
                      className="text-lg font-bold tracking-tight tabular-nums text-[var(--tr-fg)] sm:text-2xl"
                      data-testid="net-worth-kpi-total"
                    >
                      <MoneyAmount>
                        {formatMinorMoney(latestDay.totalMinor, displayCurrency, fmtLocale)}
                      </MoneyAmount>
                    </div>
                  </div>
                  {periodDeltaMinor !== null ? (
                    <p className="mt-2 text-xs text-[var(--tr-fg-muted)]">
                      <MoneyAmount>
                        {t("netWorth.kpi.changeIncludesContributions", {
                          delta: formatMinorMoney(
                            periodDeltaMinor,
                            displayCurrency,
                            fmtLocale,
                          ),
                        })}
                      </MoneyAmount>
                    </p>
                  ) : null}
                </Card>

                <Card className="p-3.5 sm:p-5">
                  <div className="space-y-1">
                    <p className="tr-muted text-xs">{t("netWorth.kpi.assets")}</p>
                    <div
                      className="text-lg font-bold tracking-tight tabular-nums text-[var(--tr-fg)] sm:text-2xl"
                      data-testid="net-worth-kpi-assets"
                    >
                      <MoneyAmount>
                        {formatMinorMoney(latestDay.assetsMinor, displayCurrency, fmtLocale)}
                      </MoneyAmount>
                    </div>
                  </div>
                  <p className="mt-2 text-xs text-[var(--tr-fg-muted)]">{latestDay.day}</p>
                </Card>

                <Card className="p-3.5 sm:p-5">
                  <div className="space-y-1">
                    <p className="tr-muted text-xs">{t("netWorth.kpi.liabilities")}</p>
                    <div
                      className="text-lg font-bold tracking-tight tabular-nums text-[var(--tr-fg)] sm:text-2xl"
                      data-testid="net-worth-kpi-liabilities"
                    >
                      <MoneyAmount>
                        {formatMinorMoney(
                          latestDay.liabilitiesMinor,
                          displayCurrency,
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </div>
                  </div>
                  <p className="mt-2 text-xs text-[var(--tr-fg-muted)]">
                    {t("netWorth.breakdown.loans")}
                  </p>
                </Card>

                <Card className="p-3.5 sm:p-5">
                  <div className="space-y-1">
                    <p className="tr-muted text-xs">{t("netWorth.kpi.status")}</p>
                    <div className="pt-0.5">
                      {allGaps.length === 0 ? (
                        <Badge variant="accent">
                          <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                          {t("netWorth.status.complete")}
                        </Badge>
                      ) : (
                        <Badge variant="warn">
                          <AlertTriangle className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                          {t("netWorth.status.gaps", { count: allGaps.length })}
                        </Badge>
                      )}
                    </div>
                  </div>
                  {activeRuns[0] ? (
                    <p className="mt-2 text-xs text-[var(--tr-fg-muted)]">
                      {t("netWorth.kpi.generation", { gen: activeRuns[0].generation })}
                    </p>
                  ) : null}
                </Card>
              </div>

              <Card>
                <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2">
                    <TrendingUp className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
                    <div>
                      <CardTitle>{t("netWorth.chart.title")}</CardTitle>
                      <CardDescription>
                        {firstDay?.day} — {latestDay.day}
                      </CardDescription>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {RANGE_OPTIONS.map((opt) => (
                      <Button
                        key={opt}
                        variant={range === opt ? "primary" : "secondary"}
                        size="sm"
                        aria-pressed={range === opt}
                        onClick={() => setRange(opt)}
                      >
                        {t(`netWorth.ranges.${opt}`)}
                      </Button>
                    ))}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  {allGaps.length > 0 ? (
                    <div
                      role="status"
                      data-testid="net-worth-chart-gaps-notice"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
                    >
                      <span>
                        {t("netWorth.chart.partialNotice", {
                          instruments: groupedGaps.length,
                          gaps: allGaps.length,
                        })}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setActiveTab("diagnostics")}
                      >
                        {t("netWorth.tabs.diagnostics")}
                      </Button>
                    </div>
                  ) : null}
                  {visibleDays.length < 2 ? (
                    <div
                      data-testid="net-worth-chart-insufficient"
                      className="rounded-[var(--tr-radius-sm)] border border-dashed border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-4 py-8 text-center text-sm text-[var(--tr-fg-muted)]"
                    >
                      {t("netWorth.chart.insufficientHistory")}
                    </div>
                  ) : (
                    <div
                      ref={setChartHost}
                      className="h-[288px] w-full overflow-hidden"
                      data-testid="net-worth-chart"
                    />
                  )}
                  <div
                    className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2 text-xs text-[var(--tr-fg-muted)]"
                    data-testid="net-worth-chart-caption"
                  >
                    <span>{t("netWorth.chart.includesContributionsNote")}</span>
                    <a
                      href="https://www.tradingview.com/lightweight-charts/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 hover:underline"
                    >
                      {t("netWorth.chart.attribution")}
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  </div>
                </CardContent>
              </Card>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Card className="p-4">
                  <div className="space-y-1">
                    <p className="tr-muted text-xs">{t("netWorth.kpi.twr")}</p>
                    <div
                      className="flex flex-wrap items-center gap-2 text-xl font-bold tabular-nums text-[var(--tr-fg)]"
                      data-testid="net-worth-kpi-twr"
                    >
                      <span>
                        {perf?.twr.bps !== null && perf?.twr.bps !== undefined
                          ? formatReturnBps(perf.twr.bps, fmtLocale)
                          : "—"}
                      </span>
                      {perf?.twr.warning ? (
                        <Badge variant="warn" data-testid="net-worth-twr-warning">
                          <AlertTriangle className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                          {t(`netWorth.perfWarn.${perf.twr.warning}`)}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {perf
                        ? t("netWorth.kpi.twrSub", { count: perf.twr.periodsCount })
                        : t("netWorth.kpi.unavailable")}
                    </p>
                  </div>
                </Card>

                <Card className="p-4">
                  <div className="space-y-1">
                    <p className="tr-muted text-xs">{t("netWorth.kpi.xirr")}</p>
                    <div
                      className="flex flex-wrap items-center gap-2 text-xl font-bold tabular-nums text-[var(--tr-fg)]"
                      data-testid="net-worth-kpi-xirr"
                    >
                      <span>
                        {perf?.xirr.bps !== null && perf?.xirr.bps !== undefined
                          ? formatReturnBps(perf.xirr.bps, fmtLocale)
                          : "—"}
                      </span>
                      {perf?.xirr.warning ? (
                        <Badge
                          variant={
                            perf.xirr.warning === "MULTIPLE_SIGN_CHANGES" ? "danger" : "warn"
                          }
                          data-testid="net-worth-xirr-warning"
                        >
                          <AlertTriangle className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                          {t(`netWorth.perfWarn.${perf.xirr.warning}`)}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {perf
                        ? t("netWorth.kpi.xirrSub", {
                            flows: perf.externalFlowsCount,
                            transfers: perf.excludedTransfersCount,
                          })
                        : t("netWorth.kpi.unavailable")}
                    </p>
                  </div>
                </Card>
              </div>

              <Card>
                <CardHeader>
                  <CardTitle>{t("netWorth.breakdown.title")}</CardTitle>
                  <CardDescription>{latestDay.day}</CardDescription>
                </CardHeader>
                <CardContent>
                  {(() => {
                    const breakdownStatus = evaluateWealthHubStatus({
                      latestDay,
                      sameCurrencyCashTotal: null,
                      investmentsModuleEnabled: true,
                      netWorthError: false,
                    });
                    const renderValuedAmount = (
                      minorStr: string,
                      tileState: "valued" | "partial" | "unvalued",
                      cellKey: string,
                    ) => (
                      <>
                        <dd
                          className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)] sm:text-base"
                          data-testid={`net-worth-breakdown-${cellKey}-value`}
                        >
                          {tileState === "unvalued" ? (
                            <span className="text-[var(--tr-fg-muted)]">—</span>
                          ) : (
                            <MoneyAmount>
                              {formatMinorMoney(
                                minorStr,
                                displayCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          )}
                        </dd>
                        {tileState === "unvalued" ? (
                          <p
                            className="mt-1 text-xs font-medium text-[var(--tr-warn-fg)]"
                            data-testid={`net-worth-breakdown-${cellKey}-status`}
                          >
                            {t("netWorth.breakdown.unvalued")}
                          </p>
                        ) : tileState === "partial" ? (
                          <p
                            className="mt-1 text-xs font-medium text-[var(--tr-warn-fg)]"
                            data-testid={`net-worth-breakdown-${cellKey}-status`}
                          >
                            {t("netWorth.breakdown.partial")}
                          </p>
                        ) : null}
                      </>
                    );
                    return (
                  <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.cash")}
                      </dt>
                      {renderValuedAmount(
                        latestDay.cashMinor,
                        breakdownStatus.tileStates.accounts,
                        "cash",
                      )}
                    </div>
                    <div
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      data-testid="net-worth-broker-cell"
                    >
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.broker")}
                      </dt>
                      {renderValuedAmount(
                        latestDay.brokerMinor,
                        breakdownStatus.tileStates.investments,
                        "broker",
                      )}
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3" data-testid="net-worth-wallet-cell">
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.wallet")}
                      </dt>
                      <dd className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)] sm:text-base">
                        {latestDay.walletMinor !== null ? (
                          <MoneyAmount>
                            {formatMinorMoney(
                              latestDay.walletMinor,
                              displayCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        ) : (
                          "—"
                        )}
                      </dd>
                      {latestDay.walletMinor === null ? (
                        <p className="mt-1 text-xs text-[var(--tr-fg-muted)]">
                          {t("netWorth.breakdown.walletUnobserved")}
                        </p>
                      ) : null}
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.manualCrypto")}
                      </dt>
                      {renderValuedAmount(
                        latestDay.manualCryptoMinor,
                        breakdownStatus.tileStates.crypto,
                        "manual-crypto",
                      )}
                    </div>
                    <div
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      data-testid="net-worth-metals-cell"
                    >
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.metals")}
                      </dt>
                      {renderValuedAmount(
                        latestDay.metalsMinor,
                        breakdownStatus.tileStates.metals,
                        "metals",
                      )}
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.property")}
                      </dt>
                      {renderValuedAmount(
                        latestDay.propertyMinor,
                        breakdownStatus.tileStates.property,
                        "property",
                      )}
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.bonds")}
                      </dt>
                      {renderValuedAmount(
                        latestDay.bondsMinor,
                        breakdownStatus.tileStates.bonds,
                        "bonds",
                      )}
                    </div>
                    <div
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      data-testid="net-worth-receivables-cell"
                    >
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.receivables")}
                      </dt>
                      <MoneyAmount as="dd" className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)] sm:text-base">
                        {formatMinorMoney(
                          latestDay.receivablesMinor ?? "0",
                          displayCurrency,
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.loans")}
                      </dt>
                      <MoneyAmount as="dd" className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)] sm:text-base">
                        {formatMinorMoney(latestDay.loansMinor, displayCurrency, fmtLocale)}
                      </MoneyAmount>
                    </div>
                    <div
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      data-testid="net-worth-payables-cell"
                    >
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("netWorth.breakdown.payables")}
                      </dt>
                      <MoneyAmount as="dd" className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)] sm:text-base">
                        {formatMinorMoney(
                          latestDay.payablesMinor ?? "0",
                          displayCurrency,
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </div>
                  </dl>
                    );
                  })()}
                </CardContent>
              </Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="daily" className="space-y-4">
          {recentRows.length === 0 ? (
            <StatePanel
              state="empty"
              title={t("netWorth.emptyTitle")}
              description={t("netWorth.emptyDescription")}
            />
          ) : (
            <Card>
              <CardHeader>
                <CardTitle>{t("netWorth.table.title")}</CardTitle>
                <CardDescription>
                  {firstDay?.day} — {latestDay?.day}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {/* Mobile stacked cards (<640px) — zero horizontal scroll */}
                <div className="space-y-2.5 sm:hidden" data-testid="net-worth-daily-mobile-cards">
                  {recentRows.map((row) => (
                    <div
                      key={row.day}
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-1.5"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-mono font-semibold text-[var(--tr-fg)]">
                          {row.day}
                        </span>
                        <MoneyAmount className="text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                          {formatMinorMoney(row.totalMinor, displayCurrency, fmtLocale)}
                        </MoneyAmount>
                      </div>
                      <dl className="grid grid-cols-3 gap-2 tabular-nums">
                        <div>
                          <dt className="tr-muted">{t("netWorth.kpi.assets")}</dt>
                          <dd>
                            <MoneyAmount>
                              {formatMinorMoney(row.assetsMinor, displayCurrency, fmtLocale)}
                            </MoneyAmount>
                          </dd>
                        </div>
                        <div>
                          <dt className="tr-muted">{t("netWorth.kpi.liabilities")}</dt>
                          <dd>
                            <MoneyAmount>
                              {formatMinorMoney(row.liabilitiesMinor, displayCurrency, fmtLocale)}
                            </MoneyAmount>
                          </dd>
                        </div>
                        <div className="text-right">
                          <dt className="tr-muted">{t("netWorth.breakdown.wallet")}</dt>
                          <dd>
                            {row.walletMinor !== null ? (
                              <MoneyAmount>
                                {formatMinorMoney(row.walletMinor, displayCurrency, fmtLocale)}
                              </MoneyAmount>
                            ) : (
                              "—"
                            )}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  ))}
                </div>

                {/* Desktop table (>=640px) */}
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full text-left text-sm">
                    <caption className="sr-only">{t("netWorth.table.title")}</caption>
                    <thead>
                      <tr className="border-b border-[var(--tr-border)] text-xs text-[var(--tr-fg-muted)]">
                        <th scope="col" className="py-2 pr-4 font-medium">
                          {t("netWorth.table.day")}
                        </th>
                        <th scope="col" className="py-2 pr-4 text-right font-medium">
                          {t("netWorth.kpi.assets")}
                        </th>
                        <th scope="col" className="py-2 pr-4 text-right font-medium">
                          {t("netWorth.kpi.liabilities")}
                        </th>
                        <th scope="col" className="py-2 pr-4 text-right font-medium">
                          {t("netWorth.breakdown.wallet")}
                        </th>
                        <th scope="col" className="py-2 text-right font-medium">
                          {t("netWorth.kpi.total")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {recentRows.map((row) => (
                        <tr key={row.day} className="border-b border-[var(--tr-border)] last:border-b-0">
                          <th scope="row" className="py-2 pr-4 font-mono text-xs font-normal">
                            {row.day}
                          </th>
                          <td className="py-2 pr-4 text-right tabular-nums">
                            <MoneyAmount>
                              {formatMinorMoney(row.assetsMinor, displayCurrency, fmtLocale)}
                            </MoneyAmount>
                          </td>
                          <td className="py-2 pr-4 text-right tabular-nums">
                            <MoneyAmount>
                              {formatMinorMoney(
                                row.liabilitiesMinor,
                                displayCurrency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </td>
                          <td className="py-2 pr-4 text-right tabular-nums">
                            {row.walletMinor !== null ? (
                              <MoneyAmount>
                                {formatMinorMoney(row.walletMinor, displayCurrency, fmtLocale)}
                              </MoneyAmount>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="py-2 text-right font-medium tabular-nums">
                            <MoneyAmount>
                              {formatMinorMoney(row.totalMinor, displayCurrency, fmtLocale)}
                            </MoneyAmount>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        {portfolioPlanningEnabled ? (
          <TabsContent value="fire" className="space-y-4">
            <React.Suspense
              fallback={
                <StatePanel
                  state="loading"
                  testId="fire-lazy-loading"
                  title={t("netWorth.loadingTitle")}
                  description={t("netWorth.loadingDescription")}
                />
              }
            >
              <FirePanel
                locale={locale}
                baseCurrency={baseCurrency}
                suggestedLiquidMinor={suggestedLiquidMinor}
              />
            </React.Suspense>
          </TabsContent>
        ) : null}

        <TabsContent value="diagnostics" className="space-y-4">
          {dataHealthEnabled && onOpenDataHealth ? (
            <React.Suspense fallback={null}>
              <DataHealthInlineCard
                view={view}
                report="net_worth"
                onOpenDataHealth={onOpenDataHealth}
                onNavigate={onNavigate}
              />
            </React.Suspense>
          ) : null}

          {groupedGaps.length === 0 ? (
            <StatePanel
              state="empty"
              title={t("netWorth.status.complete")}
              description={t("netWorth.gaps.noneDescription")}
            />
          ) : (
            <Card data-testid="net-worth-grouped-gaps">
              <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle>{t("netWorth.gaps.title")}</CardTitle>
                  <CardDescription>
                    {t("netWorth.gaps.groupedDescription", {
                      instruments: groupedGaps.length,
                      count: allGaps.length,
                    })}
                  </CardDescription>
                </div>
                {onNavigate ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onNavigate("/valuations")}
                  >
                    {t("netWorth.gaps.fixInValuations")}
                  </Button>
                ) : null}
              </CardHeader>
              <CardContent>
                <ul className="space-y-2 text-sm">
                  {groupedGaps.map((group) => (
                    <li
                      key={group.key}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2.5"
                    >
                      <div className="space-y-0.5">
                        <span className="font-medium text-[var(--tr-fg)]">
                          {group.instrument} ({group.currency})
                        </span>
                        <p className="text-xs text-[var(--tr-fg-muted)]">
                          {group.firstDay === group.lastDay
                            ? group.firstDay
                            : `${group.firstDay} — ${group.lastDay}`}
                          {group.lastKnownDay
                            ? ` · ${t("netWorth.gaps.lastKnown", { day: group.lastKnownDay })}`
                            : ""}
                        </p>
                      </div>
                      <Badge variant="warn">
                        {t("netWorth.gaps.daysMissing", { count: group.daysCount })}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
