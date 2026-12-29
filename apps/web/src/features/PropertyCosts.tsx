import {
  addCalendarDays,
  currencyScale,
  minor,
  roundRatio,
  type Usage,
} from "@tresorium/core";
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
  Building2,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";
import { buildAssetRequestHeaders } from "./propertyClient.js";

export interface PropertyCostsProps {
  readonly assetId: string;
  readonly assetName: string;
  readonly assetCurrency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly locale: UiLocaleId;
  readonly refreshSeq?: number;
  readonly onMutated?: () => void;
}

interface RatioDto {
  readonly n: string;
  readonly d: string;
}

interface PeriodDto {
  readonly from: string;
  readonly to: string;
}

interface PropertyProfileDto {
  readonly id: string | null;
  readonly areaMilliM2: string | null;
  readonly purchaseFeesMinor: string;
  readonly equityMinor: string | null;
  readonly revision: string | null;
}

interface PropertyUsagePeriodRow {
  readonly id: string;
  readonly fromDay: string;
  readonly toDay: string | null;
  readonly kind: Usage;
  readonly revision: string;
}

interface PropertyOwnershipPeriodRow {
  readonly id: string;
  readonly fromDay: string;
  readonly toDay: string | null;
  readonly shareN: string;
  readonly shareD: string;
  readonly revision: string;
}

interface PropertyCostsCategoryRow {
  readonly category: string;
  readonly group: "operating" | "capex" | "financing";
  readonly totalMinor: string | null;
  readonly count: number;
  readonly fxMissing: boolean;
}

interface PropertyCostsPeriodBucket {
  readonly month?: string;
  readonly year?: string;
  readonly operatingMinor: string | null;
  readonly capexMinor: string | null;
  readonly debtServiceMinor: string | null;
  readonly totalCashMinor: string | null;
  readonly fxMissing: boolean;
}

interface PropertyCostsAppliedFxRateRow {
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly day: string;
  readonly rate: RatioDto;
  readonly source: string;
  readonly basis: string;
  readonly kind: "frozen_snapshot" | "historical_fixing";
  readonly inverted: boolean;
}

