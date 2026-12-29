import {
  assertNoCardSecretsInText,
  formatMinorDecimal,
  GOAL_FUNDING_MODES,
  type GoalFundingMode,
  type GoalStatus,
  minor,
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
  AlertOctagon,
  Archive,
  ArchiveRestore,
  ArrowDownUp,
  CalendarClock,
  CheckCircle2,
  Eye,
  Info,
  Landmark,
  Pencil,
  PiggyBank,
  Plus,
  Trash2,
  Wallet,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  buildGoalPrefillFromProposal,
  supersedeProposalAfterManualSave,
} from "../treso/proposalHandoff.js";
import type { AiProposalViewDto } from "../treso/tresoChatStore.js";
import { formatBps, formatMinorString } from "./analyticsClient.js";

export interface GoalAccountAllocationItem {
  readonly accountId: string;
  readonly accountName: string;
  readonly currency: string;
  readonly allocatedMinor: string;
  readonly allocatedBaseMinor: string;
}

export interface GoalItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly targetMinor: string;
  readonly currency: string;
  readonly targetOn: string | null;
  readonly fundingMode: GoalFundingMode;
  readonly dedicatedAccountId: string | null;
  readonly dedicatedAccountName: string | null;
  readonly dedicatedAccountCurrency: string | null;
  readonly notes: string | null;
  readonly baseCurrency: string;
  readonly balanceUnknown: boolean;
  readonly targetBaseMinor: string;
  readonly savedBaseMinor: string | null;
  readonly remainingBaseMinor: string | null;
  readonly progressBps: number | null;
  readonly remainingMonths: number | null;
  readonly requiredMonthlyBaseMinor: string | null;
  readonly paceMonthlyBaseMinor: string | null;
  readonly etaMonths: number | null;
  readonly status: GoalStatus | null;
  readonly allocations: readonly GoalAccountAllocationItem[];
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
}

export interface GoalAccountAvailabilityItem {
  readonly accountId: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: string;
  readonly currency: string;
  readonly balanceMinor: string;
  readonly allocatedMinor: string;
  readonly unallocatedMinor: string;
  readonly dedicatedGoalId: string | null;
  readonly dedicatedGoalName: string | null;
}

export interface GoalsListPayload {
  readonly view: View;
  readonly asOf: string;
  readonly fxEffectiveDay: string;
  readonly baseCurrency: string;
  readonly moduleEnabled: boolean;
  readonly canWrite: boolean;
  readonly summary: {
    readonly totalGoalsCount: number;
    readonly activeGoalsCount: number;
    readonly completedGoalsCount: number;
    readonly overdueGoalsCount: number;
    readonly unknownBalanceGoalsCount: number;
    readonly totalTargetBaseMinor: string;
    readonly totalSavedBaseMinor: string;
    readonly totalRemainingBaseMinor: string;
    readonly earmarkedInExistingAccounts: true;
  };
  readonly goals: readonly GoalItemDto[];
  readonly accounts: readonly GoalAccountAvailabilityItem[];
}

export interface GoalsProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly goalsModuleEnabled: boolean;
  readonly onOpenSetup: () => void;
  readonly onOpenAccounts: () => void;
  readonly prefillProposal?: AiProposalViewDto | null;
  readonly onPrefillProposalConsumed?: () => void;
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

function normalizeDecimalInput(raw: string): string {
  return raw.trim().replace(/\s+/g, "").replace(",", ".");
}

function statusBadgeVariant(
  status: GoalStatus | null,
): "default" | "accent" | "warn" | "danger" | "outline" {
  switch (status) {
    case "completed":
      return "accent";
    case "on_track":
      return "default";
    case "behind":
      return "warn";
    case "overdue":
      return "danger";
    case "no_deadline":
      return "outline";
    case null:
      return "warn";
  }
}

function progressBarClass(status: GoalStatus | null): string {
  if (status === "overdue") return "tr-progress tr-progress-danger";
  if (status === "behind" || status === null) return "tr-progress tr-progress-warn";
  return "tr-progress";
}

