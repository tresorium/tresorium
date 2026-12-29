import { useQuery } from "@tanstack/react-query";
import {
  DATA_HEALTH_ISSUE_CATEGORIES,
  type DataHealthIssueCategory,
  type DataHealthIssueCode,
  type DataHealthReportKey,
  type DateRangeFilter,
  formatMinorDecimal,
  type HealthIssueParamValue,
  resolveNextAppliedDateRange,
  type StatementCoverageStatus,
  type View,
} from "@tresorium/core";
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
  StatePanel,
  type UiLocaleId,
} from "@tresorium/ui";
import type { TFunction } from "i18next";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Info,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface HealthIssueItemDto {
  readonly code: DataHealthIssueCode;
  readonly category: DataHealthIssueCategory;
  readonly severity: "info" | "warning" | "error";
  readonly resourceId: string;
  readonly period: { readonly from: string; readonly to: string };
  readonly reports: readonly DataHealthReportKey[];
  readonly fixPath: string;
  readonly sourceModule: string | null;
  readonly params: Readonly<Record<string, HealthIssueParamValue>>;
}

export interface AccountCoverageItemDto {
  readonly accountId: string;
  readonly status: StatementCoverageStatus;
  readonly openingState: "known" | "unknown";
  readonly coveredRanges: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly gaps: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly completeSince: string | null;
  readonly coveredThrough: string | null;
}

export interface DataHealthPayloadDto {
  readonly view: View;
  readonly value: readonly HealthIssueItemDto[];
  readonly period: { readonly from: string; readonly to: string };
  readonly currency: string;
  readonly complete: boolean;
  readonly missing: readonly string[];
  readonly asOf: string;
  readonly version: string;
  readonly assumptions: readonly string[];
  readonly coverageStatus: StatementCoverageStatus;
  readonly completeSince: string | null;
  readonly statementCompleteSince: string | null;
  readonly affectedReports: readonly DataHealthReportKey[];
  readonly accountCoverage: readonly AccountCoverageItemDto[];
}

export interface DataHealthProps {
  readonly locale: UiLocaleId;
  readonly view: View;
  readonly dataHealthEnabled: boolean;
  readonly initialReport?: DataHealthReportKey | null;
  readonly initialAccountId?: string | null;
  readonly onNavigate: (path: string) => void;
  readonly onOpenSetup: () => void;
}

export interface DataHealthInlineCardProps {
  readonly view: View;
  readonly report?: DataHealthReportKey;
  readonly accountId?: string;
  readonly refreshNonce?: number;
  readonly onOpenDataHealth: (path?: string) => void;
  readonly onNavigate?: (path: string) => void;
}

interface AccountNameRow {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
}

const INPUT_CLASS =
  "tr-input min-h-[38px] px-3 py-1.5 text-sm";

const MARKET_GAP_ISSUE_CODES = new Set<DataHealthIssueCode>([
  "MARKET_GAP",
  "BYOK_MARKET_GAP",
  "VALUATION_GAP",
  "VALUATION_STALE",
]);

function issueSortRank(issue: HealthIssueItemDto): number {
  const isMarketGap = MARKET_GAP_ISSUE_CODES.has(issue.code);
  const sevRank =
    issue.severity === "error" ? 0 : issue.severity === "warning" ? 1 : 2;
  return (isMarketGap ? 10 : 0) + sevRank;
}

function severityBadgeVariant(
  severity: HealthIssueItemDto["severity"],
): "danger" | "warn" | "outline" {
  if (severity === "error") return "danger";
  if (severity === "warning") return "warn";
  return "outline";
}

function coverageBadgeVariant(
  status: StatementCoverageStatus,
): "accent" | "warn" | "outline" {
  if (status === "complete") return "accent";
  if (status === "gapped") return "warn";
  return "outline";
}

function formatDeltaMinor(rawMinor: unknown, rawCurrency: unknown): string {
  if (typeof rawMinor !== "string" || !/^-?\d+$/.test(rawMinor)) {
    return "0";
  }
  const ccy =
    typeof rawCurrency === "string" && rawCurrency.length === 3
      ? rawCurrency
      : "PLN";
  try {
    return formatMinorDecimal(BigInt(rawMinor), ccy);
  } catch {
    return rawMinor;
  }
}

