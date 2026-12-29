import {
  BUDGET_PERIOD_KINDS,
  type BudgetPeriodKind,
  type BudgetThreshold,
  currencyScale,
  formatMinorDecimal,
  minor,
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
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bell,
  CalendarRange,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Repeat,
  Target,
  Trash2,
  Users,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  buildBudgetPrefillFromProposal,
  supersedeProposalAfterManualSave,
} from "../treso/proposalHandoff.js";
import type { AiProposalViewDto } from "../treso/tresoChatStore.js";
import {
  formatBps,
  formatMinorString,
  getLocalIsoDate,
} from "./analyticsClient.js";
import type { CategoryItemDto } from "./QuickEntry.js";

export interface BudgetCategorySummaryItemDto {
  readonly id: string;
  readonly name: string;
  readonly parentCategoryId: string | null;
}

export interface BudgetAlertItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly budgetId: string;
  readonly budgetName: string;
  readonly periodKey: string;
  readonly threshold: BudgetThreshold;
  readonly spentMinor: string;
  readonly effectiveLimitMinor: string;
  readonly triggeredAt: string;
  readonly acknowledgedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

export interface EvaluatedBudgetItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly periodKind: BudgetPeriodKind;
  readonly limitMinor: string;
  readonly rollover: boolean;
  readonly startsOn: string;
  readonly endsOn: string | null;
  readonly alertThresholds: readonly BudgetThreshold[];
  readonly categoryIds: readonly string[];
  readonly categories: readonly BudgetCategorySummaryItemDto[];
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
  readonly periodKey: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly activeInPeriod: boolean;
  readonly carryMinor: string;
  readonly effectiveLimitMinor: string;
  readonly spentMinor: string;
  readonly leftMinor: string;
  readonly usedPercentBps: number;
  readonly thresholds: readonly BudgetThreshold[];
  readonly alerts: readonly BudgetAlertItemDto[];
}

export interface BudgetsEvaluationPayloadDto {
  readonly view: View;
  readonly date: string;
  readonly baseCurrency: string;
  readonly budgets: readonly EvaluatedBudgetItemDto[];
  readonly alerts: readonly BudgetAlertItemDto[];
  readonly newAlerts: readonly BudgetAlertItemDto[];
}

export interface BudgetsProps {
  readonly baseCurrency: string;
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly projectsEnabled?: boolean;
  readonly onViewChange?: (nextView: View) => void;
  readonly onOpenRules: () => void;
  readonly onOpenSetup: () => void;
  readonly onOpenProjects?: () => void;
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
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF_MISSING");
  }
  return data.csrfToken;
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  return b.every((id) => setA.has(id));
}

function normalizeDecimalInput(raw: string): string {
  return raw.trim().replace(/\s+/g, "").replace(",", ".");
}

function shiftIsoDateByMonths(isoDate: string, deltaMonths: number): string {
  const parts = isoDate.split("-");
  const y = Number.parseInt(parts[0] ?? "", 10);
  const m = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isInteger(y) || !Number.isInteger(m)) {
    return getLocalIsoDate();
  }
  const zeroBased = y * 12 + (m - 1) + deltaMonths;
  const nextY = Math.floor(zeroBased / 12);
  const nextM = ((zeroBased % 12) + 12) % 12 + 1;
  return `${String(nextY).padStart(4, "0")}-${String(nextM).padStart(2, "0")}-01`;
}

function firstDayOfCurrentMonth(): string {
  const today = getLocalIsoDate();
  return `${today.slice(0, 7)}-01`;
}

function hasParentChildConflict(
  candidateId: string,
  selectedIds: ReadonlySet<string>,
  categoriesById: ReadonlyMap<string, CategoryItemDto>,
): boolean {
  const candidate = categoriesById.get(candidateId);
  if (!candidate) return false;
  if (
    candidate.parentCategoryId !== null &&
    selectedIds.has(candidate.parentCategoryId)
  ) {
    return true;
  }
  for (const selectedId of selectedIds) {
    const selected = categoriesById.get(selectedId);
    if (selected?.parentCategoryId === candidateId) {
      return true;
    }
  }
  return false;
}

