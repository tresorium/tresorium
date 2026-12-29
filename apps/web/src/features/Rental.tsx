import { minor, roundRatio, type View } from "@tresorium/core";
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
  ChevronDown,
  ChevronUp,
  ExternalLink,
  HelpCircle,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  SplitPicker,
  TransactionPicker,
  type TransactionPickerOption,
} from "../components/EntityPickers.js";
import { getFormattingLocale } from "../i18n.js";
import { presentIssue } from "../lib/presentIssue.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";
import { buildAssetRequestHeaders } from "./propertyClient.js";

export interface RentalProps {
  readonly assetId: string;
  readonly assetName: string;
  readonly assetCurrency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly locale: UiLocaleId;
  readonly workspaceCountry?: string;
  readonly view?: View;
  readonly refreshSeq?: number;
  readonly onMutated?: () => void;
}

interface RentUsagePeriodRow {
  readonly id: string;
  readonly fromDay: string;
  readonly toDay: string | null;
  readonly kind: "own" | "rent" | "vacant";
  readonly revision: string;
}

interface RentReceiptRow {
  readonly id: string;
  readonly dueId: string;
  readonly transactionId: string;
  readonly splitId: string | null;
  readonly minor: string;
  readonly classification: "rent" | "pass_through" | "owner_utilities";
  readonly confirmed: boolean;
  readonly bookedOn: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
}

interface RentDueWithReceiptsRow {
  readonly due: {
    readonly id: string;
    readonly usageId: string;
    readonly dueOn: string;
    readonly minor: string;
    readonly currency: string;
    readonly notes: string | null;
  };
  readonly receivedMinor: string;
  readonly arrearsMinor: string;
  readonly passThroughMinor: string;
  readonly ownerUtilitiesMinor: string;
  readonly occurrence: {
    readonly id: string;
    readonly dueOn: string;
    readonly amountMinor: string;
    readonly remainingMinor: string;
    readonly currency: string;
    readonly state: "planned" | "paid" | "cancelled";
    readonly transactionId: string | null;
    readonly matchedTransactionId: string | null;
  } | null;
  readonly receipts: readonly RentReceiptRow[];
}

interface RentalDepositRow {
  readonly id: string;
  readonly transactionId: string | null;
  readonly day: string;
  readonly kind: "received" | "refunded" | "forfeited";
  readonly minor: string;
  readonly currency: string;
  readonly notes: string | null;
}

interface RentLedgerPayloadDto {
  readonly assetId: string;
  readonly assetName: string;
  readonly currency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly report: {
    readonly value: {
      readonly due: string;
      readonly received: string;
      readonly arrears: string;
      readonly depositLiability: string | null;
      readonly passThrough: string;
    } | null;
    readonly period: { readonly from: string; readonly to: string };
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
  readonly ownerUtilitiesMinor: string;
  readonly unconfirmedUtilitiesCount: number;
  readonly rentUsagePeriods: readonly RentUsagePeriodRow[];
  readonly dues: readonly RentDueWithReceiptsRow[];
  readonly deposits: readonly RentalDepositRow[];
  readonly heldDepositsByCurrency: ReadonlyArray<{
    readonly currency: string;
    readonly receivedMinor: string;
    readonly refundedMinor: string;
    readonly forfeitedMinor: string;
    readonly heldMinor: string;
  }>;
}

function defaultYearPeriod(): { from: string; to: string } {
  const year = new Date().getUTCFullYear();
  return {
    from: `${String(year).padStart(4, "0")}-01-01`,
    to: `${String(year + 1).padStart(4, "0")}-01-01`,
  };
}

function fmtMinor(
  value: string | null | undefined,
  currency: string,
  fmtLocale: string,
): string {
  if (value === null || value === undefined) return "—";
  return formatMoney({ minor: BigInt(value), currency }, fmtLocale);
}

function parsePositiveMinor(raw: string, currency: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, "").replace(",", ".");
  if (!trimmed) return null;
  try {
    const parsed = minor(trimmed, currency);
    if (parsed <= 0n) return null;
    return parsed.toString(10);
  } catch {
    return null;
  }
}

function parseNonNegativeMinor(raw: string, currency: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, "").replace(",", ".");
  if (!trimmed) return null;
  try {
    const parsed = minor(trimmed, currency);
    if (parsed < 0n) return null;
    return parsed.toString(10);
  } catch {
    return null;
  }
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error("CSRF_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF_FAILED");
  }
  return data.csrfToken;
}

interface RentalTaxPayloadDto {
  readonly year: number;
  readonly currency: string;
  readonly ruleVersion: string;
  readonly thresholdMinor: string;
  readonly totalQualifiedRevenueMinor: string;
  readonly relatedRevenueMinor: string;
  readonly unrelatedRevenueMinor: string;
  readonly baseRateBps: string;
  readonly excessRateBps: string;
  readonly relatedExcessRateBps: string;
  readonly allocationMethod: "proportional_to_qualified_revenue_largest_remainder";
  readonly currentRevenueFingerprint: string;
  readonly profile: {
    readonly id: string | null;
    readonly year: number;
    readonly maritalElection: boolean;
    readonly maritalCommunityConfirmed: boolean;
    readonly statementFiledConfirmed: boolean;
    readonly evidence: string | null;
    readonly ruleVersion: string;
    readonly verifiedMixedExcessSplit: boolean;
    readonly verifiedRelatedExcessMinor: string | null;
    readonly verifiedRevenueFingerprint: string | null;
    readonly revision: string;
    readonly updatedAt: string | null;
  };
  readonly inputs: ReadonlyArray<{
    readonly id: string;
    readonly year: number;
    readonly propertyRef: string;
    readonly day: string;
    readonly eligibleMinor: string;
    readonly related: boolean;
    readonly confirmed: boolean;
    readonly notes: string | null;
  }>;
  readonly classifications: ReadonlyArray<{
    readonly id: string;
    readonly year: number;
    readonly propertyRef: string;
    readonly related: boolean;
    readonly confirmed: boolean;
  }>;
  readonly byPropertyBreakdown: ReadonlyArray<{
    readonly propertyRef: string;
    readonly propertyName: string | null;
    readonly revenueMinor: string;
    readonly allocatedTaxMinor: string | null;
  }>;
  readonly unconfirmedReceiptsCount: number;
  readonly unconfirmedInputsCount: number;
  readonly legalSources: ReadonlyArray<{
    readonly title: string;
    readonly url: string;
    readonly updatedOn: string;
  }>;
  readonly report: {
    readonly value: {
      readonly tax: string;
      readonly byProperty: Readonly<Record<string, string>>;
    } | null;
    readonly period: { readonly from: string; readonly to: string };
    readonly currency: string;
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly asOf: string;
    readonly version: string;
    readonly assumptions: readonly string[];
  };
}

interface EditableRentalTaxInputRow {
  readonly key: string;
  readonly propertyRef: string;
  readonly day: string;
  readonly amountPln: string;
  readonly related: boolean;
  readonly confirmed: boolean;
  readonly notes: string;
}

interface EditableRentalTaxClassificationRow {
  readonly propertyRef: string;
  readonly propertyName: string | null;
  readonly related: boolean;
  readonly confirmed: boolean;
}

