import {
  CONTRIBUTION_PARTIES,
  type ContributionParty,
  EMPLOYMENT_PROFILES,
  type EmploymentProfile,
  minor,
  RETIREMENT_WRAPPER_KINDS,
  type RetirementWrapperKind,
  type View,
  VISIBILITIES,
  type Visibility,
} from "@tresorium/core";
import {
  AnimatedMoney,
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
  NavActivePill,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  TechNote,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  HelpCircle,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  getMemberDisplayName,
  useHouseholdMembers,
} from "../components/EntityPickers.js";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { presentIssue } from "../lib/presentIssue.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import {
  useOpenTresoGuide,
  useTresoContextState,
} from "../treso/context/TresoContext.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";

export interface RetirementProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly workspaceCountry?: string;
  readonly investmentsModuleEnabled: boolean;
  readonly hiddenWrappers?: readonly string[];
  readonly onHiddenWrappersChange?: (nextHidden: readonly string[]) => void;
  readonly onOpenTreso?: (topic?: string) => void;
  readonly onNavigate?: (path: string) => void;
  readonly onOpenSetup: () => void;
}

interface MoneyDto {
  readonly minor: string;
  readonly currency: string;
}

interface LimitSourceDto {
  readonly citation: string;
  readonly url: string;
  readonly effectiveFrom: string;
  readonly version: string;
  readonly ruleKind: "fixed_amount" | "payroll_percent";
  readonly basis: "projected_avg_wage" | "gross_payroll";
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile | "all";
}

interface WrapperLimitSummaryDto {
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile;
  readonly status: "ok" | "missing_payroll" | "missing_limit";
  readonly code: "MISSING_PAYROLL" | "MISSING_LIMIT" | null;
  readonly currency: string;
  readonly allowedMinor: string | null;
  readonly paidMinor: string;
  readonly remainingMinor: string | null;
  readonly excessMinor: string | null;
  readonly employeeAllowedMinor: string | null;
  readonly employerAllowedMinor: string | null;
  readonly employeePaidMinor: string;
  readonly employerPaidMinor: string;
  readonly employeeRemainingMinor: string | null;
  readonly employerRemainingMinor: string | null;
  readonly employeeExcessMinor: string | null;
  readonly employerExcessMinor: string | null;
  readonly periodLimitsSumMinor: string | null;
  readonly missingPayrollPeriods: readonly string[];
  readonly incompleteCoverage: boolean;
  readonly source: LimitSourceDto | null;
}

interface PersonSummaryDto {
  readonly personId: string;
  readonly isSelf: boolean;
  readonly employmentProfile: EmploymentProfile;
  readonly wrappers: readonly WrapperLimitSummaryDto[];
  readonly incompleteCoverage: boolean;
  readonly incompleteCoverageReasons: readonly string[];
}

interface ContributionDto {
  readonly id: string;
  readonly visibility: Visibility;
  readonly portfolioId: string | null;
  readonly portfolioName: string | null;
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employmentProfile: string;
  readonly party: ContributionParty;
  readonly paid: MoneyDto;
  readonly payroll: MoneyDto | null;
  readonly occurredOn: string;
  readonly notes: string | null;
}

interface PortfolioOptionDto {
  readonly id: string;
  readonly name: string;
  readonly taxWrapper: string;
  readonly currency: string;
  readonly visibility: Visibility;
}

interface LimitsResponseDto {
  readonly country: string;
  readonly year: number;
  readonly availableYears: readonly number[];
  readonly view: View;
  readonly employmentProfile: EmploymentProfile;
  readonly canWrite: boolean;
  readonly incompleteCoverage: boolean;
  readonly incompleteCoverageReasons: readonly string[];
  readonly excludedTransfersCount: number;
  readonly excludedTransfersMinor: string;
  readonly persons: readonly PersonSummaryDto[];
  readonly contributions: readonly ContributionDto[];
  readonly portfolios: readonly PortfolioOptionDto[];
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const YEAR_CHOICES = [2024, 2025, 2026, 2027] as const;

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `ret-${crypto.randomUUID()}`;
  }
  return `ret-${Date.now().toString(36)}`;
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

function fmtMinor(minorStr: string, currency: string, fmtLocale: string): string {
  return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
}

function computeProgress(
  paidStr: string,
  allowedStr: string | null,
): { readonly value: number; readonly max: number; readonly pct: string; readonly over: boolean } {
  const paid = BigInt(paidStr);
  if (allowedStr === null) {
    return { value: 0, max: 10000, pct: "0.0", over: false };
  }
  const allowed = BigInt(allowedStr);
  if (allowed <= 0n) {
    return {
      value: paid > 0n ? 10000 : 0,
      max: 10000,
      pct: paid > 0n ? "100.0" : "0.0",
      over: paid > 0n,
    };
  }
  const bps = (paid * 10000n) / allowed;
  const clamped = bps > 10000n ? 10000 : Number(bps);
  return {
    value: clamped,
    max: 10000,
    pct: (Number(bps > 99900n ? 99900n : bps) / 100).toFixed(1),
    over: paid > allowed,
  };
}

