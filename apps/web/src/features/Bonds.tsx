import type { Day, View, Visibility } from "@tresorium/core";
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
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  Calculator,
  ChevronDown,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { summarizeBondTotals } from "../lib/bondsSummary.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";

export interface BondsProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly investmentsModuleEnabled: boolean;
  readonly onOpenSetup: () => void;
}

interface BondSeriesItem {
  readonly series: string;
  readonly family: string;
  readonly nominalMinor: string;
  readonly currency: string;
  readonly termMonths: number;
  readonly periodMonths: number;
  readonly firstPeriodRateBps: number;
  readonly indexKind: string;
  readonly marginBps: number;
  readonly payoutMode: string;
  readonly earlyRedemption: {
    readonly allowed: boolean;
    readonly forfeitInterest: boolean;
    readonly feeMinorPerUnit: string;
    readonly minHoldDays: number;
    readonly cutoffDaysBeforeMaturity: number;
    readonly settlementBusinessDays: number;
    readonly capFeeAtAccrued: boolean;
  };
  readonly saleStartOn: Day;
  readonly saleEndOn: Day;
  readonly sourceUrl: string;
  readonly letterRef: string;
  readonly version: string;
}

interface BondValuationSummary {
  readonly series: string;
  readonly family: string;
  readonly units: number;
  readonly principalMinor: string;
  readonly accruedMinor: string;
  readonly paidMinor: string;
  readonly capitalizedMinor: string;
  readonly feeMinor: string;
  readonly redemptionMinor: string;
  readonly netValueMinor: string;
  readonly currentRateBps: number;
  readonly maturityOn: Day;
  readonly sources: {
    readonly series: string;
    readonly letterRef: string;
    readonly sourceUrl: string;
    readonly version: string;
    readonly macroSources: readonly string[];
  };
}

