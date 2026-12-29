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
  formatMoney,
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  FileText,
  Info,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import {
  enrichPit38ExportCsv,
  enrichPit38ExportJson,
  evaluateTaxReportStatus,
  extractTaxStatusFromWorkingPaper,
} from "../lib/taxReportStatus.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import type { TresoScreenDataState } from "../treso/context/TresoContext.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";

const DataHealthInlineCard = React.lazy(() =>
  Promise.all([
    import("./DataHealth.js"),
    ensureNamespacesLoaded(["dataHealth"]),
  ]).then(([mod]) => ({ default: mod.DataHealthInlineCard })),
);

const OkiAnnualSummary = React.lazy(() =>
  Promise.all([
    import("./Oki.js"),
    ensureNamespacesLoaded(["oki"]),
  ]).then(([mod]) => ({ default: mod.OkiAnnualSummary })),
);

export interface TaxReportProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly investmentsModuleEnabled: boolean;
  readonly dataHealthEnabled?: boolean;
  readonly onOpenSetup: () => void;
  readonly onOpenDataHealth?: (path?: string) => void;
  readonly onNavigate?: (path: string) => void;
}

interface Pit38MatchItem {
  readonly accountId: string;
  readonly accountName: string | null;
  readonly sellTradeId: string;
  readonly lotId: string;
  readonly instrumentSymbol: string;
  readonly instrumentIsin: string | null;
  readonly kind: string;
  readonly acquiredDay: Day;
  readonly sellDay: Day;
  readonly proceedsPlnMinor: string | null;
  readonly totalCostPlnMinor: string | null;
  readonly gainPlnMinor: string | null;
  readonly fxPending: boolean;
  readonly sellFxTableNumber: string | null;
}

interface Pit38ForeignDividendItem {
  readonly dividendId: string;
  readonly accountId: string;
  readonly accountName: string | null;
  readonly instrumentSymbol: string | null;
  readonly country: string;
  readonly payDay: Day;
  readonly grossPlnMinor: string | null;
  readonly withheldPlnMinor: string | null;
  readonly domesticTaxPlnMinor: string | null;
  readonly treatyDocumented: boolean;
  readonly treatyCapBps: number | null;
  readonly creditedTaxPlnMinor: string | null;
  readonly taxDuePlnMinor: string | null;
  readonly fxPending: boolean;
}

interface Pit38ExclusionItem {
  readonly accountId: string | null;
  readonly itemId: string | null;
  readonly name: string | null;
  readonly visibility: Visibility | null;
  readonly taxWrapper: string | null;
  readonly assetClass: string | null;
  readonly reason: string;
  readonly isolatedProceedsPlnMinor: string | null;
  readonly isolatedGainPlnMinor: string | null;
  readonly isolatedForeignWithheldPlnMinor?: string | null;
  readonly isolatedDividendsCount: number;
  readonly note: string;
}

interface Pit38ReportDto {
  readonly year: number;
  readonly ownerId: string;
  readonly view: View;
  readonly country: string;
  readonly currency: string;
  readonly complete: boolean;
  readonly draftOnly: true;
  readonly filingSupported: false;
  readonly regulationsVersion: string;
  readonly sources: ReadonlyArray<{ readonly title: string; readonly url: string }>;
  readonly proceedsMinor: string | null;
  readonly costsMinor: string | null;
  readonly costBasisMinor: string | null;
  readonly sellFeesMinor: string | null;
  readonly gainMinor: string | null;
  readonly taxableBaseMinor: string | null;
  readonly estimateMinor: string | null;
  readonly totalEstimateMinor: string | null;
  readonly matches: readonly Pit38MatchItem[];
  readonly foreign: {
    readonly complete: boolean;
    readonly items: readonly Pit38ForeignDividendItem[];
    readonly grossPlnMinor: string | null;
    readonly withheldPlnMinor: string | null;
    readonly domesticTaxPlnMinor: string | null;
    readonly creditedTaxPlnMinor: string | null;
    readonly taxDuePlnMinor: string | null;
  };
  readonly exclusions: readonly Pit38ExclusionItem[];
  readonly warnings: ReadonlyArray<{
    readonly code: string;
    readonly message: string;
    readonly itemIds: readonly string[];
  }>;
  readonly missingFxItemIds: readonly string[];
}

interface Pit38ExportResponseDto {
  readonly format: "json" | "csv";
  readonly filename: string;
  readonly mimeType: string;
  readonly workingPaper: unknown;
  readonly csv: string;
}

const YEAR_CHOICES = [2024, 2025, 2026, 2027, 2028] as const;

function readInitialTaxYear(): number {
  if (typeof window !== "undefined") {
    const raw = new URLSearchParams(window.location.search).get("year");
    if (raw !== null && /^\d{4}$/.test(raw.trim())) {
      const parsed = Number.parseInt(raw.trim(), 10);
      if (parsed >= 2000 && parsed <= 2100) {
        return parsed;
      }
    }
  }
  const currentYear = new Date().getUTCFullYear();
  return YEAR_CHOICES.includes(currentYear as (typeof YEAR_CHOICES)[number])
    ? currentYear
    : 2026;
}

