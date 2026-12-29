import { addCalendarDays, roundRatio } from "@tresorium/core";
import {
  Badge,
  Button,
  formatMoney,
  getLocaleDecimalSeparator,
  MoneyAmount,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";

export interface VehicleTcoProps {
  readonly assetId: string;
  readonly assetName: string;
  readonly assetCurrency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly locale: UiLocaleId;
  readonly refreshSeq?: number;
}

interface MoneyDto {
  readonly minor: string;
  readonly currency: string;
}

interface RatioDto {
  readonly n: string;
  readonly d: string;
}

interface PeriodDto {
  readonly from: string;
  readonly to: string;
}

interface VehicleTcoCategoryRow {
  readonly category: string;
  readonly group: "operating" | "financing";
  readonly totalMinor: string | null;
  readonly count: number;
  readonly fxMissing: boolean;
}

interface VehicleTcoPeriodBucket {
  readonly month?: string;
  readonly year?: string;
  readonly cashMinor: string | null;
  readonly operatingMinor: string | null;
  readonly financingMinor: string | null;
  readonly installmentsTotalMinor: string | null;
  readonly loanPrincipalExtraMinor: string | null;
  readonly fuelMinor: string | null;
  readonly chargingMinor: string | null;
  readonly fxMissing: boolean;
}

interface VehicleDeadlineRow {
  readonly id: string;
  readonly occurrenceId: string | null;
  readonly source: string;
  readonly sourceId: string;
  readonly category:
    | "insurance"
    | "inspection"
    | "service"
    | "loan"
    | "contract"
    | "other";
  readonly label: string;
  readonly dueOn: string;
  readonly noticeOpensOn: string | null;
  readonly noticeLastOn: string | null;
  readonly amount: MoneyDto | null;
  readonly state: "planned" | "paid" | "cancelled";
  readonly transactionId: string | null;
  readonly verified: boolean;
}

interface VehicleTcoAppliedFxRateRow {
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly day: string;
  readonly rate: RatioDto;
  readonly source: string;
  readonly basis: string;
  readonly kind: "frozen_snapshot" | "historical_fixing";
  readonly inverted: boolean;
}

interface VehicleTcoPayloadDto {
  readonly assetId: string;
  readonly assetName: string;
  readonly currency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly requestedPeriod: PeriodDto;
  readonly clippedPeriod: PeriodDto | null;
  readonly report: {
    readonly value: {
      readonly cash: string;
      readonly operating: string;
      readonly financing: string;
      readonly valueChange: string | null;
      readonly economic: string | null;
      readonly perKm: RatioDto | null;
    } | null;
    readonly period: PeriodDto;
    readonly currency: string;
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly sources: ReadonlyArray<{
      readonly id: string;
      readonly day: string;
      readonly version: string;
    }>;
    readonly asOf: string;
    readonly version: string;
    readonly assumptions: readonly string[];
  };
  readonly nullableTco: {
    readonly cash: string | null;
    readonly operating: string | null;
    readonly financing: string | null;
    readonly valueChange: string | null;
    readonly economic: string | null;
    readonly perKm: RatioDto | null;
  };
  readonly partialTcoMinor: string | null;
  readonly withoutAppreciation: {
    readonly economicMinor: string | null;
    readonly perKm: RatioDto | null;
  } | null;
  readonly valuation: {
    readonly acquisitionCost: MoneyDto;
    readonly disposalProceeds: MoneyDto | null;
    readonly latestAppraisal: {
      readonly id: string;
      readonly valuedOn: string;
      readonly value: MoneyDto;
      readonly method: string;
    } | null;
    readonly startValuation: {
      readonly source: "acquisition" | "appraisal" | "disposal";
      readonly day: string;
      readonly value: MoneyDto;
    } | null;
    readonly endValuation: {
      readonly source: "acquisition" | "appraisal" | "disposal";
      readonly day: string;
      readonly value: MoneyDto;
    } | null;
    readonly valueChangeMinor: string | null;
    readonly appreciated: boolean;
  };
  readonly financingSummary: {
    readonly installmentsTotalMinor: string | null;
    readonly loanPrincipalMinor: string | null;
    readonly loanInterestMinor: string | null;
    readonly loanExtraMinor: string | null;
    readonly financingFeesMinor: string | null;
    readonly deduplicatedInstallmentTransactions: number;
  };
  readonly mileage: {
    readonly distanceKm: string | null;
    readonly startOdometerKm: string | null;
    readonly endOdometerKm: string | null;
    readonly readingCount: number;
    readonly hasDecrease: boolean;
    readonly hasReset: boolean;
    readonly incomplete: boolean;
  };
  readonly energy: {
    readonly fuel: {
      readonly ratePer100Km: RatioDto | null;
      readonly entryCount: number;
    };
    readonly electric: {
      readonly ratePer100Km: RatioDto | null;
      readonly entryCount: number;
    };
  };
  readonly byCategory: readonly VehicleTcoCategoryRow[];
  readonly monthly: readonly VehicleTcoPeriodBucket[];
  readonly annual: readonly VehicleTcoPeriodBucket[];
  readonly upcomingDeadlines: readonly VehicleDeadlineRow[];
  readonly closedDeadlines: readonly VehicleDeadlineRow[];
  readonly appliedFxRates?: readonly VehicleTcoAppliedFxRateRow[];
  readonly businessTaxSummary?: {
    readonly allocationCount: number;
    readonly cashflowMinor: string;
    readonly grossMinor: string;
    readonly netMinor: string;
    readonly vatMinor: string;
    readonly deductibleVatMinor: string;
    readonly costBaseMinor: string;
    readonly kupMinor: string;
    readonly economicAfterRecoveredVatMinor: string;
    readonly currency: string;
  } | null;
}

const CANONICAL_ASSUMPTION_KEYS: Readonly<Record<string, string>> = {
  "Half-open analysis period [from, to) clipped to actual ownership [acquiredOn, disposedOn + 1 day)":
    "ownershipClip",
  "Cash outflows include actual operating expenses, financing fees, and full loan installments (principal + interest + extra); purchase price is shown separately":
    "cashOutflows",
  "Economic TCO = operating + financing (loan interest + financing fees) + value change (start - end), strictly excluding loan principal, extra prepayments, and acquisition cost":
    "economicTco",
  "Transactions linked both in installments.linked_transaction_id and asset_cost_parts are counted once via the authoritative installment split":
    "deduplication",
  "All monetary amounts and per-km ratios use exact integer minor units and reduced rational bigint math (zero floating-point arithmetic)":
    "exactMath",
};

const INPUT_CLASS =
  "min-h-[36px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs text-[var(--tr-fg)] transition hover:border-[var(--tr-border-strong)]";

function formatSignedRatioDecimal(
  ratio: RatioDto,
  decimals: number,
  fmtLocale: string,
): string {
  const n = BigInt(ratio.n);
  const d = BigInt(ratio.d);
  const scaleFactor = 10n ** BigInt(decimals);
  const scaled = roundRatio(n * scaleFactor, d);
  const negative = scaled < 0n;
  const absScaled = negative ? -scaled : scaled;
  const whole = absScaled / scaleFactor;
  const frac = (absScaled % scaleFactor).toString(10).padStart(decimals, "0");
  const sep = getLocaleDecimalSeparator(fmtLocale);
  return `${negative ? "-" : ""}${whole.toString(10)}${decimals > 0 ? `${sep}${frac}` : ""}`;
}

function formatPerKmMoney(
  ratio: RatioDto,
  currency: string,
  fmtLocale: string,
): string {
  const minorPerKm = roundRatio(BigInt(ratio.n), BigInt(ratio.d));
  return `${formatMoney({ minor: minorPerKm, currency }, fmtLocale)}/km`;
}

function formatMinorOrDash(
  minorStr: string | null,
  currency: string,
  fmtLocale: string,
  fallback = "—",
): string {
  if (minorStr === null) return fallback;
  return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
}

export function VehicleTco({
  assetId,
  assetCurrency,
  acquiredOn,
  disposedOn,
  locale,
  refreshSeq = 0,
}: VehicleTcoProps) {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [fromInput, setFromInput] = useState<string>(acquiredOn);
  const [toInput, setToInput] = useState<string>(() => {
    if (disposedOn) return addCalendarDays(disposedOn, 1);
    const today = new Date();
    today.setUTCDate(today.getUTCDate() + 1);
    return today.toISOString().slice(0, 10);
  });
  const [data, setData] = useState<VehicleTcoPayloadDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [periodTab, setPeriodTab] = useState<"monthly" | "annual">("monthly");
  const [showWhy, setShowWhy] = useState<boolean>(false);
  const [showClosedDeadlines, setShowClosedDeadlines] = useState<boolean>(false);

  const loadTco = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      try {
        const params = new URLSearchParams();
        if (fromInput && toInput && fromInput < toInput) {
          params.set("from", fromInput);
          params.set("to", toInput);
        }
        const qs = params.toString();
        const url = `/api/v1/assets/${encodeURIComponent(assetId)}/tco${qs ? `?${qs}` : ""}`;
        const res = await fetch(url, {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        if (!res.ok) {
          throw new Error(`HTTP_${res.status}`);
        }
        const parsed = (await res.json()) as VehicleTcoPayloadDto;
        setData(parsed);
      } catch (err) {
        if (signal?.aborted) return;
        setLoadError(
          err instanceof Error && err.message
            ? t("assetCosts.tco.loadError")
            : t("assetCosts.tco.loadError"),
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [assetId, fromInput, toInput, t],
  );

  useEffect(() => {
    const ac = new AbortController();
    void loadTco(ac.signal);
    return () => ac.abort();
  }, [loadTco, refreshSeq]);

  const describeMissingReason = useCallback(
    (code: string): string => {
      if (code.startsWith("missing_fx_rate:")) {
        return `${t("assetCosts.tco.fxMissingCell")} (${code.slice("missing_fx_rate:".length)})`;
      }
      if (code.startsWith("conflicting_installment_link:")) {
        return `${t("assetCosts.tco.missingReasons.conflicting_installment_link")} (${code.slice("conflicting_installment_link:".length)})`;
      }
      if (code.startsWith("installment_amount_mismatch:")) {
        return `${t("assetCosts.tco.missingReasons.installment_amount_mismatch")} (${code.slice("installment_amount_mismatch:".length)})`;
      }
      const key = `assetCosts.tco.missingReasons.${code}`;
      const translated = t(key);
      return translated === key ? code : translated;
    },
    [t],
  );

  const describeAssumption = useCallback(
    (assumption: string): string => {
      const i18nKey = CANONICAL_ASSUMPTION_KEYS[assumption];
      if (!i18nKey) return assumption;
      const fullKey = `assetCosts.tco.assumptions.${i18nKey}`;
      const translated = t(fullKey);
      return translated === fullKey ? assumption : translated;
    },
    [t],
  );

  const describeSourceId = useCallback(
    (rawId: string): string => {
      const colonIdx = rawId.indexOf(":");
      if (colonIdx <= 0) return rawId;
      const prefix = rawId.slice(0, colonIdx);
      const key = `assetCosts.tco.sourceTypes.${prefix}`;
      const translated = t(key);
      return translated === key
        ? t("pickers.untitledAsset", { defaultValue: "Source" })
        : translated;
    },
    [t],
  );

  const fuelAndChargingTotal = useMemo<string | null>(() => {
    if (!data) return null;
    const fuelRow = data.byCategory.find((c) => c.category === "fuel");
    const chargingRow = data.byCategory.find((c) => c.category === "charging");
    if (fuelRow?.fxMissing || chargingRow?.fxMissing) return null;
    const fuelVal = fuelRow?.totalMinor ? BigInt(fuelRow.totalMinor) : 0n;
    const chargingVal = chargingRow?.totalMinor
      ? BigInt(chargingRow.totalMinor)
      : 0n;
    return (fuelVal + chargingVal).toString(10);
  }, [data]);

  const otherOperatingTotal = useMemo<string | null>(() => {
    if (!data || data.nullableTco.operating === null || fuelAndChargingTotal === null) {
      return null;
    }
    return (
      BigInt(data.nullableTco.operating) - BigInt(fuelAndChargingTotal)
    ).toString(10);
  }, [data, fuelAndChargingTotal]);

  const principalPlusExtraMinor = useMemo<string | null>(() => {
    if (
      !data ||
      data.financingSummary.loanPrincipalMinor === null ||
      data.financingSummary.loanExtraMinor === null
    ) {
      return null;
    }
    return (
      BigInt(data.financingSummary.loanPrincipalMinor) +
      BigInt(data.financingSummary.loanExtraMinor)
    ).toString(10);
  }, [data]);

  const currency = data?.currency ?? assetCurrency;
  const economicMinor = data?.nullableTco.economic ?? null;
  const perKmRatio = data?.nullableTco.perKm ?? null;

  return (
    <div
      className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
      data-testid={`vehicle-tco-panel-${assetId}`}
    >
      {/* Header & Period Controls */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h4 className="text-xs font-semibold text-[var(--tr-fg)]">
            {t("assetCosts.tco.title")}
          </h4>
          <p className="text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.tco.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[var(--tr-fg-muted)]">
              {t("assetCosts.tco.fromLabel")}
            </span>
            <input
              type="date"
              value={fromInput}
              onChange={(e) => setFromInput(e.target.value)}
              className={`${INPUT_CLASS} w-[132px]`}
            />
          </label>
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[var(--tr-fg-muted)]">
              {t("assetCosts.tco.toLabel")}
            </span>
            <input
              type="date"
              value={toInput}
              onChange={(e) => setToInput(e.target.value)}
              className={`${INPUT_CLASS} w-[132px]`}
            />
          </label>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={loading}
            onClick={() => void loadTco()}
          >
            <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("assetCosts.tco.refresh")}
          </Button>
        </div>
      </div>

      {loading ? (
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("assetCosts.tco.loading")}
        </p>
      ) : loadError ? (
        <p className="text-xs text-[var(--tr-danger)]" role="alert">
          {loadError}
        </p>
      ) : data ? (
        <>
          {/* Textual incompleteness notice (no color-only signaling, §16.2) */}
          {!data.report.complete && data.report.missing.length > 0 ? (
            <div
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2.5 text-xs text-[var(--tr-fg)]"
              role="status"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warning)]"
                aria-hidden="true"
              />
              <span>
                {t("assetCosts.tco.incompleteBanner", {
                  reasons: data.report.missing
                    .map(describeMissingReason)
                    .join("; "),
                })}
              </span>
            </div>
          ) : null}

          {/* 4-Card KPI Strip (1-col on 390px, 2-col sm, 4-col lg) */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {/* Purchase & Latest Valuation */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2.5">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.purchaseAndValueTitle")}
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                {formatMoney(
                  {
                    minor: BigInt(data.valuation.acquisitionCost.minor),
                    currency: data.valuation.acquisitionCost.currency,
                  },
                  fmtLocale,
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.purchasePriceLabel")}
              </div>
              <div className="mt-1 border-t border-[var(--tr-border)]/60 pt-1 text-[11px] tabular-nums text-[var(--tr-fg)]">
                {data.valuation.disposalProceeds
                  ? `${t("assetCosts.tco.disposalProceedsLabel")}: ${formatMoney(
                      {
                        minor: BigInt(data.valuation.disposalProceeds.minor),
                        currency: data.valuation.disposalProceeds.currency,
                      },
                      fmtLocale,
                    )}`
                  : data.valuation.latestAppraisal
                    ? `${t("assetCosts.tco.latestValuationLabel")} (${data.valuation.latestAppraisal.valuedOn}): ${formatMoney(
                        {
                          minor: BigInt(
                            data.valuation.latestAppraisal.value.minor,
                          ),
                          currency:
                            data.valuation.latestAppraisal.value.currency,
                        },
                        fmtLocale,
                      )}`
                    : t("assetCosts.tco.noAppraisalYet")}
              </div>
            </div>

            {/* Value Change (Depreciation / Appreciation) */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2.5">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.valueChangeTitle")}
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                {data.valuation.valueChangeMinor !== null
                  ? formatMoney(
                      {
                        minor: BigInt(data.valuation.valueChangeMinor),
                        currency,
                      },
                      fmtLocale,
                    )
                  : t("assetCosts.tco.valuationMissing")}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tr-fg-muted)]">
                {data.valuation.valueChangeMinor === null
                  ? t("assetCosts.tco.valuationMissing")
                  : data.valuation.appreciated
                    ? t("assetCosts.tco.appreciationLabel")
                    : t("assetCosts.tco.depreciationLabel")}
              </div>
            </div>

            {/* Cash Outflows */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2.5">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.cashOutflowsTitle")}
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                {formatMinorOrDash(
                  data.nullableTco.cash,
                  currency,
                  fmtLocale,
                  t("assetCosts.tco.fxMissingCell"),
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.cashOutflowsHint", {
                  principalExtra: formatMinorOrDash(
                    principalPlusExtraMinor,
                    currency,
                    fmtLocale,
                  ),
                })}
              </div>
            </div>

            {/* Economic TCO & Cost per 1 km (with & without appreciation side-by-side when appreciated) */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2.5">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.economicTcoTitle")}
                </span>
                {data.valuation.appreciated && data.withoutAppreciation ? (
                  <Badge variant="outline">
                    {t("assetCosts.tco.appreciationLabel")}
                  </Badge>
                ) : null}
              </div>
              {data.valuation.appreciated && data.withoutAppreciation ? (
                <div
                  className="mt-1 grid grid-cols-2 gap-2"
                  data-testid={`vehicle-tco-appreciation-comparison-${assetId}`}
                >
                  <div data-testid={`vehicle-tco-with-appreciation-${assetId}`}>
                    <div className="text-[10px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.tco.withAppreciationLabel")}
                    </div>
                    <MoneyAmount as="div" className="text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                      {formatMinorOrDash(economicMinor, currency, fmtLocale)}
                    </MoneyAmount>
                    <div className="text-[11px] tabular-nums text-[var(--tr-fg)]">
                      <strong>
                        {perKmRatio
                          ? formatPerKmMoney(perKmRatio, currency, fmtLocale)
                          : t("assetCosts.tco.perKmUnavailable")}
                      </strong>
                    </div>
                  </div>
                  <div
                    className="border-l border-[var(--tr-border)]/60 pl-2"
                    data-testid={`vehicle-tco-without-appreciation-${assetId}`}
                  >
                    <div className="text-[10px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.tco.withoutAppreciationLabel")}
                    </div>
                    <MoneyAmount as="div" className="text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                      {formatMinorOrDash(
                        data.withoutAppreciation.economicMinor,
                        currency,
                        fmtLocale,
                      )}
                    </MoneyAmount>
                    <div className="text-[11px] tabular-nums text-[var(--tr-fg)]">
                      <strong>
                        {data.withoutAppreciation.perKm
                          ? formatPerKmMoney(
                              data.withoutAppreciation.perKm,
                              currency,
                              fmtLocale,
                            )
                          : t("assetCosts.tco.perKmUnavailable")}
                      </strong>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <MoneyAmount as="div" className="mt-1 text-sm font-semibold tabular-nums text-[var(--tr-fg)]">
                    {formatMinorOrDash(economicMinor, currency, fmtLocale)}
                  </MoneyAmount>
                  <div className="mt-0.5 text-[11px] tabular-nums text-[var(--tr-fg)]">
                    {t("assetCosts.tco.perKmTitle")}:{" "}
                    <strong>
                      {perKmRatio
                        ? formatPerKmMoney(perKmRatio, currency, fmtLocale)
                        : t("assetCosts.tco.perKmUnavailable")}
                    </strong>
                  </div>
                </>
              )}
              {economicMinor === null && data.partialTcoMinor !== null ? (
                <div className="mt-0.5 text-[11px] tabular-nums text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.partialTcoLabel", {
                    amount: formatMinorOrDash(
                      data.partialTcoMinor,
                      currency,
                      fmtLocale,
                    ),
                  })}
                </div>
              ) : (
                <div className="mt-0.5 text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.economicTcoHint")}
                </div>
              )}
            </div>
          </div>

          {data.businessTaxSummary ? (
            <div
              className="grid gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3 text-xs sm:grid-cols-3"
              data-testid={`vehicle-tco-business-tax-${assetId}`}
            >
              <div>
                <div className="font-medium text-[var(--tr-fg-muted)]">
                  {t("business.vehicleCashflowLabel")}
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                  {formatMinorOrDash(
                    data.businessTaxSummary.cashflowMinor,
                    data.businessTaxSummary.currency,
                    fmtLocale,
                  )}
                </div>
              </div>
              <div>
                <div className="font-medium text-[var(--tr-fg-muted)]">
                  {t("business.vehicleTaxLabel")}
                </div>
                <div className="mt-0.5 font-mono text-xs tabular-nums">
                  VAT:{" "}
                  {formatMinorOrDash(
                    data.businessTaxSummary.deductibleVatMinor,
                    data.businessTaxSummary.currency,
                    fmtLocale,
                  )}{" "}
                  · KUP:{" "}
                  {formatMinorOrDash(
                    data.businessTaxSummary.kupMinor,
                    data.businessTaxSummary.currency,
                    fmtLocale,
                  )}
                </div>
              </div>
              <div>
                <div className="font-medium text-[var(--tr-fg-muted)]">
                  {t("business.vehicleEconomicAfterVatLabel")}
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                  {formatMinorOrDash(
                    data.businessTaxSummary.economicAfterRecoveredVatMinor,
                    data.businessTaxSummary.currency,
                    fmtLocale,
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {/* Mileage, Separate Fuel / EV Rates & §16.2 "Where does this number come from?" trigger */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tabular-nums text-[var(--tr-fg)]">
                {data.mileage.distanceKm !== null &&
                data.mileage.startOdometerKm !== null &&
                data.mileage.endOdometerKm !== null
                  ? t("assetCosts.tco.distanceSummary", {
                      distanceKm: data.mileage.distanceKm,
                      startKm: data.mileage.startOdometerKm,
                      endKm: data.mileage.endOdometerKm,
                    })
                  : t("assetCosts.tco.distanceUnavailable")}
              </span>
              {data.energy.fuel.ratePer100Km ? (
                <Badge variant="outline">
                  {t("assetCosts.tco.fuelRateBadge", {
                    rate: formatSignedRatioDecimal(
                      data.energy.fuel.ratePer100Km,
                      2,
                      fmtLocale,
                    ),
                  })}
                </Badge>
              ) : null}
              {data.energy.electric.ratePer100Km ? (
                <Badge variant="outline">
                  {t("assetCosts.tco.evRateBadge", {
                    rate: formatSignedRatioDecimal(
                      data.energy.electric.ratePer100Km,
                      2,
                      fmtLocale,
                    ),
                  })}
                </Badge>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={showWhy}
              data-testid={`vehicle-tco-why-btn-${assetId}`}
              onClick={() => setShowWhy((prev) => !prev)}
            >
              <HelpCircle className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {showWhy
                ? t("assetCosts.tco.whyHide")
                : t("assetCosts.tco.whyButton")}
            </Button>
          </div>

          {/* §16.2 "Skąd ten wynik?" / "Where does this number come from?" Drill-down Panel */}
          {showWhy ? (
            <div
              className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3 text-xs"
              data-testid={`vehicle-tco-why-panel-${assetId}`}
            >
              <div className="font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.tco.whyTitle")}
              </div>
              <dl className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                <div>
                  <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                    1. {t("assetCosts.tco.whyPeriod")}
                  </dt>
                  <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {data.clippedPeriod
                      ? `[${data.clippedPeriod.from}, ${data.clippedPeriod.to})`
                      : `[${data.requestedPeriod.from}, ${data.requestedPeriod.to})`}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                    2. {t("assetCosts.tco.whyMileage")}
                  </dt>
                  <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {data.mileage.distanceKm !== null
                      ? `${data.mileage.distanceKm} km`
                      : t("assetCosts.tco.distanceUnavailable")}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                    3. {t("assetCosts.tco.whyFuelCharging")}
                  </dt>
                  <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {formatMinorOrDash(fuelAndChargingTotal, currency, fmtLocale)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                    4. {t("assetCosts.tco.whyOtherOperating")}
                  </dt>
                  <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {formatMinorOrDash(otherOperatingTotal, currency, fmtLocale)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                    5. {t("assetCosts.tco.whyFinancing")}
                  </dt>
                  <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {formatMinorOrDash(
                      data.nullableTco.financing,
                      currency,
                      fmtLocale,
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                    6. {t("assetCosts.tco.whyValueChange")}
                  </dt>
                  <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {data.valuation.startValuation && data.valuation.endValuation
                      ? `${t(`assetCosts.tco.valuationSources.${data.valuation.startValuation.source}`)} (${data.valuation.startValuation.day}) − ${t(`assetCosts.tco.valuationSources.${data.valuation.endValuation.source}`)} (${data.valuation.endValuation.day}) = ${formatMinorOrDash(data.valuation.valueChangeMinor, currency, fmtLocale)}`
                      : t("assetCosts.tco.valuationMissing")}
                  </dd>
                </div>
              </dl>
              <div className="border-t border-[var(--tr-border)]/60 pt-2">
                <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  7. {t("assetCosts.tco.whyMissing")}
                </div>
                {data.report.missing.length === 0 ? (
                  <p className="text-[11px] text-[var(--tr-fg)]">
                    {t("assetCosts.tco.whyNoMissing")}
                  </p>
                ) : (
                  <ul className="list-disc pl-4 text-[11px] text-[var(--tr-fg)]">
                    {data.report.missing.map((code) => (
                      <li key={code}>{describeMissingReason(code)}</li>
                    ))}
                  </ul>
                )}
              </div>
              {data.financingSummary.deduplicatedInstallmentTransactions > 0 ? (
                <p className="text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.whyDedupNote", {
                    count:
                      data.financingSummary.deduplicatedInstallmentTransactions,
                  })}
                </p>
              ) : null}
              <div className="border-t border-[var(--tr-border)]/60 pt-2">
                <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.whyAssumptions")}
                </div>
                <ul className="list-disc pl-4 text-[11px] text-[var(--tr-fg-muted)]">
                  {data.report.assumptions.map((a) => (
                    <li key={a}>{describeAssumption(a)}</li>
                  ))}
                </ul>
                <p className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.whySourcesMeta", {
                    count: data.report.sources.length,
                    asOf: data.report.asOf,
                    version: data.report.version,
                  })}
                </p>
                {data.appliedFxRates && data.appliedFxRates.length > 0 ? (
                  <div className="mt-2">
                    <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                      {t("assetCosts.tco.whyFxRatesTitle")}
                    </div>
                    <ul className="mt-0.5 space-y-0.5 text-[11px] tabular-nums text-[var(--tr-fg)]">
                      {data.appliedFxRates.map((fx, idx) => (
                        <li
                          key={`${fx.fromCurrency}-${fx.toCurrency}-${fx.day}-${idx}`}
                        >
                          {fx.fromCurrency} → {fx.toCurrency}:{" "}
                          {formatSignedRatioDecimal(fx.rate, 4, fmtLocale)} (
                          {fx.rate.n}/{fx.rate.d}) · {fx.day} · {fx.source} ·{" "}
                          {fx.kind === "frozen_snapshot"
                            ? t("assetCosts.tco.fxKindFrozen")
                            : t("assetCosts.tco.fxKindHistorical")}
                          {fx.inverted
                            ? ` (${t("assetCosts.tco.fxInvertedLabel")})`
                            : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {data.report.sources.length > 0 ? (
                  <div className="mt-2">
                    <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                      {t("assetCosts.tco.whySourcesListTitle")}
                    </div>
                    <ul className="mt-0.5 max-h-32 overflow-y-auto space-y-0.5 text-[11px] tabular-nums text-[var(--tr-fg-muted)]">
                      {data.report.sources.map((src, idx) => (
                        <li key={`${src.id}-${src.day}-${idx}`}>
                          {src.day} · {describeSourceId(src.id)} (v{src.version})
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* §8.2 Category Breakdown Table + Monthly/Annual Table */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-2.5">
              <div className="mb-2 text-xs font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.tco.categoryTableTitle")}
              </div>
              <div className="space-y-2 sm:hidden" data-testid="vehicle-tco-category-mobile-cards">
                {data.byCategory.map((row) => (
                  <div
                    key={`m-cat-${row.category}`}
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs flex items-center justify-between gap-2"
                  >
                    <div>
                      <p className="font-medium text-[var(--tr-fg)]">
                        {row.category === "loan_interest"
                          ? t("assetCosts.tco.loanInterestCategory")
                          : t(`assetCosts.kinds.${row.category}`)}
                      </p>
                      <p className="tr-muted">
                        {row.group === "financing"
                          ? t("assetCosts.tco.groupFinancing")
                          : t("assetCosts.tco.groupOperating")}{" "}
                        · {row.count}
                      </p>
                    </div>
                    <span className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {row.fxMissing ? (
                        t("assetCosts.tco.fxMissingCell")
                      ) : (
                        <MoneyAmount>
                          {formatMinorOrDash(row.totalMinor, currency, fmtLocale)}
                        </MoneyAmount>
                      )}
                    </span>
                  </div>
                ))}
              </div>
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                      <th scope="col" className="py-1 pr-2">{t("assetCosts.tco.colCategory")}</th>
                      <th scope="col" className="py-1 pr-2">{t("assetCosts.tco.colGroup")}</th>
                      <th scope="col" className="py-1 pr-2 text-right">
                        {t("assetCosts.tco.colCount")}
                      </th>
                      <th scope="col" className="py-1 text-right">
                        {t("assetCosts.tco.colAmount")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byCategory.map((row) => (
                      <tr
                        key={row.category}
                        className="border-b border-[var(--tr-border)]/50 last:border-b-0"
                      >
                        <td className="py-1 pr-2 text-[var(--tr-fg)]">
                          {row.category === "loan_interest"
                            ? t("assetCosts.tco.loanInterestCategory")
                            : t(`assetCosts.kinds.${row.category}`)}
                        </td>
                        <td className="py-1 pr-2 text-[var(--tr-fg-muted)]">
                          {row.group === "financing"
                            ? t("assetCosts.tco.groupFinancing")
                            : t("assetCosts.tco.groupOperating")}
                        </td>
                        <td className="py-1 pr-2 text-right tabular-nums text-[var(--tr-fg-muted)]">
                          {row.count}
                        </td>
                        <td className="py-1 text-right font-medium tabular-nums text-[var(--tr-fg)]">
                          {row.fxMissing ? (
                            t("assetCosts.tco.fxMissingCell")
                          ) : (
                            <MoneyAmount>
                              {formatMinorOrDash(row.totalMinor, currency, fmtLocale)}
                            </MoneyAmount>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-2.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("assetCosts.tco.breakdownTitle")}
                </span>
                <div className="flex items-center gap-1" role="group" aria-label={t("assetCosts.tco.breakdownTitle")}>
                  <Button
                    type="button"
                    size="sm"
                    aria-pressed={periodTab === "monthly"}
                    variant={periodTab === "monthly" ? "primary" : "ghost"}
                    onClick={() => setPeriodTab("monthly")}
                  >
                    {t("assetCosts.tco.tabMonthly")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    aria-pressed={periodTab === "annual"}
                    variant={periodTab === "annual" ? "primary" : "ghost"}
                    onClick={() => setPeriodTab("annual")}
                  >
                    {t("assetCosts.tco.tabAnnual")}
                  </Button>
                </div>
              </div>
              {((periodTab === "monthly" ? data.monthly : data.annual).length ===
              0) ? (
                <p className="text-xs text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.noPeriodData")}
                </p>
              ) : (
                <>
                  <div className="space-y-2 sm:hidden" data-testid="vehicle-tco-period-mobile-cards">
                    {(periodTab === "monthly" ? data.monthly : data.annual).map(
                      (row) => {
                        const key = row.month ?? row.year ?? "";
                        return (
                          <div
                            key={`m-p-${key}`}
                            className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs space-y-1.5"
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="font-semibold tabular-nums text-[var(--tr-fg)]">
                                {key}
                              </span>
                              <MoneyAmount className="font-semibold tabular-nums text-[var(--tr-fg)]">
                                {formatMinorOrDash(
                                  row.cashMinor,
                                  currency,
                                  fmtLocale,
                                  t("assetCosts.tco.fxMissingCell"),
                                )}
                              </MoneyAmount>
                            </div>
                            <dl className="grid grid-cols-3 gap-2 tabular-nums">
                              <div>
                                <dt className="tr-muted">{t("assetCosts.tco.colOperating")}</dt>
                                <dd>
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.operatingMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </dd>
                              </div>
                              <div>
                                <dt className="tr-muted">{t("assetCosts.tco.colFinancing")}</dt>
                                <dd>
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.financingMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </dd>
                              </div>
                              <div className="text-right">
                                <dt className="tr-muted">{t("assetCosts.tco.colPrincipalExtra")}</dt>
                                <dd>
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.loanPrincipalExtraMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </dd>
                              </div>
                            </dl>
                          </div>
                        );
                      },
                    )}
                  </div>
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                          <th scope="col" className="py-1 pr-2">{t("assetCosts.tco.colPeriod")}</th>
                          <th scope="col" className="py-1 pr-2 text-right">
                            {t("assetCosts.tco.colCash")}
                          </th>
                          <th scope="col" className="py-1 pr-2 text-right">
                            {t("assetCosts.tco.colOperating")}
                          </th>
                          <th scope="col" className="py-1 pr-2 text-right">
                            {t("assetCosts.tco.colFinancing")}
                          </th>
                          <th scope="col" className="py-1 text-right">
                            {t("assetCosts.tco.colPrincipalExtra")}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {(periodTab === "monthly" ? data.monthly : data.annual).map(
                          (row) => {
                            const key = row.month ?? row.year ?? "";
                            return (
                              <tr
                                key={key}
                                className="border-b border-[var(--tr-border)]/50 last:border-b-0"
                              >
                                <td className="py-1 pr-2 font-medium tabular-nums text-[var(--tr-fg)]">
                                  {key}
                                </td>
                                <td className="py-1 pr-2 text-right tabular-nums text-[var(--tr-fg)]">
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.cashMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </td>
                                <td className="py-1 pr-2 text-right tabular-nums text-[var(--tr-fg)]">
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.operatingMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </td>
                                <td className="py-1 pr-2 text-right tabular-nums text-[var(--tr-fg)]">
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.financingMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </td>
                                <td className="py-1 text-right tabular-nums text-[var(--tr-fg-muted)]">
                                  <MoneyAmount>
                                    {formatMinorOrDash(
                                      row.loanPrincipalExtraMinor,
                                      currency,
                                      fmtLocale,
                                      t("assetCosts.tco.fxMissingCell"),
                                    )}
                                  </MoneyAmount>
                                </td>
                              </tr>
                            );
                          },
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Upcoming & Closed Vehicle Deadlines (Tasks 11 & 26) */}
          <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--tr-fg)]">
                <CalendarClock
                  className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                {t("assetCosts.tco.deadlinesTitle")}
              </span>
              {data.closedDeadlines.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowClosedDeadlines((prev) => !prev)}
                >
                  {t("assetCosts.tco.closedDeadlinesToggle", {
                    count: data.closedDeadlines.length,
                  })}
                  {showClosedDeadlines ? (
                    <ChevronUp className="ml-1 h-3 w-3" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="ml-1 h-3 w-3" aria-hidden="true" />
                  )}
                </Button>
              ) : null}
            </div>

            {data.upcomingDeadlines.length === 0 ? (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.deadlinesEmpty")}
              </p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {data.upcomingDeadlines.map((dl) => (
                  <li
                    key={dl.id}
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)]/50 pt-1.5 first:border-t-0 first:pt-0"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium tabular-nums text-[var(--tr-fg)]">
                        {dl.dueOn}
                      </span>
                      <Badge variant="outline">
                        {t(`assetCosts.tco.deadlineCategories.${dl.category}`)}
                      </Badge>
                      <span className="text-[var(--tr-fg)]">{dl.label}</span>
                      {dl.noticeOpensOn && dl.noticeLastOn ? (
                        <span className="text-[11px] text-[var(--tr-fg-muted)]">
                          (
                          {t("assetCosts.tco.deadlineNoticeWindow", {
                            opens: dl.noticeOpensOn,
                            last: dl.noticeLastOn,
                          })}
                          )
                        </span>
                      ) : null}
                    </div>
                    {dl.amount ? (
                      <MoneyAmount className="font-medium tabular-nums text-[var(--tr-fg)]">
                        {formatMoney(
                          {
                            minor: BigInt(dl.amount.minor),
                            currency: dl.amount.currency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}

            {showClosedDeadlines && data.closedDeadlines.length > 0 ? (
              <ul className="space-y-1 border-t border-[var(--tr-border)] pt-2 text-xs text-[var(--tr-fg-muted)]">
                {data.closedDeadlines.map((dl) => (
                  <li
                    key={dl.id}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="tabular-nums">{dl.dueOn}</span>
                      <Badge variant="accent">
                        {t("assetCosts.tco.deadlinePaidBadge")}
                      </Badge>
                      <span>{dl.label}</span>
                    </div>
                    {dl.amount ? (
                      <MoneyAmount className="tabular-nums">
                        {formatMoney(
                          {
                            minor: BigInt(dl.amount.minor),
                            currency: dl.amount.currency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

export default VehicleTco;