interface BondPositionEntry {
  readonly position: {
    readonly id: string;
    readonly visibility: Visibility;
    readonly series: string;
    readonly units: number;
    readonly boughtOn: Day;
    readonly redeemedOn: Day | null;
    readonly earlyRedeemed: boolean;
    readonly notes: string | null;
  };
  readonly valuation: BondValuationSummary | null;
  readonly valuationError: { readonly code: string; readonly message: string } | null;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `bnd-${crypto.randomUUID()}`;
  }
  return `bnd-${Date.now().toString(36)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) throw new Error("CSRF_FAILED");
  const body = (await res.json()) as { csrfToken?: string };
  if (!body.csrfToken) throw new Error("CSRF_MISSING");
  return body.csrfToken;
}

function fmtBps(bps: number, fmtLocale: string): string {
  return new Intl.NumberFormat(fmtLocale, {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(bps / 10_000);
}

function fmtPln(minorStr: string, fmtLocale: string): string {
  return formatMoney({ minor: BigInt(minorStr), currency: "PLN" }, fmtLocale);
}

function mapBondErrorKey(code: string | null | undefined, status: number): string {
  if (code === "MODULE_DISABLED") return "bonds.errors.moduleDisabled";
  if (status === 403 || code === "FORBIDDEN") return "bonds.errors.forbidden";
  if (code === "UNKNOWN_BOND_SERIES") return "bonds.errors.unknownSeries";
  if (code === "MISSING_MACRO") return "bonds.errors.missingMacro";
  if (code === "CARD_SECRET_FORBIDDEN") return "bonds.errors.cardSecret";
  if (code === "EARLY_REDEMPTION_RECORD_DATE_WINDOW") {
    return "bonds.errors.recordDate";
  }
  if (
    code === "EARLY_REDEMPTION_MIN_HOLD" ||
    code === "EARLY_REDEMPTION_CUTOFF_WINDOW" ||
    code === "EARLY_REDEMPTION_NOT_ALLOWED" ||
    code === "INVALID_REDEMPTION_DATE" ||
    code === "INVALID_REDEMPTION_FLAG" ||
    code === "BOND_ALREADY_REDEEMED"
  ) {
    return "bonds.errors.redemptionRule";
  }
  if (status === 404) return "bonds.errors.notFound";
  if (status === 422 || status === 400) return "bonds.errors.invalidInput";
  return "bonds.errors.generic";
}

export function Bonds({
  locale,
  view,
  investmentsModuleEnabled,
  onOpenSetup,
}: BondsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const todayIso = React.useMemo(
    () => new Date().toISOString().slice(0, 10) as Day,
    [],
  );

  const [asOf, setAsOf] = React.useState<Day>(todayIso);
  const [seriesCatalog, setSeriesCatalog] = React.useState<readonly BondSeriesItem[]>([]);
  const [positions, setPositions] = React.useState<readonly BondPositionEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadErrorKey, setLoadErrorKey] = React.useState<string | null>(null);
  const [reloadTick, setReloadTick] = React.useState(0);
  const [catalogOpen, setCatalogOpen] = React.useState(false);

  const bondTotals = React.useMemo(
    () => summarizeBondTotals(positions),
    [positions],
  );

  const [addOpen, setAddOpen] = React.useState(false);
  const [formSeries, setFormSeries] = React.useState("COI0929");
  const [formUnits, setFormUnits] = React.useState("10");
  const [formBoughtOn, setFormBoughtOn] = React.useState("2025-09-01");
  const [formVisibility, setFormVisibility] = React.useState<Visibility>("shared");
  const [formNotes, setFormNotes] = React.useState("");
  const [formSaving, setFormSaving] = React.useState(false);
  const [formErrorKey, setFormErrorKey] = React.useState<string | null>(null);

  const [simOpen, setSimOpen] = React.useState(false);
  const [simPositionId, setSimPositionId] = React.useState<string | null>(null);
  const [simSeries, setSimSeries] = React.useState("COI0929");
  const [simUnits, setSimUnits] = React.useState(10);
  const [simBoughtOn, setSimBoughtOn] = React.useState<Day>("2025-09-01");
  const [simRedeemOn, setSimRedeemOn] = React.useState<Day>(todayIso);
  const [simValuation, setSimValuation] = React.useState<BondValuationSummary | null>(null);
  const [simCalculatedFor, setSimCalculatedFor] = React.useState<{
    readonly positionId: string | null;
    readonly series: string;
    readonly units: number;
    readonly boughtOn: Day;
    readonly redeemOn: Day;
  } | null>(null);
  const [simBusy, setSimBusy] = React.useState(false);
  const [simErrorKey, setSimErrorKey] = React.useState<string | null>(null);
  const simReqSeqRef = React.useRef(0);

  const bondsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!investmentsModuleEnabled || loading || loadErrorKey) return [];
    const out: TresoSignalId[] = [];
    if (positions.length === 0) {
      out.push("bonds_no_positions");
    }
    if (positions.some((p) => p.valuationError !== null)) {
      out.push("missing_valuations");
    }
    const todayMs = Date.parse(todayIso);
    if (
      Number.isFinite(todayMs) &&
      positions.some((p) => {
        if (p.position.redeemedOn || !p.valuation?.maturityOn) return false;
        const matMs = Date.parse(p.valuation.maturityOn);
        const diffDays = (matMs - todayMs) / 86_400_000;
        return Number.isFinite(diffDays) && diffDays >= 0 && diffDays <= 90;
      })
    ) {
      out.push("bonds_maturing_soon");
    }
    return out;
  }, [investmentsModuleEnabled, loading, loadErrorKey, positions, todayIso]);

  useTresoScreen({
    screenId: "bonds",
    subTab: simOpen ? "simulation" : catalogOpen ? "catalog" : "positions",
    realSignals: bondsSignals,
    dataState: !investmentsModuleEnabled
      ? "disabled"
      : loading
        ? "loading"
        : loadErrorKey
          ? "error"
          : "ready",
  });

  React.useEffect(() => {
    if (!investmentsModuleEnabled) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;

    async function loadData(): Promise<void> {
      setLoading(true);
      setLoadErrorKey(null);
      try {
        const [seriesRes, posRes] = await Promise.all([
          fetch("/api/v1/bonds/series", {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          }),
          fetch(
            `/api/v1/bonds/positions?view=${encodeURIComponent(view)}&asOf=${encodeURIComponent(asOf)}`,
            {
              credentials: "include",
              cache: "no-store",
              signal: controller.signal,
            },
          ),
        ]);

        if (!seriesRes.ok) {
          const errBody = await seriesRes.json().catch(() => null);
          if (!cancelled) {
            setLoadErrorKey(mapBondErrorKey(extractApiErrorCode(errBody), seriesRes.status));
            setLoading(false);
          }
          return;
        }
        if (!posRes.ok) {
          const errBody = await posRes.json().catch(() => null);
          if (!cancelled) {
            setLoadErrorKey(mapBondErrorKey(extractApiErrorCode(errBody), posRes.status));
            setLoading(false);
          }
          return;
        }

        const seriesBody = (await seriesRes.json()) as {
          readonly series: readonly BondSeriesItem[];
        };
        const posBody = (await posRes.json()) as {
          readonly asOf: Day;
          readonly positions: readonly BondPositionEntry[];
        };

        if (cancelled) return;
        setSeriesCatalog(seriesBody.series);
        setPositions(posBody.positions);
      } catch (err) {
        if (!cancelled && !(err instanceof DOMException && err.name === "AbortError")) {
          setLoadErrorKey("bonds.errors.generic");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadData();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [investmentsModuleEnabled, view, asOf, reloadTick]);

  const handleAddPosition = React.useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setFormErrorKey(null);
      const parsedUnits = Number(formUnits);
      if (!Number.isInteger(parsedUnits) || parsedUnits < 1) {
        setFormErrorKey("bonds.errors.invalidInput");
        return;
      }
      setFormSaving(true);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch("/api/v1/bonds/positions", {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey(),
          },
          body: JSON.stringify({
            series: formSeries,
            units: parsedUnits,
            boughtOn: formBoughtOn,
            visibility: formVisibility,
            notes: formNotes.trim() || null,
          }),
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          setFormErrorKey(mapBondErrorKey(extractApiErrorCode(errBody), res.status));
          return;
        }
        setAddOpen(false);
        setFormNotes("");
        setReloadTick((v) => v + 1);
      } catch {
        setFormErrorKey("bonds.errors.generic");
      } finally {
        setFormSaving(false);
      }
    },
    [formSeries, formUnits, formBoughtOn, formVisibility, formNotes],
  );

  const runSimulation = React.useCallback(
    async (params: {
      readonly positionId: string | null;
      readonly series: string;
      readonly units: number;
      readonly boughtOn: Day;
      readonly redeemOn: Day;
    }) => {
      const seq = ++simReqSeqRef.current;
      setSimBusy(true);
      setSimValuation(null);
      setSimCalculatedFor(null);
      setSimErrorKey(null);
      try {
        const csrfToken = await fetchCsrfToken();
        if (seq !== simReqSeqRef.current) return;
        const res = await fetch("/api/v1/bonds/simulate", {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            series: params.series,
            units: params.units,
            boughtOn: params.boughtOn,
            asOf: params.redeemOn,
            redeemOn: params.redeemOn,
          }),
        });
        if (seq !== simReqSeqRef.current) return;
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          if (seq !== simReqSeqRef.current) return;
          setSimValuation(null);
          setSimCalculatedFor(null);
          setSimErrorKey(mapBondErrorKey(extractApiErrorCode(errBody), res.status));
          return;
        }
        const body = (await res.json()) as { readonly valuation: BondValuationSummary };
        if (seq !== simReqSeqRef.current) return;
        setSimValuation(body.valuation);
        setSimCalculatedFor(params);
      } catch {
        if (seq !== simReqSeqRef.current) return;
        setSimValuation(null);
        setSimCalculatedFor(null);
        setSimErrorKey("bonds.errors.generic");
      } finally {
        if (seq === simReqSeqRef.current) {
          setSimBusy(false);
        }
      }
    },
    [],
  );

  const openSimulatorForPosition = React.useCallback(
    (entry: BondPositionEntry) => {
      const targetDay = (asOf >= entry.position.boughtOn ? asOf : entry.position.boughtOn) as Day;
      setSimPositionId(entry.position.id);
      setSimSeries(entry.position.series);
      setSimUnits(entry.position.units);
      setSimBoughtOn(entry.position.boughtOn);
      setSimRedeemOn(targetDay);
      setSimValuation(null);
      setSimCalculatedFor(null);
      setSimErrorKey(null);
      setSimOpen(true);
      void runSimulation({
        positionId: entry.position.id,
        series: entry.position.series,
        units: entry.position.units,
        boughtOn: entry.position.boughtOn,
        redeemOn: targetDay,
      });
    },
    [asOf, runSimulation],
  );

  const isSimulationCurrent = React.useMemo(
    () =>
      simValuation !== null &&
      simCalculatedFor !== null &&
      simCalculatedFor.positionId === simPositionId &&
      simCalculatedFor.series === simSeries &&
      simCalculatedFor.units === simUnits &&
      simCalculatedFor.boughtOn === simBoughtOn &&
      simCalculatedFor.redeemOn === simRedeemOn,
    [
      simValuation,
      simCalculatedFor,
      simPositionId,
      simSeries,
      simUnits,
      simBoughtOn,
      simRedeemOn,
    ],
  );

  const handleConfirmRedeem = React.useCallback(async () => {
    if (!simPositionId || !isSimulationCurrent || !simCalculatedFor) return;
    setSimBusy(true);
    setSimErrorKey(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/bonds/positions/${simPositionId}/redeem`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(),
        },
        body: JSON.stringify({
          redeemOn: simCalculatedFor.redeemOn,
          earlyRedeemed: true,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        setSimErrorKey(mapBondErrorKey(extractApiErrorCode(errBody), res.status));
        return;
      }
      setSimOpen(false);
      setSimCalculatedFor(null);
      setSimValuation(null);
      setReloadTick((v) => v + 1);
    } catch {
      setSimErrorKey("bonds.errors.generic");
    } finally {
      setSimBusy(false);
    }
  }, [simPositionId, isSimulationCurrent, simCalculatedFor]);

  const familyOverview = React.useMemo(() => {
    const byFamily = new Map<string, BondSeriesItem>();
    for (const s of seriesCatalog) {
      byFamily.set(s.family, s);
    }
    return Array.from(byFamily.values());
  }, [seriesCatalog]);

  if (!investmentsModuleEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="bonds-module-disabled"
        title={t("bonds.disabledTitle")}
        description={t("bonds.disabledDescription")}
        action={
          <Button type="button" onClick={onOpenSetup}>
            {t("bonds.openSetup")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-5" data-testid="bonds-feature">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="tr-heading text-xl font-semibold">{t("bonds.title")}</h1>
          <p className="tr-muted text-sm">{t("bonds.subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-[var(--tr-fg-muted)]">
            <span>{t("bonds.asOfLabel")}</span>
            <input
              type="date"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value as Day)}
              className="tr-input min-h-[36px] px-2 text-sm"
            />
          </label>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setReloadTick((v) => v + 1)}
            disabled={loading}
          >
            <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
            {t("bonds.refresh")}
          </Button>
          <Button type="button" onClick={() => setAddOpen(true)}>
            <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
            {t("bonds.addPosition")}
          </Button>
        </div>
      </div>

      {loadErrorKey ? (
        <StatePanel
          state="error"
          title={t("bonds.errorTitle")}
          description={t(loadErrorKey)}
        />
      ) : null}

      {positions.length > 0 ? (
        <section
          className="grid grid-cols-2 gap-3"
          data-testid="bonds-kpi-strip"
          aria-label={t("bonds.positionsTitle")}
        >
          <Card className="border-[var(--tr-border)] bg-[var(--tr-surface)]">
            <CardContent className="pt-4">
              <p className="tr-muted text-xs font-medium">
                {t("bonds.summary.redemptionValue")}
              </p>
              {bondTotals.redemptionMinor !== null ? (
                <MoneyAmount
                  as="p"
                  className="tr-balance-kpi tr-tabular mt-1"
                  testId="bonds-kpi-redemption"
                >
                  {fmtPln(bondTotals.redemptionMinor, fmtLocale)}
                </MoneyAmount>
              ) : (
                <p
                  className="tr-balance-kpi mt-1 text-[var(--tr-fg-muted)]"
                  data-testid="bonds-kpi-redemption"
                >
                  —
                </p>
              )}
              <p className="tr-muted mt-1 text-xs">
                {t("bonds.summary.activePositions", {
                  active: bondTotals.activeCount,
                  total: positions.length,
                })}
              </p>
              {bondTotals.isPartial ? (
                <Badge
                  variant="warn"
                  className="mt-1.5"
                  data-testid="bonds-partial-valuation-badge"
                >
                  {t("bonds.summary.partialValuation", {
                    valued: bondTotals.valuedCount,
                    active: bondTotals.activeCount,
                  })}
                </Badge>
              ) : bondTotals.isAllUnvalued ? (
                <Badge
                  variant="warn"
                  className="mt-1.5"
                  data-testid="bonds-unvalued-badge"
                >
                  {t("bonds.summary.unvaluedAll")}
                </Badge>
              ) : null}
            </CardContent>
          </Card>
          <Card className="border-[var(--tr-border)] bg-[var(--tr-surface)]">
            <CardContent className="pt-4">
              <p className="tr-muted text-xs font-medium">
                {t("bonds.summary.accruedTotal")}
              </p>
              {bondTotals.accruedMinor !== null ? (
                <MoneyAmount
                  as="p"
                  className="tr-balance-kpi tr-tabular mt-1 text-[var(--tr-success)]"
                  testId="bonds-kpi-accrued"
                >
                  {fmtPln(bondTotals.accruedMinor, fmtLocale)}
                </MoneyAmount>
              ) : (
                <p
                  className="tr-balance-kpi mt-1 text-[var(--tr-fg-muted)]"
                  data-testid="bonds-kpi-accrued"
                >
                  —
                </p>
              )}
              <p className="tr-muted mt-1 text-xs">
                {t("bonds.summary.asOfDate", { date: asOf })}
              </p>
            </CardContent>
          </Card>
        </section>
      ) : null}

      <Card
        className="border-[var(--tr-border)] bg-[var(--tr-surface)]"
        data-testid="bonds-positions-card"
      >
        <CardHeader>
          <CardTitle className="text-base">{t("bonds.positionsTitle")}</CardTitle>
          <CardDescription>{t("bonds.positionsSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <StatePanel
              state="loading"
              title={t("bonds.loadingTitle")}
              description={t("bonds.loadingDescription")}
            />
          ) : positions.length === 0 ? (
            <StatePanel
              state="empty"
              title={t("bonds.emptyTitle")}
              description={t("bonds.emptyDescription")}
            />
          ) : (
            <>
              {/* Mobile stacked cards (<640px) — zero horizontal scroll */}
              <div className="space-y-3 sm:hidden" data-testid="bonds-mobile-cards">
                {positions.map((entry) => {
                  const p = entry.position;
                  const v = entry.valuation;
                  return (
                    <div
                      key={p.id}
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 text-xs space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--tr-fg)]">
                            {p.series}
                          </p>
                          <p className="tr-muted tr-tabular">
                            {t("bonds.colUnits")}: {p.units} · {p.boughtOn} →{" "}
                            {v?.maturityOn ?? "—"}
                          </p>
                          {v ? (
                            <a
                              href={v.sources.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="text-xs text-[var(--tr-accent)] hover:underline"
                            >
                              {v.sources.letterRef}
                            </a>
                          ) : null}
                        </div>
                        <Badge variant="outline" className="tr-tabular shrink-0">
                          {v ? fmtBps(v.currentRateBps, fmtLocale) : "—"}
                        </Badge>
                      </div>

                      {v ? (
                        <dl className="grid grid-cols-2 gap-2 tr-tabular">
                          <div>
                            <dt className="tr-muted">{t("bonds.colRedemption")}</dt>
                            <dd className="text-sm font-semibold text-[var(--tr-fg)]">
                              <MoneyAmount>{fmtPln(v.redemptionMinor, fmtLocale)}</MoneyAmount>
                            </dd>
                          </div>
                          <div className="text-right">
                            <dt className="tr-muted">{t("bonds.colAccrued")}</dt>
                            <dd className="font-medium text-[var(--tr-success)]">
                              <MoneyAmount>{fmtPln(v.accruedMinor, fmtLocale)}</MoneyAmount>
                            </dd>
                          </div>
                          <div>
                            <dt className="tr-muted">{t("bonds.colCapitalized")}</dt>
                            <dd>
                              <MoneyAmount>{fmtPln(v.capitalizedMinor, fmtLocale)}</MoneyAmount>
                            </dd>
                          </div>
                          <div className="text-right">
                            <dt className="tr-muted">{t("bonds.colPaid")}</dt>
                            <dd>
                              <MoneyAmount>{fmtPln(v.paidMinor, fmtLocale)}</MoneyAmount>
                            </dd>
                          </div>
                        </dl>
                      ) : entry.valuationError ? (
                        <p className="inline-flex items-center gap-1 text-xs text-[var(--tr-warn)]">
                          <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                          {t(mapBondErrorKey(entry.valuationError.code, 422))}
                        </p>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2">
                        {v ? (
                          <span className="tr-muted tr-tabular">
                            {t("bonds.feeLabel")}:{" "}
                            <MoneyAmount>{fmtPln(v.feeMinor, fmtLocale)}</MoneyAmount>
                          </span>
                        ) : (
                          <span />
                        )}
                        {p.redeemedOn ? (
                          <Badge variant="outline">
                            {t("bonds.redeemedOn")} {p.redeemedOn}
                          </Badge>
                        ) : (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => openSimulatorForPosition(entry)}
                          >
                            <Calculator className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                            {t("bonds.simulateRedeem")}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop table (>=640px) */}
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)] text-xs text-[var(--tr-fg-muted)]">
                      <th scope="col" className="py-2 pr-3">{t("bonds.colSeries")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colUnits")}</th>
                      <th scope="col" className="py-2 pr-3">{t("bonds.colBought")}</th>
                      <th scope="col" className="py-2 pr-3">{t("bonds.colMaturity")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colRate")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colAccrued")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colCapitalized")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colPaid")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colRedemption")}</th>
                      <th scope="col" className="py-2 pr-3 text-right">{t("bonds.colActions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {positions.map((entry) => {
                      const p = entry.position;
                      const v = entry.valuation;
                      return (
                        <tr
                          key={p.id}
                          className="border-b border-[var(--tr-border)] align-top text-[var(--tr-fg)]"
                        >
                          <td className="py-2.5 pr-3 font-medium">
                            <div>{p.series}</div>
                            {v ? (
                              <a
                                href={v.sources.sourceUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="text-xs text-[var(--tr-accent)] hover:underline"
                              >
                                {v.sources.letterRef}
                              </a>
                            ) : null}
                          </td>
                          <td className="tr-tabular py-2.5 pr-3 text-right">{p.units}</td>
                          <td className="tr-tabular py-2.5 pr-3">{p.boughtOn}</td>
                          <td className="tr-tabular py-2.5 pr-3">{v?.maturityOn ?? "—"}</td>
                          <td className="tr-tabular py-2.5 pr-3 text-right">
                            {v ? fmtBps(v.currentRateBps, fmtLocale) : "—"}
                          </td>
                          <td className="tr-tabular py-2.5 pr-3 text-right">
                            {v ? <MoneyAmount>{fmtPln(v.accruedMinor, fmtLocale)}</MoneyAmount> : "—"}
                          </td>
                          <td className="tr-tabular py-2.5 pr-3 text-right">
                            {v ? <MoneyAmount>{fmtPln(v.capitalizedMinor, fmtLocale)}</MoneyAmount> : "—"}
                          </td>
                          <td className="tr-tabular py-2.5 pr-3 text-right">
                            {v ? <MoneyAmount>{fmtPln(v.paidMinor, fmtLocale)}</MoneyAmount> : "—"}
                          </td>
                          <td className="tr-tabular py-2.5 pr-3 text-right">
                            {v ? (
                              <div>
                                <MoneyAmount as="div" className="font-medium">
                                  {fmtPln(v.redemptionMinor, fmtLocale)}
                                </MoneyAmount>
                                <div className="text-xs text-[var(--tr-fg-muted)]">
                                  {t("bonds.feeLabel")}:{" "}
                                  <MoneyAmount>{fmtPln(v.feeMinor, fmtLocale)}</MoneyAmount>
                                </div>
                              </div>
                            ) : entry.valuationError ? (
                              <span className="inline-flex items-center gap-1 text-xs text-[var(--tr-warn)]">
                                <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                                {t(mapBondErrorKey(entry.valuationError.code, 422))}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="py-2.5 pr-3 text-right">
                            {p.redeemedOn ? (
                              <Badge variant="outline">
                                {t("bonds.redeemedOn")} {p.redeemedOn}
                              </Badge>
                            ) : (
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                data-testid={`bonds-simulate-${p.id}`}
                                onClick={() => openSimulatorForPosition(entry)}
                              >
                                <Calculator className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                                {t("bonds.simulateRedeem")}
                              </Button>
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

      {familyOverview.length > 0 ? (
        <Collapsible
          open={positions.length === 0 ? true : catalogOpen}
          onOpenChange={setCatalogOpen}
          data-testid="bonds-catalog-section"
        >
          <Card className="border-[var(--tr-border)] bg-[var(--tr-surface)]">
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">
                    {t("bonds.catalog.title", { count: familyOverview.length })}
                  </CardTitle>
                  <CardDescription>{t("bonds.catalog.subtitle")}</CardDescription>
                </div>
                {positions.length > 0 ? (
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid="bonds-catalog-toggle"
                    >
                      <span>
                        {catalogOpen
                          ? t("bonds.catalog.collapse")
                          : t("bonds.catalog.expand")}
                      </span>
                      <ChevronDown
                        className={`h-4 w-4 transition-transform ${
                          catalogOpen ? "rotate-180" : ""
                        }`}
                        aria-hidden="true"
                      />
                    </Button>
                  </CollapsibleTrigger>
                ) : null}
              </div>
            </CardHeader>
            <CollapsibleContent>
              <CardContent>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {familyOverview.map((item) => (
                    <Card
                      key={item.family}
                      className="border-[var(--tr-border)] bg-[var(--tr-surface-subtle)]"
                    >
                      <CardHeader className="pb-2">
                        <div className="flex items-center justify-between gap-2">
                          <CardTitle className="text-sm font-semibold">
                            {item.family}
                          </CardTitle>
                          <Badge variant="outline">{item.series}</Badge>
                        </div>
                        <CardDescription className="text-xs tr-tabular">
                          {t("bonds.termMonthsShort", { months: item.termMonths })} ·{" "}
                          {fmtBps(item.firstPeriodRateBps, fmtLocale)}
                        </CardDescription>
                      </CardHeader>
                      <CardContent className="space-y-1 text-xs text-[var(--tr-fg-muted)]">
                        <div>
                          {item.payoutMode === "capitalize"
                            ? t("bonds.modeCapitalize")
                            : item.payoutMode === "maturity"
                              ? t("bonds.modeMaturity")
                              : t("bonds.modePayout")}
                        </div>
                        <div>
                          {t("bonds.earlyFee")}:{" "}
                          {item.earlyRedemption.forfeitInterest
                            ? t("bonds.forfeitInterest")
                            : fmtPln(
                                item.earlyRedemption.feeMinorPerUnit,
                                fmtLocale,
                              )}
                        </div>
                        <a
                          href={item.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[var(--tr-accent)] hover:underline"
                        >
                          <span>{item.letterRef}</span>
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              </CardContent>
            </CollapsibleContent>
          </Card>
        </Collapsible>
      ) : null}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("bonds.addTitle")}</DialogTitle>
            <DialogDescription>{t("bonds.addDescription")}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleAddPosition} className="space-y-3">
            <label className="block space-y-1 text-sm">
              <span>{t("bonds.colSeries")}</span>
              <Select value={formSeries} onValueChange={setFormSeries}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {seriesCatalog.map((item) => (
                    <SelectItem key={item.series} value={item.series}>
                      {item.series} ({item.family} · {fmtBps(item.firstPeriodRateBps, fmtLocale)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1 text-sm">
                <span>{t("bonds.colUnits")}</span>
                <input
                  type="number"
                  min={1}
                  required
                  value={formUnits}
                  onChange={(e) => setFormUnits(e.target.value)}
                  className={INPUT_CLASS}
                />
              </label>
              <label className="block space-y-1 text-sm">
                <span>{t("bonds.colBought")}</span>
                <input
                  type="date"
                  required
                  value={formBoughtOn}
                  onChange={(e) => setFormBoughtOn(e.target.value)}
                  className={INPUT_CLASS}
                />
              </label>
            </div>
            <label className="block space-y-1 text-sm">
              <span>{t("bonds.visibilityLabel")}</span>
              <Select
                value={formVisibility}
                onValueChange={(v) => setFormVisibility(v as Visibility)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="shared">{t("bonds.visShared")}</SelectItem>
                  <SelectItem value="private">{t("bonds.visPrivate")}</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <label className="block space-y-1 text-sm">
              <span>{t("bonds.notesLabel")}</span>
              <input
                type="text"
                maxLength={500}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </label>
            {formErrorKey ? (
              <p className="text-sm text-[var(--tr-danger)]">{t(formErrorKey)}</p>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary">
                  {t("bonds.cancel")}
                </Button>
              </DialogClose>
              <Button type="submit" disabled={formSaving}>
                {formSaving ? t("bonds.saving") : t("bonds.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={simOpen}
        onOpenChange={(open) => {
          if (!simBusy) {
            setSimOpen(open);
            if (!open) {
              simReqSeqRef.current += 1;
              setSimValuation(null);
              setSimCalculatedFor(null);
              setSimErrorKey(null);
            }
          }
        }}
      >
        <DialogContent data-testid="bonds-sim-dialog">
          <DialogHeader>
            <DialogTitle>{t("bonds.simTitle")}</DialogTitle>
            <DialogDescription>
              {simSeries} · {simUnits} {t("bonds.colUnits").toLowerCase()}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label className="block space-y-1 text-sm">
              <span>{t("bonds.redeemDateLabel")}</span>
              <div className="flex gap-2">
                <input
                  type="date"
                  data-testid="bonds-sim-date-input"
                  value={simRedeemOn}
                  onChange={(e) => {
                    simReqSeqRef.current += 1;
                    setSimRedeemOn(e.target.value as Day);
                    setSimValuation(null);
                    setSimCalculatedFor(null);
                    setSimErrorKey(null);
                    setSimBusy(false);
                  }}
                  className={INPUT_CLASS}
                />
                <Button
                  type="button"
                  variant="secondary"
                  data-testid="bonds-sim-recalculate-btn"
                  disabled={simBusy || !simRedeemOn}
                  onClick={() =>
                    void runSimulation({
                      positionId: simPositionId,
                      series: simSeries,
                      units: simUnits,
                      boughtOn: simBoughtOn,
                      redeemOn: simRedeemOn,
                    })
                  }
                >
                  {t("bonds.recalculate")}
                </Button>
              </div>
            </label>

            {simErrorKey ? (
              <p
                role="alert"
                data-testid="bonds-sim-error"
                className="text-sm text-[var(--tr-danger)]"
              >
                {t(simErrorKey)}
              </p>
            ) : !simBusy && !isSimulationCurrent ? (
              <div
                role="note"
                data-testid="bonds-sim-stale-notice"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
              >
                {t("bonds.simStaleNotice")}
              </div>
            ) : null}

            {isSimulationCurrent && simValuation ? (
              <div
                data-testid="bonds-sim-result"
                className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-sm"
              >
                <div className="flex justify-between">
                  <span className="tr-muted">{t("bonds.colAccrued")}</span>
                  <MoneyAmount>{fmtPln(simValuation.accruedMinor, fmtLocale)}</MoneyAmount>
                </div>
                <div className="flex justify-between">
                  <span className="tr-muted">{t("bonds.colCapitalized")}</span>
                  <MoneyAmount>{fmtPln(simValuation.capitalizedMinor, fmtLocale)}</MoneyAmount>
                </div>
                <div className="flex justify-between">
                  <span className="tr-muted">{t("bonds.feeLabel")}</span>
                  <MoneyAmount>{fmtPln(simValuation.feeMinor, fmtLocale)}</MoneyAmount>
                </div>
                <div className="flex justify-between border-t border-[var(--tr-border)] pt-1.5 font-semibold">
                  <span>{t("bonds.colRedemption")}</span>
                  <MoneyAmount>{fmtPln(simValuation.redemptionMinor, fmtLocale)}</MoneyAmount>
                </div>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={simBusy}>
                {t("bonds.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              data-testid="bonds-confirm-redeem-btn"
              disabled={
                simBusy ||
                !simPositionId ||
                !isSimulationCurrent ||
                Boolean(simErrorKey)
              }
              onClick={() => void handleConfirmRedeem()}
            >
              {t("bonds.confirmRedeem")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