function readInitialTaxTab(): "pit38" | "oki" {
  if (typeof window !== "undefined") {
    const raw = new URLSearchParams(window.location.search).get("tab");
    if (raw === "oki") return "oki";
  }
  return "pit38";
}

function safeHref(url: string): string | null {
  return url.startsWith("https://") ? url : null;
}

const KNOWN_WARNING_CODES = new Set([
  "DRAFT_NOT_FOR_FILING",
  "UNASSIGNED_SHARED_POSITION",
  "MISSING_TAX_FX",
  "STALE_LOT_RUN",
  "UNDOCUMENTED_FOREIGN_TAX_CREDIT",
  "UNKNOWN_TREATY_LIMIT",
  "CRYPTO_WALLET_EXCLUDED",
  "PHYSICAL_METALS_EXCLUDED",
  "CRYPTO_SEPARATE_REGIME",
  "UNCLASSIFIED_WRAPPER",
]);

const KNOWN_EXCLUSION_REASONS = new Set([
  "OTHER_TAXPAYER",
  "UNASSIGNED_SHARED_POSITION",
  "PREFERENTIAL_WRAPPER",
  "OKI_REGIME",
  "OTHER_WRAPPER",
  "CRYPTO_WALLET_EXCLUDED",
  "PHYSICAL_METALS_EXCLUDED",
  "SEPARATE_ASSET_REGIME",
  "DOMESTIC_TAX_WITHHELD_AT_SOURCE",
]);

const KNOWN_WRAPPERS_AND_CLASSES = new Set([
  "taxable",
  "ike",
  "ikze",
  "oipe",
  "ppe",
  "ppk",
  "oki",
  "other_wrapper",
  "physical_metal",
  "crypto",
  "equity",
  "etf",
  "bond",
  "cash",
  "other",
]);

function localizeTaxWarningTitle(
  code: string,
  t: (key: string) => string,
): string {
  if (KNOWN_WARNING_CODES.has(code)) {
    return t(`taxReport.warningTitles.${code}`);
  }
  return t("taxReport.warningTitles.GENERIC");
}

function localizeTaxWarningMessage(
  code: string,
  fallbackMessage: string,
  t: (key: string) => string,
): string {
  if (KNOWN_WARNING_CODES.has(code)) {
    return t(`taxReport.warningMessages.${code}`);
  }
  return fallbackMessage;
}

function localizeExclusionReason(
  reason: string,
  t: (key: string) => string,
): string {
  if (KNOWN_EXCLUSION_REASONS.has(reason)) {
    return t(`taxReport.exclusionReasons.${reason}`);
  }
  return reason;
}

function localizeExclusionNote(
  ex: Pit38ExclusionItem,
  t: (key: string) => string,
): string {
  if (KNOWN_EXCLUSION_REASONS.has(ex.reason)) {
    return t(`taxReport.exclusionNotes.${ex.reason}`);
  }
  return ex.note;
}

function localizeWrapperOrAsset(
  ex: Pit38ExclusionItem,
  t: (key: string) => string,
): string {
  const raw = (ex.taxWrapper ?? ex.assetClass ?? "").trim().toLowerCase();
  if (!raw) return "—";
  if (KNOWN_WRAPPERS_AND_CLASSES.has(raw)) {
    return t(`taxReport.wrappers.${raw}`);
  }
  return raw;
}

function fmtOptPln(
  minorStr: string | null,
  currency: string,
  fmtLocale: string,
  fallback: string,
): string {
  if (minorStr === null) return fallback;
  return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
}

function mapTaxErrorKey(code: string | undefined, status: number): string {
  if (code === "MODULE_DISABLED") return "taxReport.errors.moduleDisabled";
  if (code === "UNSUPPORTED_TAX_COUNTRY") return "taxReport.errors.unsupportedCountry";
  if (status === 403 || code === "FORBIDDEN") return "taxReport.errors.forbidden";
  return "taxReport.errors.generic";
}

function buildPit38Query(
  year: number,
  view: View,
  documentedDividendIds: readonly string[],
): string {
  const params = new URLSearchParams({ year: String(year), view });
  if (documentedDividendIds.length > 0) {
    params.set("documentedDividendIds", documentedDividendIds.join(","));
  }
  return params.toString();
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1000);
  }
}