function renderIssueDetail(issue: HealthIssueItemDto, t: TFunction): string {
  const p = issue.params;
  switch (issue.code) {
    case "STATEMENT_GAP":
      return t("dataHealth.issues.STATEMENT_GAP.detail", {
        from: String(p.missingFrom ?? issue.period.from),
        to: String(p.missingTo ?? issue.period.to),
        currency: String(p.currency ?? ""),
      });
    case "STATEMENT_COVERAGE_UNKNOWN":
      return t("dataHealth.issues.STATEMENT_COVERAGE_UNKNOWN.detail");
    case "BALANCE_UNRECONCILED":
      return t("dataHealth.issues.BALANCE_UNRECONCILED.detail", {
        asOfDay: String(p.asOfDay ?? issue.period.from),
        delta: formatDeltaMinor(p.deltaMinor, p.currency),
        currency: String(p.currency ?? ""),
      });
    case "OPENING_BALANCE_UNKNOWN":
      return t("dataHealth.issues.OPENING_BALANCE_UNKNOWN.detail", {
        day: String(p.openingBalanceOn ?? issue.period.from),
      });
    case "IMPORT_PARTIAL_ROLLBACK":
      return t("dataHealth.issues.IMPORT_PARTIAL_ROLLBACK.detail", {
        reversedCount: Number(p.reversedCount ?? 0),
        blockedCount: Number(p.blockedCount ?? 0),
      });
    case "IMPORT_CONFLICT":
      return t("dataHealth.issues.IMPORT_CONFLICT.detail", {
        count: Number(p.conflictCount ?? 1),
      });
    case "IMPORT_CONFIRMATION_CONFLICT":
      return t("dataHealth.issues.IMPORT_CONFIRMATION_CONFLICT.detail", {
        count: Number(p.confirmationCount ?? 2),
        sources: Number(p.distinctSources ?? 1),
      });
    case "DOCUMENT_INCOMPLETE":
      return t("dataHealth.issues.DOCUMENT_INCOMPLETE.detail", {
        docType: String(p.docType ?? "receipt"),
      });
    case "TRANSFER_PROPOSAL_PENDING":
      return t("dataHealth.issues.TRANSFER_PROPOSAL_PENDING.detail");
    case "TRANSFER_PAIR_INCONSISTENT":
      return t("dataHealth.issues.TRANSFER_PAIR_INCONSISTENT.detail", {
        reason: String(p.reason ?? "INCONSISTENT"),
      });
    case "LOT_FX_PENDING":
      return t("dataHealth.issues.LOT_FX_PENDING.detail", {
        symbol: String(p.symbol ?? ""),
        currency: String(p.currency ?? ""),
      });
    case "COST_BASIS_GAP":
      return t("dataHealth.issues.COST_BASIS_GAP.detail", {
        symbol: String(p.symbol ?? p.metalCode ?? ""),
        reason: String(p.reason ?? "MISSING_COST_BASIS"),
      });
    case "MARKET_GAP":
      return t("dataHealth.issues.MARKET_GAP.detail", {
        source: String(p.source ?? ""),
        status: String(p.status ?? ""),
        instrument: String(
          p.instrument ??
            (p.fromCurrency && p.toCurrency
              ? `${p.fromCurrency}/${p.toCurrency}`
              : ""),
        ),
      });
    case "BYOK_MARKET_GAP":
      return t("dataHealth.issues.BYOK_MARKET_GAP.detail", {
        source: String(p.source ?? ""),
        status: String(p.status ?? ""),
        instrument: String(p.instrument ?? ""),
      });
    case "VALUATION_STALE":
      return t("dataHealth.issues.VALUATION_STALE.detail", {
        lastDay: String(p.lastValuationDay ?? p.lastQuoteDay ?? issue.period.from),
        expectedDay: String(p.expectedSessionDay ?? issue.period.to),
      });
    case "VALUATION_GAP":
      return t("dataHealth.issues.VALUATION_GAP.detail", {
        gapKind: String(p.gapKind ?? ""),
        instrument: String(p.instrument ?? ""),
        daysAffected: Number(p.daysAffected ?? 1),
      });
    case "SOURCE_MODULE_DISABLED":
    default:
      return t("dataHealth.issues.SOURCE_MODULE_DISABLED.detail");
  }
}

