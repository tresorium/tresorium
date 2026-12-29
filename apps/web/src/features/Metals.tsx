import {
  currencyScale,
  isControlledCurrency,
  METAL_FORMS,
  type MetalDisplayUnit,
  type MetalForm,
  minor,
  normalizeCurrency,
  parsePositiveDecimalToRatio,
  percentTextToSpreadBps,
  PRECIOUS_METAL_CODES,
  type PreciousMetalCode,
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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AreaSeries,
  ColorType,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import {
  Archive,
  Coins,
  ExternalLink,
  Landmark,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Scale,
  TrendingUp,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { readChartThemeColors } from "./analyticsClient.js";
import {
  buildChartSeriesPoints,
  buildMetalsErrorKey,
  buildMetalsOverviewQueryParams,
  extractApiErrorCode,
  formatDecimalText,
  hexOrRgbWithAlpha,
  type MetalLotDto,
  type MetalMoneyDto,
  type MetalsOverviewResponseDto,
  resolveMetalsOverviewViewActive,
  resolveMetalsPollIntervalMs,
  selectActiveMetalSeries,
} from "./metalsChartUtils.js";

export interface MetalsProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly investmentsModuleEnabled: boolean;
  readonly onOpenSetup: () => void;
  readonly onNavigate?: (path: string) => void;
}

const CONTROL_INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function buildIdempotencyKey(prefix: string): string {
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
  const body = (await res.json()) as { csrfToken?: string };
  if (typeof body.csrfToken !== "string" || body.csrfToken.length === 0) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  return body.csrfToken;
}

function formatMoneyDto(money: MetalMoneyDto, fmtLocale: string): string {
  return formatMoney(
    { minor: BigInt(money.minor), currency: money.currency },
    fmtLocale,
  );
}

function minorBigIntToInputText(minorVal: bigint, currency: string): string {
  const safeScale = isControlledCurrency(currency) ? currencyScale(currency) : 2;
  const neg = minorVal < 0n;
  const abs = neg ? -minorVal : minorVal;
  if (safeScale === 0) {
    return `${neg ? "-" : ""}${abs.toString(10)}`;
  }
  const factor = 10n ** BigInt(safeScale);
  const whole = abs / factor;
  const frac = (abs % factor).toString(10).padStart(safeScale, "0");
  return `${neg ? "-" : ""}${whole.toString(10)}.${frac}`;
}

function spreadBpsToPercentText(spreadBps: string): string {
  const bps = Number(spreadBps);
  if (!Number.isFinite(bps) || bps <= 0) return "0";
  const pct = (bps / 100).toFixed(2);
  return pct.replace(/\.?0+$/, "");
}

function todayIsoDay(): string {
  return new Date().toISOString().slice(0, 10);
}

export function Metals({
  locale,
  baseCurrency,
  view,
  investmentsModuleEnabled,
  onOpenSetup,
  onNavigate,
}: MetalsProps) {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [displayUnit, setDisplayUnit] = useState<MetalDisplayUnit>("g");
  const [displayCurrency, setDisplayCurrency] = useState<string>(baseCurrency);
  const [selectedMetal, setSelectedMetal] = useState<PreciousMetalCode>("XAU");
  const [selectedSeriesVisibility, setSelectedSeriesVisibility] =
    useState<Visibility | null>(null);
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);

  const [overview, setOverview] = useState<MetalsOverviewResponseDto | null>(
    null,
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [lotDialogOpen, setLotDialogOpen] = useState<boolean>(false);
  const [editingLot, setEditingLot] = useState<MetalLotDto | null>(null);
  const [savingLot, setSavingLot] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [lotVisibility, setLotVisibility] = useState<Visibility>("shared");
  const [lotMetalCode, setLotMetalCode] = useState<PreciousMetalCode>("XAU");
  const [lotForm, setLotForm] = useState<MetalForm>("coin");
  const [lotName, setLotName] = useState<string>("");
  const [lotUnits, setLotUnits] = useState<string>("1");
  const [lotGrossWeight, setLotGrossWeight] = useState<string>("31.1034768");
  const [lotGrossUnit, setLotGrossUnit] = useState<MetalDisplayUnit>("g");
  const [lotPurity, setLotPurity] = useState<string>("999.9");
  const [lotAcquiredOn, setLotAcquiredOn] = useState<string>(todayIsoDay);
  const [lotCostAmount, setLotCostAmount] = useState<string>("12000.00");
  const [lotCostCurrency, setLotCostCurrency] = useState<string>(baseCurrency);
  const [lotSpreadPercent, setLotSpreadPercent] = useState<string>("2");
  const [lotNotes, setLotNotes] = useState<string>("");

  const [archiveTarget, setArchiveTarget] = useState<MetalLotDto | null>(null);
  const [archiving, setArchiving] = useState<boolean>(false);

  const [chartHost, setChartHost] = useState<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);
  const areaSeriesRef = useRef<ISeriesApi<"Area"> | null>(null);

  const metalsSignals = useMemo<readonly TresoSignalId[]>(() => {
    if (!investmentsModuleEnabled || loading || loadError || !overview) {
      return [];
    }
    const out: TresoSignalId[] = [];
    if (overview.lots.length === 0) {
      out.push("metals_no_lots");
    }
    if (
      overview.nbpGold.latestQuote === null ||
      overview.series.some((s) => s.spotQuote === null)
    ) {
      out.push("metals_missing_gold_quote");
    }
    return out;
  }, [investmentsModuleEnabled, loading, loadError, overview]);

  useTresoScreen({
    screenId: "metals",
    subTab:
      overview && overview.lots.length > 0
        ? "lots"
        : overview?.nbpGold.latestQuote
          ? "prices"
          : "chart",
    realSignals: metalsSignals,
    dataState: !investmentsModuleEnabled
      ? "disabled"
      : loading
        ? "loading"
        : loadError
          ? "error"
          : "ready",
  });

  useEffect(() => {
    setDisplayCurrency(baseCurrency);
    setLotCostCurrency(baseCurrency);
  }, [baseCurrency]);

  const currencyChoices = useMemo(() => {
    const items = new Set<string>([baseCurrency, "PLN", "USD", "EUR"]);
    return [...items].filter((code) => isControlledCurrency(code));
  }, [baseCurrency]);

  const loadOverview = useCallback(
    async (options?: {
      readonly background?: boolean;
      readonly signal?: AbortSignal;
    }) => {
      if (!investmentsModuleEnabled) return;
      const isBg = options?.background === true;
      if (isBg) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);

      try {
        const visibilityState =
          typeof document !== "undefined"
            ? document.visibilityState
            : "visible";
        const qs = buildMetalsOverviewQueryParams({
          view,
          unit: displayUnit,
          currency: displayCurrency,
          metal: selectedMetal,
          includeArchived,
          viewActive: resolveMetalsOverviewViewActive(visibilityState),
          visibilityState,
        });
        const res = await fetch(`/api/v1/metals/overview?${qs.toString()}`, {
          credentials: "include",
          cache: "no-store",
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        if (options?.signal?.aborted) return;
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          setLoadError(
            t(buildMetalsErrorKey(extractApiErrorCode(errBody), res.status)),
          );
          return;
        }
        const body = (await res.json()) as MetalsOverviewResponseDto;
        setOverview(body);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadError(t("metals.errors.generic"));
      } finally {
        if (!options?.signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      displayCurrency,
      displayUnit,
      includeArchived,
      investmentsModuleEnabled,
      selectedMetal,
      t,
      view,
    ],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadOverview({ signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [loadOverview]);

  const [tabVisible, setTabVisible] = useState<boolean>(() =>
    typeof document === "undefined"
      ? true
      : document.visibilityState !== "hidden",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      const nextVisible = document.visibilityState !== "hidden";
      setTabVisible(nextVisible);
      if (nextVisible) {
        void loadOverview({ background: true });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadOverview]);

  useEffect(() => {
    if (!investmentsModuleEnabled || !tabVisible || !overview) return;
    const intervalMs = resolveMetalsPollIntervalMs(
      overview.recommendedPollIntervalSeconds,
      "visible",
    );
    if (intervalMs === null) return;
    const timer = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void loadOverview({ background: true });
    }, intervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [
    investmentsModuleEnabled,
    loadOverview,
    overview?.recommendedPollIntervalSeconds,
    tabVisible,
  ]);

  const { activeSeries, matchingScopes } = useMemo(
    () =>
      selectActiveMetalSeries(
        overview?.series ?? [],
        selectedMetal,
        selectedSeriesVisibility,
      ),
    [overview, selectedMetal, selectedSeriesVisibility],
  );

  useEffect(() => {
    if (
      selectedSeriesVisibility !== null &&
      !matchingScopes.includes(selectedSeriesVisibility)
    ) {
      setSelectedSeriesVisibility(matchingScopes[0] ?? null);
    }
  }, [matchingScopes, selectedSeriesVisibility]);

  const chartPoints = useMemo(
    () => buildChartSeriesPoints(activeSeries?.history ?? []),
    [activeSeries?.history],
  );

  const applyChartTheme = useCallback(() => {
    const chart = chartInstanceRef.current;
    const series = areaSeriesRef.current;
    if (!chart || !series) return;
    const colors = readChartThemeColors();
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: colors.surface },
        textColor: colors.fgMuted,
        fontFamily: colors.fontSans,
        attributionLogo: false,
      },
      grid: {
        vertLines: {
          color: hexOrRgbWithAlpha(colors.border, 0.35, "rgba(148,163,184,0.2)"),
        },
        horzLines: {
          color: hexOrRgbWithAlpha(colors.border, 0.35, "rgba(148,163,184,0.2)"),
        },
      },
      rightPriceScale: {
        borderColor: colors.border,
      },
      timeScale: {
        borderColor: colors.border,
      },
    });
    series.applyOptions({
      lineColor: colors.accent,
      topColor: hexOrRgbWithAlpha(colors.accent, 0.32, "rgba(4,120,87,0.32)"),
      bottomColor: hexOrRgbWithAlpha(colors.accent, 0.02, "rgba(4,120,87,0.02)"),
    });
  }, []);

  useEffect(() => {
    const container = chartHost;
    if (!container || !investmentsModuleEnabled) return;

    const colors = readChartThemeColors();
    const chart = createChart(container, {
      width: Math.max(240, container.clientWidth || 640),
      height: Math.max(220, container.clientHeight || 288),
      layout: {
        background: { type: ColorType.Solid, color: colors.surface },
        textColor: colors.fgMuted,
        fontFamily: colors.fontSans,
        attributionLogo: false,
      },
      grid: {
        vertLines: {
          color: hexOrRgbWithAlpha(colors.border, 0.35, "rgba(148,163,184,0.2)"),
        },
        horzLines: {
          color: hexOrRgbWithAlpha(colors.border, 0.35, "rgba(148,163,184,0.2)"),
        },
      },
      rightPriceScale: {
        borderColor: colors.border,
      },
      timeScale: {
        borderColor: colors.border,
      },
      localization: {
        locale: fmtLocale,
      },
    });

    const series = chart.addSeries(AreaSeries, {
      lineColor: colors.accent,
      topColor: hexOrRgbWithAlpha(colors.accent, 0.32, "rgba(4,120,87,0.32)"),
      bottomColor: hexOrRgbWithAlpha(colors.accent, 0.02, "rgba(4,120,87,0.02)"),
      lineWidth: 2,
    });

    chartInstanceRef.current = chart;
    areaSeriesRef.current = series;

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const nextWidth = Math.floor(entry.contentRect.width);
            const nextHeight = Math.floor(entry.contentRect.height);
            if (nextWidth > 0 && nextHeight > 0) {
              chart.resize(nextWidth, nextHeight);
            }
          })
        : null;
    resizeObserver?.observe(container);

    const mutationObserver =
      typeof MutationObserver !== "undefined" &&
      typeof document !== "undefined"
        ? new MutationObserver(() => {
            applyChartTheme();
          })
        : null;
    if (mutationObserver && typeof document !== "undefined") {
      mutationObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "data-appearance"],
      });
    }

    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      chartInstanceRef.current = null;
      areaSeriesRef.current = null;
      chart.remove();
    };
  }, [applyChartTheme, chartHost, fmtLocale, investmentsModuleEnabled]);

  useEffect(() => {
    const chart = chartInstanceRef.current;
    const series = areaSeriesRef.current;
    if (!chart || !series) return;
    series.setData(
      chartPoints.map((pt) => ({ time: pt.time as Time, value: pt.value })),
    );
    if (chartPoints.length > 0) {
      chart.timeScale().fitContent();
    }
  }, [chartHost, chartPoints]);

  const openCreateDialog = () => {
    setEditingLot(null);
    setLotVisibility("shared");
    setLotMetalCode(selectedMetal);
    setLotForm("coin");
    setLotName("");
    setLotUnits("1");
    setLotGrossWeight(displayUnit === "oz" ? "1" : "31.1034768");
    setLotGrossUnit(displayUnit);
    setLotPurity("999.9");
    setLotAcquiredOn(todayIsoDay());
    setLotCostAmount("");
    setLotCostCurrency(displayCurrency);
    setLotSpreadPercent("2");
    setLotNotes("");
    setFormError(null);
    setLotDialogOpen(true);
  };

  const openEditDialog = (lot: MetalLotDto) => {
    setEditingLot(lot);
    setLotVisibility(lot.visibility);
    setLotMetalCode(lot.metalCode);
    setLotForm(lot.form);
    setLotName(lot.name);
    setLotUnits(String(lot.units));
    setLotGrossWeight(lot.unitGrossGramsDecimal);
    setLotGrossUnit("g");
    setLotPurity(lot.purityPerMilleDecimal);
    setLotAcquiredOn(lot.acquiredOn);
    setLotCostAmount(
      minorBigIntToInputText(BigInt(lot.cost.minor), lot.cost.currency),
    );
    setLotCostCurrency(lot.cost.currency);
    setLotSpreadPercent(spreadBpsToPercentText(lot.spreadBps));
    setLotNotes(lot.notes ?? "");
    setFormError(null);
    setLotDialogOpen(true);
  };

  const handleSaveLot = async () => {
    setFormError(null);
    let costMinorStr: string;
    let spreadBpsNum: number;
    let unitsNum: number;
    let cleanCostCurrency: string;

    try {
      const normalizedCostText = lotCostAmount.trim().replace(/,/g, ".");
      cleanCostCurrency = normalizeCurrency(lotCostCurrency);
      const parsedMinor = minor(normalizedCostText, cleanCostCurrency);
      if (parsedMinor < 0n) {
        setFormError(t("metals.errors.invalidLot"));
        return;
      }
      costMinorStr = parsedMinor.toString(10);

      unitsNum = Number.parseInt(lotUnits.trim(), 10);
      if (!Number.isSafeInteger(unitsNum) || unitsNum < 1) {
        setFormError(t("metals.errors.invalidLot"));
        return;
      }

      parsePositiveDecimalToRatio(lotGrossWeight, 12);
      const parsedPurity = parsePositiveDecimalToRatio(lotPurity, 6);
      if (parsedPurity.n > parsedPurity.d * 1000n) {
        setFormError(t("metals.errors.invalidLot"));
        return;
      }
      spreadBpsNum = Number(percentTextToSpreadBps(lotSpreadPercent || "0"));
    } catch {
      setFormError(t("metals.errors.invalidLot"));
      return;
    }

    if (!lotName.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(lotAcquiredOn.trim())) {
      setFormError(t("metals.errors.invalidLot"));
      return;
    }

    setSavingLot(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const basePayload = {
        metalCode: lotMetalCode,
        name: lotName.trim(),
        form: lotForm,
        units: unitsNum,
        grossWeight: lotGrossWeight.trim().replace(/,/g, "."),
        grossUnit: lotGrossUnit,
        purityPerMille: lotPurity.trim().replace(/,/g, "."),
        acquiredOn: lotAcquiredOn.trim(),
        cost: { minor: costMinorStr, currency: cleanCostCurrency },
        spreadBps: spreadBpsNum,
        notes: lotNotes.trim().length > 0 ? lotNotes.trim() : null,
      };

      const res = editingLot
        ? await fetch(`/api/v1/metals/lots/${editingLot.id}`, {
            method: "PATCH",
            credentials: "include",
            cache: "no-store",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": buildIdempotencyKey("metal-lot-patch"),
            },
            body: JSON.stringify(basePayload),
          })
        : await fetch("/api/v1/metals/lots", {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": buildIdempotencyKey("metal-lot-create"),
            },
            body: JSON.stringify({
              ...basePayload,
              visibility: lotVisibility,
            }),
          });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        setFormError(
          t(buildMetalsErrorKey(extractApiErrorCode(errBody), res.status)),
        );
        return;
      }

      setLotDialogOpen(false);
      await loadOverview({ background: true });
    } catch {
      setFormError(t("metals.errors.generic"));
    } finally {
      setSavingLot(false);
    }
  };

  const handleConfirmArchive = async () => {
    if (!archiveTarget) return;
    setActionError(null);
    setArchiving(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/metals/lots/${archiveTarget.id}`, {
        method: "DELETE",
        credentials: "include",
        cache: "no-store",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": buildIdempotencyKey("metal-lot-archive"),
        },
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        setActionError(
          t(buildMetalsErrorKey(extractApiErrorCode(errBody), res.status)),
        );
        return;
      }
      setArchiveTarget(null);
      await loadOverview({ background: true });
    } catch {
      setActionError(t("metals.errors.generic"));
    } finally {
      setArchiving(false);
    }
  };

  if (!investmentsModuleEnabled) {
    return (
      <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6">
        <StatePanel
          state="empty"
          testId="metals-module-disabled"
          title={t("metals.disabled.title")}
          description={t("metals.disabled.description")}
          action={
            <Button type="button" variant="primary" onClick={onOpenSetup}>
              {t("metals.disabled.action")}
            </Button>
          }
        />
      </div>
    );
  }

  const summary = overview?.summary ?? null;
  const activeUnitLabel = displayUnit === "oz" ? "t oz" : "g";

  return (
    <div
      className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6"
      data-testid="metals-page"
    >
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[var(--tr-fg)]">
            {t("metals.title")}
          </h1>
          <p className="mt-1 text-sm text-[var(--tr-fg-muted)]">
            {t("metals.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onNavigate ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => onNavigate("/valuations")}
                data-testid="metals-open-valuations-btn"
              >
                <TrendingUp className="mr-1.5 h-4 w-4" aria-hidden="true" />
                {t("metals.actions.updateValuations")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onNavigate("/connections")}
                data-testid="metals-open-connections-btn"
              >
                <Plug className="mr-1.5 h-4 w-4" aria-hidden="true" />
                {t("metals.actions.openConnections")}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading || refreshing}
            onClick={() => {
              void loadOverview({ background: true });
            }}
            data-testid="metals-refresh-btn"
          >
            <RefreshCw
              className={`mr-1.5 h-4 w-4 ${refreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {refreshing ? t("metals.refreshing") : t("metals.refresh")}
          </Button>
          {overview?.canWrite && (
            <Button
              type="button"
              size="sm"
              onClick={openCreateDialog}
              data-testid="metals-add-lot-btn"
            >
              <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
              {t("metals.addLot")}
            </Button>
          )}
        </div>
      </header>

      {(loadError || actionError) && (
        <StatePanel
          state="error"
          testId="metals-error-banner"
          title={loadError ?? actionError ?? t("metals.errors.generic")}
          action={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                void loadOverview();
              }}
            >
              {t("common.retry")}
            </Button>
          }
        />
      )}

      {overview && !overview.canWrite && (
        <Card data-testid="metals-viewer-notice">
          <CardContent className="pt-4 text-sm text-[var(--tr-fg-muted)]">
            {t("metals.lots.viewerNotice")}
          </CardContent>
        </Card>
      )}

      {/* Portfolio Valuation Summary FIRST (compact 2-col on mobile; Cost vs Spot vs Buyback) */}
      {summary && (
        <section
          aria-label={t("metals.summary.byMetalTitle")}
          className="grid grid-cols-2 gap-3 sm:grid-cols-3"
          data-testid="metals-summary-cards"
        >
          <Card>
            <CardContent className="pt-4">
              <p className="tr-muted text-xs font-medium">
                {t("metals.summary.spotLabel")}
              </p>
              <MoneyAmount
                as="p"
                className="tr-mono mt-1 text-lg font-bold text-[var(--tr-fg)] sm:text-xl"
              >
                {summary.totalSpotMinor !== null
                  ? formatMoneyDto(
                      {
                        minor: summary.totalSpotMinor,
                        currency: summary.displayCurrency,
                      },
                      fmtLocale,
                    )
                  : t("metals.summary.fxOrQuoteMissing")}
              </MoneyAmount>
              <p className="tr-mono mt-1 text-xs text-[var(--tr-fg-muted)]">
                {summary.spotGainLossMinor !== null ? (
                  <>
                    <MoneyAmount>
                      {formatMoneyDto(
                        {
                          minor: summary.spotGainLossMinor,
                          currency: summary.displayCurrency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>{" "}
                    {t("metals.summary.spotGainLabel")}
                  </>
                ) : (
                  "—"
                )}
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="pt-4">
              <p className="tr-muted text-xs font-medium">
                {t("metals.summary.costLabel")}
              </p>
              <MoneyAmount
                as="p"
                className="tr-mono mt-1 text-lg font-bold text-[var(--tr-fg)] sm:text-xl"
              >
                {summary.totalCostMinor !== null
                  ? formatMoneyDto(
                      {
                        minor: summary.totalCostMinor,
                        currency: summary.displayCurrency,
                      },
                      fmtLocale,
                    )
                  : t("metals.summary.fxOrQuoteMissing")}
              </MoneyAmount>
              <p className="mt-1 text-xs text-[var(--tr-fg-muted)]">
                {t("metals.summary.lotsCount", {
                  valued: summary.valuedLotCount,
                  total: summary.lotCount,
                })}
              </p>
            </CardContent>
          </Card>

          <Card className="col-span-2 sm:col-span-1">
            <CardContent className="pt-4">
              <p className="tr-muted text-xs font-medium">
                {t("metals.summary.buybackLabel")}
              </p>
              <MoneyAmount
                as="p"
                className="tr-mono mt-1 text-lg font-bold text-[var(--tr-fg)] sm:text-xl"
              >
                {summary.totalBuybackMinor !== null
                  ? formatMoneyDto(
                      {
                        minor: summary.totalBuybackMinor,
                        currency: summary.displayCurrency,
                      },
                      fmtLocale,
                    )
                  : t("metals.summary.fxOrQuoteMissing")}
              </MoneyAmount>
              <p className="tr-mono mt-1 text-xs text-[var(--tr-fg-muted)]">
                {summary.buybackGainLossMinor !== null &&
                summary.totalSpreadCostMinor !== null ? (
                  <>
                    <MoneyAmount>
                      {formatMoneyDto(
                        {
                          minor: summary.buybackGainLossMinor,
                          currency: summary.displayCurrency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>{" "}
                    {t("metals.summary.buybackGainLabel")} · −
                    <MoneyAmount>
                      {formatMoneyDto(
                        {
                          minor: summary.totalSpreadCostMinor,
                          currency: summary.displayCurrency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>
                  </>
                ) : (
                  "—"
                )}
              </p>
            </CardContent>
          </Card>
        </section>
      )}

      {/* Pure mass breakdown by metal */}
      {summary && summary.totalsByMetal.some((m) => m.pureGramsDecimal !== "0") && (
        <Card data-testid="metals-by-metal-card">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              {t("metals.summary.byMetalTitle")}
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {summary.totalsByMetal
              .filter((m) => m.pureGramsDecimal !== "0")
              .map((row) => (
                <div
                  key={row.metalCode}
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-[var(--tr-fg)]">
                      {t(`metals.metalNames.${row.metalCode}`)}
                    </span>
                    <Badge variant="outline">{row.metalCode}</Badge>
                  </div>
                  <p className="tr-mono mt-1.5 text-sm font-medium text-[var(--tr-fg)]">
                    {formatDecimalText(row.pureGramsDecimal, fmtLocale, 2)} g
                  </p>
                  <p className="tr-mono text-xs text-[var(--tr-fg-muted)]">
                    {formatDecimalText(row.pureTroyOuncesDecimal, fmtLocale, 4)}{" "}
                    t oz
                  </p>
                </div>
              ))}
          </CardContent>
        </Card>
      )}

      {/* Lots Section ABOVE Filters & Empty Chart */}
      <section className="space-y-4" data-testid="metals-lots-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-[var(--tr-fg)]">
              {t("metals.lots.title")}
            </h2>
            <p className="text-sm text-[var(--tr-fg-muted)]">
              {t("metals.lots.description")}
            </p>
          </div>
        </div>

        {loading && !overview ? (
          <StatePanel
            state="loading"
            testId="metals-loading-state"
            title={t("metals.loadingTitle")}
            description={t("metals.loadingDescription")}
          />
        ) : overview && overview.lots.length === 0 ? (
          <StatePanel
            state="empty"
            testId="metals-empty-lots"
            title={t("metals.lots.emptyTitle")}
            description={t("metals.lots.emptyDescription")}
            {...(overview.canWrite
              ? {
                  action: (
                    <Button type="button" variant="primary" onClick={openCreateDialog}>
                      {t("metals.addLot")}
                    </Button>
                  ),
                }
              : {})}
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {(overview?.lots ?? []).map((lot) => (
              <Card key={lot.id} data-testid={`metal-lot-card-${lot.id}`}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Coins
                          className="h-4 w-4 text-[var(--tr-accent)]"
                          aria-hidden="true"
                        />
                        <CardTitle className="text-base">{lot.name}</CardTitle>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="default">{lot.metalCode}</Badge>
                        <Badge variant="outline">
                          {t(`metals.forms.${lot.form}`)}
                        </Badge>
                        <Badge variant="outline">
                          {t(`metals.visibility.${lot.visibility}`)}
                        </Badge>
                        {lot.archivedAt && (
                          <Badge variant="outline">
                            {t("metals.lots.archivedBadge")}
                          </Badge>
                        )}
                      </div>
                    </div>

                    {overview?.canWrite && !lot.archivedAt && (
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => openEditDialog(lot)}
                          aria-label={`${t("metals.lots.edit")} ${lot.name}`}
                          data-testid={`metal-lot-edit-${lot.id}`}
                        >
                          <Pencil className="h-4 w-4" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setArchiveTarget(lot)}
                          aria-label={`${t("metals.lots.archive")} ${lot.name}`}
                          data-testid={`metal-lot-archive-${lot.id}`}
                        >
                          <Archive className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      </div>
                    )}
                  </div>
                </CardHeader>

                <CardContent className="space-y-3 text-sm">
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
                    <div>
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("metals.lots.pureLabel")}
                      </dt>
                      <dd className="tr-mono font-semibold text-[var(--tr-fg)]">
                        {formatDecimalText(lot.pureGramsDecimal, fmtLocale, 2)}{" "}
                        g ·{" "}
                        {formatDecimalText(
                          lot.pureTroyOuncesDecimal,
                          fmtLocale,
                          4,
                        )}{" "}
                        t oz
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("metals.lots.grossLabel")}
                      </dt>
                      <dd className="tr-mono text-[var(--tr-fg)]">
                        {lot.units} ×{" "}
                        {formatDecimalText(
                          lot.unitGrossGramsDecimal,
                          fmtLocale,
                          2,
                        )}{" "}
                        g · {lot.purityPerMilleDecimal}‰
                      </dd>
                    </div>

                    <div>
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("metals.lots.costLabel")}
                      </dt>
                      <dd className="tr-mono text-[var(--tr-fg)]">
                        <MoneyAmount>
                          {formatMoneyDto(lot.cost, fmtLocale)}
                        </MoneyAmount>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("metals.lots.spreadLabel")}
                      </dt>
                      <dd className="tr-mono text-[var(--tr-fg)]">
                        {spreadBpsToPercentText(lot.spreadBps)}%
                      </dd>
                    </div>

                    <div>
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("metals.lots.spotLabel")}
                      </dt>
                      <dd className="tr-mono font-medium text-[var(--tr-fg)]">
                        {lot.valuation.spotValue ? (
                          <MoneyAmount>
                            {formatMoneyDto(lot.valuation.spotValue, fmtLocale)}
                          </MoneyAmount>
                        ) : (
                          t("metals.summary.fxOrQuoteMissing")
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--tr-fg-muted)]">
                        {t("metals.lots.buybackLabel")}
                      </dt>
                      <dd className="tr-mono font-semibold text-[var(--tr-fg)]">
                        {lot.valuation.buybackValue ? (
                          <MoneyAmount>
                            {formatMoneyDto(
                              lot.valuation.buybackValue,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        ) : (
                          t("metals.summary.fxOrQuoteMissing")
                        )}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2 text-xs text-[var(--tr-fg-muted)]">
                    <span>
                      {t("metals.lots.acquiredLabel")}: {lot.acquiredOn}
                    </span>
                    {lot.notes && <span>{lot.notes}</span>}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* Unit, Currency & Metal Display Controls */}
      <Card>
        <CardContent className="grid gap-4 pt-5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1.5">
            <span className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
              {t("metals.controls.unitLabel")}
            </span>
            <div className="grid grid-cols-2 gap-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-1">
              <Button
                type="button"
                variant={displayUnit === "g" ? "primary" : "ghost"}
                size="sm"
                onClick={() => setDisplayUnit("g")}
                data-testid="metals-unit-g"
              >
                {t("metals.controls.unitGrams")}
              </Button>
              <Button
                type="button"
                variant={displayUnit === "oz" ? "primary" : "ghost"}
                size="sm"
                onClick={() => setDisplayUnit("oz")}
                data-testid="metals-unit-oz"
              >
                {t("metals.controls.unitOunces")}
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="metals-currency-select"
              className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
            >
              {t("metals.controls.currencyLabel")}
            </label>
            <Select
              value={displayCurrency}
              onValueChange={(val) => setDisplayCurrency(val)}
            >
              <SelectTrigger
                id="metals-currency-select"
                data-testid="metals-currency-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {currencyChoices.map((code) => (
                    <SelectItem key={code} value={code}>
                      {code}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="metals-metal-select"
              className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
            >
              {t("metals.controls.metalLabel")}
            </label>
            <Select
              value={selectedMetal}
              onValueChange={(val) =>
                setSelectedMetal(val as PreciousMetalCode)
              }
            >
              <SelectTrigger
                id="metals-metal-select"
                data-testid="metals-metal-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {PRECIOUS_METAL_CODES.map((code) => (
                    <SelectItem key={code} value={code}>
                      {t(`metals.metalNames.${code}`)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-end justify-between rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2">
            <label
              htmlFor="metals-show-archived"
              className="text-sm font-medium text-[var(--tr-fg)]"
            >
              {t("metals.controls.includeArchived")}
            </label>
            <Switch
              id="metals-show-archived"
              checked={includeArchived}
              onCheckedChange={setIncludeArchived}
              data-testid="metals-include-archived-switch"
            />
          </div>
        </CardContent>
      </Card>

      {/* International Spot Chart + Accessible Table + Official NBP Gold Panel */}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2" data-testid="metals-chart-card">
          <CardHeader className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2 text-lg">
                  <Scale className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
                  {t("metals.chart.title")} ·{" "}
                  {t(`metals.metalNames.${selectedMetal}`)}
                </CardTitle>
                <CardDescription>
                  {t("metals.chart.description", {
                    unit: activeUnitLabel,
                    currency: displayCurrency,
                  })}
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {matchingScopes.length > 1 ? (
                  <div
                    role="group"
                    aria-label={t("metals.chart.scopeLabel")}
                    data-testid="metals-series-scope-selector"
                    className="inline-flex items-center gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-0.5"
                  >
                    {matchingScopes.map((scopeVis) => (
                      <Button
                        key={scopeVis}
                        type="button"
                        size="sm"
                        variant={
                          activeSeries?.visibility === scopeVis
                            ? "primary"
                            : "ghost"
                        }
                        data-testid={`metals-series-scope-${scopeVis}`}
                        onClick={() => setSelectedSeriesVisibility(scopeVis)}
                      >
                        {t(`metals.visibility.${scopeVis}`)}
                      </Button>
                    ))}
                  </div>
                ) : view === "all" && activeSeries ? (
                  <Badge
                    variant="outline"
                    data-testid="metals-series-scope-badge"
                  >
                    {t(`metals.visibility.${activeSeries.visibility}`)}
                  </Badge>
                ) : null}
                {activeSeries?.spotPerDisplayUnitDecimal && (
                  <Badge variant="default" className="tr-mono">
                    {t("metals.chart.spotNow", {
                      price: `${formatDecimalText(
                        activeSeries.spotPerDisplayUnitDecimal,
                        fmtLocale,
                        2,
                      )} ${displayCurrency}/${activeUnitLabel}`,
                    })}
                  </Badge>
                )}
                {activeSeries?.stale && (
                  <Badge variant="outline">{t("metals.chart.stale")}</Badge>
                )}
              </div>
            </div>

            {activeSeries && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--tr-fg-muted)]">
                <span>
                  {activeSeries.delayedSeconds > 0
                    ? t("metals.chart.delayedNotice", {
                        seconds: activeSeries.delayedSeconds,
                        tier: activeSeries.licenseTier,
                        source:
                          activeSeries.spotQuote?.source ??
                          activeSeries.canonicalInstrument,
                      })
                    : t("metals.chart.delayLive", {
                        tier: activeSeries.licenseTier,
                        source:
                          activeSeries.spotQuote?.source ??
                          activeSeries.canonicalInstrument,
                      })}
                </span>
                <span>
                  {t("metals.chart.pollHint", {
                    seconds: activeSeries.recommendedPollIntervalSeconds,
                  })}
                </span>
              </div>
            )}

            {activeSeries?.entitlementMissing && (
              <p className="text-xs text-[var(--tr-warn)]">
                {t("metals.chart.entitlementMissing")}
              </p>
            )}
          </CardHeader>

          <CardContent className="space-y-4">
            {chartPoints.length > 0 ? (
              <div
                ref={setChartHost}
                className="h-72 w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] sm:h-80"
                data-testid="metals-chart-canvas"
                aria-label={t("metals.chart.title")}
              />
            ) : (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-dashed border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-4 py-4 text-sm"
                data-testid="metals-chart-empty-notice"
              >
                <p className="text-[var(--tr-fg-muted)]">
                  {t("metals.chart.noHistory")}
                </p>
                {onNavigate ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => onNavigate("/valuations")}
                  >
                    {t("metals.actions.updateValuations")}
                  </Button>
                ) : null}
              </div>
            )}

            {/* Mandatory TradingView Apache-2.0 NOTICE & Link */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs text-[var(--tr-fg-muted)]"
              data-testid="metals-tradingview-notice"
            >
              <span>{t("metals.chart.tradingViewNotice")}</span>
              <a
                href="https://www.tradingview.com/"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-semibold text-[var(--tr-accent)] underline hover:opacity-80"
              >
                {t("metals.chart.tradingViewLinkLabel")}
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            </div>

            {activeSeries && (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {activeSeries.attribution}
              </p>
            )}

            {/* Accessible HTML Price History Table */}
            {chartPoints.length === 0 ? (
              <p className="text-sm text-[var(--tr-fg-muted)]">
                {t("metals.chart.noHistory")}
              </p>
            ) : (
              <div className="overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                <table
                  className="w-full text-left text-xs"
                  data-testid="metals-price-table"
                >
                  <caption className="sr-only">
                    {t("metals.chart.tableCaption")}
                  </caption>
                  <thead className="bg-[var(--tr-surface-2)] text-[var(--tr-fg-muted)]">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        {t("metals.chart.colDay")}
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        {t("metals.chart.colQuotedAt")}
                      </th>
                      <th
                        scope="col"
                        className="px-3 py-2 text-right font-semibold"
                      >
                        {t("metals.chart.colPricePerUnit", {
                          currency: displayCurrency,
                          unit: activeUnitLabel,
                        })}
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        {t("metals.chart.colSource")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--tr-border)]">
                    {(activeSeries?.history ?? []).slice(-14).reverse().map((pt) => (
                      <tr key={`${pt.day}-${pt.quotedAt}`}>
                        <td className="tr-mono px-3 py-2 text-[var(--tr-fg)]">
                          {pt.day}
                        </td>
                        <td className="tr-mono px-3 py-2 text-[var(--tr-fg-muted)]">
                          {pt.quotedAt.slice(0, 19).replace("T", " ")} UTC
                        </td>
                        <td className="tr-mono px-3 py-2 text-right font-medium text-[var(--tr-fg)]">
                          {formatDecimalText(pt.unitPriceDecimal, fmtLocale, 2)}{" "}
                          {displayCurrency}
                        </td>
                        <td className="px-3 py-2 text-[var(--tr-fg-muted)]">
                          {pt.source}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Separate Official NBP Gold Panel (PLN/g only, never mixed with XAU spot) */}
        <Card data-testid="metals-nbp-gold-panel">
          <CardHeader className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-lg">
                <Landmark
                  className="h-5 w-5 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                {t("metals.nbp.title")}
              </CardTitle>
              <Badge variant="outline">{t("metals.nbp.badge")}</Badge>
            </div>
            <CardDescription>{t("metals.nbp.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {overview?.nbpGold.latestQuote ? (
              <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4">
                <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("metals.nbp.rateLabel")}
                </p>
                <p className="tr-mono mt-1 text-2xl font-bold text-[var(--tr-fg)]">
                  {formatDecimalText(
                    overview.nbpGold.latestQuote.decimalPrice,
                    fmtLocale,
                    2,
                  )}{" "}
                  PLN/g
                </p>
                <p className="mt-1 text-xs text-[var(--tr-fg-muted)]">
                  {t("metals.nbp.effectiveDayLabel", {
                    day: overview.nbpGold.latestQuote.effectiveDay,
                  })}
                </p>
              </div>
            ) : (
              <p className="text-sm text-[var(--tr-fg-muted)]">
                {t("metals.nbp.noQuote")}
              </p>
            )}

            <p className="text-xs text-[var(--tr-fg-muted)]">
              {t("metals.nbp.separationNote", {
                instrument:
                  activeSeries?.canonicalInstrument ?? `metal:${selectedMetal}`,
              })}
            </p>

            {overview && overview.nbpGold.history.length > 0 && (
              <div className="overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[var(--tr-surface-2)] text-[var(--tr-fg-muted)]">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        {t("metals.nbp.colDay")}
                      </th>
                      <th
                        scope="col"
                        className="px-3 py-2 text-right font-semibold"
                      >
                        {t("metals.nbp.colRate")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--tr-border)]">
                    {overview.nbpGold.history.slice(-10).reverse().map((q) => (
                      <tr key={`${q.effectiveDay}-${q.revision}`}>
                        <td className="tr-mono px-3 py-1.5 text-[var(--tr-fg)]">
                          {q.effectiveDay}
                        </td>
                        <td className="tr-mono px-3 py-1.5 text-right font-medium text-[var(--tr-fg)]">
                          {formatDecimalText(q.decimalPrice, fmtLocale, 2)} PLN
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Create / Edit Metal Lot Dialog */}
      <Dialog open={lotDialogOpen} onOpenChange={setLotDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingLot
                ? t("metals.dialog.editTitle")
                : t("metals.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingLot
                ? t("metals.dialog.editDescription")
                : t("metals.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 py-2 sm:grid-cols-2">
            {!editingLot && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("metals.fields.visibility")}
                </label>
                <Select
                  value={lotVisibility}
                  onValueChange={(val) => setLotVisibility(val as Visibility)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="shared">
                        {t("metals.visibility.shared")}
                      </SelectItem>
                      <SelectItem value="private">
                        {t("metals.visibility.private")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("metals.fields.metalCode")}
              </label>
              <Select
                value={lotMetalCode}
                onValueChange={(val) =>
                  setLotMetalCode(val as PreciousMetalCode)
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {PRECIOUS_METAL_CODES.map((code) => (
                      <SelectItem key={code} value={code}>
                        {t(`metals.metalNames.${code}`)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("metals.fields.form")}
              </label>
              <Select
                value={lotForm}
                onValueChange={(val) => setLotForm(val as MetalForm)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {METAL_FORMS.map((f) => (
                      <SelectItem key={f} value={f}>
                        {t(`metals.forms.${f}`)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1 sm:col-span-2">
              <label
                htmlFor="metal-lot-name"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.name")}
              </label>
              <input
                id="metal-lot-name"
                type="text"
                value={lotName}
                onChange={(e) => setLotName(e.target.value)}
                placeholder={t("metals.fields.namePlaceholder")}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="metal-lot-units"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.units")}
              </label>
              <input
                id="metal-lot-units"
                type="number"
                min={1}
                step={1}
                value={lotUnits}
                onChange={(e) => setLotUnits(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="metal-lot-acquired"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.acquiredOn")}
              </label>
              <input
                id="metal-lot-acquired"
                type="date"
                value={lotAcquiredOn}
                onChange={(e) => setLotAcquiredOn(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="metal-lot-gross"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.grossWeight")}
              </label>
              <input
                id="metal-lot-gross"
                type="text"
                inputMode="decimal"
                value={lotGrossWeight}
                onChange={(e) => setLotGrossWeight(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("metals.fields.grossUnit")}
              </label>
              <Select
                value={lotGrossUnit}
                onValueChange={(val) => setLotGrossUnit(val as MetalDisplayUnit)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="g">
                      {t("metals.controls.unitGrams")}
                    </SelectItem>
                    <SelectItem value="oz">
                      {t("metals.controls.unitOunces")}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="metal-lot-purity"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.purityPerMille")}
              </label>
              <input
                id="metal-lot-purity"
                type="text"
                inputMode="decimal"
                value={lotPurity}
                onChange={(e) => setLotPurity(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="metal-lot-spread"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.spreadPercent")}
              </label>
              <input
                id="metal-lot-spread"
                type="text"
                inputMode="decimal"
                value={lotSpreadPercent}
                onChange={(e) => setLotSpreadPercent(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="metal-lot-cost"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.costAmount")}
              </label>
              <input
                id="metal-lot-cost"
                type="text"
                inputMode="decimal"
                value={lotCostAmount}
                onChange={(e) => setLotCostAmount(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("metals.fields.costCurrency")}
              </label>
              <Select
                value={lotCostCurrency}
                onValueChange={setLotCostCurrency}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {currencyChoices.map((code) => (
                      <SelectItem key={code} value={code}>
                        {code}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1 sm:col-span-2">
              <label
                htmlFor="metal-lot-notes"
                className="text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("metals.fields.notes")}
              </label>
              <input
                id="metal-lot-notes"
                type="text"
                value={lotNotes}
                onChange={(e) => setLotNotes(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>

            <p className="text-xs text-[var(--tr-fg-muted)] sm:col-span-2">
              {t("metals.dialog.unitMassNote")}
            </p>
            {formError && (
              <p className="text-xs font-medium text-[var(--tr-danger)] sm:col-span-2">
                {formError}
              </p>
            )}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={savingLot}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              disabled={savingLot}
              onClick={() => {
                void handleSaveLot();
              }}
              data-testid="metals-save-lot-btn"
            >
              {savingLot ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Archive Lot Confirm Dialog */}
      <Dialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("metals.lots.archiveConfirmTitle")}</DialogTitle>
            <DialogDescription>
              {archiveTarget
                ? t("metals.lots.archiveConfirmDescription", {
                    name: archiveTarget.name,
                  })
                : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={archiving}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              disabled={archiving}
              onClick={() => {
                void handleConfirmArchive();
              }}
              data-testid="metals-confirm-archive-btn"
            >
              {t("metals.lots.archiveConfirmAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