export function TaxReport({
  locale,
  view,
  investmentsModuleEnabled,
  dataHealthEnabled = false,
  onOpenSetup,
  onOpenDataHealth,
  onNavigate,
}: TaxReportProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [year, setYear] = React.useState<number>(() => readInitialTaxYear());
  const [activeTab, setActiveTab] = React.useState<"pit38" | "oki">(() =>
    readInitialTaxTab(),
  );
  const [statusDetailsOpen, setStatusDetailsOpen] = React.useState(false);
  const selectableYears = React.useMemo(() => {
    const set = new Set<number>(YEAR_CHOICES);
    set.add(year);
    return [...set].sort((a, b) => a - b);
  }, [year]);
  const [documentedDividendIds, setDocumentedDividendIds] = React.useState<
    readonly string[]
  >([]);
  const [report, setReport] = React.useState<Pit38ReportDto | null>(null);
  const [loadedQueryKey, setLoadedQueryKey] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">("loading");
  const [moduleDisabled, setModuleDisabled] = React.useState(false);
  const [errorKey, setErrorKey] = React.useState<string | null>(null);
  const [exportBusy, setExportBusy] = React.useState<"json" | "csv" | null>(null);
  const [exportErrorKey, setExportErrorKey] = React.useState<string | null>(null);
  const [reloadTick, setReloadTick] = React.useState(0);
  const [okiSignalState, setOkiSignalState] = React.useState<{
    readonly signals: readonly TresoSignalId[];
    readonly dataState: TresoScreenDataState;
  }>({ signals: [], dataState: "idle" });

  React.useEffect(() => {
    if (activeTab !== "oki" || view === "ours") {
      setOkiSignalState({
        signals: [],
        dataState: view === "ours" ? "disabled" : "idle",
      });
    }
  }, [activeTab, view]);

  const handleOkiSignalsChange = React.useCallback(
    (signals: readonly TresoSignalId[], dataState: TresoScreenDataState) => {
      setOkiSignalState((prev) => {
        if (
          prev.dataState === dataState &&
          prev.signals.length === signals.length &&
          prev.signals.every((s, idx) => s === signals[idx])
        ) {
          return prev;
        }
        return { signals, dataState };
      });
    },
    [],
  );

  const currentQueryKey = React.useMemo(
    () => buildPit38Query(year, view, documentedDividendIds),
    [year, view, documentedDividendIds],
  );
  const isReportSynced =
    status === "ready" &&
    report !== null &&
    loadedQueryKey === currentQueryKey &&
    report.year === year;

  const effectiveTaxSubTab: "pit38" | "oki" =
    report && report.country !== "PL" ? "pit38" : activeTab;

  const taxSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (moduleDisabled || !investmentsModuleEnabled) return [];
    if (effectiveTaxSubTab === "oki") {
      if (view === "ours") return [];
      return okiSignalState.signals;
    }
    if (!isReportSynced || !report) return [];
    const evaluated = evaluateTaxReportStatus(report);
    const sigs: TresoSignalId[] = [];
    if (evaluated.status === "rules_mismatch") {
      sigs.push("tax_rules_mismatch");
    }
    if (
      !report.complete ||
      evaluated.status === "incomplete" ||
      evaluated.status === "partial_exclusions"
    ) {
      sigs.push("tax_report_incomplete");
    }
    return sigs;
  }, [
    moduleDisabled,
    investmentsModuleEnabled,
    effectiveTaxSubTab,
    view,
    okiSignalState.signals,
    isReportSynced,
    report,
  ]);

  useTresoScreen({
    screenId: "tax_report",
    subTab: effectiveTaxSubTab,
    realSignals: taxSignals,
    entityHint: effectiveTaxSubTab,
    dataState:
      moduleDisabled || !investmentsModuleEnabled
        ? "disabled"
        : effectiveTaxSubTab === "oki"
          ? okiSignalState.dataState
          : status === "error"
            ? "error"
            : status === "loading"
              ? "loading"
              : "ready",
  });

  useTresoFocusTarget("tax.status", () => {
    setActiveTab("pit38");
    const target = document.querySelector<HTMLElement>(
      '[data-testid="tax-report-status-banner"], [data-testid="tax-report-tab-pit38"]',
    );
    focusDomElementSafely(target);
  });

  useTresoFocusTarget("oki.annual", () => {
    setActiveTab("oki");
    window.setTimeout(() => {
      const target = document.querySelector<HTMLElement>(
        '[data-testid="oki-annual-summary"], [data-testid="tax-report-tab-oki"]',
      );
      focusDomElementSafely(target);
    }, 40);
  });

  React.useEffect(() => {
    if (!investmentsModuleEnabled) {
      setModuleDisabled(true);
      setStatus("ready");
      return;
    }
    setModuleDisabled(false);
    const controller = new AbortController();
    let cancelled = false;

    async function load(): Promise<void> {
      setStatus("loading");
      setErrorKey(null);
      try {
        const qs = currentQueryKey;
        const res = await fetch(`/api/v1/tax/pit38?${qs}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          const code = extractApiErrorCode(errBody);
          if (!cancelled) {
            if (code === "MODULE_DISABLED") {
              setModuleDisabled(true);
              setStatus("ready");
            } else {
              setErrorKey(mapTaxErrorKey(code, res.status));
              setStatus("error");
            }
          }
          return;
        }
        const body = (await res.json()) as { readonly report: Pit38ReportDto };
        if (!cancelled) {
          setReport(body.report);
          setLoadedQueryKey(qs);
          setStatus("ready");
        }
      } catch (err) {
        if (
          !cancelled &&
          !(err instanceof DOMException && err.name === "AbortError")
        ) {
          setErrorKey("taxReport.errors.generic");
          setStatus("error");
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [investmentsModuleEnabled, currentQueryKey, reloadTick]);

  const handleToggleDividendDoc = React.useCallback((dividendId: string) => {
    setDocumentedDividendIds((prev) =>
      prev.includes(dividendId)
        ? prev.filter((id) => id !== dividendId)
        : [...prev, dividendId],
    );
  }, []);

  const handleExport = React.useCallback(
    async (format: "json" | "csv") => {
      if (!isReportSynced || !report) return;
      const snapshotQueryKey = currentQueryKey;
      const snapshotReport = report;
      setExportErrorKey(null);
      setExportBusy(format);
      try {
        const qs = `${snapshotQueryKey}&format=${format}`;
        const res = await fetch(`/api/v1/tax/pit38/export?${qs}`, {
          credentials: "include",
          cache: "no-store",
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          setExportErrorKey(mapTaxErrorKey(extractApiErrorCode(errBody), res.status));
          return;
        }
        const payload = (await res.json()) as Pit38ExportResponseDto;
        const summary =
          extractTaxStatusFromWorkingPaper(payload.workingPaper) ??
          evaluateTaxReportStatus(snapshotReport);
        if (format === "csv") {
          const enrichedCsv = enrichPit38ExportCsv(payload.csv, summary);
          triggerBlobDownload(
            new Blob([enrichedCsv], { type: "text/csv;charset=utf-8" }),
            payload.filename,
          );
        } else {
          const enrichedJson = enrichPit38ExportJson(
            payload.workingPaper,
            summary,
          );
          triggerBlobDownload(
            new Blob([JSON.stringify(enrichedJson, null, 2)], {
              type: "application/json;charset=utf-8",
            }),
            payload.filename,
          );
        }
      } catch {
        setExportErrorKey("taxReport.errors.generic");
      } finally {
        setExportBusy(null);
      }
    },
    [isReportSynced, report, currentQueryKey],
  );

  if (moduleDisabled || !investmentsModuleEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="tax-report-module-disabled"
        title={t("taxReport.disabledTitle")}
        description={t("taxReport.disabledDesc")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("taxReport.openSetup")}
          </Button>
        }
      />
    );
  }

  if (status === "loading" && !report) {
    return (
      <StatePanel
        state="loading"
        testId="tax-report-loading"
        title={t("taxReport.loadingTitle")}
        description={t("taxReport.loadingDesc")}
      />
    );
  }

  if (status === "error" || !report) {
    return (
      <StatePanel
        state="error"
        testId="tax-report-error"
        title={t("taxReport.errorTitle")}
        description={t(errorKey ?? "taxReport.errors.generic")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const ccy = report.currency || "PLN";
  const pendingLabel = t("taxReport.incompleteVal");
  const actionableWarnings = report.warnings.filter(
    (w) => w.code !== "DRAFT_NOT_FOR_FILING",
  );
  const taxStatus = evaluateTaxReportStatus(report);
  const statusCardTitle =
    taxStatus.status === "incomplete"
      ? t("taxReport.status.incompleteTitle")
      : taxStatus.status === "rules_mismatch"
        ? t("taxReport.status.rulesMismatchTitle", {
            reportYear: taxStatus.reportYear,
            rulesYear: taxStatus.regulationsYear ?? "—",
          })
        : taxStatus.status === "partial_exclusions"
          ? t("taxReport.status.partialExclusionsTitle", {
              count:
                taxStatus.exclusionsCount + taxStatus.actionableWarningsCount,
            })
          : t("taxReport.status.draftCompleteTitle", {
              reportYear: taxStatus.reportYear,
            });
  const statusCardDesc =
    taxStatus.status === "incomplete"
      ? t("taxReport.status.incompleteDesc", {
          reportYear: taxStatus.reportYear,
          missingFx: taxStatus.missingFxCount,
        })
      : taxStatus.status === "rules_mismatch"
        ? t("taxReport.status.rulesMismatchDesc", {
            reportYear: taxStatus.reportYear,
            rulesYear: taxStatus.regulationsYear ?? "—",
            version: taxStatus.regulationsVersion,
          })
        : taxStatus.status === "partial_exclusions"
          ? t("taxReport.status.partialExclusionsDesc", {
              reportYear: taxStatus.reportYear,
            })
          : t("taxReport.status.draftCompleteDesc", {
              reportYear: taxStatus.reportYear,
              version: taxStatus.regulationsVersion,
            });

  return (
    <div className="space-y-5" data-testid="tax-report-feature">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <FileText
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-heading text-2xl font-semibold">
              {t("taxReport.title")}
            </h1>
            {!report || report.country === "PL" ? (
              <ContextHelpButton
                target={{
                  guideId:
                    effectiveTaxSubTab === "oki" ? "tax-oki" : "tax-pit38",
                }}
                testId="tax-report-help-btn"
              />
            ) : null}
          </div>
          <p className="tr-muted text-sm">{t("taxReport.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
            <SelectTrigger className="w-28" data-testid="tax-report-year-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {selectableYears.map((y) => (
                  <SelectItem key={y} value={String(y)}>
                    {y}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setReloadTick((n) => n + 1)}
            disabled={status === "loading"}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("taxReport.refresh")}
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={exportBusy !== null || !isReportSynced}
            onClick={() => void handleExport("json")}
            data-testid="tax-report-export-json"
          >
            <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("taxReport.exportJson")}
          </Button>

          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={exportBusy !== null || !isReportSynced}
            onClick={() => void handleExport("csv")}
            data-testid="tax-report-export-csv"
          >
            <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("taxReport.exportCsv")}
          </Button>
        </div>
      </div>

      {dataHealthEnabled && onOpenDataHealth ? (
        <React.Suspense fallback={null}>
          <DataHealthInlineCard
            view={view}
            report="tax_pit38"
            onOpenDataHealth={onOpenDataHealth}
            onNavigate={onNavigate}
          />
        </React.Suspense>
      ) : null}

      <Card
        className={
          taxStatus.status === "incomplete"
            ? "border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
            : taxStatus.status === "rules_mismatch" ||
                taxStatus.status === "partial_exclusions"
              ? "border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
              : "border-[var(--tr-border)] bg-[var(--tr-surface-2)]"
        }
        data-testid="tax-report-status-banner"
        data-report-status={taxStatus.status}
      >
        <CardContent className="space-y-3 py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              {taxStatus.status === "draft_complete" ? (
                <CheckCircle2
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
              ) : (
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
              )}
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold">{statusCardTitle}</p>
                  <Badge
                    variant={
                      taxStatus.status === "incomplete"
                        ? "danger"
                        : taxStatus.isPartialOrUnverified
                          ? "warn"
                          : "accent"
                    }
                    data-testid="tax-report-year-rules-badge"
                  >
                    {t("taxReport.status.yearVsRulesBadge", {
                      reportYear: taxStatus.reportYear,
                      version: taxStatus.regulationsVersion,
                    })}
                  </Badge>
                  {report.missingFxItemIds.length > 0 ? (
                    <Badge variant="warn" className="tr-tabular">
                      {t("taxReport.missingFxCount")}: {report.missingFxItemIds.length}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs opacity-90">{statusCardDesc}</p>
              </div>
            </div>
          </div>

          <Collapsible
            open={statusDetailsOpen}
            onOpenChange={setStatusDetailsOpen}
            className="border-t border-current/15 pt-2.5"
          >
            <CollapsibleTrigger
              data-testid="tax-report-details-toggle"
              className="flex w-full items-center justify-between gap-2 text-xs font-medium hover:underline"
            >
              <span className="inline-flex items-center gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {t("taxReport.statusDetailsToggle", {
                    count: actionableWarnings.length,
                  })}
                </span>
              </span>
              <ChevronDown
                className={`h-4 w-4 shrink-0 transition-transform ${statusDetailsOpen ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-3 space-y-3 text-xs">
              <div
                data-testid="tax-report-draft-banner"
                className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-[var(--tr-fg)]"
              >
                <p className="font-semibold">{t("taxReport.draftBannerTitle")}</p>
                <p className="tr-muted">{t("taxReport.draftBannerDesc")}</p>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <Badge variant="outline">{report.regulationsVersion}</Badge>
                  {report.sources.map((src) => {
                    const href = safeHref(src.url);
                    if (!href) return null;
                    return (
                      <a
                        key={href}
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[var(--tr-accent)] underline"
                      >
                        <span>{src.title}</span>
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    );
                  })}
                </div>
              </div>

              {!report.complete || actionableWarnings.length > 0 ? (
                <div
                  data-testid="tax-report-warnings-banner"
                  className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-[var(--tr-fg)]"
                >
                  <p className="font-semibold">{t("taxReport.incompleteTitle")}</p>
                  <ul className="space-y-1.5 text-[var(--tr-fg-muted)]">
                    {actionableWarnings.map((w) => (
                      <li key={w.code} className="leading-relaxed">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {localizeTaxWarningTitle(w.code, t)}
                        </span>
                        {": "}
                        {localizeTaxWarningMessage(w.code, w.message, t)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>

      {exportErrorKey ? (
        <Card className="border-[var(--tr-danger)]">
          <CardContent
            role="alert"
            aria-live="polite"
            className="py-3 text-sm text-[var(--tr-danger)]"
          >
            {t(exportErrorKey)}
          </CardContent>
        </Card>
      ) : null}

      <Tabs
        value={report.country === "PL" ? activeTab : "pit38"}
        onValueChange={(val) => {
          const next = val === "oki" ? "oki" : "pit38";
          setActiveTab(next);
          if (typeof window !== "undefined") {
            const url = new URL(window.location.href);
            if (next === "oki") {
              url.searchParams.set("tab", "oki");
            } else {
              url.searchParams.delete("tab");
            }
            window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
          }
        }}
      >
        {report.country === "PL" ? (
          <TabsList
            data-testid="tax-report-tabs"
            aria-label={t("taxReport.tabsAria")}
          >
            <TabsTrigger value="pit38" data-testid="tax-report-tab-pit38">
              {t("taxReport.tabs.pit38")}
            </TabsTrigger>
            <TabsTrigger value="oki" data-testid="tax-report-tab-oki">
              {t("taxReport.tabs.oki")}
            </TabsTrigger>
          </TabsList>
        ) : null}

        <TabsContent value="pit38" className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardDescription>{t("taxReport.proceeds")}</CardDescription>
                  {taxStatus.isPartialOrUnverified ? (
                    <Badge variant="warn" data-testid="tax-kpi-partial-badge">
                      {t("taxReport.partialEstimateBadge")}
                    </Badge>
                  ) : null}
                </div>
                <p className="tr-balance-kpi tr-tabular mt-1 text-xl">
                  {report.proceedsMinor !== null ? (
                    <MoneyAmount>
                      {fmtOptPln(report.proceedsMinor, ccy, fmtLocale, pendingLabel)}
                    </MoneyAmount>
                  ) : (
                    pendingLabel
                  )}
                </p>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardDescription>{t("taxReport.costs")}</CardDescription>
                  {taxStatus.isPartialOrUnverified ? (
                    <Badge variant="warn">{t("taxReport.partialEstimateBadge")}</Badge>
                  ) : null}
                </div>
                <p className="tr-balance-kpi tr-tabular mt-1 text-xl">
                  {report.costsMinor !== null ? (
                    <MoneyAmount>
                      {fmtOptPln(report.costsMinor, ccy, fmtLocale, pendingLabel)}
                    </MoneyAmount>
                  ) : (
                    pendingLabel
                  )}
                </p>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardDescription>{t("taxReport.gain")}</CardDescription>
                  {taxStatus.isPartialOrUnverified ? (
                    <Badge variant="warn">{t("taxReport.partialEstimateBadge")}</Badge>
                  ) : null}
                </div>
                <p className="tr-balance-kpi tr-tabular mt-1 text-xl">
                  {report.gainMinor !== null ? (
                    <MoneyAmount>
                      {fmtOptPln(report.gainMinor, ccy, fmtLocale, pendingLabel)}
                    </MoneyAmount>
                  ) : (
                    pendingLabel
                  )}
                </p>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardDescription>{t("taxReport.estTax")}</CardDescription>
                  {taxStatus.isPartialOrUnverified ? (
                    <Badge variant="warn">{t("taxReport.partialEstimateBadge")}</Badge>
                  ) : null}
                </div>
                <p className="tr-balance-kpi tr-tabular mt-1 text-xl">
                  {report.estimateMinor !== null ? (
                    <MoneyAmount>
                      {fmtOptPln(report.estimateMinor, ccy, fmtLocale, pendingLabel)}
                    </MoneyAmount>
                  ) : (
                    pendingLabel
                  )}
                </p>
              </CardHeader>
              <CardContent className="pt-0 text-xs tr-muted tr-tabular">
                {t("taxReport.totalEst")}:{" "}
                {report.totalEstimateMinor !== null ? (
                  <MoneyAmount>
                    {fmtOptPln(report.totalEstimateMinor, ccy, fmtLocale, pendingLabel)}
                  </MoneyAmount>
                ) : (
                  pendingLabel
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("taxReport.matchesTitle")}</CardTitle>
            </CardHeader>
            <CardContent>
              {report.matches.length === 0 ? (
                <p className="tr-muted text-sm">{t("taxReport.noMatches")}</p>
              ) : (
                <>
                  <div className="space-y-2.5 sm:hidden" data-testid="tax-matches-mobile-cards">
                    {report.matches.map((m) => (
                      <div
                        key={`${m.sellTradeId}-${m.lotId}`}
                        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-sm text-[var(--tr-fg)]">
                            {m.instrumentSymbol}
                          </span>
                          {m.fxPending ? (
                            <Badge variant="warn">{pendingLabel}</Badge>
                          ) : (
                            <span className="tr-muted">{m.sellFxTableNumber ?? "PLN"}</span>
                          )}
                        </div>
                        <p className="tr-muted tr-tabular">
                          {m.accountName ?? "—"} · {m.acquiredDay} → {m.sellDay}
                        </p>
                        <div className="grid grid-cols-3 gap-2 pt-1 tr-tabular">
                          <div>
                            <span className="tr-muted block">{t("taxReport.colGross")}</span>
                            <span className="font-medium">
                              {m.proceedsPlnMinor !== null ? (
                                <MoneyAmount>
                                  {fmtOptPln(m.proceedsPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              ) : (
                                pendingLabel
                              )}
                            </span>
                          </div>
                          <div>
                            <span className="tr-muted block">{t("taxReport.colCost")}</span>
                            <span className="font-medium">
                              {m.totalCostPlnMinor !== null ? (
                                <MoneyAmount>
                                  {fmtOptPln(m.totalCostPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              ) : (
                                pendingLabel
                              )}
                            </span>
                          </div>
                          <div className="text-right">
                            <span className="tr-muted block">{t("taxReport.colGain")}</span>
                            <span className="font-semibold">
                              {m.gainPlnMinor !== null ? (
                                <MoneyAmount>
                                  {fmtOptPln(m.gainPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              ) : (
                                pendingLabel
                              )}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-[var(--tr-border)] text-xs text-[var(--tr-fg-muted)]">
                        <tr>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colSymbol")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colAccount")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colDates")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colGross")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colCost")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colGain")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colTax")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {report.matches.map((m) => (
                          <tr key={`${m.sellTradeId}-${m.lotId}`}>
                            <td className="py-2 pr-3 font-medium">
                              {m.instrumentSymbol}
                              {m.instrumentIsin ? (
                                <span className="ml-1.5 text-xs tr-muted">{m.instrumentIsin}</span>
                              ) : null}
                            </td>
                            <td className="py-2 pr-3">{m.accountName ?? "—"}</td>
                            <td className="py-2 pr-3 tr-tabular text-xs">
                              {m.acquiredDay} → {m.sellDay}
                            </td>
                            <td className="py-2 pr-3 text-right tr-tabular">
                              {m.proceedsPlnMinor !== null ? (
                                <MoneyAmount>
                                  {fmtOptPln(m.proceedsPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              ) : (
                                pendingLabel
                              )}
                            </td>
                            <td className="py-2 pr-3 text-right tr-tabular">
                              {m.totalCostPlnMinor !== null ? (
                                <MoneyAmount>
                                  {fmtOptPln(m.totalCostPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              ) : (
                                pendingLabel
                              )}
                            </td>
                            <td className="py-2 pr-3 text-right tr-tabular">
                              {m.gainPlnMinor !== null ? (
                                <MoneyAmount>
                                  {fmtOptPln(m.gainPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              ) : (
                                pendingLabel
                              )}
                            </td>
                            <td className="py-2 pr-3 text-xs">
                              {m.fxPending ? (
                                <Badge variant="warn">{pendingLabel}</Badge>
                              ) : (
                                m.sellFxTableNumber ?? "PLN"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("taxReport.divTitle")}</CardTitle>
              <CardDescription>{t("taxReport.divDesc")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {report.foreign.items.length === 0 ? (
                <p className="tr-muted text-sm">{t("taxReport.noDivs")}</p>
              ) : (
                <>
                  <div className="flex flex-wrap gap-3 text-xs tr-tabular">
                    <Badge variant="outline">
                      {t("taxReport.colGross")}:{" "}
                      <MoneyAmount>
                        {fmtOptPln(report.foreign.grossPlnMinor, ccy, fmtLocale, pendingLabel)}
                      </MoneyAmount>
                    </Badge>
                    <Badge variant="outline">
                      {t("taxReport.colCost")}:{" "}
                      <MoneyAmount>
                        {fmtOptPln(report.foreign.withheldPlnMinor, ccy, fmtLocale, pendingLabel)}
                      </MoneyAmount>
                    </Badge>
                    <Badge variant="outline">
                      {t("taxReport.colGain")}:{" "}
                      <MoneyAmount>
                        {fmtOptPln(report.foreign.creditedTaxPlnMinor, ccy, fmtLocale, pendingLabel)}
                      </MoneyAmount>
                    </Badge>
                    <Badge variant="outline">
                      {t("taxReport.colTax")}:{" "}
                      <MoneyAmount>
                        {fmtOptPln(report.foreign.taxDuePlnMinor, ccy, fmtLocale, pendingLabel)}
                      </MoneyAmount>
                    </Badge>
                  </div>
                  <div className="space-y-2.5 sm:hidden" data-testid="tax-dividends-mobile-cards">
                    {report.foreign.items.map((d) => {
                      const checked = documentedDividendIds.includes(d.dividendId);
                      return (
                        <div
                          key={d.dividendId}
                          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-sm text-[var(--tr-fg)]">
                              {d.instrumentSymbol ?? "—"} ({d.country})
                            </span>
                            <span className="tr-muted tr-tabular">{d.payDay}</span>
                          </div>
                          <div className="grid grid-cols-2 gap-2 tr-tabular">
                            <div>
                              <span className="tr-muted block">{t("taxReport.colGross")}</span>
                              <MoneyAmount>
                                {fmtOptPln(d.grossPlnMinor, ccy, fmtLocale, pendingLabel)}
                              </MoneyAmount>
                            </div>
                            <div className="text-right">
                              <span className="tr-muted block">{t("taxReport.colTax")}</span>
                              <span className="font-semibold">
                                <MoneyAmount>
                                  {fmtOptPln(d.taxDuePlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              </span>
                            </div>
                          </div>
                          <label className="inline-flex cursor-pointer items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => handleToggleDividendDoc(d.dividendId)}
                            />
                            <span>
                              {t("taxReport.treatyDoc")}:{" "}
                              {d.treatyCapBps !== null
                                ? `${(d.treatyCapBps / 100).toFixed(0)}%`
                                : "—"}
                            </span>
                          </label>
                        </div>
                      );
                    })}
                  </div>
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-[var(--tr-border)] text-xs text-[var(--tr-fg-muted)]">
                        <tr>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colSymbol")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colDates")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colGross")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colCost")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colGain")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colTax")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.treatyDoc")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {report.foreign.items.map((d) => {
                          const checked = documentedDividendIds.includes(d.dividendId);
                          return (
                            <tr key={d.dividendId}>
                              <td className="py-2 pr-3 font-medium">
                                {d.instrumentSymbol ?? "—"} ({d.country})
                              </td>
                              <td className="py-2 pr-3 tr-tabular text-xs">{d.payDay}</td>
                              <td className="py-2 pr-3 text-right tr-tabular">
                                <MoneyAmount>
                                  {fmtOptPln(d.grossPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              </td>
                              <td className="py-2 pr-3 text-right tr-tabular">
                                <MoneyAmount>
                                  {fmtOptPln(d.withheldPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              </td>
                              <td className="py-2 pr-3 text-right tr-tabular">
                                <MoneyAmount>
                                  {fmtOptPln(d.creditedTaxPlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              </td>
                              <td className="py-2 pr-3 text-right tr-tabular">
                                <MoneyAmount>
                                  {fmtOptPln(d.taxDuePlnMinor, ccy, fmtLocale, pendingLabel)}
                                </MoneyAmount>
                              </td>
                              <td className="py-2 pr-3">
                                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => handleToggleDividendDoc(d.dividendId)}
                                    data-testid={`treaty-doc-${d.dividendId}`}
                                  />
                                  <span>
                                    {d.treatyCapBps !== null
                                      ? `${(d.treatyCapBps / 100).toFixed(0)}%`
                                      : "—"}
                                  </span>
                                </label>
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

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("taxReport.exclTitle")}</CardTitle>
            </CardHeader>
            <CardContent>
              {report.exclusions.length === 0 ? (
                <p className="tr-muted text-sm">{t("taxReport.noExcl")}</p>
              ) : (
                <>
                  <div className="space-y-2.5 sm:hidden" data-testid="tax-exclusions-mobile-cards">
                    {report.exclusions.map((ex, idx) => (
                      <div
                        key={`${ex.accountId ?? ex.itemId ?? "ex"}-${ex.reason}-${idx}`}
                        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-sm text-[var(--tr-fg)]">
                            {ex.name ?? "—"}
                          </span>
                          <Badge variant="outline">
                            {localizeExclusionReason(ex.reason, t)}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="tr-muted">
                            {localizeWrapperOrAsset(ex, t)}
                          </span>
                          {ex.isolatedGainPlnMinor !== null ? (
                            <span className="tr-tabular font-medium">
                              <MoneyAmount>
                                {fmtOptPln(ex.isolatedGainPlnMinor, ccy, fmtLocale, "—")}
                              </MoneyAmount>
                            </span>
                          ) : null}
                        </div>
                        <p className="tr-muted leading-relaxed">
                          {localizeExclusionNote(ex, t)}
                        </p>
                      </div>
                    ))}
                  </div>
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-[var(--tr-border)] text-xs text-[var(--tr-fg-muted)]">
                        <tr>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colAccount")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colReason")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colWrapper")}</th>
                          <th scope="col" className="py-2 pr-3 text-right">{t("taxReport.colGain")}</th>
                          <th scope="col" className="py-2 pr-3">{t("taxReport.colNote")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {report.exclusions.map((ex, idx) => (
                          <tr key={`${ex.accountId ?? ex.itemId ?? "ex"}-${ex.reason}-${idx}`}>
                            <td className="py-2 pr-3 font-medium">{ex.name ?? "—"}</td>
                            <td className="py-2 pr-3">
                              <Badge variant="outline">
                                {localizeExclusionReason(ex.reason, t)}
                              </Badge>
                            </td>
                            <td className="py-2 pr-3 text-xs">
                              {localizeWrapperOrAsset(ex, t)}
                            </td>
                            <td className="py-2 pr-3 text-right tr-tabular">
                              <div>
                                {ex.isolatedGainPlnMinor !== null ? (
                                  <MoneyAmount>
                                    {fmtOptPln(ex.isolatedGainPlnMinor, ccy, fmtLocale, "—")}
                                  </MoneyAmount>
                                ) : (
                                  "—"
                                )}
                              </div>
                              {ex.isolatedForeignWithheldPlnMinor &&
                              BigInt(ex.isolatedForeignWithheldPlnMinor) > 0n ? (
                                <div className="text-xs tr-muted">
                                  {t("taxReport.whtShort")}:{" "}
                                  <MoneyAmount>
                                    {fmtOptPln(
                                      ex.isolatedForeignWithheldPlnMinor,
                                      ccy,
                                      fmtLocale,
                                      "—",
                                    )}
                                  </MoneyAmount>
                                </div>
                              ) : null}
                            </td>
                            <td className="py-2 pr-3 text-xs tr-muted">
                              {localizeExclusionNote(ex, t)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {report.country === "PL" ? (
          <TabsContent value="oki">
            {view === "ours" ? (
              <Card data-testid="tax-oki-shared-hidden-notice">
                <CardContent className="flex items-start gap-2.5 py-4 text-xs">
                  <Info
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <div className="space-y-0.5">
                    <p className="font-semibold text-[var(--tr-fg)]">
                      {t("taxReport.okiSharedHiddenTitle")}
                    </p>
                    <p className="tr-muted">
                      {t("taxReport.okiSharedHiddenDesc")}
                    </p>
                  </div>
                </CardContent>
              </Card>
            ) : (
              <Card data-testid="tax-report-oki-section">
                <CardContent className="pt-6">
                  <React.Suspense fallback={null}>
                    <OkiAnnualSummary
                      year={year}
                      view={view}
                      onUpdated={() => setReloadTick((n) => n + 1)}
                      onTresoSignalsChange={handleOkiSignalsChange}
                    />
                  </React.Suspense>
                </CardContent>
              </Card>
            )}
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  );
}