interface PropertyCostsPayloadDto {
  readonly assetId: string;
  readonly assetName: string;
  readonly currency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly propertyRevision: string;
  readonly requestedPeriod: PeriodDto;
  readonly clippedPeriod: PeriodDto | null;
  readonly profile: PropertyProfileDto;
  readonly usagePeriods: readonly PropertyUsagePeriodRow[];
  readonly ownershipPeriods: readonly PropertyOwnershipPeriodRow[];
  readonly usageGaps: readonly PeriodDto[];
  readonly ownershipGaps: readonly PeriodDto[];
  readonly usageSummary: {
    readonly ownDays: number;
    readonly rentDays: number;
    readonly vacantDays: number;
    readonly gapDays: number;
    readonly operatingByUsage: {
      readonly own: string | null;
      readonly rent: string | null;
      readonly vacant: string | null;
      readonly unassigned: string | null;
    };
    readonly capexByUsage: {
      readonly own: string | null;
      readonly rent: string | null;
      readonly vacant: string | null;
      readonly unassigned: string | null;
    };
  };
  readonly report: {
    readonly value: {
      readonly operating: string;
      readonly capex: string;
      readonly perM2: RatioDto | null;
      readonly debtService: string;
      readonly outstanding: string;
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
  readonly nullableCosts: {
    readonly operating: string | null;
    readonly capex: string | null;
    readonly perM2: RatioDto | null;
    readonly debtService: string | null;
    readonly outstanding: string | null;
  };
  readonly financingSummary: {
    readonly installmentsTotalMinor: string | null;
    readonly loanPrincipalMinor: string | null;
    readonly loanInterestMinor: string | null;
    readonly loanExtraMinor: string | null;
    readonly financingFeesMinor: string | null;
    readonly outstandingMinor: string | null;
    readonly activeLoansCount: number;
    readonly deduplicatedInstallmentTransactions: number;
  };
  readonly byCategory: readonly PropertyCostsCategoryRow[];
  readonly monthly: readonly PropertyCostsPeriodBucket[];
  readonly annual: readonly PropertyCostsPeriodBucket[];
  readonly links: {
    readonly projects: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly currency: string;
      readonly budgetMinor: string;
      readonly status: string;
      readonly excludeTypical: boolean;
      readonly spentMinor: string;
      readonly remainingMinor: string;
      readonly estimateMinor: string;
    }>;
    readonly documents: ReadonlyArray<{
      readonly id: string;
      readonly docType: "receipt" | "invoice" | "bill";
      readonly vendorName: string | null;
      readonly originalFilename: string | null;
      readonly capturedOn: string | null;
      readonly currency: string | null;
      readonly totalMinor: string | null;
      readonly warrantyUntil: string | null;
      readonly statutoryWarrantyUntil: string | null;
    }>;
    readonly warranties: ReadonlyArray<{
      readonly id: string;
      readonly documentId: string;
      readonly warrantyKind: "warranty" | "statutory";
      readonly dueOn: string;
      readonly windowDays: 30 | 7;
      readonly status: string;
    }>;
  };
  readonly appliedFxRates: readonly PropertyCostsAppliedFxRateRow[];
}

interface UsageDraftRow {
  readonly key: string;
  readonly id?: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly kind: Usage;
}

interface OwnershipDraftRow {
  readonly key: string;
  readonly id?: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly shareN: string;
  readonly shareD: string;
}

const MAX_NUMERIC_78 = 10n ** 78n;

function parseOwnershipSharePair(
  rawN: string,
  rawD: string,
): { readonly shareN: string; readonly shareD: string } | "invalid" {
  const nStr = rawN.trim();
  const dStr = rawD.trim();
  if (!/^\d+$/.test(nStr) || !/^\d+$/.test(dStr)) {
    return "invalid";
  }
  const n = BigInt(nStr);
  const d = BigInt(dStr);
  if (n <= 0n || d <= 0n || n > d || n >= MAX_NUMERIC_78 || d >= MAX_NUMERIC_78) {
    return "invalid";
  }
  return { shareN: n.toString(10), shareD: d.toString(10) };
}

const INPUT_CLASS =
  "min-h-[36px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs text-[var(--tr-fg)] transition hover:border-[var(--tr-border-strong)]";

function formatMinorOrDash(
  minorStr: string | null,
  currency: string,
  fmtLocale: string,
  fallback = "—",
): string {
  if (minorStr === null) return fallback;
  return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
}

function formatPerM2Money(
  ratio: RatioDto,
  currency: string,
  fmtLocale: string,
): string {
  const minorPerM2 = roundRatio(BigInt(ratio.n), BigInt(ratio.d));
  return `${formatMoney({ minor: minorPerM2, currency }, fmtLocale)}/m²`;
}

function formatAreaMilliM2(areaMilliM2: string | null, fmtLocale: string): string {
  if (areaMilliM2 === null) return "—";
  const val = BigInt(areaMilliM2);
  const whole = val / 1000n;
  const frac = (val % 1000n).toString(10).padStart(3, "0").replace(/0+$/, "");
  const sep = getLocaleDecimalSeparator(fmtLocale);
  return frac.length > 0 ? `${whole.toString(10)}${sep}${frac} m²` : `${whole.toString(10)} m²`;
}

function areaMilliM2ToInputString(areaMilliM2: string | null): string {
  if (areaMilliM2 === null) return "";
  const val = BigInt(areaMilliM2);
  const whole = val / 1000n;
  const frac = (val % 1000n).toString(10).padStart(3, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole.toString(10)}.${frac}` : whole.toString(10);
}

function parseAreaM2InputToMilli(raw: string): string | null | "invalid" {
  const trimmed = raw.trim().replace(",", ".");
  if (trimmed === "") return null;
  const match = /^(\d+)(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (!match) return "invalid";
  const whole = BigInt(match[1]!);
  const fracPadded = (match[2] ?? "").padEnd(3, "0");
  const milli = whole * 1000n + BigInt(fracPadded);
  if (milli <= 0n) return "invalid";
  return milli.toString(10);
}

function minorToDecimalInput(minorStr: string | null, currency: string): string {
  if (minorStr === null) return "";
  const scale = currencyScale(currency);
  const val = BigInt(minorStr);
  if (scale === 0) return val.toString(10);
  const factor = 10n ** BigInt(scale);
  const whole = val / factor;
  const frac = (val % factor).toString(10).padStart(scale, "0");
  return `${whole.toString(10)}.${frac}`;
}

function parseOptionalMinorInput(
  raw: string,
  currency: string,
): string | null | "invalid" {
  const trimmed = raw.trim().replace(",", ".");
  if (trimmed === "") return null;
  try {
    const parsed = minor(trimmed, currency);
    if (parsed < 0n) return "invalid";
    return parsed.toString(10);
  } catch {
    return "invalid";
  }
}

export function PropertyCosts({
  assetId,
  assetCurrency,
  acquiredOn,
  disposedOn,
  locale,
  refreshSeq = 0,
  onMutated,
}: PropertyCostsProps) {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [fromInput, setFromInput] = useState<string>(acquiredOn);
  const [toInput, setToInput] = useState<string>(() => {
    if (disposedOn) return addCalendarDays(disposedOn, 1);
    const today = new Date();
    today.setUTCDate(today.getUTCDate() + 1);
    return today.toISOString().slice(0, 10);
  });
  const [data, setData] = useState<PropertyCostsPayloadDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [periodTab, setPeriodTab] = useState<"monthly" | "annual">("monthly");
  const [showWhy, setShowWhy] = useState<boolean>(false);
  const [showEditor, setShowEditor] = useState<boolean>(false);

  // Editor state
  const [areaInput, setAreaInput] = useState<string>("");
  const [feesInput, setFeesInput] = useState<string>("0");
  const [equityInput, setEquityInput] = useState<string>("");
  const [usageDrafts, setUsageDrafts] = useState<UsageDraftRow[]>([]);
  const [ownershipDrafts, setOwnershipDrafts] = useState<OwnershipDraftRow[]>([]);
  const [saving, setSaving] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);

  const fetchCsrfToken = useCallback(async (): Promise<string> => {
    const res = await fetch("/api/security/csrf", { credentials: "same-origin" });
    if (!res.ok) {
      throw new Error("CSRF_FETCH_FAILED");
    }
    const payload = (await res.json()) as { csrfToken?: string };
    if (!payload.csrfToken) {
      throw new Error("CSRF_MISSING");
    }
    return payload.csrfToken;
  }, []);

  const hydrateEditor = useCallback(
    (payload: PropertyCostsPayloadDto) => {
      setAreaInput(areaMilliM2ToInputString(payload.profile.areaMilliM2));
      setFeesInput(
        minorToDecimalInput(payload.profile.purchaseFeesMinor, payload.currency),
      );
      setEquityInput(
        minorToDecimalInput(payload.profile.equityMinor, payload.currency),
      );
      setUsageDrafts(
        payload.usagePeriods.map((u, idx) => ({
          key: u.id || `u-${idx}`,
          id: u.id,
          fromDay: u.fromDay,
          toDay: u.toDay ?? "",
          kind: u.kind,
        })),
      );
      setOwnershipDrafts(
        payload.ownershipPeriods.map((o, idx) => ({
          key: o.id || `o-${idx}`,
          id: o.id,
          fromDay: o.fromDay,
          toDay: o.toDay ?? "",
          shareN: o.shareN,
          shareD: o.shareD,
        })),
      );
    },
    [],
  );

  const loadCosts = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      try {
        const qs = new URLSearchParams();
        if (fromInput) qs.set("from", fromInput);
        if (toInput) qs.set("to", toInput);
        const res = await fetch(
          `/api/v1/assets/${encodeURIComponent(assetId)}/costs?${qs.toString()}`,
          {
            method: "GET",
            credentials: "same-origin",
            ...(signal ? { signal } : {}),
          },
        );
        if (!res.ok) {
          setLoadError(t("assetCosts.property.loadError"));
          return;
        }
        const payload = (await res.json()) as PropertyCostsPayloadDto;
        setData(payload);
        hydrateEditor(payload);
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") return;
        setLoadError(t("assetCosts.property.loadError"));
      } finally {
        setLoading(false);
      }
    },
    [assetId, fromInput, toInput, t, hydrateEditor],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadCosts(controller.signal);
    return () => controller.abort();
  }, [loadCosts, refreshSeq]);

  const handleSaveUsage = useCallback(async () => {
    if (!data || saving) return;
    setSaveError(null);
    setSaveSuccess(null);

    const parsedArea = parseAreaM2InputToMilli(areaInput);
    if (parsedArea === "invalid") {
      setSaveError(t("assetCosts.property.invalidArea"));
      return;
    }
    const parsedFees = parseOptionalMinorInput(feesInput, data.currency);
    if (parsedFees === "invalid") {
      setSaveError(t("assetCosts.property.invalidMoney"));
      return;
    }
    const parsedEquity = parseOptionalMinorInput(equityInput, data.currency);
    if (parsedEquity === "invalid") {
      setSaveError(t("assetCosts.property.invalidMoney"));
      return;
    }

    const usagePeriods = usageDrafts.map((row) => ({
      ...(row.id ? { id: row.id } : {}),
      fromDay: row.fromDay.trim(),
      toDay: row.toDay.trim() === "" ? null : row.toDay.trim(),
      kind: row.kind,
    }));

    const ownershipPeriods: Array<{
      readonly id?: string;
      readonly fromDay: string;
      readonly toDay: string | null;
      readonly shareN: string;
      readonly shareD: string;
    }> = [];
    for (const row of ownershipDrafts) {
      const parsedShare = parseOwnershipSharePair(row.shareN, row.shareD);
      if (parsedShare === "invalid") {
        setSaveError(t("assetCosts.property.invalidShareError"));
        return;
      }
      ownershipPeriods.push({
        ...(row.id ? { id: row.id } : {}),
        fromDay: row.fromDay.trim(),
        toDay: row.toDay.trim() === "" ? null : row.toDay.trim(),
        shareN: parsedShare.shareN,
        shareD: parsedShare.shareD,
      });
    }

    const nextFees = parsedFees ?? "0";
    const profileChanged =
      parsedArea !== data.profile.areaMilliM2 ||
      nextFees !== data.profile.purchaseFeesMinor ||
      parsedEquity !== data.profile.equityMinor;

    const usageChanged =
      usagePeriods.length !== data.usagePeriods.length ||
      usagePeriods.some((u, idx) => {
        const cur = data.usagePeriods[idx];
        return (
          !cur ||
          u.id !== cur.id ||
          u.fromDay !== cur.fromDay ||
          u.toDay !== cur.toDay ||
          u.kind !== cur.kind
        );
      });

    const ownershipChanged =
      ownershipPeriods.length !== data.ownershipPeriods.length ||
      ownershipPeriods.some((o, idx) => {
        const cur = data.ownershipPeriods[idx];
        return (
          !cur ||
          o.id !== cur.id ||
          o.fromDay !== cur.fromDay ||
          o.toDay !== cur.toDay ||
          o.shareN !== cur.shareN ||
          o.shareD !== cur.shareD
        );
      });

    if (!profileChanged && !usageChanged && !ownershipChanged) {
      setSaveSuccess(t("assetCosts.property.saved"));
      return;
    }

    const requestBody: {
      readonly revision: string;
      readonly profile?: {
        readonly areaMilliM2: string | null;
        readonly purchaseFeesMinor: string;
        readonly equityMinor: string | null;
      };
      readonly usagePeriods?: typeof usagePeriods;
      readonly ownershipPeriods?: typeof ownershipPeriods;
    } = {
      revision: data.propertyRevision,
      ...(profileChanged
        ? {
            profile: {
              areaMilliM2: parsedArea,
              purchaseFeesMinor: nextFees,
              equityMinor: parsedEquity,
            },
          }
        : {}),
      ...(usageChanged ? { usagePeriods } : {}),
      ...(ownershipChanged ? { ownershipPeriods } : {}),
    };

    setSaving(true);
    try {
      const headers = await buildAssetRequestHeaders({
        method: "PUT",
        idempotencyPrefix: `prop-usage-${assetId}`,
        getCsrfToken: fetchCsrfToken,
      });
      const res = await fetch(
        `/api/v1/assets/${encodeURIComponent(assetId)}/usage`,
        {
          method: "PUT",
          credentials: "same-origin",
          headers,
          body: JSON.stringify(requestBody),
        },
      );
      if (!res.ok) {
        const code = await extractApiErrorCode(res);
        if (code === "PERIOD_OVERLAP") {
          setSaveError(t("assetCosts.property.overlapError"));
        } else if (code === "PROPERTY_DISPOSED" || code === "POST_DISPOSAL_PERIOD") {
          setSaveError(t("assetCosts.property.disposedWriteError"));
        } else if (code === "REVISION_CONFLICT") {
          setSaveError(t("assetCosts.property.revisionConflict"));
        } else if (code === "INVALID_OWNERSHIP_SHARE") {
          setSaveError(t("assetCosts.property.invalidShareError"));
        } else {
          setSaveError(t("assetCosts.property.saveError"));
        }
        return;
      }

      setSaveSuccess(t("assetCosts.property.saved"));
      await loadCosts();
      onMutated?.();
    } catch {
      setSaveError(t("assetCosts.property.saveError"));
    } finally {
      setSaving(false);
    }
  }, [
    data,
    saving,
    areaInput,
    feesInput,
    equityInput,
    usageDrafts,
    ownershipDrafts,
    assetId,
    fetchCsrfToken,
    t,
    loadCosts,
    onMutated,
  ]);

  const formatMissingReason = (reason: string): string => {
    if (reason.startsWith("missing_fx_rate:")) {
      return `${t("assetCosts.property.fxMissingCell")} (${reason.slice("missing_fx_rate:".length)})`;
    }
    if (reason.startsWith("conflicting_installment_link:")) {
      return t("assetCosts.tco.missingReasons.conflicting_installment_link");
    }
    if (reason.startsWith("installment_amount_mismatch:")) {
      return t("assetCosts.tco.missingReasons.installment_amount_mismatch");
    }
    const key = `assetCosts.property.missingReasons.${reason}`;
    const translated = t(key);
    return translated === key ? reason : translated;
  };

  const currency = data?.currency ?? assetCurrency;

  return (
    <section
      className="mt-4 space-y-4 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 sm:p-4"
      data-testid={`property-costs-${assetId}`}
    >
      {/* Header & Period Filter */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Building2 className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
            <h4 className="text-sm font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.property.title")}
            </h4>
          </div>
          <p className="text-xs text-[var(--tr-fg-muted)]">
            {t("assetCosts.property.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
            <span>{t("assetCosts.tco.fromLabel")}</span>
            <input
              type="date"
              className={INPUT_CLASS}
              value={fromInput}
              onChange={(e) => setFromInput(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
            <span>{t("assetCosts.tco.toLabel")}</span>
            <input
              type="date"
              className={INPUT_CLASS}
              value={toInput}
              onChange={(e) => setToInput(e.target.value)}
            />
          </label>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void loadCosts()}
            disabled={loading}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("assetCosts.tco.refresh")}
          </Button>
        </div>
      </div>

      {loading && !data ? (
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("assetCosts.property.loading")}
        </p>
      ) : loadError ? (
        <p className="text-xs text-[var(--tr-danger)]">{loadError}</p>
      ) : data ? (
        <>
          {/* Incomplete Data Banner */}
          {!data.report.complete ? (
            <div
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warning-border,var(--tr-border))] bg-[var(--tr-surface-subtle)] p-2.5 text-xs text-[var(--tr-fg)]"
              role="status"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warning,var(--tr-accent))]"
                aria-hidden="true"
              />
              <span>
                {t("assetCosts.tco.incompleteBanner", {
                  reasons: data.report.missing.map(formatMissingReason).join("; "),
                })}
              </span>
            </div>
          ) : null}

          {/* KPI Summary Grid */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.property.operatingTitle")}
              </div>
              <MoneyAmount as="div" className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {formatMinorOrDash(data.nullableCosts.operating, currency, fmtLocale)}
              </MoneyAmount>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {data.usageSummary.vacantDays > 0
                  ? t("assetCosts.property.vacantPreservedHint", {
                      vacant: formatMinorOrDash(
                        data.usageSummary.operatingByUsage.vacant,
                        currency,
                        fmtLocale,
                      ),
                    })
                  : t("assetCosts.property.operatingHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.property.perM2Title")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {data.nullableCosts.perM2 ? (
                  <MoneyAmount>
                    {formatPerM2Money(data.nullableCosts.perM2, currency, fmtLocale)}
                  </MoneyAmount>
                ) : (
                  t("assetCosts.property.perM2Unavailable")
                )}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {data.profile.areaMilliM2
                  ? t("assetCosts.property.areaLabel", {
                      area: formatAreaMilliM2(data.profile.areaMilliM2, fmtLocale),
                    })
                  : t("assetCosts.property.areaMissingHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.property.capexTitle")}
              </div>
              <MoneyAmount as="div" className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {formatMinorOrDash(data.nullableCosts.capex, currency, fmtLocale)}
              </MoneyAmount>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.property.capexHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.property.financingTitle")}
              </div>
              <MoneyAmount as="div" className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {formatMinorOrDash(data.nullableCosts.debtService, currency, fmtLocale)}
              </MoneyAmount>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.property.outstandingLabel", {
                  amount: formatMinorOrDash(
                    data.nullableCosts.outstanding,
                    currency,
                    fmtLocale,
                  ),
                })}
              </div>
            </div>
          </div>

          {/* Usage & Ownership Profile Bar + Collapsible Editor */}
          <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("assetCosts.property.timelineTitle")}
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px] text-[var(--tr-fg-muted)]">
                  <span>
                    {t("assetCosts.property.usageDaysSummary", {
                      own: data.usageSummary.ownDays,
                      rent: data.usageSummary.rentDays,
                      vacant: data.usageSummary.vacantDays,
                      gap: data.usageSummary.gapDays,
                    })}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {data.disposedOn ? (
                  <Badge variant="outline">
                    {t("assetCosts.property.disposedReadOnlyBadge")}
                  </Badge>
                ) : null}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setShowEditor((v) => !v)}
                  disabled={Boolean(data.disposedOn)}
                >
                  {showEditor
                    ? t("assetCosts.property.hideEditor")
                    : t("assetCosts.property.editTimeline")}
                </Button>
              </div>
            </div>

            {showEditor && !data.disposedOn ? (
              <div className="space-y-4 border-t border-[var(--tr-border)] pt-3">
                {/* Profile fields */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="flex flex-col gap-1 text-xs text-[var(--tr-fg-muted)]">
                    <span>{t("assetCosts.property.areaInputLabel")}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={INPUT_CLASS}
                      placeholder="50.0"
                      value={areaInput}
                      onChange={(e) => setAreaInput(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-[var(--tr-fg-muted)]">
                    <span>
                      {t("assetCosts.property.purchaseFeesLabel", { currency })}
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={INPUT_CLASS}
                      value={feesInput}
                      onChange={(e) => setFeesInput(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-[var(--tr-fg-muted)]">
                    <span>{t("assetCosts.property.equityLabel", { currency })}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={INPUT_CLASS}
                      value={equityInput}
                      onChange={(e) => setEquityInput(e.target.value)}
                    />
                  </label>
                </div>

                {/* Usage periods */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[var(--tr-fg)]">
                      {t("assetCosts.property.usagePeriodsLabel")}
                    </span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        setUsageDrafts((prev) => [
                          ...prev,
                          {
                            key: `new-u-${Date.now()}-${prev.length}`,
                            fromDay: data.acquiredOn,
                            toDay: "",
                            kind: "own",
                          },
                        ])
                      }
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                      {t("assetCosts.property.addPeriod")}
                    </Button>
                  </div>
                  {usageDrafts.map((row, idx) => (
                    <div
                      key={row.key}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end"
                    >
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>{t("assetCosts.tco.fromLabel")}</span>
                        <input
                          type="date"
                          className={INPUT_CLASS}
                          value={row.fromDay}
                          onChange={(e) =>
                            setUsageDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, fromDay: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>{t("assetCosts.tco.toLabel")}</span>
                        <input
                          type="date"
                          className={INPUT_CLASS}
                          value={row.toDay}
                          onChange={(e) =>
                            setUsageDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, toDay: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>{t("assetCosts.property.usageKindLabel")}</span>
                        <select
                          className={INPUT_CLASS}
                          value={row.kind}
                          onChange={(e) =>
                            setUsageDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx
                                  ? { ...item, kind: e.target.value as Usage }
                                  : item,
                              ),
                            )
                          }
                        >
                          <option value="own">{t("assetCosts.property.usage.own")}</option>
                          <option value="rent">{t("assetCosts.property.usage.rent")}</option>
                          <option value="vacant">
                            {t("assetCosts.property.usage.vacant")}
                          </option>
                        </select>
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t("assetCosts.property.removePeriod")}
                        onClick={() =>
                          setUsageDrafts((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </div>

                {/* Ownership share periods */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="text-xs font-medium text-[var(--tr-fg)]">
                        {t("assetCosts.property.ownershipPeriodsLabel")}
                      </span>
                      <p className="text-[11px] text-[var(--tr-fg-muted)]">
                        {t("assetCosts.property.ownershipShareHint")}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        setOwnershipDrafts((prev) => [
                          ...prev,
                          {
                            key: `new-o-${Date.now()}-${prev.length}`,
                            fromDay: data.acquiredOn,
                            toDay: "",
                            shareN: "1",
                            shareD: "1",
                          },
                        ])
                      }
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                      {t("assetCosts.property.addPeriod")}
                    </Button>
                  </div>
                  {ownershipDrafts.map((row, idx) => {
                    const num = Number.parseInt(row.shareN, 10);
                    const den = Number.parseInt(row.shareD, 10);
                    const pctPreview =
                      Number.isFinite(num) && Number.isFinite(den) && den > 0 && num >= 0
                        ? new Intl.NumberFormat(fmtLocale, {
                            style: "percent",
                            maximumFractionDigits: 1,
                          }).format(num / den)
                        : null;
                    return (
                    <div
                      key={row.key}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_96px_96px_auto] sm:items-end"
                    >
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>{t("assetCosts.tco.fromLabel")}</span>
                        <input
                          type="date"
                          className={INPUT_CLASS}
                          value={row.fromDay}
                          onChange={(e) =>
                            setOwnershipDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, fromDay: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>{t("assetCosts.tco.toLabel")}</span>
                        <input
                          type="date"
                          className={INPUT_CLASS}
                          value={row.toDay}
                          onChange={(e) =>
                            setOwnershipDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, toDay: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>{t("assetCosts.property.shareNumeratorLabel")}</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          className={INPUT_CLASS}
                          placeholder="1"
                          value={row.shareN}
                          onChange={(e) =>
                            setOwnershipDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, shareN: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-[var(--tr-fg-muted)]">
                        <span>
                          {t("assetCosts.property.shareDenominatorLabel")}
                          {pctPreview ? ` (${pctPreview})` : ""}
                        </span>
                        <input
                          type="text"
                          inputMode="numeric"
                          className={INPUT_CLASS}
                          placeholder="1"
                          value={row.shareD}
                          onChange={(e) =>
                            setOwnershipDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, shareD: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t("assetCosts.property.removePeriod")}
                        onClick={() =>
                          setOwnershipDrafts((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                    );
                  })}
                </div>

                {saveError ? (
                  <p role="alert" aria-live="polite" className="text-xs text-[var(--tr-danger)]">
                    {saveError}
                  </p>
                ) : null}
                {saveSuccess ? (
                  <p role="status" aria-live="polite" className="text-xs text-[var(--tr-success,var(--tr-accent))]">
                    {saveSuccess}
                  </p>
                ) : null}

                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleSaveUsage()}
                    disabled={saving}
                  >
                    {saving
                      ? t("assetCosts.property.saving")
                      : t("assetCosts.property.saveTimeline")}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          {/* §8.3 Category Breakdown */}
          <div className="space-y-2">
            <h5 className="text-xs font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.property.categoryTableTitle")}
            </h5>
            <div className="space-y-2 sm:hidden" data-testid="property-costs-category-mobile-cards">
              {data.byCategory.map((row) => (
                <div
                  key={`m-cat-${row.category}`}
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs flex items-center justify-between gap-2"
                >
                  <div>
                    <p className="font-medium text-[var(--tr-fg)]">
                      {row.category === "loan_installments"
                        ? t("assetCosts.property.loanInstallmentsCategory")
                        : t(`assetCosts.kinds.${row.category}`)}
                    </p>
                    <p className="tr-muted">
                      {t(`assetCosts.property.groups.${row.group}`)} · {row.count}
                    </p>
                  </div>
                  <span className="font-medium tabular-nums text-[var(--tr-fg)]">
                    {row.fxMissing ? (
                      t("assetCosts.property.fxMissingCell")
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
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                    <th scope="col" className="py-1.5 pr-3 font-medium">
                      {t("assetCosts.tco.colCategory")}
                    </th>
                    <th scope="col" className="py-1.5 pr-3 font-medium">
                      {t("assetCosts.tco.colGroup")}
                    </th>
                    <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                      {t("assetCosts.tco.colCount")}
                    </th>
                    <th scope="col" className="py-1.5 text-right font-medium">
                      {t("assetCosts.tco.colAmount")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.byCategory.map((row) => (
                    <tr
                      key={row.category}
                      className="border-b border-[var(--tr-border)] last:border-b-0"
                    >
                      <td className="py-1.5 pr-3 text-[var(--tr-fg)]">
                        {row.category === "loan_installments"
                          ? t("assetCosts.property.loanInstallmentsCategory")
                          : t(`assetCosts.kinds.${row.category}`)}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--tr-fg-muted)]">
                        {t(`assetCosts.property.groups.${row.group}`)}
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg-muted)]">
                        {row.count}
                      </td>
                      <td className="py-1.5 text-right font-medium tabular-nums text-[var(--tr-fg)]">
                        {row.fxMissing ? (
                          t("assetCosts.property.fxMissingCell")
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

          {/* Monthly & Annual Breakdown */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="text-xs font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.tco.breakdownTitle")}
              </h5>
              <div className="flex gap-1" role="group" aria-label={t("assetCosts.tco.breakdownTitle")}>
                <Button
                  type="button"
                  size="sm"
                  aria-pressed={periodTab === "monthly"}
                  variant={periodTab === "monthly" ? "primary" : "secondary"}
                  onClick={() => setPeriodTab("monthly")}
                >
                  {t("assetCosts.tco.tabMonthly")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  aria-pressed={periodTab === "annual"}
                  variant={periodTab === "annual" ? "primary" : "secondary"}
                  onClick={() => setPeriodTab("annual")}
                >
                  {t("assetCosts.tco.tabAnnual")}
                </Button>
              </div>
            </div>
            {(periodTab === "monthly" ? data.monthly : data.annual).length === 0 ? (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {t("assetCosts.tco.noPeriodData")}
              </p>
            ) : (
              <>
                <div className="space-y-2 sm:hidden" data-testid="property-costs-period-mobile-cards">
                  {(periodTab === "monthly" ? data.monthly : data.annual).map(
                    (bucket) => (
                      <div
                        key={`m-bkt-${bucket.month ?? bucket.year}`}
                        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs space-y-1.5"
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-semibold text-[var(--tr-fg)]">
                            {bucket.month ?? bucket.year}
                          </span>
                          <MoneyAmount className="font-semibold tabular-nums text-[var(--tr-fg)]">
                            {formatMinorOrDash(bucket.totalCashMinor, currency, fmtLocale)}
                          </MoneyAmount>
                        </div>
                        <dl className="grid grid-cols-3 gap-2 tabular-nums">
                          <div>
                            <dt className="tr-muted">{t("assetCosts.tco.colOperating")}</dt>
                            <dd>
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.operatingMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </dd>
                          </div>
                          <div>
                            <dt className="tr-muted">{t("assetCosts.property.colCapex")}</dt>
                            <dd>
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.capexMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </dd>
                          </div>
                          <div className="text-right">
                            <dt className="tr-muted">{t("assetCosts.property.colDebtService")}</dt>
                            <dd>
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.debtServiceMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </dd>
                          </div>
                        </dl>
                      </div>
                    ),
                  )}
                </div>
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                        <th scope="col" className="py-1.5 pr-3 font-medium">
                          {t("assetCosts.tco.colPeriod")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                          {t("assetCosts.tco.colOperating")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                          {t("assetCosts.property.colCapex")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                          {t("assetCosts.property.colDebtService")}
                        </th>
                        <th scope="col" className="py-1.5 text-right font-medium">
                          {t("assetCosts.property.colTotal")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {(periodTab === "monthly" ? data.monthly : data.annual).map(
                        (bucket) => (
                          <tr
                            key={bucket.month ?? bucket.year}
                            className="border-b border-[var(--tr-border)] last:border-b-0"
                          >
                            <td className="py-1.5 pr-3 font-medium text-[var(--tr-fg)]">
                              {bucket.month ?? bucket.year}
                            </td>
                            <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.operatingMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </td>
                            <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.capexMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </td>
                            <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.debtServiceMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </td>
                            <td className="py-1.5 text-right font-medium tabular-nums text-[var(--tr-fg)]">
                              <MoneyAmount>
                                {formatMinorOrDash(bucket.totalCashMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            </td>
                          </tr>
                        ),
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Linked Projects, Invoices & Warranties (Evidence Only) */}
          <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
            <div className="text-xs font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.property.linksTitle")}
            </div>
            <p className="text-[11px] text-[var(--tr-fg-muted)]">
              {t("assetCosts.property.linksHint")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline">
                {t("assetCosts.card.evidenceProjects", {
                  count: data.links.projects.length,
                })}
              </Badge>
              <Badge variant="outline">
                {t("assetCosts.card.evidenceDocuments", {
                  count: data.links.documents.length,
                })}
              </Badge>
              <Badge variant="outline">
                {t("assetCosts.card.evidenceWarranties", {
                  count: data.links.warranties.length,
                })}
              </Badge>
            </div>
            {data.links.projects.length > 0 ? (
              <ul className="space-y-1 text-xs">
                {data.links.projects.map((proj) => (
                  <li
                    key={proj.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-[var(--tr-fg)]">
                        {proj.name}
                      </span>
                      {proj.excludeTypical ? (
                        <Badge variant="outline">
                          {t("assetCosts.property.excludedFromTypicalBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <span className="tabular-nums text-[var(--tr-fg-muted)]">
                      <MoneyAmount>
                        {formatMoney(
                          { minor: BigInt(proj.spentMinor), currency: proj.currency },
                          fmtLocale,
                        )}
                      </MoneyAmount>{" "}
                      /{" "}
                      <MoneyAmount>
                        {formatMoney(
                          { minor: BigInt(proj.budgetMinor), currency: proj.currency },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {/* §16.2 Provenance ("Where does this number come from?") */}
          <div className="border-t border-[var(--tr-border)] pt-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowWhy((v) => !v)}
            >
              <HelpCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {showWhy ? t("assetCosts.tco.whyHide") : t("assetCosts.tco.whyButton")}
              {showWhy ? (
                <ChevronUp className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
              )}
            </Button>

            {showWhy ? (
              <div className="mt-2 space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3 text-xs">
                <div className="font-semibold text-[var(--tr-fg)]">
                  {t("assetCosts.tco.whyTitle")}
                </div>
                <p className="text-[var(--tr-fg-muted)]">
                  {t("assetCosts.tco.whySourcesMeta", {
                    count: data.report.sources.length,
                    asOf: data.report.asOf,
                    version: data.report.version,
                  })}
                </p>
                {data.financingSummary.deduplicatedInstallmentTransactions > 0 ? (
                  <p className="text-[var(--tr-fg-muted)]">
                    {t("assetCosts.tco.whyDedupNote", {
                      count:
                        data.financingSummary.deduplicatedInstallmentTransactions,
                    })}
                  </p>
                ) : null}
                <div>
                  <div className="font-medium text-[var(--tr-fg)]">
                    {t("assetCosts.tco.whyAssumptions")}
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[var(--tr-fg-muted)]">
                    {data.report.assumptions.map((key) => (
                      <li key={key}>
                        {t(`assetCosts.property.assumptions.${key}`)}
                      </li>
                    ))}
                  </ul>
                </div>
                {data.appliedFxRates.length > 0 ? (
                  <div>
                    <div className="font-medium text-[var(--tr-fg)]">
                      {t("assetCosts.tco.whyFxRatesTitle")}
                    </div>
                    <ul className="mt-1 space-y-0.5 text-[var(--tr-fg-muted)]">
                      {data.appliedFxRates.map((fx, i) => (
                        <li key={`${fx.fromCurrency}-${fx.toCurrency}-${fx.day}-${i}`}>
                          {fx.fromCurrency}/{fx.toCurrency} ({fx.day}): {fx.rate.n}/
                          {fx.rate.d} [{fx.source}]
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}

export default PropertyCosts;