function mapErrorKey(code: string | undefined, status: number): string {
  if (code === "MODULE_DISABLED") return "retirement.errors.moduleDisabled";
  if (code === "CARD_SECRET_FORBIDDEN") return "retirement.errors.cardSecretForbidden";
  if (code === "INTERNAL_TRANSFER_EXCLUDED") return "retirement.errors.transferExcluded";
  if (code === "SCOPE_MISMATCH") return "retirement.errors.scopeMismatch";
  if (code === "WRAPPER_KIND_MISMATCH" || code === "INVALID_PORTFOLIO_WRAPPER") {
    return "retirement.errors.portfolioMismatch";
  }
  if (status === 403 || code === "FORBIDDEN") return "retirement.errors.forbidden";
  if (status === 404 || code === "NOT_FOUND") return "retirement.errors.notFound";
  if (status === 422 || status === 400) return "retirement.errors.invalidInput";
  return "retirement.errors.generic";
}

function safeHref(url: string): string | null {
  return url.startsWith("https://") ? url : null;
}

export function Retirement({
  locale,
  baseCurrency,
  view,
  workspaceCountry,
  investmentsModuleEnabled,
  hiddenWrappers,
  onHiddenWrappersChange,
  onOpenTreso,
  onNavigate,
  onOpenSetup,
}: RetirementProps): React.ReactElement {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const openTresoGuide = useOpenTresoGuide();
  const tresoCtx = useTresoContextState();
  const effectiveCountry = (
    workspaceCountry ||
    tresoCtx.country ||
    ""
  )
    .trim()
    .toUpperCase();
  const isKnownNonPlCountry =
    effectiveCountry.length > 0 && effectiveCountry !== "PL";
  const fmtLocale = getFormattingLocale(locale);
  const { memberMap } = useHouseholdMembers(
    investmentsModuleEnabled && !isKnownNonPlCountry,
  );
  const currentYear = new Date().getUTCFullYear();
  const initialYear = YEAR_CHOICES.includes(currentYear as (typeof YEAR_CHOICES)[number])
    ? currentYear
    : 2026;

  const [year, setYear] = React.useState<number>(initialYear);
  const [employment, setEmployment] = React.useState<EmploymentProfile>("employee");
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">("loading");
  const [moduleDisabled, setModuleDisabled] = React.useState(false);
  const [errorKey, setErrorKey] = React.useState<string | null>(null);
  const [data, setData] = React.useState<LimitsResponseDto | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [actionErrorKey, setActionErrorKey] = React.useState<string | null>(null);

  const [localHidden, setLocalHidden] = React.useState<readonly string[]>(
    hiddenWrappers ?? [],
  );
  const [showOtherWrappers, setShowOtherWrappers] = React.useState(false);

  React.useEffect(() => {
    if (hiddenWrappers) {
      setLocalHidden(hiddenWrappers);
    }
  }, [hiddenWrappers]);

  const effectiveHiddenSet = React.useMemo(
    () => new Set<string>(hiddenWrappers ?? localHidden),
    [hiddenWrappers, localHidden],
  );

  const toggleWrapperVisibility = React.useCallback(
    (kind: RetirementWrapperKind) => {
      const next = new Set(effectiveHiddenSet);
      if (next.has(kind)) {
        next.delete(kind);
      } else {
        next.add(kind);
      }
      const ordered = RETIREMENT_WRAPPER_KINDS.filter((k) => next.has(k));
      setLocalHidden(ordered);
      onHiddenWrappersChange?.(ordered);
    },
    [effectiveHiddenSet, onHiddenWrappersChange],
  );

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [formKind, setFormKind] = React.useState<RetirementWrapperKind>("ike");
  const [formParty, setFormParty] = React.useState<ContributionParty>("self");
  const [formPaid, setFormPaid] = React.useState("");
  const [formPayroll, setFormPayroll] = React.useState("");
  const [formDate, setFormDate] = React.useState(`${initialYear}-01-15`);
  const [formPortfolioId, setFormPortfolioId] = React.useState("__none__");
  const [formVisibility, setFormVisibility] = React.useState<Visibility>(
    view === "ours" ? "shared" : "private",
  );
  const [formNotes, setFormNotes] = React.useState("");
  const [formErrorKey, setFormErrorKey] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const loadLimits = React.useCallback(
    async (signal?: AbortSignal) => {
      if (!investmentsModuleEnabled) {
        setModuleDisabled(true);
        setStatus("ready");
        return;
      }
      if (isKnownNonPlCountry) {
        setModuleDisabled(false);
        setData(null);
        setStatus("ready");
        return;
      }
      setModuleDisabled(false);
      try {
        const qs = new URLSearchParams({
          year: String(year),
          view,
          employmentProfile: employment,
        });
        const res = await fetch(`/api/v1/retirement/limits?${qs.toString()}`, {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return;
        if (!res.ok) {
          const errBody = await res.json().catch(() => null);
          const code = extractApiErrorCode(errBody);
          if (code === "MODULE_DISABLED") {
            setModuleDisabled(true);
            setStatus("ready");
            return;
          }
          setErrorKey(mapErrorKey(code, res.status));
          setStatus("error");
          return;
        }
        const json = (await res.json()) as LimitsResponseDto;
        if (signal?.aborted) return;
        setData(json);
        setStatus("ready");
      } catch {
        if (signal?.aborted) return;
        setErrorKey("retirement.errors.generic");
        setStatus("error");
      }
    },
    [investmentsModuleEnabled, isKnownNonPlCountry, year, view, employment],
  );

  const [, setOkiNsReady] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    void ensureNamespacesLoaded(["oki"])
      .then(() => {
        if (!cancelled) {
          setOkiNsReady(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    setStatus("loading");
    setErrorKey(null);
    void loadLimits(controller.signal);
    return () => controller.abort();
  }, [loadLimits]);

  const openAddDialog = (presetKind: RetirementWrapperKind = "ike") => {
    setFormKind(presetKind);
    setFormParty(presetKind === "ppk" ? "employee" : "self");
    setFormPaid("");
    setFormPayroll("");
    setFormDate(`${year}-01-15`);
    setFormPortfolioId("__none__");
    setFormVisibility(view === "ours" ? "shared" : "private");
    setFormNotes("");
    setFormErrorKey(null);
    setDialogOpen(true);
  };

  const handleSaveContribution = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormErrorKey(null);
    let paidMinorStr: string;
    let payrollMinorStr: string | null = null;
    try {
      const paidVal = minor(formPaid.trim().replace(",", "."), "PLN");
      if (paidVal <= 0n) throw new Error("INVALID");
      paidMinorStr = paidVal.toString(10);
      if (formPayroll.trim().length > 0) {
        const payVal = minor(formPayroll.trim().replace(",", "."), "PLN");
        if (payVal < 0n) throw new Error("INVALID");
        payrollMinorStr = payVal.toString(10);
      }
    } catch {
      setFormErrorKey("retirement.errors.invalidInput");
      return;
    }

    setSaving(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/retirement/contributions", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(),
        },
        body: JSON.stringify({
          kind: formKind,
          year,
          employmentProfile: employment,
          party: formParty,
          paidMinor: paidMinorStr,
          payrollMinor: payrollMinorStr,
          currency: "PLN",
          occurredOn: formDate,
          portfolioId: formPortfolioId === "__none__" ? null : formPortfolioId,
          visibility: formVisibility,
          notes: formNotes.trim() || null,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        setFormErrorKey(mapErrorKey(extractApiErrorCode(errBody), res.status));
        return;
      }
      setDialogOpen(false);
      await loadLimits();
    } catch {
      setFormErrorKey("retirement.errors.generic");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteContribution = async (id: string) => {
    setActionErrorKey(null);
    setBusyId(id);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/retirement/contributions/${id}`, {
        method: "DELETE",
        credentials: "include",
        cache: "no-store",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(),
        },
      });
      if (!res.ok && res.status !== 204) {
        const errBody = await res.json().catch(() => null);
        setActionErrorKey(mapErrorKey(extractApiErrorCode(errBody), res.status));
        return;
      }
      await loadLimits();
    } catch {
      setActionErrorKey("retirement.errors.generic");
    } finally {
      setBusyId(null);
    }
  };

  const [pendingDeleteContribution, setPendingDeleteContribution] =
    React.useState<ContributionDto | null>(null);

  const resolvedCountry = (
    effectiveCountry ||
    data?.country ||
    ""
  )
    .trim()
    .toUpperCase();
  const isNonPlCountry = resolvedCountry.length > 0 && resolvedCountry !== "PL";

  const retirementSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (
      isNonPlCountry ||
      moduleDisabled ||
      !investmentsModuleEnabled ||
      status !== "ready" ||
      !data
    ) {
      return [];
    }
    const selfPerson =
      data.persons.find((p) => p.isSelf) ?? data.persons[0] ?? null;
    if (!selfPerson) return [];
    const sigs: TresoSignalId[] = [];
    const ppkWrapper = selfPerson.wrappers.find((w) => w.kind === "ppk");
    if (!effectiveHiddenSet.has("ppk") && ppkWrapper?.code === "MISSING_PAYROLL") {
      sigs.push("missing_payroll");
    }
    const hasExcess = selfPerson.wrappers.some(
      (w) =>
        !effectiveHiddenSet.has(w.kind) &&
        w.excessMinor !== null &&
        BigInt(w.excessMinor) > 0n,
    );
    if (hasExcess) {
      sigs.push("retirement_excess_warning");
    }
    return sigs;
  }, [
    isNonPlCountry,
    moduleDisabled,
    investmentsModuleEnabled,
    status,
    data,
    effectiveHiddenSet,
  ]);

  useTresoScreen({
    screenId: "retirement",
    subTab: isNonPlCountry ? "overview" : dialogOpen ? formKind : "overview",
    realSignals: retirementSignals,
    entityHint: isNonPlCountry ? null : dialogOpen ? formKind : null,
    dataState:
      moduleDisabled || !investmentsModuleEnabled
        ? "disabled"
        : isNonPlCountry
          ? "ready"
          : status === "error"
            ? "error"
            : status === "loading"
              ? "loading"
              : "ready",
  });

  if (moduleDisabled || !investmentsModuleEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="retirement-module-disabled"
        title={t("retirement.disabledTitle")}
        description={t("retirement.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("retirement.openSetup")}
          </Button>
        }
      />
    );
  }

  if (isNonPlCountry) {
    return (
      <section
        className="space-y-6"
        data-testid="retirement-non-pl-view"
        data-country={resolvedCountry}
      >
        <header className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-2xl font-bold">
              {t("retirement.nonPl.title")}
            </h1>
            <Badge variant="outline">{resolvedCountry}</Badge>
          </div>
          <p className="tr-muted max-w-2xl text-sm">
            {t("retirement.nonPl.subtitle")}
          </p>
        </header>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {t("retirement.nonPl.cardTitle", { country: resolvedCountry })}
            </CardTitle>
            <CardDescription>
              {t("retirement.nonPl.cardDescription", {
                country: resolvedCountry,
              })}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="tr-muted text-sm leading-relaxed">
              {t("retirement.nonPl.generalPlanningHint")}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {onNavigate ? (
                <>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid="retirement-non-pl-investments-cta"
                    onClick={() => onNavigate("/investments")}
                  >
                    {t("retirement.nonPl.openInvestmentsCta")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="retirement-non-pl-fire-cta"
                    onClick={() => onNavigate("/net-worth")}
                  >
                    {t("retirement.nonPl.openFireCta")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="retirement-non-pl-goals-cta"
                    onClick={() => onNavigate("/goals")}
                  >
                    {t("retirement.nonPl.openGoalsCta")}
                  </Button>
                </>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="retirement-non-pl-setup-cta"
                onClick={onOpenSetup}
              >
                {t("retirement.openSetup")}
              </Button>
            </div>
          </CardContent>
        </Card>
      </section>
    );
  }

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="retirement-loading"
        title={t("retirement.loadingTitle")}
        description={t("retirement.loadingDescription")}
      />
    );
  }

  if (status === "error" || !data) {
    return (
      <StatePanel
        state="error"
        testId="retirement-error"
        title={t("retirement.errorTitle")}
        description={t(errorKey ?? "retirement.errors.generic")}
        action={
          <Button variant="primary" size="sm" onClick={() => void loadLimits()}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const eligiblePortfolios = data.portfolios.filter(
    (p) =>
      p.taxWrapper !== "oki" &&
      p.visibility === formVisibility &&
      (p.taxWrapper === formKind || p.taxWrapper === "other"),
  );

  // Aggregate remaining allowance & paid across active (non-hidden) fixed-limit wrappers for self
  const primaryPerson = data.persons.find((p) => p.isSelf) ?? data.persons[0] ?? null;
  let totalRemainingMinor = 0n;
  let totalPaidMinor = 0n;
  let hasActiveLimit = false;
  if (primaryPerson) {
    for (const w of primaryPerson.wrappers) {
      if (effectiveHiddenSet.has(w.kind)) continue;
      totalPaidMinor += BigInt(w.paidMinor);
      if (w.remainingMinor !== null) {
        totalRemainingMinor += BigInt(w.remainingMinor);
        hasActiveLimit = true;
      }
    }
  }

  // Filter out pure missing_payroll_periods noise when PPK is hidden
  const visibleIncompleteReasons = data.incompleteCoverageReasons.filter(
    (reason) =>
      !(reason === "missing_payroll_periods" && effectiveHiddenSet.has("ppk")),
  );

  const renderWrapperCard = (w: WrapperLimitSummaryDto, isHidden: boolean) => {
    const targetAllowed = w.kind === "ppk" ? w.periodLimitsSumMinor : w.allowedMinor;
    const prog = computeProgress(w.paidMinor, targetAllowed);
    const isPpkMissingPayroll = w.kind === "ppk" && w.code === "MISSING_PAYROLL";
    const progressClass =
      prog.over || w.code === "MISSING_LIMIT"
        ? "tr-progress tr-progress-danger"
        : "tr-progress";
    const sourceHref = w.source ? safeHref(w.source.url) : null;

    return (
      <Card key={w.kind} data-testid={`wrapper-card-${w.kind}`}>
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-base">
              {t(`retirement.wrappers.${w.kind}.title`)}
            </CardTitle>
            <div className="flex items-center gap-1.5">
              {isPpkMissingPayroll ? (
                <Badge variant="outline">
                  {t("retirement.ppkOptionalBadge")}
                </Badge>
              ) : (
                <Badge
                  variant={
                    w.code === "MISSING_LIMIT" || prog.over
                      ? "danger"
                      : "accent"
                  }
                >
                  {w.code === "MISSING_LIMIT"
                    ? presentIssue(w.code, t).title
                    : prog.over
                      ? t("retirement.exceeded")
                      : t("retirement.ok")}
                </Badge>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-[11px]"
                onClick={() => toggleWrapperVisibility(w.kind)}
                data-testid={`wrapper-toggle-visibility-${w.kind}`}
              >
                {isHidden ? (
                  <>
                    <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("retirement.showWrapper")}</span>
                  </>
                ) : (
                  <>
                    <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("retirement.hideWrapper")}</span>
                  </>
                )}
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {t(`retirement.wrappers.${w.kind}.desc`)}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-3">
          {w.code === "MISSING_LIMIT" ? (
            <div className="tr-surface-subtle rounded-lg p-3 text-xs text-[var(--tr-danger)]">
              {t("retirement.missingLimitNotice", { year })}
            </div>
          ) : isPpkMissingPayroll ? (
            <div className="tr-surface-subtle space-y-2.5 rounded-lg p-3 text-xs">
              <p className="tr-muted leading-relaxed">
                {t("retirement.ppkCalmPrompt")}
              </p>
              <div className="flex flex-wrap gap-2">
                {data.canWrite ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => openAddDialog("ppk")}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("retirement.addContribution")}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (onOpenTreso) {
                      onOpenTreso("retirement-ppk");
                    } else {
                      openTresoGuide({
                        tipId: "ret-ppk-calm",
                        screenId: "retirement",
                        subTab: "ppk",
                      });
                    }
                  }}
                  data-testid="retirement-ppk-explain-treso"
                >
                  <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("retirement.explainWithTreso")}</span>
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="tr-muted">
                    {w.kind === "ppk"
                      ? t("retirement.ppkSumLabel")
                      : t("retirement.paidLabel")}
                  </span>
                  <span className="tr-tabular font-semibold">
                    <MoneyAmount>{fmtMinor(w.paidMinor, w.currency, fmtLocale)}</MoneyAmount> /{" "}
                    {targetAllowed !== null ? (
                      <MoneyAmount>{fmtMinor(targetAllowed, w.currency, fmtLocale)}</MoneyAmount>
                    ) : (
                      "—"
                    )}
                  </span>
                </div>
                <progress
                  className={progressClass}
                  value={prog.value}
                  max={prog.max}
                  aria-label={t(`retirement.wrappers.${w.kind}.title`)}
                />
                <div className="flex items-center justify-between text-[11px]">
                  <span className="tr-muted tr-tabular">{prog.pct}%</span>
                  <span className="tr-tabular">
                    {w.excessMinor !== null && BigInt(w.excessMinor) > 0n ? (
                      <>
                        {t("retirement.excessLabel")}:{" "}
                        <MoneyAmount>{fmtMinor(w.excessMinor, w.currency, fmtLocale)}</MoneyAmount>
                      </>
                    ) : w.remainingMinor !== null ? (
                      <>
                        {t("retirement.remainingLabel")}:{" "}
                        <MoneyAmount>{fmtMinor(w.remainingMinor, w.currency, fmtLocale)}</MoneyAmount>
                      </>
                    ) : (
                      "—"
                    )}
                  </span>
                </div>
              </div>

              {w.kind === "ppk" ? (
                <div className="tr-surface-subtle space-y-2 rounded-lg p-2.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="tr-muted">{t("retirement.ppkEmployee")}</span>
                    <span className="tr-tabular font-medium">
                      <MoneyAmount>{fmtMinor(w.employeePaidMinor, w.currency, fmtLocale)}</MoneyAmount> /{" "}
                      {w.employeeAllowedMinor !== null ? (
                        <MoneyAmount>{fmtMinor(w.employeeAllowedMinor, w.currency, fmtLocale)}</MoneyAmount>
                      ) : (
                        "—"
                      )}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="tr-muted">{t("retirement.ppkEmployer")}</span>
                    <span className="tr-tabular font-medium">
                      <MoneyAmount>{fmtMinor(w.employerPaidMinor, w.currency, fmtLocale)}</MoneyAmount> /{" "}
                      {w.employerAllowedMinor !== null ? (
                        <MoneyAmount>{fmtMinor(w.employerAllowedMinor, w.currency, fmtLocale)}</MoneyAmount>
                      ) : (
                        "—"
                      )}
                    </span>
                  </div>
                </div>
              ) : null}

              {w.kind === "ppe" && BigInt(w.employerPaidMinor) > 0n ? (
                <div className="tr-surface-subtle flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs">
                  <span className="tr-muted">{t("retirement.ppeEmployerBasic")}</span>
                  <MoneyAmount className="tr-tabular font-medium">
                    {fmtMinor(w.employerPaidMinor, w.currency, fmtLocale)}
                  </MoneyAmount>
                </div>
              ) : null}
            </>
          )}

          {w.source ? (
            <div className="border-t border-[var(--tr-border)] pt-2">
              <TechNote summary={t("techNote.legalSource")}>
                <div className="flex items-center justify-between gap-2">
                  <span title={w.source.citation}>
                    {w.source.citation} · {w.source.effectiveFrom} (v{w.source.version})
                  </span>
                  {sourceHref ? (
                    <a
                      href={sourceHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 text-[var(--tr-accent)] hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  ) : null}
                </div>
              </TechNote>
            </div>
          ) : null}
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6" data-testid="retirement-view">
      {/* Header + Segmented Year Selector & Employment Profile */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
            <h1 className="tr-heading text-2xl font-semibold">
              {t("retirement.title")}
            </h1>
          </div>
          <p className="tr-muted text-sm">{t("retirement.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("retirement.yearLabel")}
            data-testid="retirement-year-select"
            className="inline-flex items-center rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] p-1"
          >
            {YEAR_CHOICES.map((y) => {
              const active = year === y;
              return (
                <button
                  key={y}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setYear(y)}
                  className={`relative rounded-full px-3 py-1 text-xs font-semibold tr-tabular transition ${
                    active
                      ? "text-[var(--tr-accent-soft-fg)]"
                      : "tr-muted hover:text-[var(--tr-fg)]"
                  }`}
                >
                  {active ? (
                    <NavActivePill layoutId="retirement-year-pill" />
                  ) : null}
                  <span className="relative z-10">{y}</span>
                </button>
              );
            })}
          </div>

          <Select
            value={employment}
            onValueChange={(v) => setEmployment(v as EmploymentProfile)}
          >
            <SelectTrigger
              className="w-40"
              data-testid="retirement-employment-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {EMPLOYMENT_PROFILES.map((prof) => (
                  <SelectItem key={prof} value={prof}>
                    {t(`retirement.profiles.${prof}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          {data.canWrite ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => openAddDialog("ike")}
              data-testid="retirement-add-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t("retirement.addContribution")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Single Luminous Retirement Hero */}
      <section data-testid="retirement-hero" className="tr-hero space-y-2">
        <span className="tr-hero-muted text-xs font-semibold uppercase tracking-wider">
          {t("retirement.heroLabel", { year })}
        </span>
        {hasActiveLimit ? (
          <>
            <p className="tr-balance-hero tr-amount tr-tabular">
              <AnimatedMoney
                minor={totalRemainingMinor}
                currency="PLN"
                locale={fmtLocale}
              />
            </p>
            <p className="tr-hero-muted text-xs">
              {t("retirement.heroDeadline", {
                year,
                paid: privacyMasked
                  ? PRIVACY_MASK_TEXT
                  : fmtMinor(totalPaidMinor.toString(10), "PLN", fmtLocale),
              })}
            </p>
          </>
        ) : (
          <p className="text-sm font-medium">{t("retirement.heroEmpty")}</p>
        )}
      </section>

      {/* First-visit / Persistent "Z czego korzystasz?" Wrapper Selector */}
      <Card data-testid="retirement-wrapper-picker">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="space-y-0.5">
            <p className="text-sm font-bold">{t("retirement.pickerTitle")}</p>
            <p className="tr-muted text-xs">{t("retirement.pickerHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {RETIREMENT_WRAPPER_KINDS.map((kind) => {
              const active = !effectiveHiddenSet.has(kind);
              return (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={active}
                  data-testid={`retirement-chip-${kind}`}
                  onClick={() => toggleWrapperVisibility(kind)}
                  className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                    active
                      ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                      : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                  }`}
                >
                  {t(`retirement.wrappers.${kind}.title`)}
                </button>
              );
            })}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                if (onOpenTreso) {
                  onOpenTreso("retirement-wrappers");
                } else {
                  openTresoGuide({
                    tipId: "ret-wrappers-guide",
                    screenId: "retirement",
                  });
                }
              }}
              data-testid="retirement-explain-wrappers"
            >
              <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("retirement.pickerExplain")}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {visibleIncompleteReasons.length > 0 || data.excludedTransfersCount > 0 ? (
        <Card
          className="border-[var(--tr-warn)]"
          data-testid="retirement-coverage-banner"
        >
          <CardContent className="flex flex-wrap items-start justify-between gap-3 py-4">
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                aria-hidden="true"
              />
              <div className="space-y-1">
                {visibleIncompleteReasons.length > 0 ? (
                  <>
                    <p className="text-sm font-semibold">
                      {t("retirement.incompleteCoverageTitle")}
                    </p>
                    <p className="tr-muted text-xs">
                      {visibleIncompleteReasons
                        .map((reason) =>
                          t(`retirement.reasons.${reason}`, {
                            defaultValue: presentIssue(reason, t).title,
                          }),
                        )
                        .join(" · ")}
                    </p>
                  </>
                ) : null}
              </div>
            </div>
            {data.excludedTransfersCount > 0 ? (
              <Badge variant="outline" className="tr-tabular text-xs">
                {t("retirement.excludedTransfersBadge", {
                  count: data.excludedTransfersCount,
                  amount: privacyMasked
                    ? PRIVACY_MASK_TEXT
                    : fmtMinor(
                        data.excludedTransfersMinor,
                        baseCurrency || "PLN",
                        fmtLocale,
                      ),
                })}
              </Badge>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {data.country === "PL" ? (
        <p
          className="tr-muted rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-xs"
          data-testid="retirement-oki-separation-note"
        >
          {t("oki.retirementSeparateNote")}
        </p>
      ) : null}

      {actionErrorKey ? (
        <Card className="border-[var(--tr-danger)]">
          <CardContent className="py-3 text-sm text-[var(--tr-danger)]">
            {t(actionErrorKey)}
          </CardContent>
        </Card>
      ) : null}

      {data.persons.map((person) => {
        const activeWrappers = person.wrappers.filter(
          (w) => !effectiveHiddenSet.has(w.kind),
        );
        const hiddenPersonWrappers = person.wrappers.filter((w) =>
          effectiveHiddenSet.has(w.kind),
        );

        return (
          <section
            key={person.personId}
            className="space-y-4"
            data-testid={`retirement-person-${person.personId}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="tr-heading text-base font-semibold">
                  {person.isSelf
                    ? t("retirement.selfLabel")
                    : t("retirement.memberLabel", {
                        id: getMemberDisplayName(
                          memberMap.get(person.personId),
                          t("pickers.householdMember"),
                        ),
                      })}
                </h2>
                <Badge variant="outline">
                  {t(`retirement.profiles.${person.employmentProfile}`)}
                </Badge>
              </div>
            </div>

            {activeWrappers.length > 0 ? (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                {activeWrappers.map((w) => renderWrapperCard(w, false))}
              </div>
            ) : null}

            {/* Collapsible "Inne (N)" Section for hidden wrappers */}
            {hiddenPersonWrappers.length > 0 ? (
              <div
                data-testid="retirement-other-wrappers"
                className="space-y-3 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4"
              >
                <button
                  type="button"
                  aria-expanded={showOtherWrappers}
                  onClick={() => setShowOtherWrappers((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <div>
                    <p className="text-sm font-semibold">
                      {t("retirement.otherWrappersToggle", {
                        count: hiddenPersonWrappers.length,
                      })}
                    </p>
                    <p className="tr-muted text-xs">
                      {t("retirement.otherWrappersHint")}
                    </p>
                  </div>
                  {showOtherWrappers ? (
                    <ChevronUp className="h-4 w-4 tr-muted" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-4 w-4 tr-muted" aria-hidden="true" />
                  )}
                </button>
                {showOtherWrappers ? (
                  <div className="grid grid-cols-1 gap-4 pt-2 md:grid-cols-2 lg:grid-cols-3">
                    {hiddenPersonWrappers.map((w) => renderWrapperCard(w, true))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("retirement.historyTitle")}</CardTitle>
          <CardDescription>
            {t("retirement.historySubtitle", { year })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.contributions.length === 0 ? (
            <p className="tr-muted text-sm">{t("retirement.emptyContributions")}</p>
          ) : (
            <div className="space-y-2">
              {data.contributions.map((c) => (
                <div
                  key={c.id}
                  className="tr-surface-subtle flex flex-wrap items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-sm"
                >
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="default">
                        {t(`retirement.wrappers.${c.kind}.title`)}
                      </Badge>
                      <Badge variant="outline">
                        {t(`retirement.parties.${c.party}`)}
                      </Badge>
                      <span className="tr-tabular text-xs">{c.occurredOn}</span>
                      {c.portfolioName ? (
                        <span className="tr-muted text-xs">· {c.portfolioName}</span>
                      ) : null}
                    </div>
                    {c.notes ? <p className="tr-muted text-xs">{c.notes}</p> : null}
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="text-right">
                      <MoneyAmount as="p" className="tr-tabular font-semibold">
                        {fmtMinor(c.paid.minor, c.paid.currency, fmtLocale)}
                      </MoneyAmount>
                      {c.payroll ? (
                        <p className="tr-muted tr-tabular text-[11px]">
                          {t("retirement.payrollShort")}:{" "}
                          <MoneyAmount>{fmtMinor(c.payroll.minor, c.payroll.currency, fmtLocale)}</MoneyAmount>
                        </p>
                      ) : null}
                    </div>
                    {data.canWrite ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busyId === c.id}
                        aria-label={t("confirm.retirementDeleteAria", {
                          day: c.occurredOn,
                        })}
                        onClick={() => setPendingDeleteContribution(c)}
                        data-testid={`delete-contribution-${c.id}`}
                      >
                        <Trash2
                          className="h-4 w-4 text-[var(--tr-danger)]"
                          aria-hidden="true"
                        />
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="retirement-add-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("retirement.dialog.title")}</DialogTitle>
            <DialogDescription>
              {t("retirement.dialog.description")}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => void handleSaveContribution(e)}
            className="space-y-3"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="ret-kind" className="block text-xs font-semibold">
                  {t("retirement.dialog.kind")}
                </label>
                <Select
                  value={formKind}
                  onValueChange={(v) => {
                    const next = v as RetirementWrapperKind;
                    setFormKind(next);
                    setFormPortfolioId("__none__");
                    if (next === "ppk" && formParty === "self") {
                      setFormParty("employee");
                    }
                  }}
                >
                  <SelectTrigger id="ret-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {RETIREMENT_WRAPPER_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {t(`retirement.wrappers.${k}.title`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <label htmlFor="ret-party" className="block text-xs font-semibold">
                  {t("retirement.dialog.party")}
                </label>
                <Select
                  value={formParty}
                  onValueChange={(v) => setFormParty(v as ContributionParty)}
                >
                  <SelectTrigger id="ret-party">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CONTRIBUTION_PARTIES.map((p) => (
                        <SelectItem key={p} value={p}>
                          {t(`retirement.parties.${p}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="ret-paid" className="block text-xs font-semibold">
                  {t("retirement.dialog.paid")}
                </label>
                <input
                  id="ret-paid"
                  type="text"
                  inputMode="decimal"
                  required
                  value={formPaid}
                  onChange={(e) => setFormPaid(e.target.value)}
                  placeholder="1000.00"
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="ret-payroll" className="block text-xs font-semibold">
                  {t("retirement.dialog.payroll")}
                </label>
                <input
                  id="ret-payroll"
                  type="text"
                  inputMode="decimal"
                  value={formPayroll}
                  onChange={(e) => setFormPayroll(e.target.value)}
                  placeholder={formKind === "ppk" ? "10000.00" : "—"}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="ret-date" className="block text-xs font-semibold">
                  {t("retirement.dialog.date")}
                </label>
                <input
                  id="ret-date"
                  type="date"
                  required
                  value={formDate}
                  onChange={(e) => setFormDate(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="ret-vis" className="block text-xs font-semibold">
                  {t("retirement.dialog.visibility")}
                </label>
                <Select
                  value={formVisibility}
                  onValueChange={(v) => setFormVisibility(v as Visibility)}
                >
                  <SelectTrigger id="ret-vis">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {VISIBILITIES.map((v) => (
                        <SelectItem key={v} value={v}>
                          {t(`accounts.scopes.${v}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {eligiblePortfolios.length > 0 ? (
              <div className="space-y-1">
                <label htmlFor="ret-pf" className="block text-xs font-semibold">
                  {t("retirement.dialog.portfolio")}
                </label>
                <Select value={formPortfolioId} onValueChange={setFormPortfolioId}>
                  <SelectTrigger id="ret-pf">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="__none__">
                        {t("retirement.dialog.noPortfolio")}
                      </SelectItem>
                      {eligiblePortfolios.map((pf) => (
                        <SelectItem key={pf.id} value={pf.id}>
                          {pf.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="space-y-1">
              <label htmlFor="ret-notes" className="block text-xs font-semibold">
                {t("retirement.dialog.notes")}
              </label>
              <input
                id="ret-notes"
                type="text"
                maxLength={500}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {formErrorKey ? (
              <p className="text-xs text-[var(--tr-danger)]">{t(formErrorKey)}</p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button type="submit" variant="primary" size="sm" disabled={saving}>
                {saving
                  ? t("retirement.dialog.saving")
                  : t("retirement.dialog.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingDeleteContribution !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteContribution(null);
        }}
        testId="retirement-delete-confirm-dialog"
        confirmTestId="retirement-delete-confirm-btn"
        cancelTestId="retirement-delete-cancel-btn"
        title={t("confirm.retirementDeleteTitle")}
        description={t("confirm.retirementDeleteDesc", {
          amount: pendingDeleteContribution
            ? privacyMasked
              ? PRIVACY_MASK_TEXT
              : fmtMinor(
                  pendingDeleteContribution.paid.minor,
                  pendingDeleteContribution.paid.currency,
                  fmtLocale,
                )
            : "",
          day: pendingDeleteContribution?.occurredOn ?? "",
        })}
        confirmLabel={t("common.delete")}
        confirmingLabel={t("confirm.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={
          pendingDeleteContribution !== null &&
          busyId === pendingDeleteContribution.id
        }
        onConfirm={async () => {
          if (!pendingDeleteContribution) return;
          const targetId = pendingDeleteContribution.id;
          await handleDeleteContribution(targetId);
          setPendingDeleteContribution(null);
        }}
      />
    </div>
  );
}