function minorToDecimalInput(minorStr: string): string {
  const neg = minorStr.startsWith("-");
  const digits = neg ? minorStr.slice(1) : minorStr;
  const padded = digits.padStart(3, "0");
  const whole = padded.slice(0, -2);
  const frac = padded.slice(-2);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function bpsToPercentLabel(bpsStr: string): string {
  const bps = BigInt(bpsStr);
  const neg = bps < 0n;
  const abs = neg ? -bps : bps;
  const whole = abs / 100n;
  const rem = abs % 100n;
  if (rem === 0n) return `${neg ? "-" : ""}${whole.toString(10)}`;
  const frac = rem.toString(10).padStart(2, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toString(10)}.${frac}`;
}

function formatRatioPercent(
  ratio: { readonly n: string; readonly d: string } | null | undefined,
  fmtLocale: string,
): string {
  if (!ratio) return "—";
  const n = BigInt(ratio.n);
  const d = BigInt(ratio.d);
  if (d <= 0n) return "—";
  const bps = roundRatio(n * 10_000n, d);
  const neg = bps < 0n;
  const abs = neg ? -bps : bps;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString(10).padStart(2, "0");
  const sep = getLocaleDecimalSeparator(fmtLocale);
  return `${neg ? "−" : ""}${whole.toString(10)}${sep}${frac}%`;
}

interface RentalPerformancePayloadDto {
  readonly assetId: string;
  readonly assetName: string;
  readonly currency: string;
  readonly view: View;
  readonly taxHiddenInSharedView: boolean;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly requestedPeriod: { readonly from: string; readonly to: string };
  readonly clippedPeriod: { readonly from: string; readonly to: string } | null;
  readonly isFullYear: boolean;
  readonly fullYearsCount: number;
  readonly report: {
    readonly value: {
      readonly noi: string;
      readonly cf: string | null;
      readonly roi: { readonly n: string; readonly d: string } | null;
      readonly cashOnCash: { readonly n: string; readonly d: string } | null;
      readonly xirr: { readonly n: string; readonly d: string } | null;
      readonly principal: string;
      readonly valueChange: string | null;
    } | null;
    readonly period: { readonly from: string; readonly to: string };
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
  readonly components: {
    readonly dueMinor: string;
    readonly receivedMinor: string | null;
    readonly operatingMinor: string | null;
    readonly installmentsMinor: string | null;
    readonly financingFeesMinor: string | null;
    readonly capexMinor: string | null;
    readonly cumulativeCapexMinor: string | null;
    readonly taxMinor: string | null;
    readonly principalMinor: string | null;
    readonly acquisitionCostMinor: string;
    readonly purchaseFeesMinor: string;
    readonly costBasisMinor: string | null;
    readonly investedEquityMinor: string | null;
    readonly startDebtMinor: string | null;
    readonly endDebtMinor: string | null;
  };
  readonly startValuation: {
    readonly source: "acquisition" | "appraisal" | "disposal";
    readonly day: string;
    readonly valueMinor: string;
    readonly appraisalId: string | null;
  } | null;
  readonly endValuation: {
    readonly source: "acquisition" | "appraisal" | "disposal";
    readonly day: string;
    readonly valueMinor: string;
    readonly appraisalId: string | null;
  } | null;
  readonly xirrSchedule: ReadonlyArray<{
    readonly day: string;
    readonly minor: string;
    readonly kind:
      | "initial_equity"
      | "rent_receipt"
      | "operating"
      | "capex"
      | "financing_fee"
      | "installment"
      | "tax"
      | "terminal_equity";
  }>;
}

function RentalPerformancePanel({
  assetId,
  fromDay,
  toDay,
  view,
  fmtLocale,
  refreshSeq,
}: {
  readonly assetId: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly view?: View;
  readonly fmtLocale: string;
  readonly refreshSeq: number;
}) {
  const { t } = useTranslation("assetCosts");
  const [perf, setPerf] = useState<RentalPerformancePayloadDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [showWhy, setShowWhy] = useState<boolean>(false);

  const fetchPerformance = useCallback(
    async (signal?: AbortSignal) => {
      if (!fromDay || !toDay || fromDay >= toDay) return;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ from: fromDay, to: toDay });
        if (view) params.set("view", view);
        const res = await fetch(
          `/api/v1/assets/${encodeURIComponent(assetId)}/rental-performance?${params.toString()}`,
          { credentials: "include", cache: "no-store", signal },
        );
        if (!res.ok) {
          throw new Error("PERF_LOAD_FAILED");
        }
        const json = (await res.json()) as RentalPerformancePayloadDto;
        setPerf(json);
      } catch {
        if (signal?.aborted) return;
        setError(t("assetCosts.rentalPerformance.loadError"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [assetId, fromDay, t, toDay, view],
  );

  useEffect(() => {
    const ac = new AbortController();
    void fetchPerformance(ac.signal);
    return () => ac.abort();
  }, [fetchPerformance, refreshSeq]);

  const currency = perf?.currency ?? "PLN";
  const val = perf?.report.value ?? null;
  const valueChangeBig =
    val?.valueChange !== null && val?.valueChange !== undefined
      ? BigInt(val.valueChange)
      : null;

  return (
    <div className="mt-4 space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <TrendingUp
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h5 className="text-sm font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.rentalPerformance.title")}
            </h5>
            {perf?.taxHiddenInSharedView ? (
              <Badge variant="outline">
                {t("assetCosts.rentalPerformance.sharedTaxHiddenBadge")}
              </Badge>
            ) : null}
            {perf && !perf.report.complete ? (
              <Badge variant="warn">
                {t("assetCosts.rentalPerformance.partialBadge")}
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
            {t("assetCosts.rentalPerformance.subtitle")}
          </p>
        </div>
      </div>

      {loading && !perf ? (
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("assetCosts.rentalPerformance.loading")}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger)]/5 px-3 py-2 text-xs text-[var(--tr-danger)]"
        >
          {error}
        </div>
      ) : null}

      {perf ? (
        <>
          {perf.taxHiddenInSharedView ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-xs text-[var(--tr-fg)]"
            >
              <Lock
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <p>{t("assetCosts.rentalPerformance.sharedTaxHiddenBanner")}</p>
            </div>
          ) : null}

          {!perf.isFullYear && perf.clippedPeriod !== null ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-[var(--tr-fg)]"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                aria-hidden="true"
              />
              <p>{t("assetCosts.rentalPerformance.incompleteYearBanner")}</p>
            </div>
          ) : null}

          {!perf.report.complete && perf.report.missing.length > 0 ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-[var(--tr-fg)]"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                aria-hidden="true"
              />
              <div>
                <p className="font-medium">
                  {t("assetCosts.rentalPerformance.partialWarningTitle")}
                </p>
                <p className="mt-0.5 text-[var(--tr-fg-muted)]">
                  {perf.report.missing
                    .map((code) =>
                      t(`assetCosts.rentalPerformance.missingReasons.${code}`, {
                        defaultValue: presentIssue(code, t).title,
                      }),
                    )
                    .join(" · ")}
                </p>
              </div>
            </div>
          ) : null}

          {/* 7 Economic Performance KPI Cards (responsive 1 -> 2 -> 4 columns for 390px mobile) */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.noiTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(val?.noi, currency, fmtLocale)}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.noiHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.cfTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {val?.cf !== null && val?.cf !== undefined
                  ? fmtMinor(val.cf, currency, fmtLocale)
                  : perf.taxHiddenInSharedView
                    ? t("assetCosts.rentalPerformance.hiddenInShared")
                    : t("assetCosts.rentalPerformance.unavailable")}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.cfHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.roiTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {val?.roi
                  ? formatRatioPercent(val.roi, fmtLocale)
                  : t("assetCosts.rentalPerformance.unavailable")}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.roiHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.cashOnCashTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {val?.cashOnCash
                  ? formatRatioPercent(val.cashOnCash, fmtLocale)
                  : perf.taxHiddenInSharedView
                    ? t("assetCosts.rentalPerformance.hiddenInShared")
                    : t("assetCosts.rentalPerformance.unavailable")}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.cashOnCashHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.xirrTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {val?.xirr
                  ? formatRatioPercent(val.xirr, fmtLocale)
                  : perf.taxHiddenInSharedView
                    ? t("assetCosts.rentalPerformance.hiddenInShared")
                    : t("assetCosts.rentalPerformance.unavailable")}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.xirrHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.principalTitle")}
              </div>
              <MoneyAmount as="div" className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(val?.principal, currency, fmtLocale)}
              </MoneyAmount>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.principalHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 sm:col-span-2">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalPerformance.valueChangeTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {val?.valueChange !== null && val?.valueChange !== undefined ? (
                  <MoneyAmount>{fmtMinor(val.valueChange, currency, fmtLocale)}</MoneyAmount>
                ) : (
                  t("assetCosts.rentalPerformance.unavailable")
                )}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {valueChangeBig === null
                  ? t("assetCosts.rentalPerformance.valueChangeHint")
                  : valueChangeBig >= 0n
                    ? t("assetCosts.rentalPerformance.valueChangeAppreciation")
                    : t("assetCosts.rentalPerformance.valueChangeDepreciation")}
              </div>
            </div>
          </div>

          {/* §16.2 Provenance Drawer: "Where does this number come from?" */}
          <div className="border-t border-[var(--tr-border)] pt-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowWhy((prev) => !prev)}
            >
              <HelpCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {showWhy
                ? t("assetCosts.tco.whyHide")
                : t("assetCosts.rentalPerformance.whyTitle")}
              {showWhy ? (
                <ChevronUp className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
              )}
            </Button>

            {showWhy ? (
              <div className="mt-2 space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs">
                <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyRevenues")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {fmtMinor(perf.components.dueMinor, currency, fmtLocale)}{" "}
                      /{" "}
                      {fmtMinor(
                        perf.components.receivedMinor,
                        currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyOperating")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {fmtMinor(
                        perf.components.operatingMinor,
                        currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyFinancing")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {fmtMinor(
                        perf.components.installmentsMinor,
                        currency,
                        fmtLocale,
                      )}{" "}
                      +{" "}
                      {fmtMinor(
                        perf.components.financingFeesMinor,
                        currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyTax")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {perf.taxHiddenInSharedView
                        ? t("assetCosts.rentalPerformance.hiddenInShared")
                        : fmtMinor(
                            perf.components.taxMinor,
                            currency,
                            fmtLocale,
                          )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyCapex", {
                        cumulative: fmtMinor(
                          perf.components.cumulativeCapexMinor,
                          currency,
                          fmtLocale,
                        ),
                      })}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {fmtMinor(
                        perf.components.capexMinor,
                        currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyCostBasis")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {fmtMinor(
                        perf.components.costBasisMinor,
                        currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyEquity")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {fmtMinor(
                        perf.components.investedEquityMinor,
                        currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalPerformance.whyValuation")}
                    </dt>
                    <dd className="font-medium tabular-nums text-[var(--tr-fg)]">
                      {perf.startValuation
                        ? `${fmtMinor(perf.startValuation.valueMinor, currency, fmtLocale)} (${perf.startValuation.day})`
                        : "—"}{" "}
                      →{" "}
                      {perf.endValuation
                        ? `${fmtMinor(perf.endValuation.valueMinor, currency, fmtLocale)} (${perf.endValuation.day})`
                        : "—"}
                    </dd>
                  </div>
                </dl>

                {perf.xirrSchedule.length > 0 ? (
                  <div className="space-y-1.5 border-t border-[var(--tr-border)] pt-2">
                    <div className="font-medium text-[var(--tr-fg)]">
                      {t(
                        "assetCosts.rentalPerformance.whyXirrScheduleTitle",
                        { count: perf.xirrSchedule.length },
                      )}
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-[var(--tr-border)] text-[11px] text-[var(--tr-fg-muted)]">
                            <th className="py-1 pr-3">
                              {t("assetCosts.rentalPerformance.colDay")}
                            </th>
                            <th className="py-1 pr-3">
                              {t("assetCosts.rentalPerformance.colFlowKind")}
                            </th>
                            <th className="py-1 text-right">
                              {t("assetCosts.rentalPerformance.colFlowAmount")}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {perf.xirrSchedule.map((flow, idx) => (
                            <tr
                              key={`${flow.day}-${flow.kind}-${idx}`}
                              className="border-b border-[var(--tr-border)]/60"
                            >
                              <td className="py-1 pr-3 tabular-nums text-[var(--tr-fg)]">
                                {flow.day}
                              </td>
                              <td className="py-1 pr-3 text-[var(--tr-fg-muted)]">
                                {t(
                                  `assetCosts.rentalPerformance.flowKinds.${flow.kind}`,
                                  { defaultValue: presentIssue(flow.kind, t).title },
                                )}
                              </td>
                              <td className="py-1 text-right tabular-nums text-[var(--tr-fg)]">
                                {fmtMinor(flow.minor, currency, fmtLocale)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}

                <div className="space-y-1 border-t border-[var(--tr-border)] pt-2">
                  <p className="font-medium text-[var(--tr-fg)]">
                    {t("assetCosts.tco.whySourcesMeta", {
                      count: perf.report.sources.length,
                      asOf: perf.report.asOf,
                      version: perf.report.version,
                    })}
                  </p>
                  <ul className="list-disc space-y-1 pl-4 text-[var(--tr-fg-muted)]">
                    {perf.report.assumptions.map((key) => (
                      <li key={key}>
                        {t(`assetCosts.rentalPerformance.assumptions.${key}`, {
                          defaultValue: presentIssue(key, t).title,
                        })}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

function PrivateRentalTaxPanel({
  assetId,
  initialYear,
  fmtLocale,
  refreshSeq,
  onTaxMutated,
}: {
  readonly assetId: string;
  readonly initialYear: number;
  readonly fmtLocale: string;
  readonly refreshSeq: number;
  readonly onTaxMutated?: () => void;
}) {
  const { t } = useTranslation("assetCosts");
  const [taxYear, setTaxYear] = useState<number>(initialYear);
  const [taxYearInput, setTaxYearInput] = useState<string>(String(initialYear));
  const [loadedTaxYear, setLoadedTaxYear] = useState<number | null>(null);
  const [taxData, setTaxData] = useState<RentalTaxPayloadDto | null>(null);
  const [taxLoading, setTaxLoading] = useState<boolean>(false);
  const [taxError, setTaxError] = useState<string | null>(null);
  const [showConfig, setShowConfig] = useState<boolean>(false);
  const taxFetchSeqRef = useRef<number>(0);

  // Config form state
  const [maritalElection, setMaritalElection] = useState<boolean>(false);
  const [maritalCommConfirmed, setMaritalCommConfirmed] =
    useState<boolean>(false);
  const [stmtFiledConfirmed, setStmtFiledConfirmed] = useState<boolean>(false);
  const [evidence, setEvidence] = useState<string>("");
  const [verifiedMixedSplit, setVerifiedMixedSplit] = useState<boolean>(false);
  const [verifiedRelatedExcessPln, setVerifiedRelatedExcessPln] =
    useState<string>("");
  const [editClassifications, setEditClassifications] = useState<
    EditableRentalTaxClassificationRow[]
  >([]);
  const [editInputs, setEditInputs] = useState<EditableRentalTaxInputRow[]>([]);
  const [savingTax, setSavingTax] = useState<boolean>(false);
  const [saveTaxError, setSaveTaxError] = useState<string | null>(null);
  const [saveTaxSuccess, setSaveTaxSuccess] = useState<string | null>(null);

  const taxYearIsFresh =
    loadedTaxYear === taxYear && taxData !== null && !taxLoading && !taxError;

  const invalidateMixedVerification = useCallback(() => {
    setVerifiedMixedSplit(false);
    setVerifiedRelatedExcessPln("");
  }, []);

  const syncFormFromPayload = useCallback(
    (payload: RentalTaxPayloadDto) => {
      const isStaleVerification = payload.report.missing.includes(
        "mixed_excess_verification_stale",
      );
      setMaritalElection(payload.profile.maritalElection);
      setMaritalCommConfirmed(payload.profile.maritalCommunityConfirmed);
      setStmtFiledConfirmed(payload.profile.statementFiledConfirmed);
      setEvidence(payload.profile.evidence ?? "");
      // Require deliberate re-verification whenever the persisted fingerprint is stale.
      setVerifiedMixedSplit(
        payload.profile.verifiedMixedExcessSplit && !isStaleVerification,
      );
      setVerifiedRelatedExcessPln(
        payload.profile.verifiedRelatedExcessMinor !== null
          ? minorToDecimalInput(payload.profile.verifiedRelatedExcessMinor)
          : "",
      );
      const clsByRef = new Map<
        string,
        { readonly related: boolean; readonly confirmed: boolean }
      >();
      for (const c of payload.classifications) {
        clsByRef.set(c.propertyRef, {
          related: c.related,
          confirmed: c.confirmed,
        });
      }
      const externalRefs = new Set(payload.inputs.map((i) => i.propertyRef));
      const rowsByRef = new Map<string, EditableRentalTaxClassificationRow>();
      for (const c of payload.classifications) {
        const b = payload.byPropertyBreakdown.find(
          (item) => item.propertyRef === c.propertyRef,
        );
        rowsByRef.set(c.propertyRef, {
          propertyRef: c.propertyRef,
          propertyName: b?.propertyName ?? null,
          related: c.related,
          confirmed: c.confirmed,
        });
      }
      for (const b of payload.byPropertyBreakdown) {
        if (externalRefs.has(b.propertyRef) && !rowsByRef.has(b.propertyRef)) {
          continue;
        }
        if (!rowsByRef.has(b.propertyRef)) {
          const existing = clsByRef.get(b.propertyRef);
          rowsByRef.set(b.propertyRef, {
            propertyRef: b.propertyRef,
            propertyName: b.propertyName,
            related: existing?.related ?? false,
            confirmed: existing?.confirmed ?? false,
          });
        }
      }
      if (!rowsByRef.has(assetId)) {
        const existing = clsByRef.get(assetId);
        rowsByRef.set(assetId, {
          propertyRef: assetId,
          propertyName: null,
          related: existing?.related ?? false,
          confirmed: existing?.confirmed ?? false,
        });
      }
      setEditClassifications([...rowsByRef.values()]);
      setEditInputs(
        payload.inputs.map((inp) => ({
          key: inp.id,
          propertyRef: inp.propertyRef,
          day: inp.day,
          amountPln: minorToDecimalInput(inp.eligibleMinor),
          related: inp.related,
          confirmed: inp.confirmed,
          notes: inp.notes ?? "",
        })),
      );
    },
    [assetId],
  );

  const activeTaxYearRef = useRef(taxYear);
  activeTaxYearRef.current = taxYear;

  const fetchRentalTax = useCallback(
    async (signal?: AbortSignal) => {
      const seq = ++taxFetchSeqRef.current;
      setTaxLoading(true);
      setSavingTax(false);
      setTaxError(null);
      setSaveTaxError(null);
      setSaveTaxSuccess(null);
      setLoadedTaxYear(null);
      setTaxData(null);
      setMaritalElection(false);
      setMaritalCommConfirmed(false);
      setStmtFiledConfirmed(false);
      setEvidence("");
      setVerifiedMixedSplit(false);
      setVerifiedRelatedExcessPln("");
      setEditClassifications([]);
      setEditInputs([]);
      try {
        const res = await fetch(
          `/api/v1/rental-tax/${encodeURIComponent(String(taxYear))}`,
          { credentials: "include", cache: "no-store", signal },
        );
        if (signal?.aborted || seq !== taxFetchSeqRef.current) return;
        if (!res.ok) {
          throw new Error("TAX_LOAD_FAILED");
        }
        const json = (await res.json()) as RentalTaxPayloadDto;
        if (signal?.aborted || seq !== taxFetchSeqRef.current) return;
        setTaxData(json);
        setLoadedTaxYear(json.year);
        syncFormFromPayload(json);
      } catch {
        if (signal?.aborted || seq !== taxFetchSeqRef.current) return;
        setTaxData(null);
        setLoadedTaxYear(null);
        setTaxError(t("assetCosts.rentalTax.loadError"));
      } finally {
        if (!signal?.aborted && seq === taxFetchSeqRef.current) {
          setTaxLoading(false);
        }
      }
    },
    [syncFormFromPayload, t, taxYear],
  );

  useEffect(() => {
    const ac = new AbortController();
    void fetchRentalTax(ac.signal);
    return () => ac.abort();
  }, [fetchRentalTax, refreshSeq]);

  const handleSaveTaxSettings = async () => {
    if (!taxYearIsFresh || !taxData) {
      return;
    }
    setSaveTaxError(null);
    setSaveTaxSuccess(null);

    if (maritalElection && (!maritalCommConfirmed || !stmtFiledConfirmed)) {
      setSaveTaxError(t("assetCosts.rentalTax.maritalConfirmRequiredError"));
      return;
    }

    const parsedInputs: Array<{
      propertyRef: string;
      day: string;
      eligibleMinor: string;
      related: boolean;
      confirmed: boolean;
      notes?: string;
    }> = [];
    for (const row of editInputs) {
      const ref = row.propertyRef.trim();
      const parsedMinor = parsePositiveMinor(row.amountPln, "PLN");
      const dayYear = Number.parseInt(row.day.slice(0, 4), 10);
      if (!ref || !parsedMinor || dayYear !== taxYear) {
        setSaveTaxError(t("assetCosts.rentalTax.invalidInputError"));
        return;
      }
      parsedInputs.push({
        propertyRef: ref,
        day: row.day,
        eligibleMinor: parsedMinor,
        related: row.related,
        confirmed: row.confirmed,
        ...(row.notes.trim() ? { notes: row.notes.trim() } : {}),
      });
    }

    let parsedVerifiedRelatedExcessMinor: string | null = null;
    if (taxYear >= 2027 && verifiedMixedSplit && verifiedRelatedExcessPln.trim()) {
      parsedVerifiedRelatedExcessMinor = parseNonNegativeMinor(
        verifiedRelatedExcessPln,
        "PLN",
      );
      if (parsedVerifiedRelatedExcessMinor === null) {
        setSaveTaxError(t("assetCosts.rentalTax.invalidInputError"));
        return;
      }
    }

    const wasStaleVerification = Boolean(
      taxData.report.missing.includes("mixed_excess_verification_stale"),
    );

    const saveYear = taxYear;
    const saveSeq = taxFetchSeqRef.current;

    setSavingTax(true);
    try {
      const headers = await buildAssetRequestHeaders({
        method: "PUT",
        idempotencyPrefix: "rental-tax",
        getCsrfToken: fetchCsrfToken,
      });
      if (
        activeTaxYearRef.current !== saveYear ||
        saveSeq !== taxFetchSeqRef.current
      ) {
        return;
      }
      const res = await fetch(
        `/api/v1/rental-tax/${encodeURIComponent(String(saveYear))}`,
        {
          method: "PUT",
          credentials: "include",
          headers,
          body: JSON.stringify({
            maritalElection,
            maritalCommunityConfirmed: maritalCommConfirmed,
            statementFiledConfirmed: stmtFiledConfirmed,
            evidence: evidence.trim() ? evidence.trim() : null,
            expectedRevision: taxData.profile.revision ?? "0",
            ...(verifiedMixedSplit
              ? {
                  verifiedMixedExcessSplit: true,
                  verifiedRevenueFingerprint: taxData.currentRevenueFingerprint,
                  ...(parsedVerifiedRelatedExcessMinor !== null
                    ? {
                        verifiedRelatedExcessMinor:
                          parsedVerifiedRelatedExcessMinor,
                      }
                    : {}),
                }
              : taxData.profile.verifiedMixedExcessSplit && !wasStaleVerification
                ? { verifiedMixedExcessSplit: false }
                : {}),
            classifications: editClassifications.map((c) => ({
              propertyRef: c.propertyRef,
              related: c.related,
              confirmed: c.confirmed,
            })),
            inputs: parsedInputs,
          }),
        },
      );
      if (
        activeTaxYearRef.current !== saveYear ||
        saveSeq !== taxFetchSeqRef.current
      ) {
        return;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          readonly code?: string;
        } | null;
        if (
          activeTaxYearRef.current !== saveYear ||
          saveSeq !== taxFetchSeqRef.current
        ) {
          return;
        }
        if (res.status === 409 && errBody?.code === "RENTAL_TAX_REVENUE_CHANGED") {
          setSaveTaxError(t("assetCosts.rentalTax.revenueChangedError"));
          return;
        }
        setSaveTaxError(t("assetCosts.rentalTax.taxSettingsSaveError"));
        return;
      }
      const updated = (await res.json()) as RentalTaxPayloadDto;
      if (
        activeTaxYearRef.current !== saveYear ||
        saveSeq !== taxFetchSeqRef.current
      ) {
        return;
      }
      setTaxData(updated);
      setLoadedTaxYear(updated.year);
      syncFormFromPayload(updated);
      setSaveTaxSuccess(t("assetCosts.rentalTax.taxSettingsSaved"));
      onTaxMutated?.();
    } catch {
      if (
        activeTaxYearRef.current !== saveYear ||
        saveSeq !== taxFetchSeqRef.current
      ) {
        return;
      }
      setSaveTaxError(t("assetCosts.rentalTax.taxSettingsSaveError"));
    } finally {
      if (
        activeTaxYearRef.current === saveYear &&
        saveSeq === taxFetchSeqRef.current
      ) {
        setSavingTax(false);
      }
    }
  };

  const thresholdBig = taxData ? BigInt(taxData.thresholdMinor) : 10_000_000n;
  const revenueBig = taxData
    ? BigInt(taxData.totalQualifiedRevenueMinor)
    : 0n;
  const rawPct =
    thresholdBig > 0n ? Number((revenueBig * 100n) / thresholdBig) : 0;
  const barPct = Math.min(100, Math.max(0, rawPct));
  const thisPropertyAllocated =
    taxData?.report.value?.byProperty[assetId] ?? null;

  return (
    <div className="mt-4 space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Lock
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h5 className="text-sm font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.rentalTax.title")}
            </h5>
            <Badge variant="outline">
              {t("assetCosts.rentalTax.privateOnlyBadge")}
            </Badge>
            {taxData ? (
              <Badge variant="default">{taxData.ruleVersion}</Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
            {t("assetCosts.rentalTax.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.rentalTax.yearLabel")}
            <input
              type="number"
              min={2020}
              max={2100}
              value={taxYearInput}
              onChange={(e) => {
                const raw = e.target.value;
                setTaxYearInput(raw);
                const trimmed = raw.trim();
                if (/^\d{4}$/.test(trimmed)) {
                  const parsed = Number.parseInt(trimmed, 10);
                  if (
                    Number.isInteger(parsed) &&
                    parsed >= 2020 &&
                    parsed <= 2100
                  ) {
                    setTaxYear(parsed);
                  }
                }
              }}
              onBlur={() => {
                const trimmed = taxYearInput.trim();
                const parsed = /^\d{4}$/.test(trimmed)
                  ? Number.parseInt(trimmed, 10)
                  : Number.NaN;
                if (
                  Number.isInteger(parsed) &&
                  parsed >= 2020 &&
                  parsed <= 2100
                ) {
                  setTaxYear(parsed);
                  setTaxYearInput(String(parsed));
                } else {
                  setTaxYearInput(String(taxYear));
                }
              }}
              className="mt-0.5 w-24 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs tabular-nums text-[var(--tr-fg)]"
            />
          </label>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setShowConfig((prev) => !prev)}
          >
            <SlidersHorizontal className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {showConfig
              ? t("assetCosts.rentalTax.hideConfigButton")
              : t("assetCosts.rentalTax.configureButton")}
          </Button>
        </div>
      </div>

      {taxLoading && !taxData ? (
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("assetCosts.rentalTax.loading")}
        </p>
      ) : null}

      {taxError ? (
        <div
          role="alert"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger)]/5 px-3 py-2 text-xs text-[var(--tr-danger)]"
        >
          {taxError}
        </div>
      ) : null}

      {taxData ? (
        <>
          {!taxData.report.complete ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-[var(--tr-fg)]"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                aria-hidden="true"
              />
              <div>
                <p className="font-medium">
                  {t("assetCosts.rentalTax.partialWarningTitle")}
                </p>
                <p className="mt-0.5 text-[var(--tr-fg-muted)]">
                  {taxData.report.missing
                    .map((code) =>
                      t(`assetCosts.rentalTax.missingReasons.${code}`, {
                        defaultValue: presentIssue(code, t).title,
                      }),
                    )
                    .join(" · ")}
                </p>
              </div>
            </div>
          ) : null}

          {/* Summary KPI Grid */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalTax.annualTaxTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(taxData.report.value?.tax, "PLN", fmtLocale)}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalTax.qualifiedRevenueTitle")}
              </div>
              <MoneyAmount
                as="div"
                className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]"
              >
                {fmtMinor(
                  taxData.totalQualifiedRevenueMinor,
                  "PLN",
                  fmtLocale,
                )}
              </MoneyAmount>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalTax.thresholdTitle")}
              </div>
              <MoneyAmount
                as="div"
                className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]"
              >
                {fmtMinor(taxData.thresholdMinor, "PLN", fmtLocale)}
              </MoneyAmount>
              <progress
                className="tr-progress mt-1.5 h-1.5 w-full"
                value={barPct}
                max={100}
                aria-label={t("assetCosts.rentalTax.thresholdTitle")}
              />
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalTax.thresholdProgress", {
                  used: fmtMinor(
                    taxData.totalQualifiedRevenueMinor,
                    "PLN",
                    fmtLocale,
                  ),
                  limit: fmtMinor(taxData.thresholdMinor, "PLN", fmtLocale),
                  percent: rawPct,
                })}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rentalTax.thisPropertyAllocatedTitle")}
              </div>
              <MoneyAmount
                as="div"
                className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]"
              >
                {fmtMinor(thisPropertyAllocated, "PLN", fmtLocale)}
              </MoneyAmount>
            </div>
          </div>

          <div className="space-y-1 text-[11px] text-[var(--tr-fg-muted)]">
            <p>
              {t("assetCosts.rentalTax.ratesSummary", {
                base: bpsToPercentLabel(taxData.baseRateBps),
                excess: bpsToPercentLabel(taxData.excessRateBps),
                related: bpsToPercentLabel(taxData.relatedExcessRateBps),
              })}
            </p>
            <p>
              <span className="font-medium text-[var(--tr-fg)]">
                {t("assetCosts.rentalTax.allocationMethodLabel")}{" "}
              </span>
              {t("assetCosts.rentalTax.allocationMethodValue")}
            </p>
          </div>

          {/* Per-property allocation table (taxpayer only) */}
          {taxData.byPropertyBreakdown.length > 0 ? (
            <div className="space-y-1.5">
              <h6 className="text-xs font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.rentalTax.byPropertyTitle")}
              </h6>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)] text-[11px] text-[var(--tr-fg-muted)]">
                      <th className="py-1.5 pr-3">
                        {t("assetCosts.rentalTax.colProperty")}
                      </th>
                      <th className="py-1.5 pr-3 text-right">
                        {t("assetCosts.rentalTax.colRevenue")}
                      </th>
                      <th className="py-1.5 text-right">
                        {t("assetCosts.rentalTax.colAllocatedTax")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {taxData.byPropertyBreakdown.map((item) => (
                      <tr
                        key={item.propertyRef}
                        className="border-b border-[var(--tr-border)]/60"
                      >
                        <td className="py-1.5 pr-3 text-[var(--tr-fg)]">
                          <span>{item.propertyName ?? item.propertyRef}</span>
                          {item.propertyRef === assetId ? (
                            <Badge variant="accent" className="ml-2">
                              {t("assetCosts.rentalTax.thisPropertyBadge")}
                            </Badge>
                          ) : null}
                        </td>
                        <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                          {fmtMinor(item.revenueMinor, "PLN", fmtLocale)}
                        </td>
                        <td className="py-1.5 text-right font-medium tabular-nums text-[var(--tr-fg)]">
                          {fmtMinor(item.allocatedTaxMinor, "PLN", fmtLocale)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* Configurable spousal threshold & private external inputs */}
          {showConfig ? (
            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
              <div className="space-y-2">
                <label className="flex items-start gap-2 text-xs font-medium text-[var(--tr-fg)]">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={maritalElection}
                    onChange={(e) => {
                      setMaritalElection(e.target.checked);
                      invalidateMixedVerification();
                    }}
                  />
                  {t("assetCosts.rentalTax.maritalElectionLabel")}
                </label>

                <label className="flex items-start gap-2 pl-5 text-xs text-[var(--tr-fg-muted)]">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={maritalCommConfirmed}
                    onChange={(e) => {
                      setMaritalCommConfirmed(e.target.checked);
                      invalidateMixedVerification();
                    }}
                  />
                  {t("assetCosts.rentalTax.maritalCommunityLabel")}
                </label>

                <label className="flex items-start gap-2 pl-5 text-xs text-[var(--tr-fg-muted)]">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={stmtFiledConfirmed}
                    onChange={(e) => {
                      setStmtFiledConfirmed(e.target.checked);
                      invalidateMixedVerification();
                    }}
                  />
                  {t("assetCosts.rentalTax.statementFiledLabel")}
                </label>

                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rentalTax.evidenceLabel")}
                  <input
                    type="text"
                    value={evidence}
                    onChange={(e) => setEvidence(e.target.value)}
                    placeholder={t("assetCosts.rentalTax.evidencePlaceholder")}
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  />
                </label>

                {taxYear >= 2027 ? (
                  <div className="space-y-1.5 pt-1">
                    <label className="flex items-start gap-2 text-xs text-[var(--tr-fg)]">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={verifiedMixedSplit}
                        onChange={(e) => setVerifiedMixedSplit(e.target.checked)}
                      />
                      {t("assetCosts.rentalTax.verifiedMixedSplitLabel")}
                    </label>
                    {verifiedMixedSplit ? (
                      <label className="flex flex-col pl-5 text-[11px] text-[var(--tr-fg-muted)]">
                        {t("assetCosts.rentalTax.verifiedRelatedExcessLabel")}
                        <input
                          type="text"
                          inputMode="decimal"
                          value={verifiedRelatedExcessPln}
                          onChange={(e) =>
                            setVerifiedRelatedExcessPln(e.target.value)
                          }
                          placeholder={t(
                            "assetCosts.rentalTax.verifiedRelatedExcessPlaceholder",
                          )}
                          className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                        />
                      </label>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {editClassifications.length > 0 ? (
                <div className="space-y-2 border-t border-[var(--tr-border)] pt-3">
                  <div>
                    <div className="text-xs font-semibold text-[var(--tr-fg)]">
                      {t("assetCosts.rentalTax.classificationsTitle")}
                    </div>
                    <p className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalTax.classificationsHint")}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    {editClassifications.map((cls, idx) => (
                      <div
                        key={cls.propertyRef}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-2.5 py-1.5 text-xs"
                      >
                        <span className="font-medium text-[var(--tr-fg)]">
                          {cls.propertyName ?? cls.propertyRef}
                        </span>
                        <div className="flex items-center gap-3 text-[11px] text-[var(--tr-fg)]">
                          <label className="flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={cls.related}
                              onChange={(e) => {
                                invalidateMixedVerification();
                                setEditClassifications((prev) =>
                                  prev.map((it, i) =>
                                    i === idx
                                      ? { ...it, related: e.target.checked }
                                      : it,
                                  ),
                                );
                              }}
                            />
                            {t("assetCosts.rentalTax.relatedLabel")}
                          </label>
                          <label className="flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={cls.confirmed}
                              onChange={(e) => {
                                invalidateMixedVerification();
                                setEditClassifications((prev) =>
                                  prev.map((it, i) =>
                                    i === idx
                                      ? { ...it, confirmed: e.target.checked }
                                      : it,
                                  ),
                                );
                              }}
                            />
                            {t("assetCosts.rentalTax.confirmedLabel")}
                          </label>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="space-y-2 border-t border-[var(--tr-border)] pt-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-[var(--tr-fg)]">
                      {t("assetCosts.rentalTax.inputsTitle")}
                    </div>
                    <p className="text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalTax.inputsHint")}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      invalidateMixedVerification();
                      setEditInputs((prev) => [
                        ...prev,
                        {
                          key: `new-${Date.now()}-${prev.length}`,
                          propertyRef: "",
                          day: `${String(taxYear).padStart(4, "0")}-01-15`,
                          amountPln: "",
                          related: false,
                          confirmed: true,
                          notes: "",
                        },
                      ]);
                    }}
                  >
                    <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                    {t("assetCosts.rentalTax.addInputButton")}
                  </Button>
                </div>

                {editInputs.map((row, idx) => (
                  <div
                    key={row.key}
                    className="grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2 sm:grid-cols-6"
                  >
                    <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalTax.propertyRefLabel")}
                      <input
                        type="text"
                        value={row.propertyRef}
                        onChange={(e) => {
                          invalidateMixedVerification();
                          setEditInputs((prev) =>
                            prev.map((it, i) =>
                              i === idx
                                ? { ...it, propertyRef: e.target.value }
                                : it,
                            ),
                          );
                        }}
                        className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                      />
                    </label>
                    <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalTax.dayLabel")}
                      <input
                        type="date"
                        value={row.day}
                        onChange={(e) => {
                          invalidateMixedVerification();
                          setEditInputs((prev) =>
                            prev.map((it, i) =>
                              i === idx ? { ...it, day: e.target.value } : it,
                            ),
                          );
                        }}
                        className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                      />
                    </label>
                    <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalTax.amountPlnLabel")}
                      <input
                        type="text"
                        inputMode="decimal"
                        value={row.amountPln}
                        onChange={(e) => {
                          invalidateMixedVerification();
                          setEditInputs((prev) =>
                            prev.map((it, i) =>
                              i === idx
                                ? { ...it, amountPln: e.target.value }
                                : it,
                            ),
                          );
                        }}
                        className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                      />
                    </label>
                    <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                      {t("assetCosts.rentalTax.notesLabel")}
                      <input
                        type="text"
                        value={row.notes}
                        onChange={(e) =>
                          setEditInputs((prev) =>
                            prev.map((it, i) =>
                              i === idx ? { ...it, notes: e.target.value } : it,
                            ),
                          )
                        }
                        className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                      />
                    </label>
                    <div className="flex flex-col justify-center gap-1 pt-2 text-[11px] text-[var(--tr-fg)]">
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={row.related}
                          onChange={(e) => {
                            invalidateMixedVerification();
                            setEditInputs((prev) =>
                              prev.map((it, i) =>
                                i === idx
                                  ? { ...it, related: e.target.checked }
                                  : it,
                              ),
                            );
                          }}
                        />
                        {t("assetCosts.rentalTax.relatedLabel")}
                      </label>
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={row.confirmed}
                          onChange={(e) => {
                            invalidateMixedVerification();
                            setEditInputs((prev) =>
                              prev.map((it, i) =>
                                i === idx
                                  ? { ...it, confirmed: e.target.checked }
                                  : it,
                              ),
                            );
                          }}
                        />
                        {t("assetCosts.rentalTax.confirmedLabel")}
                      </label>
                    </div>
                    <div className="flex items-end justify-end">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t("assetCosts.rentalTax.removeInputButton")}
                        onClick={() => {
                          invalidateMixedVerification();
                          setEditInputs((prev) =>
                            prev.filter((_, i) => i !== idx),
                          );
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              {saveTaxError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger)]/5 px-3 py-2 text-xs text-[var(--tr-danger)]"
                >
                  <span>{saveTaxError}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void fetchRentalTax()}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              ) : null}
              {saveTaxSuccess ? (
                <div
                  role="status"
                  className="rounded-[var(--tr-radius-sm)] border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-[var(--tr-fg)]"
                >
                  {saveTaxSuccess}
                </div>
              ) : null}

              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={savingTax || !taxYearIsFresh}
                  onClick={() => void handleSaveTaxSettings()}
                >
                  {savingTax
                    ? t("assetCosts.property.saving")
                    : t("assetCosts.rentalTax.saveTaxSettings")}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Legal sources */}
          <div className="border-t border-[var(--tr-border)] pt-2 text-[11px] text-[var(--tr-fg-muted)]">
            <span className="font-medium text-[var(--tr-fg)]">
              {t("assetCosts.rentalTax.legalSourcesTitle")}:
            </span>{" "}
            {taxData.legalSources.map((src, idx) => (
              <span key={src.url}>
                {idx > 0 ? " · " : ""}
                <a
                  href={src.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 text-[var(--tr-accent)] underline"
                >
                  {src.title}
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>{" "}
                ({src.updatedOn})
              </span>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

export default function Rental({
  assetId,
  assetCurrency,
  disposedOn,
  locale,
  workspaceCountry,
  view,
  refreshSeq = 0,
  onMutated,
}: RentalProps) {
  const { t } = useTranslation("assetCosts");
  const fmtLocale = getFormattingLocale(locale);
  const defaults = defaultYearPeriod();

  const [fromDay, setFromDay] = useState<string>(defaults.from);
  const [toDay, setToDay] = useState<string>(defaults.to);
  const [localRefreshSeq, setLocalRefreshSeq] = useState<number>(0);
  const [data, setData] = useState<RentLedgerPayloadDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showWhy, setShowWhy] = useState<boolean>(false);

  // Active form tab
  const [activeForm, setActiveForm] = useState<
    "none" | "due" | "receipt" | "deposit"
  >("none");
  const [saving, setSaving] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  // Due form
  const [dueUsageId, setDueUsageId] = useState<string>("");
  const [dueOn, setDueOn] = useState<string>(defaults.from);
  const [dueAmount, setDueAmount] = useState<string>("");
  const [dueNotes, setDueNotes] = useState<string>("");

  // Receipt form
  const [rcptDueId, setRcptDueId] = useState<string>("");
  const [rcptTxId, setRcptTxId] = useState<string>("");
  const [rcptSelectedTx, setRcptSelectedTx] =
    useState<TransactionPickerOption | null>(null);
  const [rcptSplitId, setRcptSplitId] = useState<string>("");
  const [rcptAmount, setRcptAmount] = useState<string>("");
  const [rcptClass, setRcptClass] = useState<
    "rent" | "pass_through" | "owner_utilities"
  >("rent");
  const [rcptConfirmed, setRcptConfirmed] = useState<boolean>(true);

  // Deposit form
  const [depKind, setDepKind] = useState<"received" | "refunded" | "forfeited">(
    "received",
  );
  const [depDay, setDepDay] = useState<string>(defaults.from);
  const [depAmount, setDepAmount] = useState<string>("");
  const [depTxId, setDepTxId] = useState<string>("");
  const [depNotes, setDepNotes] = useState<string>("");
  const currentPeriodKey = `${assetId}:${fromDay}:${toDay}:${view ?? ""}`;
  const [loadedPeriodKey, setLoadedPeriodKey] = useState<string>("");
  const periodIsFresh =
    !loading && !loadError && loadedPeriodKey === currentPeriodKey;

  const fetchRental = useCallback(
    async (signal?: AbortSignal) => {
      const requestKey = `${assetId}:${fromDay}:${toDay}:${view ?? ""}`;
      setLoading(true);
      setLoadError(null);
      setLoadedPeriodKey("");
      try {
        const params = new URLSearchParams({ from: fromDay, to: toDay });
        if (view) params.set("view", view);
        const res = await fetch(
          `/api/v1/assets/${encodeURIComponent(assetId)}/rent?${params.toString()}`,
          { credentials: "include", cache: "no-store", signal },
        );
        if (!res.ok) {
          throw new Error("LOAD_FAILED");
        }
        const json = (await res.json()) as RentLedgerPayloadDto;
        setData(json);
        setLoadedPeriodKey(requestKey);
        setDueUsageId((prev) =>
          prev && json.rentUsagePeriods.some((u) => u.id === prev)
            ? prev
            : (json.rentUsagePeriods[0]?.id ?? ""),
        );
        setRcptDueId((prev) =>
          prev && json.dues.some((d) => d.due.id === prev)
            ? prev
            : (json.dues[0]?.due.id ?? ""),
        );
      } catch (err) {
        if (signal?.aborted) return;
        setData(null);
        setLoadedPeriodKey("");
        setDueUsageId("");
        setRcptDueId("");
        setLoadError(
          err instanceof Error && err.message === "LOAD_FAILED"
            ? t("assetCosts.rental.loadError")
            : t("assetCosts.rental.loadError"),
        );
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [assetId, fromDay, t, toDay, view],
  );

  useEffect(() => {
    const ac = new AbortController();
    void fetchRental(ac.signal);
    return () => ac.abort();
  }, [fetchRental, refreshSeq]);

  const mapRentalError = useCallback(
    (code: string | null): string => {
      if (code === "INSUFFICIENT_DEPOSIT_BALANCE") {
        return t("assetCosts.rental.insufficientDepositError");
      }
      if (
        code === "RENT_USAGE_REQUIRED" ||
        code === "DUE_OUTSIDE_RENT_USAGE"
      ) {
        return t("assetCosts.rental.outsideRentUsageError");
      }
      if (code === "OVER_ALLOCATED" || code === "DISJOINT_ALLOCATION") {
        return t("assetCosts.rental.overAllocatedError");
      }
      if (code === "DATE_MISMATCH") {
        return t("assetCosts.rental.dateMismatchError");
      }
      return t("assetCosts.rental.saveError");
    },
    [t],
  );

  const submitDue = async () => {
    setFormError(null);
    setFormSuccess(null);
    const parsedMinor = parsePositiveMinor(dueAmount, assetCurrency);
    const validUsage = Boolean(
      periodIsFresh &&
        data &&
        data.rentUsagePeriods.some((u) => u.id === dueUsageId),
    );
    if (!dueUsageId || !validUsage || !parsedMinor) {
      setFormError(t("assetCosts.rental.invalidFormError"));
      return;
    }
    setSaving(true);
    try {
      const headers = await buildAssetRequestHeaders({
        method: "POST",
        idempotencyPrefix: "rent-due",
        getCsrfToken: fetchCsrfToken,
      });
      const res = await fetch(
        `/api/v1/assets/${encodeURIComponent(assetId)}/rent/dues`,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({
            usageId: dueUsageId,
            dueOn,
            minor: parsedMinor,
            currency: assetCurrency,
            ...(dueNotes.trim() ? { notes: dueNotes.trim() } : {}),
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        setFormError(mapRentalError(extractApiErrorCode(errBody) ?? null));
        return;
      }
      setDueAmount("");
      setDueNotes("");
      setActiveForm("none");
      setFormSuccess(t("assetCosts.rental.dueSaved"));
      await fetchRental();
      setLocalRefreshSeq((n) => n + 1);
      onMutated?.();
    } catch {
      setFormError(t("assetCosts.rental.saveError"));
    } finally {
      setSaving(false);
    }
  };

  const submitReceipt = async () => {
    setFormError(null);
    setFormSuccess(null);
    const parsedMinor = parsePositiveMinor(rcptAmount, assetCurrency);
    const validDue = Boolean(
      periodIsFresh && data && data.dues.some((d) => d.due.id === rcptDueId),
    );
    if (!rcptDueId || !validDue || !rcptTxId.trim() || !parsedMinor) {
      setFormError(t("assetCosts.rental.invalidFormError"));
      return;
    }
    setSaving(true);
    try {
      const headers = await buildAssetRequestHeaders({
        method: "POST",
        idempotencyPrefix: "rent-rcpt",
        getCsrfToken: fetchCsrfToken,
      });
      const res = await fetch(
        `/api/v1/assets/${encodeURIComponent(assetId)}/rent/receipts`,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({
            dueId: rcptDueId,
            transactionId: rcptTxId.trim(),
            ...(rcptSplitId.trim() ? { splitId: rcptSplitId.trim() } : {}),
            minor: parsedMinor,
            classification: rcptClass,
            confirmed: rcptClass === "rent" ? true : rcptConfirmed,
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        setFormError(mapRentalError(extractApiErrorCode(errBody) ?? null));
        return;
      }
      setRcptTxId("");
      setRcptSelectedTx(null);
      setRcptSplitId("");
      setRcptAmount("");
      setActiveForm("none");
      setFormSuccess(t("assetCosts.rental.receiptSaved"));
      await fetchRental();
      setLocalRefreshSeq((n) => n + 1);
      onMutated?.();
    } catch {
      setFormError(t("assetCosts.rental.saveError"));
    } finally {
      setSaving(false);
    }
  };

  const submitDeposit = async () => {
    setFormError(null);
    setFormSuccess(null);
    const parsedMinor = parsePositiveMinor(depAmount, assetCurrency);
    if (!parsedMinor || (depKind !== "forfeited" && !depTxId.trim())) {
      setFormError(t("assetCosts.rental.invalidFormError"));
      return;
    }
    setSaving(true);
    try {
      const headers = await buildAssetRequestHeaders({
        method: "POST",
        idempotencyPrefix: "rent-dep",
        getCsrfToken: fetchCsrfToken,
      });
      const res = await fetch(
        `/api/v1/assets/${encodeURIComponent(assetId)}/rent/deposits`,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({
            kind: depKind,
            ...(depKind === "forfeited" ? { day: depDay } : {}),
            minor: parsedMinor,
            currency: assetCurrency,
            ...(depKind !== "forfeited"
              ? { transactionId: depTxId.trim() }
              : {}),
            ...(depNotes.trim() ? { notes: depNotes.trim() } : {}),
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        setFormError(mapRentalError(extractApiErrorCode(errBody) ?? null));
        return;
      }
      setDepAmount("");
      setDepTxId("");
      setDepNotes("");
      setActiveForm("none");
      setFormSuccess(t("assetCosts.rental.depositSaved"));
      await fetchRental();
      setLocalRefreshSeq((n) => n + 1);
      onMutated?.();
    } catch {
      setFormError(t("assetCosts.rental.saveError"));
    } finally {
      setSaving(false);
    }
  };

  const currency = data?.currency ?? assetCurrency;

  return (
    <div className="mt-4 space-y-4 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4">
      {/* Header & Period Controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <KeyRound
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h4 className="text-sm font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.rental.title")}
            </h4>
            {data && !data.report.complete ? (
              <Badge variant="warn">
                {t("assetCosts.rental.partialBadge")}
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
            {t("assetCosts.rental.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.tco.fromLabel")}
            <input
              type="date"
              value={fromDay}
              onChange={(e) => setFromDay(e.target.value)}
              className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
            />
          </label>
          <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.tco.toLabel")}
            <input
              type="date"
              value={toDay}
              onChange={(e) => setToDay(e.target.value)}
              className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
            />
          </label>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void fetchRental()}
            disabled={loading}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("assetCosts.tco.refresh")}
          </Button>
        </div>
      </div>

      {loading && !data ? (
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("assetCosts.rental.loading")}
        </p>
      ) : null}

      {loadError ? (
        <div
          role="alert"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger)]/5 px-3 py-2 text-xs text-[var(--tr-danger)]"
        >
          {loadError}
        </div>
      ) : null}

      {data ? (
        <>
          {/* Unconfirmed utilities / partial data plain-text banner */}
          {!data.report.complete ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-[var(--tr-fg)]"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                aria-hidden="true"
              />
              <div>
                <p className="font-medium">
                  {t("assetCosts.rental.unconfirmedWarningTitle")}
                </p>
                <p className="mt-0.5 text-[var(--tr-fg-muted)]">
                  {data.report.missing
                    .map((code) =>
                      code === "unconfirmed_utilities_classification"
                        ? t("assetCosts.rental.unconfirmedWarningBody", {
                            count: data.unconfirmedUtilitiesCount,
                          })
                        : code,
                    )
                    .join(" · ")}
                </p>
              </div>
            </div>
          ) : null}

          {/* 5 KPI Cards */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.dueTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(data.report.value?.due, currency, fmtLocale)}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.receivedTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(data.report.value?.received, currency, fmtLocale)}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.arrearsTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(data.report.value?.arrears, currency, fmtLocale)}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.depositLiabilityTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(
                  data.report.value?.depositLiability,
                  currency,
                  fmtLocale,
                )}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.depositLiabilityHint")}
              </div>
            </div>

            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.passThroughTitle")}
              </div>
              <div className="mt-1 text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                {fmtMinor(data.report.value?.passThrough, currency, fmtLocale)}
              </div>
              <div className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.ownerUtilitiesLabel", {
                  amount: fmtMinor(
                    data.ownerUtilitiesMinor,
                    currency,
                    fmtLocale,
                  ),
                })}
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap gap-2">
            {!disposedOn ? (
              <Button
                type="button"
                size="sm"
                variant={activeForm === "due" ? "primary" : "secondary"}
                onClick={() => {
                  setFormError(null);
                  setFormSuccess(null);
                  setActiveForm(activeForm === "due" ? "none" : "due");
                }}
              >
                <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {t("assetCosts.rental.addDueAction")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant={activeForm === "receipt" ? "primary" : "secondary"}
              onClick={() => {
                setFormError(null);
                setFormSuccess(null);
                setActiveForm(activeForm === "receipt" ? "none" : "receipt");
              }}
            >
              <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("assetCosts.rental.addReceiptAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={activeForm === "deposit" ? "primary" : "secondary"}
              onClick={() => {
                setFormError(null);
                setFormSuccess(null);
                setActiveForm(activeForm === "deposit" ? "none" : "deposit");
              }}
            >
              <ShieldCheck
                className="mr-1 h-3.5 w-3.5"
                aria-hidden="true"
              />
              {t("assetCosts.rental.addDepositAction")}
            </Button>
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger)]/5 px-3 py-2 text-xs text-[var(--tr-danger)]"
            >
              {formError}
            </div>
          ) : null}
          {formSuccess ? (
            <div
              role="status"
              className="rounded-[var(--tr-radius-sm)] border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-[var(--tr-fg)]"
            >
              {formSuccess}
            </div>
          ) : null}

          {/* Form: Add Rent Due */}
          {!disposedOn && activeForm === "due" ? (
            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-xs font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.rental.addDueAction")}
              </div>
              {data.rentUsagePeriods.length === 0 ? (
                <p className="text-xs text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.noRentUsageHint")}
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                  <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                    {t("assetCosts.rental.usagePeriodLabel")}
                    <select
                      value={dueUsageId}
                      onChange={(e) => setDueUsageId(e.target.value)}
                      className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                    >
                      {data.rentUsagePeriods.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.fromDay} – {u.toDay ?? "∞"}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                    {t("assetCosts.rental.dueOnLabel")}
                    <input
                      type="date"
                      value={dueOn}
                      onChange={(e) => setDueOn(e.target.value)}
                      className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                    />
                  </label>
                  <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                    {t("assetCosts.rental.amountLabel", { currency })}
                    <input
                      type="text"
                      inputMode="decimal"
                      value={dueAmount}
                      onChange={(e) => setDueAmount(e.target.value)}
                      placeholder="3000.00"
                      className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                    />
                  </label>
                  <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                    {t("assetCosts.rental.notesLabel")}
                    <input
                      type="text"
                      value={dueNotes}
                      onChange={(e) => setDueNotes(e.target.value)}
                      className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                    />
                  </label>
                </div>
              )}
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={saving || data.rentUsagePeriods.length === 0}
                  onClick={() => void submitDue()}
                >
                  {saving
                    ? t("assetCosts.property.saving")
                    : t("assetCosts.rental.saveDue")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setActiveForm("none")}
                >
                  {t("assetCosts.energy.cancelAdd")}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Form: Add Receipt */}
          {activeForm === "receipt" ? (
            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-xs font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.rental.addReceiptAction")}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.selectDueLabel")}
                  <select
                    value={rcptDueId}
                    onChange={(e) => setRcptDueId(e.target.value)}
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  >
                    {data.dues.map((d) => (
                      <option key={d.due.id} value={d.due.id}>
                        {d.due.dueOn} · {fmtMinor(d.due.minor, currency, fmtLocale)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  <span>{t("assetCosts.rental.transactionIdLabel")}</span>
                  <TransactionPicker
                    value={rcptTxId}
                    onChange={(txId, tx) => {
                      setRcptTxId(txId);
                      setRcptSelectedTx(tx ?? null);
                      setRcptSplitId("");
                    }}
                    view={view ?? "all"}
                    className="mt-0.5"
                    testId="rental-receipt-tx-picker"
                  />
                </div>
                <div className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  <span>{t("assetCosts.rental.splitIdLabel")}</span>
                  <SplitPicker
                    transactionId={rcptTxId}
                    splits={rcptSelectedTx?.splits}
                    currency={rcptSelectedTx?.currency ?? currency}
                    value={rcptSplitId}
                    onChange={setRcptSplitId}
                    className="mt-0.5"
                    testId="rental-receipt-split-picker"
                  />
                </div>
                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.amountLabel", { currency })}
                  <input
                    type="text"
                    inputMode="decimal"
                    value={rcptAmount}
                    onChange={(e) => setRcptAmount(e.target.value)}
                    placeholder="2400.00"
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  />
                </label>
                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.classificationLabel")}
                  <select
                    value={rcptClass}
                    onChange={(e) => {
                      const next = e.target.value as
                        | "rent"
                        | "pass_through"
                        | "owner_utilities";
                      setRcptClass(next);
                      setRcptConfirmed(next === "rent");
                    }}
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  >
                    <option value="rent">
                      {t("assetCosts.rental.classifications.rent")}
                    </option>
                    <option value="pass_through">
                      {t("assetCosts.rental.classifications.pass_through")}
                    </option>
                    <option value="owner_utilities">
                      {t("assetCosts.rental.classifications.owner_utilities")}
                    </option>
                  </select>
                </label>
                {rcptClass !== "rent" ? (
                  <label className="flex items-center gap-2 pt-4 text-xs text-[var(--tr-fg)]">
                    <input
                      type="checkbox"
                      checked={rcptConfirmed}
                      onChange={(e) => setRcptConfirmed(e.target.checked)}
                    />
                    {t("assetCosts.rental.confirmUtilitiesLabel")}
                  </label>
                ) : null}
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={saving || !periodIsFresh || data.dues.length === 0}
                  onClick={() => void submitReceipt()}
                >
                  {saving
                    ? t("assetCosts.property.saving")
                    : t("assetCosts.rental.saveReceipt")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setActiveForm("none")}
                >
                  {t("assetCosts.energy.cancelAdd")}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Form: Add Deposit Event */}
          {activeForm === "deposit" ? (
            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3">
              <div className="text-xs font-semibold text-[var(--tr-fg)]">
                {t("assetCosts.rental.addDepositAction")}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.depositKindLabel")}
                  <select
                    value={depKind}
                    onChange={(e) =>
                      setDepKind(
                        e.target.value as "received" | "refunded" | "forfeited",
                      )
                    }
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  >
                    <option value="received">
                      {t("assetCosts.rental.depositKinds.received")}
                    </option>
                    <option value="refunded">
                      {t("assetCosts.rental.depositKinds.refunded")}
                    </option>
                    <option value="forfeited">
                      {t("assetCosts.rental.depositKinds.forfeited")}
                    </option>
                  </select>
                </label>
                {depKind === "forfeited" ? (
                  <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                    {t("assetCosts.energy.dayLabel")}
                    <input
                      type="date"
                      value={depDay}
                      onChange={(e) => setDepDay(e.target.value)}
                      className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                    />
                  </label>
                ) : null}
                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.amountLabel", { currency })}
                  <input
                    type="text"
                    inputMode="decimal"
                    value={depAmount}
                    onChange={(e) => setDepAmount(e.target.value)}
                    placeholder="4000.00"
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  />
                </label>
                {depKind !== "forfeited" ? (
                  <div className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                    <span>{t("assetCosts.rental.transactionIdLabel")}</span>
                    <TransactionPicker
                      value={depTxId}
                      onChange={(txId) => setDepTxId(txId)}
                      view={view ?? "all"}
                      className="mt-0.5"
                      testId="rental-deposit-tx-picker"
                    />
                  </div>
                ) : null}
                <label className="flex flex-col text-[11px] text-[var(--tr-fg-muted)]">
                  {t("assetCosts.rental.notesLabel")}
                  <input
                    type="text"
                    value={depNotes}
                    onChange={(e) => setDepNotes(e.target.value)}
                    className="mt-0.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                  />
                </label>
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={() => void submitDeposit()}
                >
                  {saving
                    ? t("assetCosts.property.saving")
                    : t("assetCosts.rental.saveDeposit")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setActiveForm("none")}
                >
                  {t("assetCosts.energy.cancelAdd")}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Rent Dues & Arrears List */}
          <div className="space-y-2">
            <h5 className="text-xs font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.rental.duesListTitle")}
            </h5>
            {data.dues.length === 0 ? (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.emptyDues")}
              </p>
            ) : (
              <>
                <div className="space-y-2 sm:hidden" data-testid="rental-dues-mobile-cards">
                  {data.dues.map((item) => (
                    <div
                      key={`m-due-${item.due.id}`}
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold tabular-nums text-[var(--tr-fg)]">
                          {item.due.dueOn}
                        </span>
                        {item.occurrence ? (
                          <Badge
                            variant={item.occurrence.state === "paid" ? "accent" : "default"}
                          >
                            {item.occurrence.state === "paid" ? (
                              t("assetCosts.tco.deadlinePaidBadge")
                            ) : (
                              <MoneyAmount>
                                {fmtMinor(item.occurrence.amountMinor, currency, fmtLocale)}
                              </MoneyAmount>
                            )}
                          </Badge>
                        ) : null}
                      </div>
                      <dl className="grid grid-cols-2 gap-2 tabular-nums">
                        <div>
                          <dt className="tr-muted">{t("assetCosts.rental.dueTitle")}</dt>
                          <dd>
                            <MoneyAmount>{fmtMinor(item.due.minor, currency, fmtLocale)}</MoneyAmount>
                          </dd>
                        </div>
                        <div className="text-right">
                          <dt className="tr-muted">{t("assetCosts.rental.receivedTitle")}</dt>
                          <dd>
                            <MoneyAmount>{fmtMinor(item.receivedMinor, currency, fmtLocale)}</MoneyAmount>
                          </dd>
                        </div>
                        <div>
                          <dt className="tr-muted">{t("assetCosts.rental.arrearsTitle")}</dt>
                          <dd className="font-medium">
                            <MoneyAmount>{fmtMinor(item.arrearsMinor, currency, fmtLocale)}</MoneyAmount>
                          </dd>
                        </div>
                        <div className="text-right">
                          <dt className="tr-muted">{t("assetCosts.rental.passThroughTitle")}</dt>
                          <dd className="tr-muted">
                            <MoneyAmount>{fmtMinor(item.passThroughMinor, currency, fmtLocale)}</MoneyAmount>
                          </dd>
                        </div>
                      </dl>
                    </div>
                  ))}
                </div>
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--tr-border)] text-[11px] text-[var(--tr-fg-muted)]">
                        <th scope="col" className="py-1.5 pr-3">
                          {t("assetCosts.rental.dueOnLabel")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right">
                          {t("assetCosts.rental.dueTitle")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right">
                          {t("assetCosts.rental.receivedTitle")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right">
                          {t("assetCosts.rental.arrearsTitle")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right">
                          {t("assetCosts.rental.passThroughTitle")}
                        </th>
                        <th scope="col" className="py-1.5">
                          {t("assetCosts.rental.forecastStatusCol")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.dues.map((item) => (
                        <tr
                          key={item.due.id}
                          className="border-b border-[var(--tr-border)]/60"
                        >
                          <td className="py-1.5 pr-3 tabular-nums text-[var(--tr-fg)]">
                            {item.due.dueOn}
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                            <MoneyAmount>{fmtMinor(item.due.minor, currency, fmtLocale)}</MoneyAmount>
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                            <MoneyAmount>{fmtMinor(item.receivedMinor, currency, fmtLocale)}</MoneyAmount>
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums font-medium text-[var(--tr-fg)]">
                            <MoneyAmount>{fmtMinor(item.arrearsMinor, currency, fmtLocale)}</MoneyAmount>
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg-muted)]">
                            <MoneyAmount>{fmtMinor(item.passThroughMinor, currency, fmtLocale)}</MoneyAmount>
                          </td>
                          <td className="py-1.5">
                            {item.occurrence ? (
                              <Badge
                                variant={
                                  item.occurrence.state === "paid"
                                    ? "accent"
                                    : "default"
                                }
                              >
                                {item.occurrence.state === "paid" ? (
                                  t("assetCosts.tco.deadlinePaidBadge")
                                ) : (
                                  <MoneyAmount>
                                    {fmtMinor(item.occurrence.amountMinor, currency, fmtLocale)}
                                  </MoneyAmount>
                                )}
                              </Badge>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Append-only Deposit History */}
          <div className="space-y-2">
            <h5 className="text-xs font-semibold text-[var(--tr-fg)]">
              {t("assetCosts.rental.depositHistoryTitle")}
            </h5>
            {data.deposits.length === 0 ? (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {t("assetCosts.rental.emptyDeposits")}
              </p>
            ) : (
              <>
                <div className="space-y-2 sm:hidden" data-testid="rental-deposits-mobile-cards">
                  {data.deposits.map((dep) => (
                    <div
                      key={`m-dep-${dep.id}`}
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="tabular-nums font-semibold text-[var(--tr-fg)]">
                          {dep.day}
                        </span>
                        <MoneyAmount className="tabular-nums font-semibold text-[var(--tr-fg)]">
                          {fmtMinor(dep.minor, dep.currency, fmtLocale)}
                        </MoneyAmount>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={
                            dep.kind === "received"
                              ? "default"
                              : dep.kind === "forfeited"
                                ? "warn"
                                : "outline"
                          }
                        >
                          {t(`assetCosts.rental.depositKinds.${dep.kind}`)}
                        </Badge>
                        {dep.notes ? (
                          <span className="tr-muted">{dep.notes}</span>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--tr-border)] text-[11px] text-[var(--tr-fg-muted)]">
                        <th scope="col" className="py-1.5 pr-3">
                          {t("assetCosts.energy.dayLabel")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3">
                          {t("assetCosts.rental.depositKindLabel")}
                        </th>
                        <th scope="col" className="py-1.5 pr-3 text-right">
                          {t("assetCosts.tco.colAmount")}
                        </th>
                        <th scope="col" className="py-1.5">
                          {t("assetCosts.rental.notesLabel")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.deposits.map((dep) => (
                        <tr
                          key={dep.id}
                          className="border-b border-[var(--tr-border)]/60"
                        >
                          <td className="py-1.5 pr-3 tabular-nums text-[var(--tr-fg)]">
                            {dep.day}
                          </td>
                          <td className="py-1.5 pr-3">
                            <Badge
                              variant={
                                dep.kind === "received"
                                  ? "default"
                                  : dep.kind === "forfeited"
                                    ? "warn"
                                    : "outline"
                              }
                            >
                              {t(`assetCosts.rental.depositKinds.${dep.kind}`)}
                            </Badge>
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-[var(--tr-fg)]">
                            <MoneyAmount>{fmtMinor(dep.minor, dep.currency, fmtLocale)}</MoneyAmount>
                          </td>
                          <td className="py-1.5 text-[var(--tr-fg-muted)]">
                            {dep.notes ?? "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* §16.2 Provenance Drawer */}
          <div className="border-t border-[var(--tr-border)] pt-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowWhy((prev) => !prev)}
            >
              <HelpCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {showWhy
                ? t("assetCosts.tco.whyHide")
                : t("assetCosts.tco.whyButton")}
              {showWhy ? (
                <ChevronUp className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
              )}
            </Button>

            {showWhy ? (
              <div className="mt-2 space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3 text-xs">
                <p className="font-medium text-[var(--tr-fg)]">
                  {t("assetCosts.tco.whySourcesMeta", {
                    count: data.report.sources.length,
                    asOf: data.report.asOf,
                    version: data.report.version,
                  })}
                </p>
                <ul className="list-disc space-y-1 pl-4 text-[var(--tr-fg-muted)]">
                  {data.report.assumptions.map((key) => (
                    <li key={key}>
                      {t(`assetCosts.rental.assumptions.${key}`, {
                        defaultValue: presentIssue(key, t).title,
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
          {/* M3v2-33 Per-Property Rental Economic Performance (§8.4) */}
          <RentalPerformancePanel
            assetId={assetId}
            fromDay={fromDay}
            toDay={toDay}
            view={view}
            fmtLocale={fmtLocale}
            refreshSeq={refreshSeq + localRefreshSeq}
          />
          {/* Strictly taxpayer-only Polish Rental Tax (Ryczałt): NEVER mounted in shared 'ours' view or non-PL workspaces */}
          {view !== "ours" &&
          (workspaceCountry ?? "").trim().toUpperCase() === "PL" ? (
            <PrivateRentalTaxPanel
              assetId={assetId}
              initialYear={
                Number.parseInt(fromDay.slice(0, 4), 10) ||
                new Date().getUTCFullYear()
              }
              fmtLocale={fmtLocale}
              refreshSeq={refreshSeq + localRefreshSeq}
              onTaxMutated={() => setLocalRefreshSeq((n) => n + 1)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