export function Goals({
  locale,
  baseCurrency,
  view = "all",
  goalsModuleEnabled,
  onOpenSetup,
  onOpenAccounts,
  prefillProposal = null,
  onPrefillProposalConsumed,
}: GoalsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<
    "loading" | "ready" | "missing_fx" | "error"
  >("loading");
  const [data, setData] = React.useState<GoalsListPayload | null>(null);
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [actionBusyId, setActionBusyId] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);

  // Create / Edit goal dialog state
  const [goalDialogOpen, setGoalDialogOpen] = React.useState(false);
  const [editingGoal, setEditingGoal] = React.useState<GoalItemDto | null>(null);
  const [formName, setFormName] = React.useState("");
  const [formTarget, setFormTarget] = React.useState("");
  const [formCurrency, setFormCurrency] = React.useState(baseCurrency);
  const [formTargetOn, setFormTargetOn] = React.useState("");
  const [formFundingMode, setFormFundingMode] =
    React.useState<GoalFundingMode>("envelope");
  const [formDedicatedAccountId, setFormDedicatedAccountId] =
    React.useState<string>("__none__");
  const [formVisibility, setFormVisibility] =
    React.useState<Visibility>("shared");
  const [formNotes, setFormNotes] = React.useState("");
  const [formError, setFormError] = React.useState<string | null>(null);
  const [savingGoal, setSavingGoal] = React.useState(false);
  const supersededProposalIdRef = React.useRef<string | null>(null);

  // Allocate / Release dialog state
  const [allocDialogGoal, setAllocDialogGoal] =
    React.useState<GoalItemDto | null>(null);
  const [allocDirection, setAllocDirection] = React.useState<
    "allocate" | "release"
  >("allocate");
  const [allocAccountId, setAllocAccountId] = React.useState<string>("__none__");
  const [allocAmount, setAllocAmount] = React.useState("");
  const [allocDate, setAllocDate] = React.useState("");
  const [allocNotes, setAllocNotes] = React.useState("");
  const [allocError, setAllocError] = React.useState<string | null>(null);
  const [savingAlloc, setSavingAlloc] = React.useState(false);

  const goalsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!goalsModuleEnabled || status !== "ready" || !data) return [];
    const out: TresoSignalId[] = [];
    if (data.goals.length === 0) {
      out.push("goals_none_configured");
    }
    if (
      data.goals.some(
        (g) => g.status === "behind" || g.status === "overdue",
      )
    ) {
      out.push("goals_behind_schedule", "goal_shortfall");
    }
    if (data.summary.unknownBalanceGoalsCount > 0) {
      out.push("goal_balance_unknown");
    }
    return out;
  }, [goalsModuleEnabled, status, data]);

  useTresoScreen({
    screenId: "goals",
    subTab: goalDialogOpen
      ? formFundingMode
      : includeArchived
        ? "archived"
        : "active",
    realSignals: goalsSignals,
    dataState: !goalsModuleEnabled
      ? "disabled"
      : status === "missing_fx"
        ? "error"
        : status,
  });

  // Delete confirmation dialog state
  const [deletingGoal, setDeletingGoal] = React.useState<GoalItemDto | null>(
    null,
  );

  const effectiveModuleEnabled =
    goalsModuleEnabled && (data ? data.moduleEnabled : true);
  const canWrite = data ? data.canWrite : false;
  const canMutate = canWrite && effectiveModuleEnabled;
  const effectiveBaseCurrency = data?.baseCurrency ?? baseCurrency;

  const mapServerError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      switch (code) {
        case "CARD_SECRET_FORBIDDEN":
          return t("goals.errors.cardSecretForbidden");
        case "INSUFFICIENT_UNALLOCATED_BALANCE":
          return t("goals.errors.insufficientUnallocated");
        case "INSUFFICIENT_GOAL_ALLOCATION":
          return t("goals.errors.insufficientGoalAllocation");
        case "ACCOUNT_ALREADY_DEDICATED":
          return t("goals.errors.accountAlreadyDedicated");
        case "ACCOUNT_DEDICATED_TO_GOAL":
          return t("goals.errors.accountDedicatedToGoal");
        case "ACCOUNT_HAS_ENVELOPE_ALLOCATIONS":
          return t("goals.errors.accountHasEnvelopeAllocations");
        case "GOAL_HAS_ACTIVE_ALLOCATIONS":
          return t("goals.errors.goalHasActiveAllocations");
        case "SCOPE_MISMATCH":
          return t("goals.errors.scopeMismatch");
        case "MODULE_DISABLED":
          return t("goals.errors.moduleDisabled");
        case "REVISION_CONFLICT":
          return t("goals.errors.revisionConflict");
        case "MISSING_FIX":
          return t("goals.missingFxDescription");
        case "ACCOUNT_ARCHIVED":
          return t("goals.errors.accountArchived");
        case "GOAL_ARCHIVED":
          return t("goals.errors.goalArchived");
        case "INVALID_ALLOCATION_DATE":
          return t("goals.errors.invalidAllocationDate");
        default:
          if (httpStatus === 403) return t("goals.errors.forbidden");
          return t("goals.errors.generic");
      }
    },
    [t],
  );

  const loadGoals = React.useCallback(
    async (signal?: AbortSignal) => {
      try {
        const qs = new URLSearchParams({
          view,
          includeArchived: includeArchived ? "true" : "false",
        });
        const res = await fetch(`/api/v1/goals?${qs.toString()}`, {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return;
        if (res.status === 422) {
          const errJson = (await res.json().catch(() => null)) as {
            code?: string;
          } | null;
          if (errJson?.code === "MISSING_FIX") {
            setStatus("missing_fx");
            return;
          }
        }
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const json = (await res.json()) as GoalsListPayload;
        if (signal?.aborted) return;
        setData(json);
        setStatus("ready");
      } catch {
        if (signal?.aborted) return;
        setStatus("error");
      }
    },
    [view, includeArchived],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    setStatus("loading");
    void loadGoals(controller.signal);
    return () => controller.abort();
  }, [loadGoals]);

  const accounts = data?.accounts ?? [];

  const eligibleDedicatedAccounts = React.useMemo(() => {
    return accounts.filter((acc) => {
      if (editingGoal && acc.scopeId !== editingGoal.scopeId) return false;
      if (editingGoal && acc.accountId === editingGoal.dedicatedAccountId) {
        return true;
      }
      if (acc.dedicatedGoalId !== null) return false;
      if (BigInt(acc.allocatedMinor) > 0n) return false;
      return true;
    });
  }, [accounts, editingGoal]);

  const eligibleEnvelopeAccounts = React.useMemo(() => {
    if (!allocDialogGoal) return [];
    return accounts.filter(
      (acc) =>
        acc.scopeId === allocDialogGoal.scopeId &&
        acc.dedicatedGoalId === null,
    );
  }, [accounts, allocDialogGoal]);

  const selectedAllocAccount = React.useMemo(
    () =>
      eligibleEnvelopeAccounts.find((a) => a.accountId === allocAccountId) ??
      null,
    [eligibleEnvelopeAccounts, allocAccountId],
  );

  const selectedGoalAllocationOnAccount = React.useMemo(() => {
    if (!allocDialogGoal || !selectedAllocAccount) return null;
    return (
      allocDialogGoal.allocations.find(
        (a) => a.accountId === selectedAllocAccount.accountId,
      ) ?? null
    );
  }, [allocDialogGoal, selectedAllocAccount]);

  const openCreateDialog = () => {
    setEditingGoal(null);
    setFormName("");
    setFormTarget("");
    setFormCurrency(effectiveBaseCurrency);
    setFormTargetOn("");
    setFormFundingMode("envelope");
    setFormDedicatedAccountId("__none__");
    setFormVisibility(view === "mine" ? "private" : "shared");
    setFormNotes("");
    setFormError(null);
    supersededProposalIdRef.current = null;
    setGoalDialogOpen(true);
  };

  React.useEffect(() => {
    if (!prefillProposal || status !== "ready") return;
    const prefill = buildGoalPrefillFromProposal(
      prefillProposal,
      effectiveBaseCurrency,
    );
    if (!prefill) return;
    setEditingGoal(null);
    setFormName(prefill.name);
    setFormTarget(prefill.targetDecimal);
    setFormCurrency(prefill.currency);
    setFormTargetOn(prefill.targetOn);
    setFormFundingMode("envelope");
    setFormDedicatedAccountId("__none__");
    setFormVisibility(prefill.visibility);
    setFormNotes(prefill.notes);
    setFormError(null);
    supersededProposalIdRef.current = prefill.proposalId;
    setGoalDialogOpen(true);
    onPrefillProposalConsumed?.();
  }, [prefillProposal, status, effectiveBaseCurrency, onPrefillProposalConsumed]);

  const openEditDialog = (item: GoalItemDto) => {
    setEditingGoal(item);
    setFormName(item.name);
    setFormTarget(formatMinorDecimal(BigInt(item.targetMinor), item.currency));
    setFormCurrency(item.currency);
    setFormTargetOn(item.targetOn ?? "");
    setFormFundingMode(item.fundingMode);
    setFormDedicatedAccountId(item.dedicatedAccountId ?? "__none__");
    setFormVisibility(item.visibility);
    setFormNotes(item.notes ?? "");
    setFormError(null);
    supersededProposalIdRef.current = null;
    setGoalDialogOpen(true);
  };

  const openAllocateDialog = (item: GoalItemDto) => {
    const scopeAccounts = accounts.filter(
      (acc) => acc.scopeId === item.scopeId && acc.dedicatedGoalId === null,
    );
    setAllocDialogGoal(item);
    setAllocDirection("allocate");
    setAllocAccountId(scopeAccounts[0]?.accountId ?? "__none__");
    setAllocAmount("");
    setAllocDate(data?.asOf ?? new Date().toISOString().slice(0, 10));
    setAllocNotes("");
    setAllocError(null);
  };

  const handleSaveGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedName = formName.trim();
    if (!trimmedName) {
      setFormError(t("goals.errors.required"));
      return;
    }

    try {
      assertNoCardSecretsInText(trimmedName, "name");
      if (formNotes.trim()) {
        assertNoCardSecretsInText(formNotes.trim(), "notes");
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        setFormError(t("goals.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    let parsedTargetMinor: bigint;
    try {
      parsedTargetMinor = minor(normalizeDecimalInput(formTarget), formCurrency);
      if (parsedTargetMinor <= 0n) throw new Error("NON_POSITIVE");
    } catch {
      setFormError(t("goals.errors.invalidAmount"));
      return;
    }

    const dedicatedId =
      formFundingMode === "dedicated_account" &&
      formDedicatedAccountId !== "__none__"
        ? formDedicatedAccountId
        : null;
    if (formFundingMode === "dedicated_account" && dedicatedId === null) {
      setFormError(t("goals.errors.dedicatedAccountRequired"));
      return;
    }

    setSavingGoal(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const url = editingGoal
        ? `/api/v1/goals/${editingGoal.id}`
        : "/api/v1/goals";
      const method = editingGoal ? "PATCH" : "POST";
      const payload = editingGoal
        ? {
            revision: editingGoal.revision,
            name: trimmedName,
            targetMinor: parsedTargetMinor.toString(10),
            currency: formCurrency,
            targetOn: formTargetOn.trim() || null,
            fundingMode: formFundingMode,
            dedicatedAccountId: dedicatedId,
            notes: formNotes.trim() || null,
          }
        : {
            ...(dedicatedId ? {} : { visibility: formVisibility }),
            name: trimmedName,
            targetMinor: parsedTargetMinor.toString(10),
            currency: formCurrency,
            ...(formTargetOn.trim() ? { targetOn: formTargetOn.trim() } : {}),
            fundingMode: formFundingMode,
            ...(dedicatedId ? { dedicatedAccountId: dedicatedId } : {}),
            ...(formNotes.trim() ? { notes: formNotes.trim() } : {}),
          };

      const res = await fetch(url, {
        method,
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("goal-save"),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setFormError(mapServerError(res.status, err?.code));
        return;
      }

      setGoalDialogOpen(false);
      setToastMessage(t("goals.savedToast"));
      setActionError(null);
      if (!editingGoal && supersededProposalIdRef.current) {
        const toSupersede = supersededProposalIdRef.current;
        supersededProposalIdRef.current = null;
        await supersedeProposalAfterManualSave(toSupersede, {
          proposalKind: "propose_goal",
        });
      }
      await loadGoals();
    } catch {
      setFormError(t("goals.errors.generic"));
    } finally {
      setSavingGoal(false);
    }
  };

  const handleSaveAllocation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allocDialogGoal) return;
    setAllocError(null);

    if (!selectedAllocAccount) {
      setAllocError(t("goals.allocDialog.noEligibleAccounts"));
      return;
    }
    try {
      if (allocNotes.trim()) {
        assertNoCardSecretsInText(allocNotes.trim(), "notes");
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        setAllocError(t("goals.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    let parsedAbsMinor: bigint;
    try {
      parsedAbsMinor = minor(
        normalizeDecimalInput(allocAmount),
        selectedAllocAccount.currency,
      );
      if (parsedAbsMinor <= 0n) throw new Error("NON_POSITIVE");
    } catch {
      setAllocError(t("goals.errors.invalidAmount"));
      return;
    }

    const signedMinor =
      allocDirection === "release" ? -parsedAbsMinor : parsedAbsMinor;

    setSavingAlloc(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/goals/${allocDialogGoal.id}/allocations`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("goal-alloc"),
          },
          body: JSON.stringify({
            accountId: selectedAllocAccount.accountId,
            amountMinor: signedMinor.toString(10),
            ...(allocDate.trim() ? { allocatedOn: allocDate.trim() } : {}),
            ...(allocNotes.trim() ? { notes: allocNotes.trim() } : {}),
          }),
        },
      );

      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setAllocError(mapServerError(res.status, err?.code));
        return;
      }

      setAllocDialogGoal(null);
      setToastMessage(
        allocDirection === "release"
          ? t("goals.releasedToast")
          : t("goals.allocatedToast"),
      );
      setActionError(null);
      await loadGoals();
    } catch {
      setAllocError(t("goals.errors.generic"));
    } finally {
      setSavingAlloc(false);
    }
  };

  const handleArchiveToggle = async (item: GoalItemDto) => {
    setActionBusyId(item.id);
    setActionError(null);
    const isArchived = item.archivedAt !== null;
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/goals/${item.id}/${isArchived ? "unarchive" : "archive"}`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("goal-arch"),
          },
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setToastMessage(
        isArchived ? t("goals.restoredToast") : t("goals.archivedToast"),
      );
      await loadGoals();
    } catch {
      setActionError(t("goals.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingGoal) return;
    setActionBusyId(deletingGoal.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/goals/${deletingGoal.id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("goal-del"),
        },
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setDeletingGoal(null);
      setToastMessage(t("goals.deletedToast"));
      await loadGoals();
    } catch {
      setActionError(t("goals.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  return (
    <div className="space-y-6" data-testid="goals-page">
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <PiggyBank
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-heading text-2xl font-extrabold tracking-tight">
              {t("goals.title")}
            </h1>
            {data !== null && !canWrite ? (
              <Badge variant="outline" data-testid="goals-readonly-badge">
                <Eye className="h-3 w-3" aria-hidden="true" />
                {t("goals.readOnlyBadge")}
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted max-w-3xl text-sm leading-relaxed">
            {t("goals.description")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-[var(--tr-fg-muted)]">
            <Switch
              checked={includeArchived}
              onCheckedChange={(checked) => setIncludeArchived(checked)}
              aria-label={t("goals.showArchived")}
              data-testid="goals-show-archived"
            />
            <span>{t("goals.showArchived")}</span>
          </label>

          {canWrite ? (
            <Button
              variant="primary"
              size="sm"
              disabled={!canMutate}
              onClick={openCreateDialog}
              data-testid="goals-add-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t("goals.addButton")}
            </Button>
          ) : null}
        </div>
      </header>

      {/* Module Disabled Banner (read-only notice while keeping data visible) */}
      {!effectiveModuleEnabled ? (
        <Card data-testid="goals-disabled-banner">
          <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
            <div className="space-y-0.5">
              <p className="text-sm font-bold">{t("goals.disabledTitle")}</p>
              <p className="tr-muted text-xs">{t("goals.disabledDescription")}</p>
            </div>
            <Button variant="primary" size="sm" onClick={onOpenSetup}>
              {t("goals.enableModuleAction")}
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {toastMessage ? (
        <div
          role="status"
          data-testid="goals-toast"
          className="tr-surface-subtle flex items-center gap-2 px-4 py-3 text-sm font-medium"
        >
          <CheckCircle2
            className="h-4 w-4 text-[var(--tr-success)]"
            aria-hidden="true"
          />
          <span>{toastMessage}</span>
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          data-testid="goals-error-alert"
          className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="goals-loading-state"
          title={t("goals.loadingTitle")}
          description={t("goals.loadingDescription")}
        />
      ) : status === "missing_fx" ? (
        <StatePanel
          state="error"
          testId="goals-missing-fx-state"
          title={t("goals.missingFxTitle")}
          description={t("goals.missingFxDescription")}
          action={
            <Button variant="primary" size="sm" onClick={() => void loadGoals()}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : status === "error" || !data ? (
        <StatePanel
          state="error"
          testId="goals-error-state"
          title={t("goals.errorTitle")}
          description={t("goals.errorDescription")}
          action={
            <Button variant="primary" size="sm" onClick={() => void loadGoals()}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : (() => {
          const activeGoals = data.goals.filter((g) => g.archivedAt === null);
          let totalShortfallMinor = 0n;
          let totalSurplusMinor = 0n;
          let unknownBalanceCount = 0;
          for (const g of activeGoals) {
            if (g.balanceUnknown || g.savedBaseMinor === null) {
              unknownBalanceCount += 1;
              continue;
            }
            const saved = BigInt(g.savedBaseMinor);
            const target = BigInt(g.targetBaseMinor);
            if (saved < target) {
              totalShortfallMinor += target - saved;
            } else if (saved > target) {
              totalSurplusMinor += saved - target;
            }
          }
          const allUnknownBalance =
            activeGoals.length > 0 && unknownBalanceCount === activeGoals.length;
          return (
        <>
          {/* Summary KPI Strip (compact 2-col on mobile + explicit Shortfall vs Surplus) */}
          <section
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
            data-testid="goals-kpi-strip"
          >
            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("goals.kpiEarmarked")}
              </p>
              <MoneyAmount as="p" className="tr-balance-kpi tr-tabular mt-1.5">
                {formatMinorString(
                  data.summary.totalSavedBaseMinor,
                  effectiveBaseCurrency,
                  fmtLocale,
                )}
              </MoneyAmount>
              <p className="tr-muted tr-tabular mt-1 text-xs">
                <MoneyAmount>
                  {t("goals.kpiTarget", {
                    amount: formatMinorString(
                      data.summary.totalTargetBaseMinor,
                      effectiveBaseCurrency,
                      fmtLocale,
                    ),
                  })}
                </MoneyAmount>
              </p>
            </Card>

            <Card data-testid="goals-kpi-shortfall">
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("goals.kpiShortfall")}
              </p>
              {allUnknownBalance ? (
                <p
                  className="tr-balance-kpi mt-1.5 text-[var(--tr-warn)]"
                  data-testid="goals-kpi-shortfall-value"
                >
                  —
                </p>
              ) : (
                <MoneyAmount
                  as="p"
                  testId="goals-kpi-shortfall-value"
                  className={`tr-balance-kpi tr-tabular mt-1.5 ${
                    totalShortfallMinor > 0n || unknownBalanceCount > 0
                      ? "text-[var(--tr-warn)]"
                      : "text-[var(--tr-success)]"
                  }`}
                >
                  {formatMinorString(
                    totalShortfallMinor.toString(10),
                    effectiveBaseCurrency,
                    fmtLocale,
                  )}
                </MoneyAmount>
              )}
              {unknownBalanceCount > 0 ? (
                <p
                  className="mt-1 text-[11px] font-medium text-[var(--tr-warn-fg)]"
                  data-testid="goals-kpi-unknown-balance-note"
                >
                  {t("goals.kpiUnknownBalanceNote", {
                    count: unknownBalanceCount,
                  })}
                </p>
              ) : null}
              {totalSurplusMinor > 0n ? (
                <p
                  className="tr-muted tr-tabular mt-1 text-[11px]"
                  data-testid="goals-kpi-surplus-note"
                >
                  <MoneyAmount>
                    {t("goals.kpiSurplusNote", {
                      amount: formatMinorString(
                        totalSurplusMinor.toString(10),
                        effectiveBaseCurrency,
                        fmtLocale,
                      ),
                    })}
                  </MoneyAmount>
                </p>
              ) : null}
            </Card>

            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("goals.kpiCompleted")}
              </p>
              <p className="tr-balance-kpi tr-tabular mt-1.5 text-[var(--tr-success)]">
                {data.summary.completedGoalsCount} / {data.summary.activeGoalsCount}
              </p>
            </Card>

            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("goals.kpiOverdue")}
              </p>
              <p
                className={
                  data.summary.overdueGoalsCount > 0
                    ? "tr-balance-kpi tr-tabular mt-1.5 text-[var(--tr-danger)]"
                    : "tr-balance-kpi tr-tabular mt-1.5"
                }
              >
                {data.summary.overdueGoalsCount}
              </p>
            </Card>
          </section>

          {/* Non-Double-Counting Notice (compact, below KPIs so goals stay high on mobile) */}
          <div
            role="note"
            className="tr-surface-subtle flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
          >
            <div className="flex items-center gap-2">
              <Info
                className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span>{t("goals.noDoubleCountNotice")}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" className="tr-tabular">
                {t("goals.asOfBadge", { date: data.asOf })}
              </Badge>
              <Badge variant="outline" className="tr-tabular">
                {t("goals.fxBadge", { date: data.fxEffectiveDay })}
              </Badge>
            </div>
          </div>

          {/* Goals List */}
          {data.goals.length === 0 ? (
            <StatePanel
              state="empty"
              testId="goals-empty-state"
              title={t("goals.emptyTitle")}
              description={t("goals.emptyDescription")}
              action={
                canMutate ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={openCreateDialog}
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {t("goals.addButton")}
                  </Button>
                ) : (
                  <Button variant="secondary" size="sm" onClick={onOpenAccounts}>
                    {t("goals.openAccountsAction")}
                  </Button>
                )
              }
            />
          ) : (
            <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {data.goals.map((item) => {
                const isArchived = item.archivedAt !== null;
                const isBalanceUnknown =
                  item.balanceUnknown || item.savedBaseMinor === null;
                const savedText = isBalanceUnknown
                  ? t("goals.balanceUnknownProgress")
                  : formatMinorString(
                      item.savedBaseMinor!,
                      item.baseCurrency,
                      fmtLocale,
                    );
                const targetText = formatMinorString(
                  item.targetBaseMinor,
                  item.baseCurrency,
                  fmtLocale,
                );
                const remainingText =
                  isBalanceUnknown || item.remainingBaseMinor === null
                    ? "—"
                    : formatMinorString(
                        item.remainingBaseMinor,
                        item.baseCurrency,
                        fmtLocale,
                      );
                const clampedBps =
                  item.progressBps !== null
                    ? Math.max(0, Math.min(10000, item.progressBps))
                    : 0;
                const progressLabel =
                  isBalanceUnknown || item.progressBps === null
                    ? t("goals.balanceUnknownProgress")
                    : formatBps(item.progressBps, fmtLocale);
                const busy = actionBusyId === item.id;

                let requiredText: string;
                if (isBalanceUnknown) {
                  requiredText = "—";
                } else if (item.status === "completed") {
                  requiredText = t("goals.requiredDone");
                } else if (item.status === "overdue") {
                  requiredText = t("goals.requiredOverdue");
                } else if (item.requiredMonthlyBaseMinor !== null) {
                  requiredText = formatMinorString(
                    item.requiredMonthlyBaseMinor,
                    item.baseCurrency,
                    fmtLocale,
                  );
                } else {
                  requiredText = t("goals.requiredNone");
                }

                let etaText: string;
                if (isBalanceUnknown) {
                  etaText = "—";
                } else if (item.status === "completed") {
                  etaText = t("goals.etaDone");
                } else if (item.etaMonths !== null) {
                  etaText = t("goals.etaMonths", { months: item.etaMonths });
                } else {
                  etaText = t("goals.etaUnknown");
                }

                return (
                  <Card
                    key={item.id}
                    data-testid={`goal-card-${item.id}`}
                    className={isArchived ? "opacity-75" : undefined}
                  >
                    <CardHeader className="space-y-2 pb-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <CardTitle className="truncate text-base font-bold">
                            {item.name}
                          </CardTitle>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={statusBadgeVariant(item.status)}>
                              {isBalanceUnknown || item.status === null
                                ? t("goals.balanceUnknownBadge")
                                : t(`goals.statuses.${item.status}`)}
                            </Badge>
                            <Badge variant="outline">
                              {t(`goals.modes.${item.fundingMode}`)}
                            </Badge>
                            <Badge variant="default">
                              {item.visibility === "private"
                                ? t("goals.scopePrivate")
                                : t("goals.scopeShared")}
                            </Badge>
                            {isArchived ? (
                              <Badge variant="outline">
                                {t("goals.archivedBadge")}
                              </Badge>
                            ) : null}
                          </div>
                        </div>

                        <span className="tr-tabular text-sm font-bold text-[var(--tr-accent-soft-fg)]">
                          {progressLabel}
                        </span>
                      </div>

                      {/* CSP-clean native <progress> bar (zero inline style=) */}
                      <div className="space-y-1.5">
                        <progress
                          max={10000}
                          value={clampedBps}
                          aria-label={`${item.name} (${progressLabel})`}
                          className={progressBarClass(item.status)}
                        />
                        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                          <MoneyAmount className="tr-tabular font-semibold">
                            {t("goals.savedOfTarget", {
                              saved: savedText,
                              target: targetText,
                            })}
                          </MoneyAmount>
                          {item.currency !== item.baseCurrency ? (
                            <MoneyAmount className="tr-muted tr-tabular">
                              {t("goals.originalTarget", {
                                amount: formatMinorString(
                                  item.targetMinor,
                                  item.currency,
                                  fmtLocale,
                                ),
                              })}
                            </MoneyAmount>
                          ) : (
                            <span className="tr-muted tr-tabular">
                              {t("goals.remainingLabel")}:{" "}
                              <MoneyAmount>{remainingText}</MoneyAmount>
                            </span>
                          )}
                        </div>
                      </div>
                    </CardHeader>

                    <CardContent className="space-y-4">
                      {/* Key Metrics Grid */}
                      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                        <div className="tr-surface-subtle rounded-lg px-2.5 py-2">
                          <p className="tr-muted text-[11px] font-medium">
                            {t("goals.deadlineLabel")}
                          </p>
                          <p className="tr-tabular mt-0.5 flex items-center gap-1 text-xs font-semibold">
                            <CalendarClock
                              className="h-3 w-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {item.targetOn ?? t("goals.noDeadline")}
                            </span>
                          </p>
                        </div>

                        <div className="tr-surface-subtle rounded-lg px-2.5 py-2">
                          <p className="tr-muted text-[11px] font-medium">
                            {t("goals.requiredMonthlyLabel")}
                          </p>
                          <MoneyAmount as="p" className="tr-tabular mt-0.5 text-xs font-semibold">
                            {requiredText}
                          </MoneyAmount>
                        </div>

                        <div className="tr-surface-subtle rounded-lg px-2.5 py-2">
                          <p className="tr-muted text-[11px] font-medium">
                            {t("goals.paceLabel")}
                          </p>
                          <MoneyAmount as="p" className="tr-tabular mt-0.5 text-xs font-semibold">
                            {isBalanceUnknown || item.paceMonthlyBaseMinor === null
                              ? "—"
                              : t("goals.pacePerMonth", {
                                  amount: formatMinorString(
                                    item.paceMonthlyBaseMinor,
                                    item.baseCurrency,
                                    fmtLocale,
                                  ),
                                })}
                          </MoneyAmount>
                        </div>

                        <div className="tr-surface-subtle rounded-lg px-2.5 py-2">
                          <p className="tr-muted text-[11px] font-medium">
                            {t("goals.etaLabel")}
                          </p>
                          <p className="tr-tabular mt-0.5 text-xs font-semibold">
                            {etaText}
                          </p>
                        </div>
                      </div>

                      {/* Funding source breakdown */}
                      {item.fundingMode === "dedicated_account" ? (
                        <div className="flex items-center gap-2 text-xs">
                          <Landmark
                            className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                            aria-hidden="true"
                          />
                          <span className="font-medium">
                            {t("goals.dedicatedAccountLabel", {
                              name: item.dedicatedAccountName ?? "—",
                            })}
                          </span>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <p className="tr-muted text-[11px] font-semibold uppercase tracking-wide">
                            {t("goals.envelopesHeading")}
                          </p>
                          {item.allocations.length === 0 ? (
                            <p className="tr-muted text-xs">
                              {t("goals.envelopesEmpty")}
                            </p>
                          ) : (
                            <div className="flex flex-wrap gap-1.5">
                              {item.allocations.map((al) => (
                                <Badge
                                  key={al.accountId}
                                  variant="outline"
                                  className="tr-tabular text-xs"
                                >
                                  <Wallet
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {al.accountName}:{" "}
                                    {formatMinorString(
                                      al.allocatedMinor,
                                      al.currency,
                                      fmtLocale,
                                    )}
                                  </span>
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {item.notes ? (
                        <p className="tr-muted text-xs leading-relaxed">
                          {item.notes}
                        </p>
                      ) : null}

                      {/* Actions (hidden for viewers) */}
                      {canWrite ? (
                        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--tr-border)] pt-3">
                          {item.fundingMode === "envelope" && !isArchived ? (
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={!canMutate || busy}
                              onClick={() => openAllocateDialog(item)}
                              data-testid={`goal-allocate-${item.id}`}
                            >
                              <ArrowDownUp
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              {t("goals.allocateButton")}
                            </Button>
                          ) : null}

                          {!isArchived ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={!canMutate || busy}
                              onClick={() => openEditDialog(item)}
                              data-testid={`goal-edit-${item.id}`}
                            >
                              <Pencil
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              {t("goals.editButton")}
                            </Button>
                          ) : null}

                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!canMutate || busy}
                            onClick={() => void handleArchiveToggle(item)}
                            data-testid={`goal-archive-${item.id}`}
                          >
                            {isArchived ? (
                              <ArchiveRestore
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                            ) : (
                              <Archive
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                            )}
                            {isArchived
                              ? t("goals.restoreButton")
                              : t("goals.archiveButton")}
                          </Button>

                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!canMutate || busy}
                            onClick={() => setDeletingGoal(item)}
                            data-testid={`goal-delete-${item.id}`}
                          >
                            <Trash2
                              className="h-3.5 w-3.5 text-[var(--tr-danger)]"
                              aria-hidden="true"
                            />
                            {t("goals.deleteButton")}
                          </Button>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })}
            </section>
          )}

          {/* Account Capacity Panel */}
          <Card data-testid="goals-accounts-capacity">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Wallet
                  className="h-4 w-4 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                {t("goals.accountsTitle")}
              </CardTitle>
              <CardDescription>{t("goals.accountsDescription")}</CardDescription>
            </CardHeader>
            <CardContent>
              {accounts.length === 0 ? (
                <p className="tr-muted text-sm">{t("goals.accountsEmpty")}</p>
              ) : (
                <div className="divide-y divide-[var(--tr-border)]">
                  {accounts.map((acc) => {
                    const unallocBig = BigInt(acc.unallocatedMinor);
                    return (
                      <div
                        key={acc.accountId}
                        className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                        data-testid={`goal-account-cap-${acc.accountId}`}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold">{acc.name}</span>
                            <Badge variant="outline">{acc.currency}</Badge>
                            {acc.dedicatedGoalName ? (
                              <Badge variant="accent">
                                {t("goals.accountDedicatedBadge", {
                                  name: acc.dedicatedGoalName,
                                })}
                              </Badge>
                            ) : null}
                            {unallocBig < 0n ? (
                              <Badge variant="danger">
                                {t("goals.accountOverAllocated")}
                              </Badge>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-4 text-xs">
                          <div>
                            <span className="tr-muted">
                              {t("goals.accountBalance")}:{" "}
                            </span>
                            <MoneyAmount className="tr-tabular font-semibold">
                              {formatMinorString(
                                acc.balanceMinor,
                                acc.currency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </div>
                          <div>
                            <span className="tr-muted">
                              {t("goals.accountAllocated")}:{" "}
                            </span>
                            <MoneyAmount className="tr-tabular font-semibold">
                              {formatMinorString(
                                acc.allocatedMinor,
                                acc.currency,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </div>
                          <div>
                            <span className="tr-muted">
                              {t("goals.accountUnallocated")}:{" "}
                            </span>
                            <MoneyAmount
                              className={
                                unallocBig < 0n
                                  ? "tr-tabular font-bold text-[var(--tr-danger)]"
                                  : "tr-tabular font-bold text-[var(--tr-success)]"
                              }
                              minor={unallocBig}
                              currency={acc.currency}
                              locale={fmtLocale}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </>
          );
        })()}

      {/* Create / Edit Goal Dialog */}
      <Dialog open={goalDialogOpen} onOpenChange={setGoalDialogOpen}>
        <DialogContent data-testid="goal-form-dialog">
          <DialogHeader>
            <DialogTitle>
              {editingGoal
                ? t("goals.dialog.editTitle")
                : t("goals.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("goals.dialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(e) => void handleSaveGoal(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="goal-name" className="block text-xs font-semibold">
                {t("goals.dialog.name")}
              </label>
              <input
                id="goal-name"
                type="text"
                maxLength={120}
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder={t("goals.dialog.namePlaceholder")}
                className={INPUT_CLASS}
                data-testid="goal-name-input"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="goal-target"
                  className="block text-xs font-semibold"
                >
                  {t("goals.dialog.targetAmount")}
                </label>
                <input
                  id="goal-target"
                  type="text"
                  inputMode="decimal"
                  value={formTarget}
                  onChange={(e) => setFormTarget(e.target.value)}
                  placeholder="10000.00"
                  className={INPUT_CLASS}
                  data-testid="goal-target-input"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="goal-currency"
                  className="block text-xs font-semibold"
                >
                  {t("goals.dialog.currency")}
                </label>
                <Select value={formCurrency} onValueChange={setFormCurrency}>
                  <SelectTrigger id="goal-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {SUPPORTED_CURRENCIES.map((ccy) => (
                        <SelectItem key={ccy} value={ccy}>
                          {ccy}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="goal-target-on"
                  className="block text-xs font-semibold"
                >
                  {t("goals.dialog.targetOn")}
                </label>
                <input
                  id="goal-target-on"
                  type="date"
                  value={formTargetOn}
                  onChange={(e) => setFormTargetOn(e.target.value)}
                  className={INPUT_CLASS}
                  data-testid="goal-target-on-input"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="goal-funding-mode"
                  className="block text-xs font-semibold"
                >
                  {t("goals.dialog.fundingMode")}
                </label>
                <Select
                  value={formFundingMode}
                  onValueChange={(val) =>
                    setFormFundingMode(val as GoalFundingMode)
                  }
                >
                  <SelectTrigger id="goal-funding-mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {GOAL_FUNDING_MODES.map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          {t(`goals.modes.${mode}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {formFundingMode === "dedicated_account" ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="goal-dedicated-account"
                  className="block text-xs font-semibold"
                >
                  {t("goals.dialog.dedicatedAccount")}
                </label>
                {eligibleDedicatedAccounts.length === 0 ? (
                  <p className="tr-muted text-xs">
                    {t("goals.dialog.noEligibleDedicatedAccounts")}
                  </p>
                ) : (
                  <Select
                    value={formDedicatedAccountId}
                    onValueChange={setFormDedicatedAccountId}
                  >
                    <SelectTrigger id="goal-dedicated-account">
                      <SelectValue
                        placeholder={t("goals.dialog.selectAccount")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {eligibleDedicatedAccounts.map((acc) => (
                          <SelectItem key={acc.accountId} value={acc.accountId}>
                            {acc.name} ({acc.currency} ·{" "}
                            {formatMinorString(
                              acc.balanceMinor,
                              acc.currency,
                              fmtLocale,
                            )}
                            )
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                )}
              </div>
            ) : !editingGoal ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="goal-visibility"
                  className="block text-xs font-semibold"
                >
                  {t("goals.dialog.visibility")}
                </label>
                <Select
                  value={formVisibility}
                  onValueChange={(val) => setFormVisibility(val as Visibility)}
                >
                  <SelectTrigger id="goal-visibility">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="shared">
                        {t("goals.scopeShared")}
                      </SelectItem>
                      <SelectItem value="private">
                        {t("goals.scopePrivate")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label
                htmlFor="goal-notes"
                className="block text-xs font-semibold"
              >
                {t("goals.dialog.notes")}
              </label>
              <input
                id="goal-notes"
                type="text"
                maxLength={500}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {formError ? (
              <p role="alert" className="text-xs font-medium text-[var(--tr-danger)]">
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
                disabled={savingGoal}
                data-testid="goal-save-submit"
              >
                {savingGoal ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Allocate / Release Envelope Funds Dialog */}
      <Dialog
        open={allocDialogGoal !== null}
        onOpenChange={(open) => {
          if (!open) setAllocDialogGoal(null);
        }}
      >
        <DialogContent data-testid="goal-alloc-dialog">
          <DialogHeader>
            <DialogTitle>{t("goals.allocDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("goals.allocDialog.description", {
                name: allocDialogGoal?.name ?? "",
              })}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveAllocation(e)}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <span className="block text-xs font-semibold">
                {t("goals.allocDialog.directionLabel")}
              </span>
              <div className="grid grid-cols-2 gap-2" role="group">
                <Button
                  type="button"
                  size="sm"
                  variant={
                    allocDirection === "allocate" ? "primary" : "secondary"
                  }
                  onClick={() => setAllocDirection("allocate")}
                >
                  {t("goals.allocDialog.allocateAction")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={
                    allocDirection === "release" ? "primary" : "secondary"
                  }
                  onClick={() => setAllocDirection("release")}
                >
                  {t("goals.allocDialog.releaseAction")}
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="alloc-account"
                className="block text-xs font-semibold"
              >
                {t("goals.allocDialog.account")}
              </label>
              {eligibleEnvelopeAccounts.length === 0 ? (
                <p className="tr-muted text-xs">
                  {t("goals.allocDialog.noEligibleAccounts")}
                </p>
              ) : (
                <Select value={allocAccountId} onValueChange={setAllocAccountId}>
                  <SelectTrigger id="alloc-account">
                    <SelectValue placeholder={t("goals.dialog.selectAccount")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {eligibleEnvelopeAccounts.map((acc) => (
                        <SelectItem key={acc.accountId} value={acc.accountId}>
                          {acc.name} ({acc.currency} ·{" "}
                          {formatMinorString(
                            acc.unallocatedMinor,
                            acc.currency,
                            fmtLocale,
                          )}
                          )
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}

              {selectedAllocAccount ? (
                <div className="tr-surface-subtle space-y-1 rounded-lg px-3 py-2 text-xs">
                  <p className="tr-tabular">
                    {t("goals.allocDialog.availableHint", {
                      balance: formatMinorString(
                        selectedAllocAccount.balanceMinor,
                        selectedAllocAccount.currency,
                        fmtLocale,
                      ),
                      allocated: formatMinorString(
                        selectedAllocAccount.allocatedMinor,
                        selectedAllocAccount.currency,
                        fmtLocale,
                      ),
                      unallocated: formatMinorString(
                        selectedAllocAccount.unallocatedMinor,
                        selectedAllocAccount.currency,
                        fmtLocale,
                      ),
                    })}
                  </p>
                  {selectedGoalAllocationOnAccount ? (
                    <p className="tr-muted tr-tabular">
                      {t("goals.allocDialog.goalAllocatedHint", {
                        amount: formatMinorString(
                          selectedGoalAllocationOnAccount.allocatedMinor,
                          selectedGoalAllocationOnAccount.currency,
                          fmtLocale,
                        ),
                      })}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="alloc-amount"
                  className="block text-xs font-semibold"
                >
                  {t("goals.allocDialog.amount")}
                  {selectedAllocAccount
                    ? ` (${selectedAllocAccount.currency})`
                    : ""}
                </label>
                <input
                  id="alloc-amount"
                  type="text"
                  inputMode="decimal"
                  value={allocAmount}
                  onChange={(e) => setAllocAmount(e.target.value)}
                  placeholder="500.00"
                  className={INPUT_CLASS}
                  data-testid="goal-alloc-amount-input"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="alloc-date"
                  className="block text-xs font-semibold"
                >
                  {t("goals.allocDialog.date")}
                </label>
                <input
                  id="alloc-date"
                  type="date"
                  value={allocDate}
                  onChange={(e) => setAllocDate(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="alloc-notes"
                className="block text-xs font-semibold"
              >
                {t("goals.allocDialog.notes")}
              </label>
              <input
                id="alloc-notes"
                type="text"
                maxLength={500}
                value={allocNotes}
                onChange={(e) => setAllocNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {allocError ? (
              <p role="alert" className="text-xs font-medium text-[var(--tr-danger)]">
                {allocError}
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
                disabled={savingAlloc || !selectedAllocAccount}
                data-testid="goal-alloc-submit"
              >
                {savingAlloc
                  ? t("common.saving")
                  : allocDirection === "release"
                    ? t("goals.allocDialog.submitRelease")
                    : t("goals.allocDialog.submitAllocate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog
        open={deletingGoal !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingGoal(null);
        }}
      >
        <DialogContent data-testid="goal-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t("goals.confirmDeleteTitle")}</DialogTitle>
            <DialogDescription>
              {t("goals.confirmDeleteDescription", {
                name: deletingGoal?.name ?? "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" size="sm">
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={actionBusyId === deletingGoal?.id}
              onClick={() => void handleConfirmDelete()}
              data-testid="goal-delete-confirm"
            >
              {t("goals.confirmDeleteAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