export function DataHealth({
  view,
  dataHealthEnabled,
  initialReport = null,
  initialAccountId = null,
  onNavigate,
  onOpenSetup,
}: DataHealthProps): React.JSX.Element {
  const { t } = useTranslation();

  const [draftFromDay, setDraftFromDay] = React.useState<string>("");
  const [draftToDay, setDraftToDay] = React.useState<string>("");
  const [appliedRange, setAppliedRange] = React.useState<DateRangeFilter>({
    from: "",
    to: "",
  });
  const [refreshSeq, setRefreshSeq] = React.useState<number>(0);
  const [selectedCategory, setSelectedCategory] = React.useState<
    DataHealthIssueCategory | "all"
  >("all");
  const [marketGapsExpanded, setMarketGapsExpanded] = React.useState(false);
  const [status, setStatus] = React.useState<
    "idle" | "loading" | "ready" | "error" | "disabled"
  >(dataHealthEnabled ? "loading" : "disabled");
  const [data, setData] = React.useState<DataHealthPayloadDto | null>(null);
  const [accountMap, setAccountMap] = React.useState<
    ReadonlyMap<string, AccountNameRow>
  >(new Map());

  const dataHealthSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!dataHealthEnabled || status !== "ready" || !data) return [];
    const out: TresoSignalId[] = [];
    if (data.value.some((item) => item.severity === "error")) {
      out.push("data_health_critical_issues");
    }
    if (data.value.some((item) => item.severity === "warning")) {
      out.push("data_health_warnings");
    }
    return out;
  }, [dataHealthEnabled, status, data]);

  useTresoScreen({
    screenId: "data_health",
    subTab: selectedCategory,
    realSignals: dataHealthSignals,
    dataState: !dataHealthEnabled || status === "disabled" ? "disabled" : status,
  });

  const isDraftRangeInvalid =
    draftFromDay.length > 0 &&
    draftToDay.length > 0 &&
    draftFromDay >= draftToDay;

  const handleFromDayChange = React.useCallback(
    (nextFrom: string) => {
      setDraftFromDay(nextFrom);
      setAppliedRange((prev) =>
        resolveNextAppliedDateRange(nextFrom, draftToDay, prev),
      );
    },
    [draftToDay],
  );

  const handleToDayChange = React.useCallback(
    (nextTo: string) => {
      setDraftToDay(nextTo);
      setAppliedRange((prev) =>
        resolveNextAppliedDateRange(draftFromDay, nextTo, prev),
      );
    },
    [draftFromDay],
  );

  const [isDesktopViewport, setIsDesktopViewport] = React.useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 640px)").matches
      : true,
  );

  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(min-width: 640px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopViewport(e.matches);
    setIsDesktopViewport(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const loadHealth = React.useCallback(
    async (signal?: AbortSignal) => {
      if (!dataHealthEnabled) {
        setStatus("disabled");
        setData(null);
        return;
      }

      setStatus("loading");
      try {
        const qs = new URLSearchParams({ view });
        if (appliedRange.from && appliedRange.to) {
          qs.set("from", appliedRange.from);
          qs.set("to", appliedRange.to);
        }
        if (initialReport) qs.set("report", initialReport);
        if (initialAccountId) qs.set("accountId", initialAccountId);

        const [healthRes, accRes] = await Promise.all([
          fetch(`/api/v1/data-health?${qs.toString()}`, {
            credentials: "include",
            signal,
          }),
          fetch(`/api/v1/accounts?view=${encodeURIComponent(view)}`, {
            credentials: "include",
            signal,
          }),
        ]);

        if (signal?.aborted) return;

        if (healthRes.status === 403) {
          setStatus("disabled");
          setData(null);
          return;
        }
        if (!healthRes.ok) {
          setStatus("error");
          return;
        }

        const payload = (await healthRes.json()) as DataHealthPayloadDto;
        if (accRes.ok) {
          const accPayload = (await accRes.json()) as {
            accounts?: AccountNameRow[];
          };
          const map = new Map<string, AccountNameRow>();
          for (const acc of accPayload.accounts ?? []) {
            map.set(acc.id, acc);
          }
          setAccountMap(map);
        }

        setData(payload);
        // Sync server-default period into draft inputs WITHOUT mutating appliedRange (zero double-fetch)
        setDraftFromDay((prev) => prev || payload.period.from);
        setDraftToDay((prev) => prev || payload.period.to);
        setStatus("ready");
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") return;
        setStatus("error");
      }
    },
    [
      dataHealthEnabled,
      view,
      appliedRange.from,
      appliedRange.to,
      initialReport,
      initialAccountId,
    ],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    void loadHealth(controller.signal);
    return () => controller.abort();
  }, [loadHealth, refreshSeq]);

  const prioritizedIssues = React.useMemo(() => {
    if (!data) return [];
    return [...data.value].sort((a, b) => issueSortRank(a) - issueSortRank(b));
  }, [data]);

  const topPriorityIssue = prioritizedIssues[0] ?? null;

  const visibleIssues = React.useMemo(() => {
    if (selectedCategory === "all") return prioritizedIssues;
    return prioritizedIssues.filter((i) => i.category === selectedCategory);
  }, [prioritizedIssues, selectedCategory]);

  const { primaryIssues, groupedMarketIssues } = React.useMemo(() => {
    if (selectedCategory !== "all") {
      return {
        primaryIssues: visibleIssues,
        groupedMarketIssues: [] as HealthIssueItemDto[],
      };
    }
    const primary: HealthIssueItemDto[] = [];
    const market: HealthIssueItemDto[] = [];
    for (const issue of visibleIssues) {
      if (MARKET_GAP_ISSUE_CODES.has(issue.code)) {
        market.push(issue);
      } else {
        primary.push(issue);
      }
    }
    if (market.length <= 3) {
      return {
        primaryIssues: [...primary, ...market],
        groupedMarketIssues: [] as HealthIssueItemDto[],
      };
    }
    return { primaryIssues: primary, groupedMarketIssues: market };
  }, [visibleIssues, selectedCategory]);

  const categoryCounts = React.useMemo(() => {
    const map = new Map<DataHealthIssueCategory, number>();
    for (const issue of data?.value ?? []) {
      map.set(issue.category, (map.get(issue.category) ?? 0) + 1);
    }
    return map;
  }, [data]);

  if (!dataHealthEnabled || status === "disabled") {
    return (
      <StatePanel
        state="empty"
        testId="data-health-module-disabled"
        title={t("dataHealth.disabledTitle")}
        description={t("dataHealth.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("dataHealth.enableModuleAction")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-6" data-testid="data-health-page">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Activity
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-display text-2xl font-bold tracking-tight text-[var(--tr-fg)]">
              {t("dataHealth.title")}
            </h1>
          </div>
          <p className="text-sm text-[var(--tr-fg-muted)]">
            {t("dataHealth.description")}
          </p>
          <p className="text-xs text-[var(--tr-fg-subtle)]">
            {t("dataHealth.noScoreNote")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setRefreshSeq((n) => n + 1)}
            disabled={status === "loading" || isDraftRangeInvalid}
            data-testid="data-health-refresh-btn"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>{t("dataHealth.refresh")}</span>
          </Button>
        </div>
      </div>

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="data-health-loading"
          title={t("dataHealth.loadingTitle")}
          description={t("dataHealth.loadingDescription")}
        />
      ) : status === "error" || !data ? (
        <StatePanel
          state="error"
          testId="data-health-error"
          title={t("dataHealth.errorTitle")}
          description={t("dataHealth.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => setRefreshSeq((n) => n + 1)}
              disabled={isDraftRangeInvalid}
            >
              {t("dataHealth.refresh")}
            </Button>
          }
        />
      ) : (
        <>
          {/* Compact 2-col KPI strip on mobile so 1st priority action sits high */}
          <div
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
            data-testid="data-health-kpi-strip"
          >
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  {t("dataHealth.summary.coverageStatus")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-1.5">
                <Badge
                  variant={coverageBadgeVariant(data.coverageStatus)}
                  data-testid="data-health-coverage-status"
                >
                  {t(`dataHealth.coverageStatus.${data.coverageStatus}`)}
                </Badge>
                <p className="text-xs text-[var(--tr-fg-subtle)]">
                  {t("dataHealth.summary.asOf", { day: data.asOf })}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  {t("dataHealth.summary.continuityDate")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-1">
                <p
                  className="font-mono text-lg font-semibold text-[var(--tr-fg)]"
                  data-testid="data-health-complete-since"
                >
                  {data.completeSince ??
                    t("dataHealth.summary.continuityUnknown")}
                </p>
                {data.statementCompleteSince &&
                data.statementCompleteSince !== data.completeSince ? (
                  <p className="text-xs text-[var(--tr-fg-subtle)]">
                    {t("dataHealth.summary.statementContinuity", {
                      day: data.statementCompleteSince,
                    })}
                  </p>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  {t("dataHealth.summary.openIssues")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-1">
                <p
                  className="font-mono text-lg font-semibold text-[var(--tr-fg)]"
                  data-testid="data-health-issue-count"
                >
                  {t("dataHealth.issueCount", { count: data.value.length })}
                </p>
                <p className="text-xs text-[var(--tr-fg-subtle)]">
                  {t("dataHealth.period.range", {
                    from: data.period.from,
                    to: data.period.to,
                  })}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  {t("dataHealth.summary.affectedReports")}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {data.affectedReports.length === 0 ? (
                  <p className="text-sm font-medium text-[var(--tr-success)]">
                    {t("dataHealth.summary.noAffectedReports")}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {data.affectedReports.map((rep) => (
                      <Badge key={rep} variant="warn">
                        {t(`dataHealth.reports.${rep}`)}
                      </Badge>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Priority Action #1 (high on mobile above period filters & issue noise) */}
          {topPriorityIssue ? (
            <Card
              className="border-[var(--tr-warn)] bg-[var(--tr-surface)]"
              data-testid="data-health-top-fix-card"
            >
              <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
                <div className="flex min-w-0 items-start gap-2.5">
                  {topPriorityIssue.severity === "error" ? (
                    <ShieldAlert
                      className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-danger)]"
                      aria-hidden="true"
                    />
                  ) : (
                    <AlertTriangle
                      className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warn)]"
                      aria-hidden="true"
                    />
                  )}
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="warn">
                        {t("dataHealth.topAction.badge")}
                      </Badge>
                      <span className="font-semibold text-[var(--tr-fg)]">
                        {t(`dataHealth.issues.${topPriorityIssue.code}.title`)}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {renderIssueDetail(topPriorityIssue, t)}
                    </p>
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => onNavigate(topPriorityIssue.fixPath)}
                  data-testid="data-health-top-fix-cta"
                >
                  <span>
                    {topPriorityIssue.code === "SOURCE_MODULE_DISABLED"
                      ? t("dataHealth.table.openSettings")
                      : t("dataHealth.table.fixAction")}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <CardTitle>{t("dataHealth.table.issuesTitle")}</CardTitle>
                  <CardDescription>
                    {t("dataHealth.table.issuesDescription")}
                  </CardDescription>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:flex sm:items-end">
                  <label className="flex flex-col gap-1 text-xs font-medium text-[var(--tr-fg-muted)]">
                    <span>{t("dataHealth.period.from")}</span>
                    <input
                      type="date"
                      value={draftFromDay}
                      onChange={(e) => handleFromDayChange(e.target.value)}
                      aria-invalid={isDraftRangeInvalid || undefined}
                      className={INPUT_CLASS}
                      data-testid="data-health-from-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs font-medium text-[var(--tr-fg-muted)]">
                    <span>{t("dataHealth.period.to")}</span>
                    <input
                      type="date"
                      value={draftToDay}
                      onChange={(e) => handleToDayChange(e.target.value)}
                      aria-invalid={isDraftRangeInvalid || undefined}
                      className={INPUT_CLASS}
                      data-testid="data-health-to-input"
                    />
                  </label>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label={t("dataHealth.table.issuesTitle")}
              >
                <Button
                  variant={selectedCategory === "all" ? "primary" : "ghost"}
                  size="sm"
                  aria-pressed={selectedCategory === "all"}
                  onClick={() => setSelectedCategory("all")}
                  data-testid="data-health-filter-all"
                >
                  {t("dataHealth.categories.all")} ({data.value.length})
                </Button>
                {DATA_HEALTH_ISSUE_CATEGORIES.map((cat) => {
                  const count = categoryCounts.get(cat) ?? 0;
                  if (count === 0) return null;
                  return (
                    <Button
                      key={cat}
                      variant={selectedCategory === cat ? "primary" : "ghost"}
                      size="sm"
                      aria-pressed={selectedCategory === cat}
                      onClick={() => setSelectedCategory(cat)}
                      data-testid={`data-health-filter-${cat}`}
                    >
                      {t(`dataHealth.categories.${cat}`)} ({count})
                    </Button>
                  );
                })}
              </div>

              {visibleIssues.length === 0 ? (
                <StatePanel
                  state="empty"
                  testId="data-health-empty"
                  title={
                    selectedCategory === "all"
                      ? t("dataHealth.emptyTitle")
                      : t("dataHealth.emptyFilteredTitle")
                  }
                  description={
                    selectedCategory === "all"
                      ? t("dataHealth.emptyDescription")
                      : t("dataHealth.emptyFilteredDescription")
                  }
                />
              ) : (
                <>
                  {/* Mobile cards (<640px) — zero horizontal scroll */}
                  {!isDesktopViewport ? (
                  <div className="space-y-3 sm:hidden" data-testid="data-health-issues-mobile-cards">
                    {primaryIssues.map((issue, idx) => {
                      const SeverityIcon =
                        issue.severity === "error"
                          ? ShieldAlert
                          : issue.severity === "warning"
                            ? AlertTriangle
                            : Info;
                      const accName =
                        typeof issue.params.accountId === "string"
                          ? accountMap.get(issue.params.accountId)?.name
                          : undefined;
                      return (
                        <div
                          key={`mobile-${issue.code}-${issue.resourceId}-${issue.period.from}-${idx}`}
                          data-testid={`data-health-issue-${issue.code}`}
                          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                        >
                          <div className="flex items-start gap-2">
                            <SeverityIcon
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                              aria-hidden="true"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-semibold text-[var(--tr-fg)]">
                                  {t(`dataHealth.issues.${issue.code}.title`)}
                                </span>
                                <Badge variant={severityBadgeVariant(issue.severity)}>
                                  {t(`dataHealth.severity.${issue.severity}`)}
                                </Badge>
                                {accName ? <Badge variant="outline">{accName}</Badge> : null}
                              </div>
                              <p className="text-[var(--tr-fg-muted)]">
                                {renderIssueDetail(issue, t)}
                              </p>
                            </div>
                          </div>
                          <p className="font-mono text-[11px] text-[var(--tr-fg-muted)] tr-tabular">
                            {issue.period.from} → {issue.period.to}
                          </p>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <div className="flex flex-wrap gap-1">
                              {issue.reports.map((rep) => (
                                <Badge key={rep} variant="default">
                                  {t(`dataHealth.reports.${rep}`)}
                                </Badge>
                              ))}
                            </div>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => onNavigate(issue.fixPath)}
                            >
                              <span>
                                {issue.code === "SOURCE_MODULE_DISABLED"
                                  ? t("dataHealth.table.openSettings")
                                  : t("dataHealth.table.fixAction")}
                              </span>
                              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                    {groupedMarketIssues.length > 0 ? (
                      <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--tr-warn)]" aria-hidden="true" />
                          <span className="font-semibold text-[var(--tr-fg)]">
                            {t("dataHealth.table.marketGapsGroupTitle", {
                              count: groupedMarketIssues.length,
                            })}
                          </span>
                        </div>
                        <p className="text-[var(--tr-fg-muted)]">
                          {t("dataHealth.table.marketGapsGroupDesc")}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-expanded={marketGapsExpanded}
                            onClick={() => setMarketGapsExpanded((prev) => !prev)}
                          >
                            <span>
                              {marketGapsExpanded
                                ? t("dataHealth.table.collapseGroup")
                                : t("dataHealth.table.expandGroup")}
                            </span>
                            <ChevronDown
                              className={`h-3.5 w-3.5 transition-transform ${marketGapsExpanded ? "rotate-180" : ""}`}
                              aria-hidden="true"
                            />
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              onNavigate(groupedMarketIssues[0]?.fixPath ?? "/valuations")
                            }
                          >
                            <span>{t("dataHealth.table.fixValuations")}</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </div>
                        {marketGapsExpanded ? (
                          <div className="space-y-2 border-t border-[var(--tr-border)] pt-2">
                            {groupedMarketIssues.map((issue, idx) => (
                              <div
                                key={`m-grp-${issue.code}-${issue.resourceId}-${idx}`}
                                data-testid={`data-health-issue-${issue.code}`}
                                className="space-y-1"
                              >
                                <p className="font-semibold text-[var(--tr-fg)]">
                                  {t(`dataHealth.issues.${issue.code}.title`)}
                                </p>
                                <p className="text-[var(--tr-fg-muted)]">
                                  {renderIssueDetail(issue, t)}
                                </p>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  ) : (
                  /* Desktop table (>=640px) */
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-[var(--tr-border)] text-xs uppercase tracking-wider text-[var(--tr-fg-subtle)]">
                          <th scope="col" className="py-2.5 pr-4 font-semibold">
                            {t("dataHealth.table.finding")}
                          </th>
                          <th scope="col" className="py-2.5 pr-4 font-semibold">
                            {t("dataHealth.table.periodCol")}
                          </th>
                          <th scope="col" className="py-2.5 pr-4 font-semibold">
                            {t("dataHealth.table.reportsCol")}
                          </th>
                          <th scope="col" className="py-2.5 text-right font-semibold">
                            {t("dataHealth.table.actions")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {primaryIssues.map((issue, idx) => {
                          const SeverityIcon =
                            issue.severity === "error"
                              ? ShieldAlert
                              : issue.severity === "warning"
                                ? AlertTriangle
                                : Info;
                          const accName =
                            typeof issue.params.accountId === "string"
                              ? accountMap.get(issue.params.accountId)?.name
                              : undefined;
                          return (
                            <tr
                              key={`${issue.code}-${issue.resourceId}-${issue.period.from}-${idx}`}
                              className="align-top"
                              data-testid={`data-health-issue-${issue.code}`}
                            >
                              <td className="py-3 pr-4">
                                <div className="flex items-start gap-2.5">
                                  <SeverityIcon
                                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                                    aria-hidden="true"
                                  />
                                  <div className="space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="font-semibold text-[var(--tr-fg)]">
                                        {t(`dataHealth.issues.${issue.code}.title`)}
                                      </span>
                                      <Badge
                                        variant={severityBadgeVariant(
                                          issue.severity,
                                        )}
                                      >
                                        {t(`dataHealth.severity.${issue.severity}`)}
                                      </Badge>
                                      {accName ? (
                                        <Badge variant="outline">{accName}</Badge>
                                      ) : null}
                                    </div>
                                    <p className="text-xs text-[var(--tr-fg-muted)]">
                                      {renderIssueDetail(issue, t)}
                                    </p>
                                  </div>
                                </div>
                              </td>
                              <td className="whitespace-nowrap py-3 pr-4 font-mono text-xs text-[var(--tr-fg-muted)]">
                                {issue.period.from} → {issue.period.to}
                              </td>
                              <td className="py-3 pr-4">
                                <div className="flex flex-wrap gap-1">
                                  {issue.reports.map((rep) => (
                                    <Badge key={rep} variant="default">
                                      {t(`dataHealth.reports.${rep}`)}
                                    </Badge>
                                  ))}
                                </div>
                              </td>
                              <td className="whitespace-nowrap py-3 text-right">
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => onNavigate(issue.fixPath)}
                                  data-testid={`data-health-fix-${issue.code}`}
                                >
                                  <span>
                                    {issue.code === "SOURCE_MODULE_DISABLED"
                                      ? t("dataHealth.table.openSettings")
                                      : t("dataHealth.table.fixAction")}
                                  </span>
                                  <ArrowRight
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                        {groupedMarketIssues.length > 0 ? (
                          <tr
                            className="bg-[var(--tr-surface-2)] align-top"
                            data-testid="data-health-market-gaps-group"
                          >
                            <td className="py-3 pr-4" colSpan={3}>
                              <div className="flex items-start gap-2.5">
                                <AlertTriangle
                                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                                  aria-hidden="true"
                                />
                                <div className="space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold text-[var(--tr-fg)]">
                                      {t("dataHealth.table.marketGapsGroupTitle", {
                                        count: groupedMarketIssues.length,
                                      })}
                                    </span>
                                    <Badge variant="warn">
                                      {t("dataHealth.severity.warning")}
                                    </Badge>
                                  </div>
                                  <p className="text-xs text-[var(--tr-fg-muted)]">
                                    {t("dataHealth.table.marketGapsGroupDesc")}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="whitespace-nowrap py-3 text-right">
                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  data-testid="data-health-market-gaps-toggle"
                                  aria-expanded={marketGapsExpanded}
                                  onClick={() =>
                                    setMarketGapsExpanded((prev) => !prev)
                                  }
                                >
                                  <span>
                                    {marketGapsExpanded
                                      ? t("dataHealth.table.collapseGroup")
                                      : t("dataHealth.table.expandGroup")}
                                  </span>
                                  <ChevronDown
                                    className={`h-3.5 w-3.5 transition-transform ${
                                      marketGapsExpanded ? "rotate-180" : ""
                                    }`}
                                    aria-hidden="true"
                                  />
                                </Button>
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  onClick={() =>
                                    onNavigate(
                                      groupedMarketIssues[0]?.fixPath ??
                                        "/valuations",
                                    )
                                  }
                                >
                                  <span>{t("dataHealth.table.fixValuations")}</span>
                                  <ArrowRight
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ) : null}
                        {marketGapsExpanded &&
                          groupedMarketIssues.map((issue, idx) => {
                            const SeverityIcon =
                              issue.severity === "error"
                                ? ShieldAlert
                                : issue.severity === "warning"
                                  ? AlertTriangle
                                  : Info;
                            return (
                              <tr
                                key={`grouped-${issue.code}-${issue.resourceId}-${issue.period.from}-${idx}`}
                                className="align-top"
                                data-testid={`data-health-issue-${issue.code}`}
                              >
                                <td className="py-2.5 pl-6 pr-4">
                                  <div className="flex items-start gap-2">
                                    <SeverityIcon
                                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-warn)]"
                                      aria-hidden="true"
                                    />
                                    <div className="space-y-0.5">
                                      <span className="text-xs font-semibold text-[var(--tr-fg)]">
                                        {t(`dataHealth.issues.${issue.code}.title`)}
                                      </span>
                                      <p className="text-xs text-[var(--tr-fg-muted)]">
                                        {renderIssueDetail(issue, t)}
                                      </p>
                                    </div>
                                  </div>
                                </td>
                                <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-xs text-[var(--tr-fg-muted)]">
                                  {issue.period.from} → {issue.period.to}
                                </td>
                                <td className="py-2.5 pr-4">
                                  <div className="flex flex-wrap gap-1">
                                    {issue.reports.map((rep) => (
                                      <Badge key={rep} variant="default">
                                        {t(`dataHealth.reports.${rep}`)}
                                      </Badge>
                                    ))}
                                  </div>
                                </td>
                                <td className="whitespace-nowrap py-2.5 text-right">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => onNavigate(issue.fixPath)}
                                  >
                                    <span>{t("dataHealth.table.fixAction")}</span>
                                    <ArrowRight
                                      className="h-3.5 w-3.5"
                                      aria-hidden="true"
                                    />
                                  </Button>
                                </td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("dataHealth.table.coverageTitle")}</CardTitle>
              <CardDescription>
                {t("dataHealth.table.coverageDescription")}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {data.accountCoverage.length === 0 ? (
                <p className="text-sm text-[var(--tr-fg-muted)]">
                  {t("dataHealth.table.noAccounts")}
                </p>
              ) : (
                <>
                  {/* Mobile cards (<640px) */}
                  <div className="space-y-2.5 sm:hidden" data-testid="data-health-coverage-mobile-cards">
                    {data.accountCoverage.map((cov) => {
                      const acc = accountMap.get(cov.accountId);
                      return (
                        <div
                          key={`mobile-cov-${cov.accountId}`}
                          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-[var(--tr-fg)]">
                              {acc
                                ? `${acc.name} (${acc.currency})`
                                : t("pickers.unknownAccount", {
                                    defaultValue: "Account",
                                  })}
                            </span>
                            <Badge variant={coverageBadgeVariant(cov.status)}>
                              {t(`dataHealth.coverageStatus.${cov.status}`)}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge
                              variant={cov.openingState === "known" ? "default" : "warn"}
                            >
                              {t(`dataHealth.openingState.${cov.openingState}`)}
                            </Badge>
                            {cov.completeSince ? (
                              <span className="tr-muted font-mono tr-tabular">
                                {t("dataHealth.table.completeSince")}: {cov.completeSince}
                              </span>
                            ) : null}
                          </div>
                          <p className="font-mono text-[11px] text-[var(--tr-fg-muted)] break-words">
                            {t("dataHealth.table.ranges")}:{" "}
                            {cov.coveredRanges.length === 0
                              ? t("dataHealth.table.noRanges")
                              : cov.coveredRanges.map((r) => `${r.from}..${r.to}`).join(", ")}
                          </p>
                          {cov.gaps.length > 0 ? (
                            <p className="font-mono text-[11px] text-[var(--tr-warn)] break-words">
                              {t("dataHealth.table.gaps")}:{" "}
                              {cov.gaps.map((g) => `${g.from}..${g.to}`).join(", ")}
                            </p>
                          ) : null}
                          <div className="flex flex-wrap gap-2 pt-1">
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() =>
                                onNavigate(`/import?accountId=${encodeURIComponent(cov.accountId)}`)
                              }
                            >
                              {t("dataHealth.table.importAction")}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                onNavigate(`/accounts?accountId=${encodeURIComponent(cov.accountId)}`)
                              }
                            >
                              {t("dataHealth.table.accountAction")}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop table (>=640px) */}
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-[var(--tr-border)] text-xs uppercase tracking-wider text-[var(--tr-fg-subtle)]">
                          <th scope="col" className="py-2 pr-4 font-semibold">
                            {t("dataHealth.table.account")}
                          </th>
                          <th scope="col" className="py-2 pr-4 font-semibold">
                            {t("dataHealth.table.status")}
                          </th>
                          <th scope="col" className="py-2 pr-4 font-semibold">
                            {t("dataHealth.table.opening")}
                          </th>
                          <th scope="col" className="py-2 pr-4 font-semibold">
                            {t("dataHealth.table.ranges")}
                          </th>
                          <th scope="col" className="py-2 pr-4 font-semibold">
                            {t("dataHealth.table.gaps")}
                          </th>
                          <th scope="col" className="py-2 pr-4 font-semibold">
                            {t("dataHealth.table.completeSince")}
                          </th>
                          <th scope="col" className="py-2 text-right font-semibold">
                            {t("dataHealth.table.actions")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {data.accountCoverage.map((cov) => {
                          const acc = accountMap.get(cov.accountId);
                          return (
                            <tr
                              key={cov.accountId}
                              data-testid={`data-health-account-${cov.accountId}`}
                            >
                              <td className="py-2.5 pr-4 font-medium text-[var(--tr-fg)]">
                                {acc
                                  ? `${acc.name} (${acc.currency})`
                                  : t("pickers.unknownAccount", {
                                      defaultValue: "Account",
                                    })}
                              </td>
                              <td className="py-2.5 pr-4">
                                <Badge variant={coverageBadgeVariant(cov.status)}>
                                  {t(`dataHealth.coverageStatus.${cov.status}`)}
                                </Badge>
                              </td>
                              <td className="py-2.5 pr-4">
                                <Badge
                                  variant={
                                    cov.openingState === "known"
                                      ? "default"
                                      : "warn"
                                  }
                                >
                                  {t(
                                    `dataHealth.openingState.${cov.openingState}`,
                                  )}
                                </Badge>
                              </td>
                              <td className="py-2.5 pr-4 font-mono text-xs text-[var(--tr-fg-muted)]">
                                {cov.coveredRanges.length === 0
                                  ? t("dataHealth.table.noRanges")
                                  : cov.coveredRanges
                                      .map((r) => `${r.from}..${r.to}`)
                                      .join(", ")}
                              </td>
                              <td className="py-2.5 pr-4 font-mono text-xs text-[var(--tr-warn)]">
                                {cov.gaps.length === 0
                                  ? t("dataHealth.table.noGaps")
                                  : cov.gaps
                                      .map((g) => `${g.from}..${g.to}`)
                                      .join(", ")}
                              </td>
                              <td className="py-2.5 pr-4 font-mono text-xs text-[var(--tr-fg-muted)]">
                                {cov.completeSince ?? "—"}
                              </td>
                              <td className="whitespace-nowrap py-2.5 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                      onNavigate(
                                        `/import?accountId=${encodeURIComponent(cov.accountId)}`,
                                      )
                                    }
                                  >
                                    {t("dataHealth.table.importAction")}
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                      onNavigate(
                                        `/accounts?accountId=${encodeURIComponent(cov.accountId)}`,
                                      )
                                    }
                                  >
                                    {t("dataHealth.table.accountAction")}
                                  </Button>
                                </div>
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
        </>
      )}
    </div>
  );
}

/**
 * Compact contextual strip embedded into Dashboard, Accounts, Import, NetWorth,
 * and TaxReport ONLY when the `data_health` module is enabled.
 */
interface DataHealthSummaryDto {
  readonly view: View;
  readonly totalIssues: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
  readonly topIssueCodes: readonly DataHealthIssueCode[];
  readonly coverageStatus: StatementCoverageStatus;
}

export function DataHealthInlineCard({
  view,
  report,
  accountId,
  refreshNonce = 0,
  onOpenDataHealth,
  onNavigate,
}: DataHealthInlineCardProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const useLightweightSummary = !report;

  const { data: fullPayload } = useQuery<DataHealthPayloadDto | null>({
    queryKey: [
      "financial",
      "data-health-inline-full",
      view,
      report ?? null,
      accountId ?? null,
      refreshNonce,
    ],
    enabled: !useLightweightSummary,
    queryFn: async ({ signal }) => {
      const qs = new URLSearchParams({ view });
      if (report) qs.set("report", report);
      if (accountId) qs.set("accountId", accountId);
      const res = await fetch(`/api/v1/data-health?${qs.toString()}`, {
        credentials: "include",
        signal,
      });
      return res.ok ? ((await res.json()) as DataHealthPayloadDto) : null;
    },
  });

  const { data: summaryPayload } = useQuery<DataHealthSummaryDto | null>({
    queryKey: [
      "financial",
      "data-health-inline-summary",
      view,
      accountId ?? null,
      refreshNonce,
    ],
    enabled: useLightweightSummary,
    queryFn: async ({ signal }) => {
      const qs = new URLSearchParams({ view });
      if (accountId) qs.set("accountId", accountId);
      const res = await fetch(`/api/v1/data-health/summary?${qs.toString()}`, {
        credentials: "include",
        signal,
      });
      return res.ok ? ((await res.json()) as DataHealthSummaryDto) : null;
    },
  });

  const payload = useLightweightSummary ? null : fullPayload ?? null;
  const summary = useLightweightSummary ? summaryPayload ?? null : null;

  if (!payload && !summary) {
    return null;
  }

  const issueCount = payload ? payload.value.length : (summary?.totalIssues ?? 0);
  const topIssue = payload ? (payload.value[0] ?? null) : null;
  const topCode = topIssue?.code ?? summary?.topIssueCodes[0] ?? null;
  const coverageStatus =
    payload?.coverageStatus ?? summary?.coverageStatus ?? "unknown";
  const targetPath = report
    ? `/data-health?report=${encodeURIComponent(report)}`
    : accountId
      ? `/data-health?accountId=${encodeURIComponent(accountId)}`
      : "/data-health";

  return (
    <Card
      className="border-[var(--tr-border)] bg-[var(--tr-surface)]"
      data-testid="data-health-inline-card"
    >
      <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3.5">
        <div className="flex items-start gap-2.5">
          {issueCount === 0 ? (
            <CheckCircle2
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-success)]"
              aria-hidden="true"
            />
          ) : (
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
              aria-hidden="true"
            />
          )}
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-[var(--tr-fg)]">
                {issueCount === 0
                  ? t("dataHealth.inline.cleanTitle")
                  : t("dataHealth.inline.issuesTitle", { count: issueCount })}
              </span>
              <Badge variant={coverageBadgeVariant(coverageStatus)}>
                {t(`dataHealth.coverageStatus.${coverageStatus}`)}
              </Badge>
            </div>
            <p className="text-xs text-[var(--tr-fg-muted)]">
              {topIssue
                ? `${t(`dataHealth.issues.${topIssue.code}.title`)} — ${renderIssueDetail(topIssue, t)}`
                : topCode
                  ? t(`dataHealth.issues.${topCode}.title`)
                  : payload?.completeSince
                    ? t("dataHealth.inline.cleanContinuity", {
                        day: payload.completeSince,
                      })
                    : t("dataHealth.inline.unknownCoverage")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {topIssue && onNavigate ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => onNavigate(topIssue.fixPath)}
              data-testid="data-health-inline-fix-btn"
            >
              <span>{t("dataHealth.inline.firstAction")}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenDataHealth(targetPath)}
            data-testid="data-health-inline-open-btn"
          >
            <span>{t("dataHealth.openFullView")}</span>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