export function Budgets({
  baseCurrency,
  locale,
  view: controlledView,
  projectsEnabled = false,
  onOpenRules,
  onOpenSetup,
  onOpenProjects,
  prefillProposal = null,
  onPrefillProposalConsumed,
}: BudgetsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const scale = currencyScale(baseCurrency);

  const view: View = controlledView ?? "all";
  const [date, setDate] = React.useState<string>(() => getLocalIsoDate());
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [typicalComparison, setTypicalComparison] = React.useState<{
    readonly baseCurrency: string;
    readonly withoutMinor: string | null;
    readonly withMinor: string | null;
    readonly deltaMinor: string | null;
  } | null>(null);

  React.useEffect(() => {
    if (!projectsEnabled) {
      setTypicalComparison(null);
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["projects"]);
    const year = Number.parseInt(date.slice(0, 4), 10);
    const month = Number.parseInt(date.slice(5, 7), 10);
    if (!Number.isInteger(year) || !Number.isInteger(month)) return;
    const from = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    const nextY = month === 12 ? year + 1 : year;
    const nextM = month === 12 ? 1 : month + 1;
    const to = `${String(nextY).padStart(4, "0")}-${String(nextM).padStart(2, "0")}-01`;
    const qs = new URLSearchParams({ view, from, to });
    void fetch(`/api/v1/projects/typical-spend?${qs.toString()}`, {
      credentials: "include",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: {
        baseCurrency?: string;
        withoutExcludedProjects?: { value: string | null };
        withProjects?: { value: string | null };
        excludedProjectsDeltaMinor?: string | null;
      } | null) => {
        if (cancelled || !json || !json.baseCurrency) return;
        setTypicalComparison({
          baseCurrency: json.baseCurrency,
          withoutMinor: json.withoutExcludedProjects?.value ?? null,
          withMinor: json.withProjects?.value ?? null,
          deltaMinor: json.excludedProjectsDeltaMinor ?? null,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectsEnabled, view, date]);

  const [status, setStatus] = React.useState<
    "loading" | "ready" | "disabled" | "error"
  >("loading");
  const [payload, setPayload] =
    React.useState<BudgetsEvaluationPayloadDto | null>(null);
  const [categories, setCategories] = React.useState<CategoryItemDto[]>([]);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [recalculating, setRecalculating] = React.useState(false);

  const abortRef = React.useRef<AbortController | null>(null);
  const reqSeqRef = React.useRef(0);

  const budgetsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || !payload) return [];
    const out: TresoSignalId[] = [];
    if (payload.budgets.length === 0) {
      out.push("budgets_none_configured");
    }
    if (payload.budgets.some((b) => b.usedPercentBps >= 10_000)) {
      out.push("budgets_over_limit");
    }
    return out;
  }, [status, payload]);

  useTresoScreen({
    screenId: "budgets",
    subTab: includeArchived ? "archived" : "active",
    realSignals: budgetsSignals,
    dataState: status,
  });

  // Create / Edit dialog state
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingBudget, setEditingBudget] =
    React.useState<EvaluatedBudgetItemDto | null>(null);
  const [initialCategoryIds, setInitialCategoryIds] = React.useState<string[]>(
    [],
  );
  const [formName, setFormName] = React.useState("");
  const [formVisibility, setFormVisibility] =
    React.useState<Visibility>("shared");
  const [formPeriodKind, setFormPeriodKind] =
    React.useState<BudgetPeriodKind>("monthly");
  const [formLimit, setFormLimit] = React.useState("");
  const [formStartsOn, setFormStartsOn] = React.useState<string>(() =>
    firstDayOfCurrentMonth(),
  );
  const [formEndsOn, setFormEndsOn] = React.useState<string>("");
  const [formRollover, setFormRollover] = React.useState(false);
  const [formThreshold80, setFormThreshold80] = React.useState(true);
  const [formThreshold100, setFormThreshold100] = React.useState(true);
  const [formCategoryIds, setFormCategoryIds] = React.useState<string[]>([]);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const supersededProposalIdRef = React.useRef<string | null>(null);

  const loadData = React.useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    setRecalculating(false);
    setStatus("loading");
    setActionError(null);
    try {
      const qs = new URLSearchParams({
        view,
        date,
        includeArchived: includeArchived ? "true" : "false",
      });

      const fetchEvaluatedBudgets = async (): Promise<Response> => {
        try {
          const csrfToken = await fetchCsrfToken(controller.signal);
          const evalRes = await fetch("/api/v1/budgets/evaluate", {
            method: "POST",
            credentials: "include",
            signal: controller.signal,
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("budget-load"),
            },
            body: JSON.stringify({
              view,
              date,
              includeArchived,
            }),
          });
          if (evalRes.status === 403) {
            const errClone = (await evalRes
              .clone()
              .json()
              .catch(() => ({}))) as { code?: string };
            if (errClone.code === "MODULE_DISABLED") {
              return evalRes;
            }
            // Viewer or read:budgets-only caller: fall back cleanly to strictly read-only GET
            return fetch(`/api/v1/budgets?${qs.toString()}`, {
              credentials: "include",
              signal: controller.signal,
            });
          }
          return evalRes;
        } catch (err) {
          if (controller.signal.aborted) {
            throw err;
          }
          // Fall back to strictly read-only GET if CSRF endpoint is unavailable
          return fetch(`/api/v1/budgets?${qs.toString()}`, {
            credentials: "include",
            signal: controller.signal,
          });
        }
      };

      const catsQs = new URLSearchParams({
        kind: "expense",
        includeArchived: "true",
        view,
      });

      const [budgetsRes, catsRes] = await Promise.all([
        fetchEvaluatedBudgets(),
        fetch(`/api/v1/categories?${catsQs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        }),
      ]);

      if (controller.signal.aborted || reqSeqRef.current !== seq) {
        return;
      }

      if (budgetsRes.status === 403) {
        const errBody = (await budgetsRes.json().catch(() => ({}))) as {
          code?: string;
        };
        if (controller.signal.aborted || reqSeqRef.current !== seq) {
          return;
        }
        if (errBody.code === "MODULE_DISABLED") {
          setStatus("disabled");
          return;
        }
      }

      if (!budgetsRes.ok || !catsRes.ok) {
        setStatus("error");
        return;
      }

      const [budgetsJson, catsJson] = (await Promise.all([
        budgetsRes.json(),
        catsRes.json(),
      ])) as [
        BudgetsEvaluationPayloadDto,
        { categories: CategoryItemDto[] },
      ];

      if (controller.signal.aborted || reqSeqRef.current !== seq) {
        return;
      }

      setPayload(budgetsJson);
      setCategories(catsJson.categories);
      setStatus("ready");
    } catch {
      if (controller.signal.aborted || reqSeqRef.current !== seq) {
        return;
      }
      setStatus("error");
    }
  }, [view, date, includeArchived]);

  // Immediately clear stale budget rows/alerts when view changes
  React.useEffect(() => {
    setPayload(null);
    setCategories([]);
  }, [view]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const mapServerError = React.useCallback(
    (statusCode: number, code?: string): string => {
      if (code === "MODULE_DISABLED") return t("budgets.errors.moduleDisabled");
      if (statusCode === 403) return t("budgets.errors.forbidden");
      if (code === "REVISION_CONFLICT") {
        return t("budgets.errors.revisionConflict");
      }
      if (code === "BUDGET_CATEGORY_OVERLAP") {
        return t("budgets.errors.categoryOverlap");
      }
      if (code === "INVALID_BUDGET_CATEGORY_KIND") {
        return t("budgets.errors.categoryKind");
      }
      if (code === "CATEGORY_ARCHIVED") {
        return t("budgets.errors.categoryArchived");
      }
      if (code === "INVALID_BUDGET_DATES") {
        return t("budgets.errors.datesInvalid");
      }
      if (code === "INVALID_BUDGET_LIMIT") {
        return t("budgets.errors.invalidLimit", {
          currency: baseCurrency,
          scale,
        });
      }
      if (code === "BUDGET_CATEGORIES_REQUIRED") {
        return t("budgets.errors.categoriesRequired");
      }
      if (code === "INVALID_BUDGET_THRESHOLDS") {
        return t("budgets.errors.thresholdsRequired");
      }
      return t("budgets.errors.generic");
    },
    [t, baseCurrency, scale],
  );

  const expenseCategoriesInFormScope = React.useMemo(() => {
    const attachedIds = new Set(editingBudget?.categoryIds ?? []);
    return categories.filter(
      (c) =>
        c.kind === "expense" &&
        c.visibility === formVisibility &&
        (c.archivedAt === null || attachedIds.has(c.id)),
    );
  }, [categories, formVisibility, editingBudget]);

  const formCategoriesById = React.useMemo(
    () => new Map(expenseCategoriesInFormScope.map((c) => [c.id, c])),
    [expenseCategoriesInFormScope],
  );

  const groupedFormCategories = React.useMemo(() => {
    const roots = expenseCategoriesInFormScope
      .filter((c) => c.parentCategoryId === null)
      .sort((a, b) => a.name.localeCompare(b.name));
    const childrenMap = new Map<string, CategoryItemDto[]>();
    for (const c of expenseCategoriesInFormScope) {
      if (c.parentCategoryId !== null) {
        const list = childrenMap.get(c.parentCategoryId) ?? [];
        list.push(c);
        childrenMap.set(c.parentCategoryId, list);
      }
    }
    const ordered: Array<{ readonly cat: CategoryItemDto; readonly isChild: boolean }> = [];
    for (const root of roots) {
      ordered.push({ cat: root, isChild: false });
      const kids = (childrenMap.get(root.id) ?? []).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const kid of kids) {
        ordered.push({ cat: kid, isChild: true });
      }
    }
    // Include any orphan subcategories if their parent was archived
    const seen = new Set(ordered.map((o) => o.cat.id));
    for (const c of expenseCategoriesInFormScope) {
      if (!seen.has(c.id)) {
        ordered.push({ cat: c, isChild: c.parentCategoryId !== null });
      }
    }
    return ordered;
  }, [expenseCategoriesInFormScope]);

  const openCreateDialog = () => {
    setEditingBudget(null);
    setInitialCategoryIds([]);
    setFormName("");
    setFormVisibility(view === "mine" ? "private" : "shared");
    setFormPeriodKind("monthly");
    setFormLimit("");
    setFormStartsOn(`${date.slice(0, 7)}-01`);
    setFormEndsOn("");
    setFormRollover(false);
    setFormThreshold80(true);
    setFormThreshold100(true);
    setFormCategoryIds([]);
    setFormError(null);
    supersededProposalIdRef.current = null;
    setDialogOpen(true);
  };

  React.useEffect(() => {
    if (!prefillProposal || status !== "ready") return;
    const prefill = buildBudgetPrefillFromProposal(
      prefillProposal,
      baseCurrency,
    );
    if (!prefill) return;
    setEditingBudget(null);
    setInitialCategoryIds([]);
    setFormName(prefill.name);
    setFormVisibility(prefill.visibility);
    setFormPeriodKind("monthly");
    setFormLimit(prefill.limitDecimal);
    setFormStartsOn(prefill.startsOn);
    setFormEndsOn("");
    setFormRollover(false);
    setFormThreshold80(true);
    setFormThreshold100(true);
    setFormCategoryIds([prefill.categoryId]);
    setFormError(null);
    supersededProposalIdRef.current = prefill.proposalId;
    setDialogOpen(true);
    onPrefillProposalConsumed?.();
  }, [prefillProposal, status, baseCurrency, onPrefillProposalConsumed]);

  const openEditDialog = (item: EvaluatedBudgetItemDto) => {
    setEditingBudget(item);
    setInitialCategoryIds([...item.categoryIds]);
    setFormName(item.name);
    setFormVisibility(item.visibility);
    setFormPeriodKind(item.periodKind);
    setFormLimit(formatMinorDecimal(BigInt(item.limitMinor), baseCurrency));
    setFormStartsOn(item.startsOn);
    setFormEndsOn(item.endsOn ?? "");
    setFormRollover(item.rollover);
    setFormThreshold80(item.alertThresholds.includes(80));
    setFormThreshold100(item.alertThresholds.includes(100));
    setFormCategoryIds([...item.categoryIds]);
    setFormError(null);
    supersededProposalIdRef.current = null;
    setDialogOpen(true);
  };

  const toggleFormCategory = (catId: string) => {
    setFormError(null);
    setFormCategoryIds((prev) => {
      if (prev.includes(catId)) {
        return prev.filter((id) => id !== catId);
      }
      const nextSet = new Set(prev);
      if (hasParentChildConflict(catId, nextSet, formCategoriesById)) {
        setFormError(t("budgets.errors.categoryOverlap"));
        return prev;
      }
      return [...prev, catId];
    });
  };

  const handleRecalculate = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    setRecalculating(true);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      const res = await fetch("/api/v1/budgets/evaluate", {
        method: "POST",
        credentials: "include",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("budget-eval"),
        },
        body: JSON.stringify({
          view,
          date,
          includeArchived,
        }),
      });
      if (controller.signal.aborted || reqSeqRef.current !== seq) {
        return;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (controller.signal.aborted || reqSeqRef.current !== seq) {
          return;
        }
        if (res.status === 403 && errBody.code === "MODULE_DISABLED") {
          setStatus("disabled");
          return;
        }
        setStatus((prev) =>
          prev === "loading" ? (payload ? "ready" : "error") : prev,
        );
        setActionError(mapServerError(res.status, errBody.code));
        return;
      }
      const data = (await res.json()) as BudgetsEvaluationPayloadDto;
      if (controller.signal.aborted || reqSeqRef.current !== seq) {
        return;
      }
      setPayload(data);
      setStatus("ready");
    } catch {
      if (controller.signal.aborted || reqSeqRef.current !== seq) {
        return;
      }
      setStatus((prev) =>
        prev === "loading" ? (payload ? "ready" : "error") : prev,
      );
      setActionError(t("budgets.errors.generic"));
    } finally {
      if (reqSeqRef.current === seq) {
        setRecalculating(false);
      }
    }
  };

  const handleSubmitForm = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);

    const trimmedName = formName.trim();
    if (trimmedName.length < 1 || trimmedName.length > 120) {
      setFormError(t("budgets.errors.nameRequired"));
      return;
    }

    let limitMinor: bigint;
    try {
      limitMinor = minor(normalizeDecimalInput(formLimit), baseCurrency);
    } catch {
      setFormError(
        t("budgets.errors.invalidLimit", { currency: baseCurrency, scale }),
      );
      return;
    }
    if (limitMinor <= 0n) {
      setFormError(
        t("budgets.errors.invalidLimit", { currency: baseCurrency, scale }),
      );
      return;
    }

    if (!formStartsOn) {
      setFormError(t("budgets.errors.datesInvalid"));
      return;
    }
    const endsOnTrimmed = formEndsOn.trim();
    if (formPeriodKind === "custom") {
      if (!endsOnTrimmed || endsOnTrimmed <= formStartsOn) {
        setFormError(t("budgets.errors.datesInvalid"));
        return;
      }
    } else if (endsOnTrimmed && endsOnTrimmed <= formStartsOn) {
      setFormError(t("budgets.errors.datesInvalid"));
      return;
    }

    const thresholds: BudgetThreshold[] = [];
    if (formThreshold80) thresholds.push(80);
    if (formThreshold100) thresholds.push(100);
    if (thresholds.length === 0) {
      setFormError(t("budgets.errors.thresholdsRequired"));
      return;
    }

    if (formCategoryIds.length === 0) {
      setFormError(t("budgets.errors.categoriesRequired"));
      return;
    }

    setSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const url = editingBudget
        ? `/api/v1/budgets/${editingBudget.id}`
        : "/api/v1/budgets";
      const method = editingBudget ? "PATCH" : "POST";
      const categoriesChanged =
        editingBudget === null ||
        !sameIdSet(formCategoryIds, initialCategoryIds);
      const bodyPayload = editingBudget
        ? {
            revision: editingBudget.revision,
            name: trimmedName,
            periodKind: formPeriodKind,
            limitMinor: limitMinor.toString(10),
            rollover: formRollover,
            startsOn: formStartsOn,
            endsOn: endsOnTrimmed || null,
            thresholds,
            ...(categoriesChanged ? { categoryIds: formCategoryIds } : {}),
          }
        : {
            name: trimmedName,
            visibility: formVisibility,
            periodKind: formPeriodKind,
            limitMinor: limitMinor.toString(10),
            rollover: formRollover,
            startsOn: formStartsOn,
            endsOn: endsOnTrimmed || null,
            thresholds,
            categoryIds: formCategoryIds,
          };

      const res = await fetch(url, {
        method,
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("budget-save"),
        },
        body: JSON.stringify(bodyPayload),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setFormError(mapServerError(res.status, errBody.code));
        return;
      }

      setDialogOpen(false);
      if (!editingBudget && supersededProposalIdRef.current) {
        const toSupersede = supersededProposalIdRef.current;
        supersededProposalIdRef.current = null;
        await supersedeProposalAfterManualSave(toSupersede, {
          proposalKind: "propose_budget",
        });
      }
      await loadData();
    } catch {
      setFormError(t("budgets.errors.generic"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleArchive = async (item: EvaluatedBudgetItemDto) => {
    setBusyId(item.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/budgets/${item.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("budget-archive"),
        },
        body: JSON.stringify({
          revision: item.revision,
          archived: item.archivedAt === null,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapServerError(res.status, errBody.code));
        return;
      }
      await loadData();
    } catch {
      setActionError(t("budgets.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const [pendingDeleteBudget, setPendingDeleteBudget] =
    React.useState<EvaluatedBudgetItemDto | null>(null);

  const handleDelete = async (item: EvaluatedBudgetItemDto) => {
    setBusyId(item.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/budgets/${item.id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("budget-delete"),
        },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapServerError(res.status, errBody.code));
        return;
      }
      await loadData();
    } catch {
      setActionError(t("budgets.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const handleAcknowledgeAlert = async (alert: BudgetAlertItemDto) => {
    setBusyId(alert.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/budgets/alerts/${alert.id}/ack`, {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("budget-ack"),
        },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapServerError(res.status, errBody.code));
        return;
      }
      await loadData();
    } catch {
      setActionError(t("budgets.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const summary = React.useMemo(() => {
    const active = (payload?.budgets ?? []).filter(
      (b) => b.archivedAt === null && b.activeInPeriod,
    );
    let planned = 0n;
    let effective = 0n;
    let spent = 0n;
    for (const item of active) {
      planned += BigInt(item.limitMinor);
      effective += BigInt(item.effectiveLimitMinor);
      spent += BigInt(item.spentMinor);
    }
    const left = effective - spent;
    const unackedAlerts = (payload?.alerts ?? []).filter(
      (a) => a.acknowledgedAt === null,
    ).length;
    return { planned, effective, spent, left, unackedAlerts };
  }, [payload]);

  const effectiveCurrency = payload?.baseCurrency ?? baseCurrency;

  if (status === "disabled") {
    return (
      <StatePanel
        state="empty"
        testId="budgets-module-disabled"
        title={t("budgets.disabledTitle")}
        description={t("budgets.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("budgets.enableModuleAction")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-6" data-testid="budgets-page">
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Target
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-heading text-2xl font-extrabold tracking-tight">
              {t("budgets.title")}
            </h1>
          </div>
          <p className="tr-muted max-w-3xl text-sm leading-relaxed">
            {t("budgets.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleRecalculate()}
            disabled={recalculating || status === "loading"}
            data-testid="budgets-recalculate-btn"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {recalculating
              ? t("budgets.recalculating")
              : t("budgets.recalculateButton")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={openCreateDialog}
            data-testid="budgets-add-btn"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t("budgets.addButton")}
          </Button>
        </div>
      </header>

      {/* Controls Bar */}
      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-4">
            {/* Period / Date Controls */}
            <div className="flex flex-wrap items-end gap-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="budgets-date-input"
                  className="tr-muted block text-xs font-semibold uppercase tracking-wide"
                >
                  {t("budgets.dateLabel")}
                </label>
                <input
                  id="budgets-date-input"
                  type="date"
                  value={date}
                  onChange={(e) => {
                    if (e.target.value) setDate(e.target.value);
                  }}
                  className={INPUT_CLASS}
                  data-testid="budgets-date-input"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setDate((prev) => shiftIsoDateByMonths(prev, -1))}
                  aria-label={t("budgets.prevMonth")}
                  data-testid="budgets-prev-month"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setDate(getLocalIsoDate())}
                  data-testid="budgets-today-btn"
                >
                  {t("budgets.todayButton")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setDate((prev) => shiftIsoDateByMonths(prev, 1))}
                  aria-label={t("budgets.nextMonth")}
                  data-testid="budgets-next-month"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </div>

            {/* Show Archived Toggle */}
            <label className="flex items-center gap-2 text-xs font-medium text-[var(--tr-fg-muted)]">
              <Switch
                checked={includeArchived}
                onCheckedChange={(checked) => setIncludeArchived(checked)}
                aria-label={t("budgets.showArchived")}
              />
              <span>{t("budgets.showArchived")}</span>
            </label>
          </div>
        </CardContent>
      </Card>

      {actionError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      )}

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="budgets-loading-state"
          title={t("budgets.loadingTitle")}
          description={t("budgets.loadingDescription")}
        />
      ) : status === "error" || !payload ? (
        <StatePanel
          state="error"
          testId="budgets-error-state"
          title={t("budgets.errorTitle")}
          description={t("budgets.errorDescription")}
          action={
            <Button variant="primary" size="sm" onClick={() => void loadData()}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : (
        <>
          {/* Summary KPI Strip (compact 2-col on mobile, Remaining/Over Budget FIRST) */}
          {payload.budgets.length > 0 && (
            <section
              className="grid grid-cols-2 gap-3 lg:grid-cols-5"
              data-testid="budgets-kpi-strip"
            >
              <Card className="col-span-2 lg:col-span-1">
                <p className="tr-muted flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide">
                  {summary.left < 0n ? (
                    <AlertOctagon
                      className="h-3.5 w-3.5 text-[var(--tr-danger)]"
                      aria-hidden="true"
                    />
                  ) : (
                    <CheckCircle2
                      className="h-3.5 w-3.5 text-[var(--tr-success)]"
                      aria-hidden="true"
                    />
                  )}
                  {summary.left < 0n
                    ? t("budgets.summary.overBudget")
                    : t("budgets.summary.remaining")}
                </p>
                <MoneyAmount
                  as="p"
                  className={`tr-balance-kpi mt-1.5 ${summary.left < 0n ? "text-[var(--tr-danger)]" : ""}`}
                  minor={summary.left < 0n ? -summary.left : summary.left}
                  currency={effectiveCurrency}
                  locale={fmtLocale}
                />
              </Card>

              <Card>
                <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                  {t("budgets.summary.spent")}
                </p>
                <MoneyAmount
                  as="p"
                  className="tr-balance-kpi mt-1.5"
                  minor={summary.spent}
                  currency={effectiveCurrency}
                  locale={fmtLocale}
                />
              </Card>

              <Card>
                <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                  {t("budgets.summary.effective")}
                </p>
                <MoneyAmount
                  as="p"
                  className="tr-balance-kpi mt-1.5"
                  minor={summary.effective}
                  currency={effectiveCurrency}
                  locale={fmtLocale}
                />
              </Card>

              <Card>
                <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                  {t("budgets.summary.planned")}
                </p>
                <MoneyAmount
                  as="p"
                  className="tr-balance-kpi mt-1.5"
                  minor={summary.planned}
                  currency={effectiveCurrency}
                  locale={fmtLocale}
                />
              </Card>

              <Card>
                <p className="tr-muted flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide">
                  <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("budgets.summary.alerts")}
                </p>
                <p className="tr-balance-kpi mt-1.5">{summary.unackedAlerts}</p>
              </Card>
            </section>
          )}

          {/* Period Alerts Panel */}
          {payload.alerts.length > 0 && (
            <Card data-testid="budgets-alerts-panel">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Bell
                    className="h-4 w-4 text-[var(--tr-warn)]"
                    aria-hidden="true"
                  />
                  {t("budgets.alerts.title")}
                </CardTitle>
                <CardDescription>
                  {t("budgets.alerts.description")}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2.5">
                  {payload.alerts.map((alert) => {
                    const is100 = alert.threshold === 100;
                    const spentText = formatMinorString(
                      alert.spentMinor,
                      effectiveCurrency,
                      fmtLocale,
                    );
                    const limitText = formatMinorString(
                      alert.effectiveLimitMinor,
                      effectiveCurrency,
                      fmtLocale,
                    );
                    const limMinor = BigInt(alert.effectiveLimitMinor);
                    const actualBps =
                      limMinor > 0n
                        ? Number((BigInt(alert.spentMinor) * 10000n) / limMinor)
                        : alert.threshold * 100;
                    const actualPctLabel =
                      formatBps(actualBps, fmtLocale) ?? `${alert.threshold}%`;
                    return (
                      <li
                        key={alert.id}
                        className="tr-surface-subtle flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                        data-testid={`budget-alert-${alert.id}`}
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={is100 ? "danger" : "warn"}>
                              {is100 ? (
                                <AlertOctagon
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              ) : (
                                <AlertTriangle
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              )}
                              {t("budgets.alerts.thresholdUsed", {
                                threshold: alert.threshold,
                                percent: actualPctLabel,
                              })}
                            </Badge>
                            <span className="font-semibold text-[var(--tr-fg)]">
                              {alert.budgetName}
                            </span>
                            <Badge variant="outline">{alert.periodKey}</Badge>
                          </div>
                          <p className="tr-muted tr-tabular text-xs">
                            {t("budgets.alerts.details", {
                              spent: spentText,
                              limit: limitText,
                              period: alert.periodKey,
                            })}
                          </p>
                        </div>

                        <div>
                          {alert.acknowledgedAt ? (
                            <Badge variant="default">
                              <Check className="h-3 w-3" aria-hidden="true" />
                              {t("budgets.alerts.acknowledged")}
                            </Badge>
                          ) : (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busyId === alert.id}
                              onClick={() => void handleAcknowledgeAlert(alert)}
                              data-testid={`ack-alert-${alert.id}`}
                            >
                              <Check className="h-3.5 w-3.5" aria-hidden="true" />
                              {t("budgets.alerts.acknowledge")}
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </CardContent>
            </Card>
          )}

          {/* Budget Cards List (at-risk & exceeded sorted first) */}
          {payload.budgets.length === 0 ? (
            <StatePanel
              state="empty"
              testId="budgets-empty-state"
              title={t("budgets.emptyTitle")}
              description={t("budgets.emptyDescription")}
              action={
                <Button variant="primary" size="sm" onClick={openCreateDialog}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  {t("budgets.createFirst")}
                </Button>
              }
            />
          ) : (
            <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {[...payload.budgets]
                .sort((a, b) => {
                  const aRisk = a.activeInPeriod ? a.usedPercentBps : -1;
                  const bRisk = b.activeInPeriod ? b.usedPercentBps : -1;
                  return bRisk - aRisk;
                })
                .map((item) => {
                const leftMinor = BigInt(item.leftMinor);
                const carryMinor = BigInt(item.carryMinor);
                const isOver =
                  item.activeInPeriod &&
                  (leftMinor < 0n || item.thresholds.includes(100));
                const isWarn =
                  item.activeInPeriod &&
                  !isOver &&
                  item.thresholds.includes(80);
                const progressVariant = isOver
                  ? "tr-progress-danger"
                  : isWarn
                    ? "tr-progress-warn"
                    : "";
                const clampedBps = item.activeInPeriod
                  ? Math.min(Math.max(item.usedPercentBps, 0), 10000)
                  : 0;
                const percentLabel =
                  formatBps(item.activeInPeriod ? item.usedPercentBps : 0, fmtLocale) ??
                  "0%";
                const hasRootCategory = item.categories.some(
                  (c) => c.parentCategoryId === null,
                );

                return (
                  <Card
                    key={item.id}
                    as="article"
                    data-testid={`budget-card-${item.id}`}
                  >
                    <CardHeader className="mb-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <CardTitle>{item.name}</CardTitle>
                            {!item.activeInPeriod ? null : isOver ? (
                              <Badge variant="danger">
                                <AlertOctagon
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                                {t("budgets.card.status100")}
                              </Badge>
                            ) : isWarn ? (
                              <Badge variant="warn">
                                <AlertTriangle
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                                {t("budgets.card.statusWarnPct", {
                                  percent: percentLabel,
                                })}
                              </Badge>
                            ) : (
                              <Badge variant="accent">
                                <CheckCircle2
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                                {t("budgets.card.statusOk")}
                              </Badge>
                            )}
                          </div>
                          <CardDescription className="flex flex-wrap items-center gap-1.5">
                            <CalendarRange
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>
                              {t("budgets.card.periodRange", {
                                key: item.periodKey,
                                from: item.periodFrom,
                                to: item.periodTo,
                              })}
                            </span>
                          </CardDescription>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">
                            {t(`budgets.periods.${item.periodKind}`)}
                          </Badge>
                          <Badge variant="default">
                            {item.visibility === "private" ? (
                              <Lock className="h-3 w-3" aria-hidden="true" />
                            ) : (
                              <Users className="h-3 w-3" aria-hidden="true" />
                            )}
                            {t(`accounts.scopes.${item.visibility}`)}
                          </Badge>
                          {item.rollover && (
                            <Badge variant="accent">
                              <Repeat className="h-3 w-3" aria-hidden="true" />
                              {t("budgets.card.rolloverBadge")}
                            </Badge>
                          )}
                          {item.archivedAt && (
                            <Badge variant="outline">
                              {t("budgets.card.archivedBadge")}
                            </Badge>
                          )}
                          {!item.activeInPeriod && (
                            <Badge variant="warn">
                              {t("budgets.card.inactivePeriodBadge")}
                            </Badge>
                          )}
                        </div>
                      </div>
                    </CardHeader>

                    <CardContent className="space-y-4">
                      {/* Covered categories */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.categories.map((cat) => (
                          <Badge key={cat.id} variant="default">
                            {cat.name}
                          </Badge>
                        ))}
                        {hasRootCategory && (
                          <span className="tr-muted text-[11px]">
                            ({t("budgets.card.includesSubcategories")})
                          </span>
                        )}
                      </div>

                      {/* Native CSP-safe <progress> bar */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs font-semibold">
                          <span className="tr-muted">
                            {t("budgets.card.spent")}
                          </span>
                          <span className="tr-tabular text-[var(--tr-fg)]">
                            {percentLabel}
                          </span>
                        </div>
                        <progress
                          className={`tr-progress ${progressVariant}`}
                          value={clampedBps}
                          max={10000}
                          aria-label={t("budgets.card.progressAria", {
                            name: item.name,
                            percent: percentLabel,
                          })}
                        />
                      </div>

                      {/* Plan / Carryover / Spent / Remaining grid */}
                      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        <div className="tr-surface-subtle p-2.5">
                          <dt className="tr-muted text-[11px] font-semibold uppercase tracking-wide">
                            {t("budgets.card.plan")}
                          </dt>
                          <MoneyAmount
                            as="dd"
                            className="tr-tabular mt-1 text-sm font-bold text-[var(--tr-fg)]"
                          >
                            {formatMinorString(
                              item.limitMinor,
                              effectiveCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>

                        <div className="tr-surface-subtle p-2.5">
                          <dt className="tr-muted text-[11px] font-semibold uppercase tracking-wide">
                            {t("budgets.card.carry")}
                          </dt>
                          <MoneyAmount
                            as="dd"
                            className="tr-tabular mt-1 text-sm font-bold text-[var(--tr-fg)]"
                          >
                            {carryMinor > 0n
                              ? formatMinorString(
                                  item.carryMinor,
                                  effectiveCurrency,
                                  fmtLocale,
                                  { signed: true },
                                )
                              : formatMoney(
                                  { minor: 0n, currency: effectiveCurrency },
                                  fmtLocale,
                                )}
                          </MoneyAmount>
                        </div>

                        <div className="tr-surface-subtle p-2.5">
                          <dt className="tr-muted text-[11px] font-semibold uppercase tracking-wide">
                            {t("budgets.card.spent")}
                          </dt>
                          <MoneyAmount
                            as="dd"
                            className="tr-tabular mt-1 text-sm font-bold text-[var(--tr-fg)]"
                          >
                            {formatMinorString(
                              item.spentMinor,
                              effectiveCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </div>

                        <div className="tr-surface-subtle p-2.5">
                          <dt className="tr-muted flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide">
                            {leftMinor < 0n ? (
                              <AlertOctagon
                                className="h-3 w-3 text-[var(--tr-danger)]"
                                aria-hidden="true"
                              />
                            ) : (
                              <CheckCircle2
                                className="h-3 w-3 text-[var(--tr-success)]"
                                aria-hidden="true"
                              />
                            )}
                            {leftMinor < 0n
                              ? t("budgets.card.overBudget")
                              : t("budgets.card.remaining")}
                          </dt>
                          <MoneyAmount
                            as="dd"
                            className="tr-tabular mt-1 text-sm font-bold text-[var(--tr-fg)]"
                            minor={leftMinor < 0n ? -leftMinor : leftMinor}
                            currency={effectiveCurrency}
                            locale={fmtLocale}
                          />
                        </div>
                      </dl>

                      {/* Actions */}
                      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--tr-border)] pt-3">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openEditDialog(item)}
                          disabled={busyId === item.id}
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("budgets.card.edit")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void handleToggleArchive(item)}
                          disabled={busyId === item.id}
                        >
                          {item.archivedAt ? (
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
                          {item.archivedAt
                            ? t("budgets.card.restore")
                            : t("budgets.card.archive")}
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          data-testid={`budget-delete-btn-${item.id}`}
                          onClick={() => setPendingDeleteBudget(item)}
                          disabled={busyId === item.id}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("budgets.card.delete")}
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </section>
          )}

          {/* Typical spend with/without projects comparison (below budgets so primary budget status appears first) */}
          {projectsEnabled && typicalComparison && (
            <Card data-testid="budgets-projects-typical-comparison">
              <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
                <div>
                  <CardTitle className="text-base">
                    {t("projects.typical.title")}
                  </CardTitle>
                  <CardDescription>
                    {t("projects.typical.description")}
                  </CardDescription>
                </div>
                {onOpenProjects && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onOpenProjects}
                    data-testid="budgets-open-projects-btn"
                  >
                    {t("projects.openProjectsButton")}
                  </Button>
                )}
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <p className="tr-muted text-xs font-medium">
                    {t("projects.typical.withoutExcluded")}
                  </p>
                  <MoneyAmount as="p" className="mt-1 text-base font-semibold">
                    {typicalComparison.withoutMinor !== null
                      ? formatMoney(
                          {
                            minor: BigInt(typicalComparison.withoutMinor),
                            currency: typicalComparison.baseCurrency,
                          },
                          fmtLocale,
                        )
                      : t("projects.kpi.incompleteValue")}
                  </MoneyAmount>
                </div>
                <div>
                  <p className="tr-muted text-xs font-medium">
                    {t("projects.typical.withProjects")}
                  </p>
                  <MoneyAmount as="p" className="mt-1 text-base font-semibold">
                    {typicalComparison.withMinor !== null
                      ? formatMoney(
                          {
                            minor: BigInt(typicalComparison.withMinor),
                            currency: typicalComparison.baseCurrency,
                          },
                          fmtLocale,
                        )
                      : t("projects.kpi.incompleteValue")}
                  </MoneyAmount>
                </div>
                <div>
                  <p className="tr-muted text-xs font-medium">
                    {t("projects.typical.delta")}
                  </p>
                  <MoneyAmount as="p" className="mt-1 text-base font-semibold">
                    {typicalComparison.deltaMinor !== null
                      ? formatMoney(
                          {
                            minor: BigInt(typicalComparison.deltaMinor),
                            currency: typicalComparison.baseCurrency,
                          },
                          fmtLocale,
                        )
                      : "—"}
                  </MoneyAmount>
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}

      {/* Create / Edit Budget Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingBudget
                ? t("budgets.dialog.editTitle")
                : t("budgets.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingBudget
                ? t("budgets.dialog.editDescription")
                : t("budgets.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(e) => void handleSubmitForm(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="budget-name-input"
                className="block text-xs font-semibold text-[var(--tr-fg)]"
              >
                {t("budgets.dialog.nameLabel")}
              </label>
              <input
                id="budget-name-input"
                type="text"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder={t("budgets.dialog.namePlaceholder")}
                maxLength={120}
                required
                className={INPUT_CLASS}
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="budget-scope-select"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("budgets.dialog.scopeLabel")}
                </label>
                <Select
                  value={formVisibility}
                  disabled={editingBudget !== null}
                  onValueChange={(val) => {
                    setFormVisibility(val as Visibility);
                    setFormCategoryIds([]);
                    setFormError(null);
                  }}
                >
                  <SelectTrigger id="budget-scope-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="shared">
                        {t("accounts.scopes.shared")}
                      </SelectItem>
                      <SelectItem value="private">
                        {t("accounts.scopes.private")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
                {editingBudget && (
                  <p className="tr-muted text-[11px]">
                    {t("budgets.dialog.scopeImmutableHint")}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="budget-period-select"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("budgets.dialog.periodKindLabel")}
                </label>
                <Select
                  value={formPeriodKind}
                  onValueChange={(val) =>
                    setFormPeriodKind(val as BudgetPeriodKind)
                  }
                >
                  <SelectTrigger id="budget-period-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {BUDGET_PERIOD_KINDS.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {t(`budgets.periods.${kind}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="budget-limit-input"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("budgets.dialog.limitLabel", {
                    currency: effectiveCurrency,
                  })}
                </label>
                <input
                  id="budget-limit-input"
                  type="text"
                  inputMode="decimal"
                  value={formLimit}
                  onChange={(e) => setFormLimit(e.target.value)}
                  placeholder={t("budgets.dialog.limitPlaceholder")}
                  required
                  className={`${INPUT_CLASS} tr-tabular`}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="budget-starts-input"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("budgets.dialog.startsOnLabel")}
                </label>
                <input
                  id="budget-starts-input"
                  type="date"
                  value={formStartsOn}
                  onChange={(e) => setFormStartsOn(e.target.value)}
                  required
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="budget-ends-input"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("budgets.dialog.endsOnLabel")}
                </label>
                <input
                  id="budget-ends-input"
                  type="date"
                  value={formEndsOn}
                  onChange={(e) => setFormEndsOn(e.target.value)}
                  required={formPeriodKind === "custom"}
                  className={INPUT_CLASS}
                />
              </div>
            </div>
            <p className="tr-muted text-[11px]">
              {t("budgets.dialog.endsOnOptionalHint")}
            </p>

            {/* Rollover toggle */}
            <div className="tr-surface-subtle flex items-start justify-between gap-3 p-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("budgets.dialog.rolloverLabel")}
                </p>
                <p className="tr-muted text-[11px] leading-relaxed">
                  {t("budgets.dialog.rolloverHint")}
                </p>
              </div>
              <Switch
                checked={formRollover}
                onCheckedChange={(checked) => setFormRollover(checked)}
                aria-label={t("budgets.dialog.rolloverLabel")}
              />
            </div>

            {/* Alert Thresholds */}
            <div className="space-y-2">
              <span className="block text-xs font-semibold text-[var(--tr-fg)]">
                {t("budgets.dialog.thresholdsLabel")}
              </span>
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-2 text-xs text-[var(--tr-fg)]">
                  <input
                    type="checkbox"
                    checked={formThreshold80}
                    onChange={(e) => setFormThreshold80(e.target.checked)}
                  />
                  <span>{t("budgets.dialog.threshold80Option")}</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-[var(--tr-fg)]">
                  <input
                    type="checkbox"
                    checked={formThreshold100}
                    onChange={(e) => setFormThreshold100(e.target.checked)}
                  />
                  <span>{t("budgets.dialog.threshold100Option")}</span>
                </label>
              </div>
            </div>

            {/* Multi-category selector with parent+child overlap protection */}
            <div className="space-y-2">
              <span className="block text-xs font-semibold text-[var(--tr-fg)]">
                {t("budgets.dialog.categoriesLabel")}
              </span>

              {groupedFormCategories.length === 0 ? (
                <div className="tr-surface-subtle space-y-2 p-3 text-xs">
                  <p className="tr-muted">
                    {t("budgets.dialog.categoriesEmpty")}
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setDialogOpen(false);
                      onOpenRules();
                    }}
                  >
                    {t("budgets.dialog.openCategoriesAction")}
                  </Button>
                </div>
              ) : (
                <div className="max-h-48 space-y-1 overflow-y-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-2">
                  {groupedFormCategories.map(({ cat, isChild }) => {
                    const selected = formCategoryIds.includes(cat.id);
                    const isArchivedCat = cat.archivedAt !== null;
                    const selectedSet = new Set(formCategoryIds);
                    const blockedByOverlap =
                      !selected &&
                      hasParentChildConflict(
                        cat.id,
                        selectedSet,
                        formCategoriesById,
                      );
                    return (
                      <label
                        key={cat.id}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-[calc(var(--tr-radius-sm)-2px)] px-2.5 py-1.5 text-xs transition ${
                          selected
                            ? "bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)] font-semibold"
                            : blockedByOverlap
                              ? "opacity-55"
                              : "hover:bg-[var(--tr-surface-2)]"
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={selected}
                            disabled={isArchivedCat && !selected}
                            onChange={() => toggleFormCategory(cat.id)}
                          />
                          {isChild && (
                            <CornerDownRight
                              className="h-3 w-3 shrink-0 opacity-70"
                              aria-hidden="true"
                            />
                          )}
                          <span>{cat.name}</span>
                          {isArchivedCat && (
                            <Badge variant="outline">
                              {t("budgets.dialog.archivedCategoryBadge")}
                            </Badge>
                          )}
                        </span>
                        {blockedByOverlap && (
                          <span className="tr-muted text-[10px]">
                            {t("budgets.dialog.overlapBlockedHint")}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {formError && (
              <p
                role="alert"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                {formError}
              </p>
            )}

            <DialogFooter>
              <DialogClose asChild>
                <Button variant="secondary" size="sm" disabled={submitting}>
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button type="submit" variant="primary" size="sm" disabled={submitting}>
                {submitting
                  ? t("budgets.dialog.submitting")
                  : editingBudget
                    ? t("budgets.dialog.submitEdit")
                    : t("budgets.dialog.submitCreate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingDeleteBudget !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteBudget(null);
        }}
        testId="budget-delete-confirm-dialog"
        confirmTestId="budget-delete-confirm-btn"
        cancelTestId="budget-delete-cancel-btn"
        title={t("confirm.budgetDeleteTitle", {
          name: pendingDeleteBudget?.name ?? "",
        })}
        description={t("confirm.budgetDeleteDesc")}
        confirmLabel={t("budgets.card.delete")}
        confirmingLabel={t("confirm.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={pendingDeleteBudget !== null && busyId === pendingDeleteBudget.id}
        secondaryAction={
          pendingDeleteBudget && !pendingDeleteBudget.archivedAt
            ? {
                label: t("confirm.budgetArchiveInstead"),
                testId: "budget-archive-instead-btn",
                onClick: () => {
                  const target = pendingDeleteBudget;
                  setPendingDeleteBudget(null);
                  void handleToggleArchive(target);
                },
              }
            : undefined
        }
        onConfirm={async () => {
          if (!pendingDeleteBudget) return;
          const target = pendingDeleteBudget;
          await handleDelete(target);
          setPendingDeleteBudget(null);
        }}
      />
    </div>
  );
}
