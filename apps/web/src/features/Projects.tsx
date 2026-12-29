import {
  formatMinorDecimal,
  minor,
  PROJECT_STATUSES,
  type ProjectLifecycleStatus,
  SUPPORTED_CURRENCIES,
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  ConfirmDestructiveDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  MoneyAmount,
  StatePanel,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  FileText,
  FolderKanban,
  HelpCircle,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface ProjectSummaryDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly icon: string | null;
  readonly color: string | null;
  readonly startsOn: string | null;
  readonly endsOn: string | null;
  readonly currency: string;
  readonly budgetMinor: string;
  readonly status: ProjectLifecycleStatus;
  readonly assetId: string | null;
  readonly excludeTypical: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
}

interface ProjectStatusPayload {
  readonly project: ProjectSummaryDto;
  readonly report: {
    readonly value: {
      readonly spent: string;
      readonly planned: string;
      readonly received: string;
      readonly expected: string;
      readonly remaining: string;
      readonly estimate: string;
      readonly baseSpent: string;
    } | null;
    readonly period: { readonly from: string; readonly to: string };
    readonly currency: string;
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly sources: readonly {
      readonly id: string;
      readonly day: string;
      readonly version: string;
    }[];
    readonly asOf: string;
    readonly version: string;
    readonly assumptions: readonly string[];
  };
  readonly actualSummary: {
    readonly spentMinor: string;
    readonly receivedMinor: string;
    readonly remainingMinor: string;
    readonly baseSpentMinor: string;
    readonly baseReceivedMinor: string;
    readonly baseCurrency: string;
  };
  readonly categoryOverruns: readonly {
    readonly categoryId: string;
    readonly categoryName: string;
    readonly limitMinor: string;
    readonly spentMinor: string;
    readonly receivedMinor: string;
    readonly netSpentMinor: string;
    readonly overrunMinor: string;
    readonly isOverrun: boolean;
  }[];
  readonly topExpenses: readonly {
    readonly partId: string;
    readonly label: string;
    readonly occurredOn: string;
    readonly originalMinor: string;
    readonly originalCurrency: string;
    readonly projectMinor: string;
    readonly projectCurrency: string;
    readonly baseMinor: string;
    readonly baseCurrency: string;
    readonly projectFxSource: string | null;
  }[];
  readonly parts: readonly {
    readonly id: string;
    readonly partKind:
      | "expense"
      | "refund"
      | "planned_expense"
      | "expected_refund";
    readonly transactionId: string | null;
    readonly label: string | null;
    readonly occurredOn: string;
    readonly originalMinor: string;
    readonly originalCurrency: string;
    readonly projectMinor: string | null;
    readonly projectFxSource: string | null;
    readonly scenarioFxSource: string | null;
    readonly revision: string;
  }[];
  readonly documents: readonly {
    readonly id: string;
    readonly documentId: string;
    readonly originalFilename: string | null;
    readonly docType: string;
  }[];
}

interface TypicalSpendPayload {
  readonly view: View;
  readonly period: { readonly from: string; readonly to: string };
  readonly baseCurrency: string;
  readonly withoutExcludedProjects: {
    readonly value: string | null;
    readonly complete: boolean;
  };
  readonly withProjects: {
    readonly value: string | null;
    readonly complete: boolean;
  };
  readonly excludedProjectsDeltaMinor: string | null;
}

export interface ProjectsProps {
  readonly baseCurrency: string;
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly onOpenSetup?: () => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function formatProjectFxSource(
  source: string | null | undefined,
  t: (key: string) => string,
): string {
  if (!source) return "—";
  const normalized = source.trim().toLowerCase();
  if (normalized === "identity") {
    return t("projects.fxSources.identity");
  }
  if (normalized === "scenario:user") {
    return t("projects.fxSources.scenarioUser");
  }
  return source;
}

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) throw new Error("CSRF_FAILED");
  const json = (await res.json()) as { csrfToken: string };
  return json.csrfToken;
}

function parsePositiveDecimalRatio(
  text: string,
): { readonly rateN: string; readonly rateD: string } | null {
  const cleaned = text.trim().replace(",", ".");
  const match = /^(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) return null;
  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  const digits = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (!digits) return null;
  const denom = `1${"0".repeat(fracPart.length)}`;
  return { rateN: digits, rateD: denom };
}

function getCurrentMonthPeriod(): { readonly from: string; readonly to: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const from = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`;
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const to = `${String(nextY).padStart(4, "0")}-${String(nextM).padStart(2, "0")}-01`;
  return { from, to };
}

export function Projects({
  baseCurrency,
  locale,
  view = "all",
}: ProjectsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [projects, setProjects] = React.useState<readonly ProjectSummaryDto[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<ProjectStatusPayload | null>(null);
  const [typical, setTypical] = React.useState<TypicalSpendPayload | null>(null);
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [provenanceOpen, setProvenanceOpen] = React.useState(false);
  const [partsFilter, setPartsFilter] = React.useState<
    "all" | "largest" | "planned"
  >("all");

  const projectSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || !detail) return [];
    const out: TresoSignalId[] = [];
    if (!detail.report.complete) {
      out.push("project_incomplete");
    }
    if (detail.categoryOverruns.some((o) => o.isOverrun)) {
      out.push("projects_over_budget");
    }
    return out;
  }, [status, detail]);

  useTresoScreen({
    screenId: "projects",
    subTab: detail
      ? detail.project.status
      : includeArchived
        ? "archived"
        : "active",
    realSignals: projectSignals,
    dataState: status,
  });

  // Create/Edit project dialog state
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editingProject, setEditingProject] =
    React.useState<ProjectSummaryDto | null>(null);
  const [formName, setFormName] = React.useState("");
  const [formCurrency, setFormCurrency] = React.useState(baseCurrency);
  const [formBudget, setFormBudget] = React.useState("");
  const [formStatus, setFormStatus] =
    React.useState<ProjectLifecycleStatus>("active");
  const [formStartsOn, setFormStartsOn] = React.useState("");
  const [formEndsOn, setFormEndsOn] = React.useState("");
  const [formVisibility, setFormVisibility] =
    React.useState<Visibility>("private");
  const [formExcludeTypical, setFormExcludeTypical] = React.useState(false);
  const [savingProject, setSavingProject] = React.useState(false);

  // Add planned entry dialog state
  const [plannedOpen, setPlannedOpen] = React.useState(false);
  const [plannedKind, setPlannedKind] = React.useState<
    "planned_expense" | "expected_refund"
  >("planned_expense");
  const [plannedLabel, setPlannedLabel] = React.useState("");
  const [plannedDate, setPlannedDate] = React.useState(
    () => new Date().toISOString().slice(0, 10),
  );
  const [plannedCurrency, setPlannedCurrency] = React.useState(baseCurrency);
  const [plannedAmount, setPlannedAmount] = React.useState("");
  const [plannedScenarioFx, setPlannedScenarioFx] = React.useState("");
  const [savingPlanned, setSavingPlanned] = React.useState(false);

  // Deep-link ?assignTx=<uuid> assignment state (e.g. from Inbox post-accept action)
  const [assignTxId, setAssignTxId] = React.useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("assignTx");
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  });
  const [assignProjectId, setAssignProjectId] = React.useState<string>("");
  const [assignKind, setAssignKind] = React.useState<"expense" | "refund">("expense");
  const [assignCurrency, setAssignCurrency] = React.useState<string>(baseCurrency);
  const [assignAmount, setAssignAmount] = React.useState<string>("");
  const [assignSubmitting, setAssignSubmitting] = React.useState(false);

  const loadAll = React.useCallback(async () => {
    setStatus("loading");
    setActionError(null);
    try {
      const qs = new URLSearchParams({
        view,
        includeArchived: includeArchived ? "true" : "false",
      });
      const monthPeriod = getCurrentMonthPeriod();
      const typQs = new URLSearchParams({
        view,
        from: monthPeriod.from,
        to: monthPeriod.to,
      });

      const [projRes, typRes] = await Promise.all([
        fetch(`/api/v1/projects?${qs.toString()}`, { credentials: "include" }),
        fetch(`/api/v1/projects/typical-spend?${typQs.toString()}`, {
          credentials: "include",
        }),
      ]);
      if (!projRes.ok) {
        setStatus("error");
        return;
      }
      const projJson = (await projRes.json()) as {
        projects: ProjectSummaryDto[];
      };
      setProjects(projJson.projects);
      if (typRes.ok) {
        setTypical((await typRes.json()) as TypicalSpendPayload);
      }

      setSelectedId((prev) =>
        projJson.projects.find((p) => p.id === prev)?.id ??
        projJson.projects[0]?.id ??
        null,
      );
      setAssignProjectId((prev) =>
        projJson.projects.find((p) => p.id === prev)?.id ??
        projJson.projects[0]?.id ??
        "",
      );
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  }, [view, includeArchived]);

  React.useEffect(() => {
    if (!assignTxId) return;
    let cancelled = false;
    void fetch(`/api/v1/transactions?view=${encodeURIComponent(view)}&limit=100`, {
      credentials: "include",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          json: {
            transactions?: Array<{
              id: string;
              amountMinor: string;
              currency: string;
            }>;
          } | null,
        ) => {
          if (cancelled || !Array.isArray(json?.transactions)) return;
          const matched = json.transactions.find((tx) => tx.id === assignTxId);
          if (!matched) return;
          const rawMinor = BigInt(matched.amountMinor);
          const absMinor = rawMinor < 0n ? -rawMinor : rawMinor;
          setAssignKind(rawMinor < 0n ? "expense" : "refund");
          setAssignCurrency(matched.currency);
          setAssignAmount(formatMinorDecimal(absMinor, matched.currency));
        },
      )
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [assignTxId, view]);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const loadDetail = React.useCallback(async (projectId: string | null) => {
    if (!projectId) {
      setDetail(null);
      return;
    }
    try {
      const res = await fetch(`/api/v1/projects/${projectId}/status`, {
        credentials: "include",
      });
      if (!res.ok) {
        setDetail(null);
        return;
      }
      setDetail((await res.json()) as ProjectStatusPayload);
    } catch {
      setDetail(null);
    }
  }, []);

  React.useEffect(() => {
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const openCreateDialog = () => {
    setEditingProject(null);
    setFormName("");
    setFormCurrency(baseCurrency);
    setFormBudget("");
    setFormStatus("active");
    setFormStartsOn("");
    setFormEndsOn("");
    setFormVisibility("private");
    setFormExcludeTypical(false);
    setActionError(null);
    setEditorOpen(true);
  };

  const openEditDialog = (proj: ProjectSummaryDto) => {
    setEditingProject(proj);
    setFormName(proj.name);
    setFormCurrency(proj.currency);
    setFormBudget(formatMinorDecimal(BigInt(proj.budgetMinor), proj.currency));
    setFormStatus(proj.status);
    setFormStartsOn(proj.startsOn ?? "");
    setFormEndsOn(proj.endsOn ?? "");
    setFormVisibility(proj.visibility);
    setFormExcludeTypical(proj.excludeTypical);
    setActionError(null);
    setEditorOpen(true);
  };

  const handleSaveProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionError(null);
    const trimmed = formName.trim();
    if (!trimmed) {
      setActionError(t("projects.errors.nameRequired"));
      return;
    }
    let budgetMinor: bigint;
    try {
      budgetMinor = minor(formBudget.trim().replace(",", ".") || "0", formCurrency);
      if (budgetMinor < 0n) throw new Error("negative");
    } catch {
      setActionError(
        t("projects.errors.invalidAmount", { currency: formCurrency }),
      );
      return;
    }

    setSavingProject(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const isEdit = editingProject !== null;
      const url = isEdit
        ? `/api/v1/projects/${editingProject.id}`
        : "/api/v1/projects";
      const payload = isEdit
        ? {
            revision: editingProject.revision,
            name: trimmed,
            budgetMinor: budgetMinor.toString(10),
            status: formStatus,
            startsOn: formStartsOn || null,
            endsOn: formEndsOn || null,
            excludeTypical: formExcludeTypical,
          }
        : {
            visibility: formVisibility,
            name: trimmed,
            currency: formCurrency,
            budgetMinor: budgetMinor.toString(10),
            status: formStatus,
            startsOn: formStartsOn || null,
            endsOn: formEndsOn || null,
            excludeTypical: formExcludeTypical,
          };

      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("proj-save"),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setActionError(
          err.code === "REVISION_CONFLICT"
            ? t("projects.errors.revisionConflict")
            : t("projects.errors.generic"),
        );
        return;
      }
      const saved = (await res.json()) as { project: ProjectSummaryDto };
      setEditorOpen(false);
      setSelectedId(saved.project.id);
      await loadAll();
      await loadDetail(saved.project.id);
    } catch {
      setActionError(t("projects.errors.generic"));
    } finally {
      setSavingProject(false);
    }
  };

  const handleAddPlanned = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    setActionError(null);

    let amtMinor: bigint;
    try {
      amtMinor = minor(
        plannedAmount.trim().replace(",", "."),
        plannedCurrency,
      );
      if (amtMinor <= 0n) throw new Error("non-positive");
    } catch {
      setActionError(
        t("projects.errors.invalidAmount", { currency: plannedCurrency }),
      );
      return;
    }

    const ratio = plannedScenarioFx.trim()
      ? parsePositiveDecimalRatio(plannedScenarioFx)
      : null;

    setSavingPlanned(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/projects/${detail.project.id}/parts`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("proj-part"),
        },
        body: JSON.stringify({
          partKind: plannedKind,
          label: plannedLabel.trim(),
          occurredOn: plannedDate,
          minor: amtMinor.toString(10),
          currency: plannedCurrency,
          ...(ratio
            ? {
                scenarioFx: {
                  rateN: ratio.rateN,
                  rateD: ratio.rateD,
                  source: "scenario:user",
                },
              }
            : {}),
        }),
      });
      if (!res.ok) {
        setActionError(t("projects.errors.generic"));
        return;
      }
      setPlannedOpen(false);
      setPlannedLabel("");
      setPlannedAmount("");
      setPlannedScenarioFx("");
      await loadDetail(detail.project.id);
    } catch {
      setActionError(t("projects.errors.generic"));
    } finally {
      setSavingPlanned(false);
    }
  };

  const handleDeletePart = async (partId: string) => {
    if (!detail) return;
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/projects/${detail.project.id}/parts/${partId}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("proj-part-del"),
          },
        },
      );
      if (!res.ok) {
        setActionError(t("projects.errors.generic"));
        return;
      }
      await loadDetail(detail.project.id);
    } catch {
      setActionError(t("projects.errors.generic"));
    }
  };

  const [pendingDeletePart, setPendingDeletePart] = React.useState<{
    readonly id: string;
    readonly partKind: string;
    readonly label: string | null;
  } | null>(null);
  const [deletingPart, setDeletingPart] = React.useState(false);

  const handleAssignTx = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignTxId || !assignProjectId) return;
    setActionError(null);

    let amtMinor: bigint;
    try {
      amtMinor = minor(assignAmount.trim().replace(",", "."), assignCurrency);
      if (amtMinor <= 0n) throw new Error("non-positive");
    } catch {
      setActionError(
        t("projects.errors.invalidAmount", { currency: assignCurrency }),
      );
      return;
    }

    setAssignSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/projects/${assignProjectId}/parts`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("proj-assign"),
        },
        body: JSON.stringify({
          partKind: assignKind,
          transactionId: assignTxId,
          minor: amtMinor.toString(10),
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setActionError(
          err.code === "PROJECT_OVER_ALLOCATION"
            ? t("projects.errors.overAllocation")
            : res.status === 404
              ? t("projects.errors.notFound")
              : t("projects.errors.generic"),
        );
        return;
      }
      setAssignTxId(null);
      setAssignAmount("");
      setSelectedId(assignProjectId);
      if (typeof window !== "undefined") {
        window.history.replaceState({}, "", "/projects");
      }
      await loadAll();
      await loadDetail(assignProjectId);
    } catch {
      setActionError(t("projects.errors.generic"));
    } finally {
      setAssignSubmitting(false);
    }
  };

  const fmt = (minorStr: string, currency: string) =>
    formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);

  return (
    <div
      className="mx-auto flex w-full max-w-6xl flex-col gap-5"
      data-testid="projects-page"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-[var(--tr-fg)]">
            <FolderKanban className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("projects.title")}</span>
          </h1>
          <p className="tr-muted mt-1 text-sm">{t("projects.description")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-[var(--tr-fg-muted)]">
            <Switch
              checked={includeArchived}
              onCheckedChange={setIncludeArchived}
              aria-label={t("projects.showArchived")}
            />
            <span>{t("projects.showArchived")}</span>
          </label>
          <Button
            variant="primary"
            size="sm"
            onClick={openCreateDialog}
            data-testid="projects-create-btn"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t("projects.createButton")}</span>
          </Button>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          aria-live="polite"
          className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      )}

      {assignTxId && projects.length > 0 && (
        <Card data-testid="projects-assign-tx-card">
          <CardHeader>
            <CardTitle className="text-base">{t("projects.assignTxButton")}</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={handleAssignTx}
              className="grid grid-cols-1 gap-3 sm:grid-cols-4 sm:items-end"
            >
              <div>
                <label
                  htmlFor="proj-assign-project"
                  className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]"
                >
                  {t("projects.form.quickAssignLabel")}
                </label>
                <select
                  id="proj-assign-project"
                  className={INPUT_CLASS}
                  value={assignProjectId}
                  onChange={(e) => setAssignProjectId(e.target.value)}
                  data-testid="projects-assign-select"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.currency})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="proj-assign-kind"
                  className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]"
                >
                  {t("projects.form.plannedKindLabel")}
                </label>
                <select
                  id="proj-assign-kind"
                  className={INPUT_CLASS}
                  value={assignKind}
                  onChange={(e) =>
                    setAssignKind(e.target.value as "expense" | "refund")
                  }
                >
                  <option value="expense">{t("projects.partKinds.expense")}</option>
                  <option value="refund">{t("projects.partKinds.refund")}</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="proj-assign-amount"
                  className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]"
                >
                  {t("projects.form.plannedAmountLabel")} ({assignCurrency})
                </label>
                <input
                  id="proj-assign-amount"
                  type="text"
                  inputMode="decimal"
                  className={INPUT_CLASS}
                  value={assignAmount}
                  onChange={(e) => setAssignAmount(e.target.value)}
                  required
                  data-testid="projects-assign-amount"
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={assignSubmitting}
                  data-testid="projects-assign-submit"
                >
                  {assignSubmitting
                    ? t("projects.form.saving")
                    : t("projects.assignTxButton")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAssignTxId(null);
                    if (typeof window !== "undefined") {
                      window.history.replaceState({}, "", "/projects");
                    }
                  }}
                >
                  {t("projects.form.cancelButton")}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="projects-loading-state"
          title={t("projects.loadingTitle")}
          description={t("projects.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="projects-error-state"
          title={t("projects.errorTitle")}
          description={t("projects.errorDescription")}
          action={
            <Button variant="primary" size="sm" onClick={() => void loadAll()}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : projects.length === 0 ? (
        <StatePanel
          state="empty"
          testId="projects-empty-state"
          title={t("projects.emptyTitle")}
          description={t("projects.emptyDescription")}
          action={
            <Button variant="primary" size="sm" onClick={openCreateDialog}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t("projects.createButton")}</span>
            </Button>
          }
        />
      ) : (
        <>
          {/* Accessible project selector tabs (shown when 2+ projects exist) */}
          {projects.length > 1 ? (
            <Tabs
              value={selectedId ?? projects[0]?.id ?? ""}
              onValueChange={(nextId) => setSelectedId(nextId)}
            >
              <TabsList
                aria-label={t("projects.title")}
                className="flex flex-wrap gap-1.5"
              >
                {projects.map((p) => (
                  <TabsTrigger
                    key={p.id}
                    value={p.id}
                    data-testid={`project-tab-${p.id}`}
                    className="gap-1.5"
                  >
                    <span>{p.name}</span>
                    <Badge variant="default">{p.currency}</Badge>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          ) : null}

          {detail && (
            <div className="flex flex-col gap-5" data-testid="project-detail-panel">
              {/* Project header & quick controls */}
              <Card>
                <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-lg">
                        {detail.project.name}
                      </CardTitle>
                      <Badge variant="default">
                        {t(`projects.statuses.${detail.project.status}`)}
                      </Badge>
                      <Badge variant="default">
                        {detail.project.excludeTypical
                          ? t("projects.flags.excludedFromTypical")
                          : t("projects.flags.includedInTypical")}
                      </Badge>
                    </div>
                    <CardDescription className="mt-1">
                      {t("projects.provenance.period", {
                        from: detail.report.period.from,
                        to: detail.report.period.to,
                      })}
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setPlannedCurrency(detail.project.currency);
                        setPlannedOpen(true);
                      }}
                      data-testid="project-add-planned-btn"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>{t("projects.addPlannedButton")}</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openEditDialog(detail.project)}
                      data-testid="project-edit-btn"
                    >
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                      <span>{t("projects.editButton")}</span>
                    </Button>
                  </div>
                </CardHeader>

                <CardContent className="flex flex-col gap-4">
                  {/* Text-only incompleteness banner (no color/animation reliance) */}
                  {!detail.report.complete && (
                    <div
                      role="status"
                      data-testid="project-incomplete-banner"
                      className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warning)] bg-[var(--tr-warning-soft)] px-4 py-3 text-sm text-[var(--tr-fg)]"
                    >
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warning)]"
                        aria-hidden="true"
                      />
                      <div>
                        <p className="font-semibold">
                          {t("projects.provenance.incompleteTitle")}
                        </p>
                        <p className="mt-0.5 text-xs">
                          {t("projects.provenance.incompleteDescription", {
                            missing: detail.report.missing.join(", "),
                          })}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* 3-currency KPI strip */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <p className="tr-muted text-xs font-semibold uppercase">
                        {t("projects.kpi.budget")}
                      </p>
                      <p className="tr-balance-kpi tr-tabular mt-1">
                        <MoneyAmount>
                          {fmt(detail.project.budgetMinor, detail.project.currency)}
                        </MoneyAmount>
                      </p>
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <p className="tr-muted text-xs font-semibold uppercase">
                        {t("projects.kpi.spent")}
                      </p>
                      <p className="tr-balance-kpi tr-tabular mt-1">
                        <MoneyAmount>
                          {fmt(
                            detail.actualSummary.spentMinor,
                            detail.project.currency,
                          )}
                        </MoneyAmount>
                      </p>
                      {detail.project.currency !==
                      detail.actualSummary.baseCurrency ? (
                        <p className="tr-muted tr-tabular mt-1 text-xs">
                          {t("projects.kpi.baseSpent")}:{" "}
                          <MoneyAmount>
                            {fmt(
                              detail.actualSummary.baseSpentMinor,
                              detail.actualSummary.baseCurrency,
                            )}
                          </MoneyAmount>
                        </p>
                      ) : null}
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <p className="tr-muted text-xs font-semibold uppercase">
                        {t("projects.kpi.remaining")}
                      </p>
                      <p className="tr-balance-kpi tr-tabular mt-1">
                        <MoneyAmount>
                          {fmt(
                            detail.actualSummary.remainingMinor,
                            detail.project.currency,
                          )}
                        </MoneyAmount>
                      </p>
                      <p className="tr-muted tr-tabular mt-1 text-xs">
                        {t("projects.kpi.received")}:{" "}
                        <MoneyAmount>
                          {fmt(
                            detail.actualSummary.receivedMinor,
                            detail.project.currency,
                          )}
                        </MoneyAmount>
                      </p>
                    </div>
                    <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                      <p className="tr-muted text-xs font-semibold uppercase">
                        {t("projects.kpi.estimate")}
                      </p>
                      <p className="tr-balance-kpi tr-tabular mt-1">
                        {detail.report.value !== null ? (
                          <MoneyAmount>
                            {fmt(
                              detail.report.value.estimate,
                              detail.project.currency,
                            )}
                          </MoneyAmount>
                        ) : (
                          t("projects.kpi.incompleteValue")
                        )}
                      </p>
                      {detail.report.value !== null && (
                        <p className="tr-muted tr-tabular mt-1 text-xs">
                          {t("projects.kpi.planned")}:{" "}
                          <MoneyAmount>
                            {fmt(
                              detail.report.value.planned,
                              detail.project.currency,
                            )}
                          </MoneyAmount>{" "}
                          · {t("projects.kpi.expected")}:{" "}
                          <MoneyAmount>
                            {fmt(
                              detail.report.value.expected,
                              detail.project.currency,
                            )}
                          </MoneyAmount>
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Provenance disclosure: "Where does this number come from?" */}
                  <Collapsible
                    open={provenanceOpen}
                    onOpenChange={setProvenanceOpen}
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                  >
                    <CollapsibleTrigger
                      data-testid="project-provenance-toggle"
                      className="flex w-full items-center justify-between gap-2 text-sm font-medium text-[var(--tr-accent)] hover:underline"
                    >
                      <span className="flex items-center gap-2">
                        <HelpCircle className="h-4 w-4" aria-hidden="true" />
                        <span>{t("projects.provenance.trigger")}</span>
                      </span>
                      <ChevronDown
                        className={`h-4 w-4 transition-transform ${provenanceOpen ? "rotate-180" : ""}`}
                        aria-hidden="true"
                      />
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div
                        className="mt-3 space-y-2 text-xs text-[var(--tr-fg-muted)]"
                        data-testid="project-provenance-body"
                      >
                        <p>
                          {t("projects.provenance.period", {
                            from: detail.report.period.from,
                            to: detail.report.period.to,
                          })}{" "}
                          ·{" "}
                          {t("projects.provenance.asOf", {
                            day: detail.report.asOf,
                          })}{" "}
                          ·{" "}
                          {t("projects.provenance.currency", {
                            currency: detail.report.currency,
                          })}{" "}
                          ·{" "}
                          {t("projects.provenance.version", {
                            version: detail.report.version,
                          })}
                        </p>
                        <div>
                          <p className="font-semibold text-[var(--tr-fg)]">
                            {t("projects.provenance.sourcesTitle")}
                          </p>
                          <ul className="mt-1 list-disc pl-5">
                            {detail.report.sources.map((src) => (
                              <li key={`${src.id}-${src.day}-${src.version}`}>
                                {src.id} ({src.day}, v{src.version})
                              </li>
                            ))}
                          </ul>
                        </div>
                        <div>
                          <p className="font-semibold text-[var(--tr-fg)]">
                            {t("projects.provenance.assumptionsTitle")}
                          </p>
                          <ul className="mt-1 list-disc pl-5">
                            {detail.report.assumptions.map((a) => (
                              <li key={a}>{a}</li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                </CardContent>
              </Card>

              {/* Unified project items & planned milestones (eliminates top-expenses duplication) */}
              {(() => {
                const topExpenseByPartId = new Map(
                  detail.topExpenses.map((e) => [e.partId, e] as const),
                );
                const hasMultiCurrency = detail.parts.some(
                  (part) =>
                    part.originalCurrency !== detail.project.currency ||
                    Boolean(part.scenarioFxSource) ||
                    (part.projectFxSource !== null &&
                      part.projectFxSource.toLowerCase() !== "identity"),
                );
                const filteredParts =
                  partsFilter === "planned"
                    ? detail.parts.filter(
                        (p) =>
                          p.partKind === "planned_expense" ||
                          p.partKind === "expected_refund",
                      )
                    : partsFilter === "largest"
                      ? [...detail.parts]
                          .filter(
                            (p) =>
                              p.partKind === "expense" ||
                              p.partKind === "planned_expense",
                          )
                          .sort((a, b) => {
                            const am = BigInt(a.projectMinor ?? a.originalMinor);
                            const bm = BigInt(b.projectMinor ?? b.originalMinor);
                            return bm > am ? 1 : bm < am ? -1 : 0;
                          })
                      : detail.parts;

                const renderFxTag = (
                  part: ProjectStatusPayload["parts"][number],
                ): string => {
                  if (part.scenarioFxSource) {
                    return t("projects.parts.scenarioTag", {
                      source: formatProjectFxSource(part.scenarioFxSource, t),
                    });
                  }
                  if (part.projectFxSource) {
                    if (part.projectFxSource.trim().toLowerCase() === "identity") {
                      return formatProjectFxSource(part.projectFxSource, t);
                    }
                    return part.partKind === "expense" ||
                      part.partKind === "refund"
                      ? t("projects.parts.frozenTag", {
                          source: formatProjectFxSource(part.projectFxSource, t),
                        })
                      : t("projects.parts.cachedTag", {
                          source: formatProjectFxSource(part.projectFxSource, t),
                        });
                  }
                  return "—";
                };

                return (
                  <Card data-testid="project-parts-card">
                    <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <CardTitle className="text-base">
                        {t("projects.parts.title")}
                      </CardTitle>
                      {detail.parts.length > 0 ? (
                        <div
                          role="group"
                          aria-label={t("projects.parts.filterLabel")}
                          className="inline-flex flex-wrap gap-1.5"
                        >
                          {(
                            [
                              ["all", "projects.parts.filterAll"],
                              ["largest", "projects.parts.filterLargest"],
                              ["planned", "projects.parts.filterPlanned"],
                            ] as const
                          ).map(([key, labelKey]) => (
                            <Button
                              key={key}
                              type="button"
                              size="sm"
                              variant={partsFilter === key ? "primary" : "secondary"}
                              aria-pressed={partsFilter === key}
                              data-testid={`project-parts-filter-${key}`}
                              onClick={() => setPartsFilter(key)}
                            >
                              {t(labelKey)}
                            </Button>
                          ))}
                        </div>
                      ) : null}
                    </CardHeader>
                    <CardContent>
                      {filteredParts.length === 0 ? (
                        <p className="tr-muted text-sm">{t("projects.parts.empty")}</p>
                      ) : (
                        <>
                          {/* Mobile stacked cards (<640px) */}
                          <div className="space-y-2.5 sm:hidden" data-testid="project-parts-mobile-cards">
                            {filteredParts.map((part) => {
                              const topMatch = topExpenseByPartId.get(part.id);
                              const displayLabel =
                                part.label ?? topMatch?.label ?? "—";
                              return (
                                <div
                                  key={part.id}
                                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 space-y-2"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0 space-y-1">
                                      <p className="font-medium text-sm text-[var(--tr-fg)]">
                                        {displayLabel}
                                      </p>
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <Badge variant="default">
                                          {t(`projects.partKinds.${part.partKind}`)}
                                        </Badge>
                                        <span className="tr-muted tr-tabular text-xs">
                                          {part.occurredOn}
                                        </span>
                                      </div>
                                    </div>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      onClick={() =>
                                        setPendingDeletePart({
                                          id: part.id,
                                          partKind: part.partKind,
                                          label: displayLabel,
                                        })
                                      }
                                      aria-label={`${t("projects.parts.removeButton")}: ${displayLabel}`}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                    </Button>
                                  </div>
                                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                                    <span className="tr-tabular font-semibold text-sm text-[var(--tr-fg)]">
                                      <MoneyAmount>
                                        {part.projectMinor !== null
                                          ? fmt(part.projectMinor, detail.project.currency)
                                          : fmt(part.originalMinor, part.originalCurrency)}
                                      </MoneyAmount>
                                    </span>
                                    {hasMultiCurrency ? (
                                      <span className="tr-muted tr-tabular">
                                        <MoneyAmount>
                                          {fmt(part.originalMinor, part.originalCurrency)}
                                        </MoneyAmount>{" "}
                                        · {renderFxTag(part)}
                                      </span>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {/* Desktop table (>=640px) */}
                          <div className="hidden overflow-x-auto sm:block">
                            <table className="w-full border-collapse text-left text-sm">
                              <thead>
                                <tr className="border-b border-[var(--tr-border)] text-xs uppercase text-[var(--tr-fg-muted)]">
                                  <th scope="col" className="py-2 pr-3">{t("projects.parts.colKind")}</th>
                                  <th scope="col" className="py-2 pr-3">{t("projects.parts.colLabel")}</th>
                                  <th scope="col" className="py-2 pr-3">{t("projects.parts.colDate")}</th>
                                  <th scope="col" className="py-2 pr-3 text-right">
                                    {hasMultiCurrency
                                      ? t("projects.parts.colOriginal")
                                      : t("projects.parts.colProject")}
                                  </th>
                                  {hasMultiCurrency ? (
                                    <>
                                      <th scope="col" className="py-2 pr-3 text-right">
                                        {t("projects.parts.colProject")}
                                      </th>
                                      <th scope="col" className="py-2 pr-3">
                                        {t("projects.parts.colFx")}
                                      </th>
                                    </>
                                  ) : null}
                                  <th scope="col" className="py-2 text-right">
                                    {t("projects.parts.colActions")}
                                  </th>
                                </tr>
                              </thead>
                              <tbody>
                                {filteredParts.map((part) => {
                                  const topMatch = topExpenseByPartId.get(part.id);
                                  const displayLabel =
                                    part.label ?? topMatch?.label ?? "—";
                                  return (
                                    <tr
                                      key={part.id}
                                      className="border-b border-[var(--tr-border)]"
                                    >
                                      <td className="py-2 pr-3">
                                        <Badge variant="default">
                                          {t(`projects.partKinds.${part.partKind}`)}
                                        </Badge>
                                      </td>
                                      <td className="py-2 pr-3 font-medium">
                                        {displayLabel}
                                      </td>
                                      <td className="tr-tabular py-2 pr-3">
                                        {part.occurredOn}
                                      </td>
                                      <td className="tr-tabular py-2 pr-3 text-right">
                                        <MoneyAmount>
                                          {fmt(part.originalMinor, part.originalCurrency)}
                                        </MoneyAmount>
                                      </td>
                                      {hasMultiCurrency ? (
                                        <>
                                          <td className="tr-tabular py-2 pr-3 text-right">
                                            {part.projectMinor !== null ? (
                                              <MoneyAmount>
                                                {fmt(
                                                  part.projectMinor,
                                                  detail.project.currency,
                                                )}
                                              </MoneyAmount>
                                            ) : (
                                              t("projects.kpi.incompleteValue")
                                            )}
                                          </td>
                                          <td className="py-2 pr-3 text-xs text-[var(--tr-fg-muted)]">
                                            {renderFxTag(part)}
                                          </td>
                                        </>
                                      ) : null}
                                      <td className="py-2 text-right">
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          data-testid={`project-part-delete-${part.id}`}
                                          onClick={() =>
                                            setPendingDeletePart({
                                              id: part.id,
                                              partKind: part.partKind,
                                              label: displayLabel,
                                            })
                                          }
                                          aria-label={`${t("projects.parts.removeButton")}: ${displayLabel}`}
                                        >
                                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                        </Button>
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
                );
              })()}

              {/* Category limits & overruns (accessible table) */}
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    {t("projects.overruns.title")}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  {detail.categoryOverruns.length === 0 ? (
                    <p className="tr-muted text-sm">{t("projects.overruns.empty")}</p>
                  ) : (
                    <>
                      <div className="space-y-2 sm:hidden">
                        {detail.categoryOverruns.map((row) => (
                          <div
                            key={row.categoryId}
                            className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-sm space-y-1"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium">{row.categoryName}</span>
                              {row.isOverrun ? (
                                <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--tr-danger-fg)]">
                                  <AlertOctagon className="h-3.5 w-3.5" aria-hidden="true" />
                                  {t("projects.overruns.overrunBadge", {
                                    amount: fmt(
                                      row.overrunMinor,
                                      detail.project.currency,
                                    ),
                                  })}
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-xs text-[var(--tr-success)]">
                                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  {t("projects.overruns.withinLimitBadge")}
                                </span>
                              )}
                            </div>
                            <p className="tr-muted tr-tabular text-xs">
                              {t("projects.overruns.colSpent")}:{" "}
                              <MoneyAmount>
                                {fmt(row.netSpentMinor, detail.project.currency)}
                              </MoneyAmount>{" "}
                              / {t("projects.overruns.colLimit")}:{" "}
                              <MoneyAmount>
                                {fmt(row.limitMinor, detail.project.currency)}
                              </MoneyAmount>
                            </p>
                          </div>
                        ))}
                      </div>
                      <div className="hidden overflow-x-auto sm:block">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr className="border-b border-[var(--tr-border)] text-xs uppercase text-[var(--tr-fg-muted)]">
                              <th scope="col" className="py-2 pr-3">{t("projects.overruns.colCategory")}</th>
                              <th scope="col" className="py-2 pr-3 text-right">{t("projects.overruns.colLimit")}</th>
                              <th scope="col" className="py-2 pr-3 text-right">{t("projects.overruns.colSpent")}</th>
                              <th scope="col" className="py-2">{t("projects.overruns.colStatus")}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.categoryOverruns.map((row) => (
                              <tr
                                key={row.categoryId}
                                className="border-b border-[var(--tr-border)]"
                              >
                                <td className="py-2 pr-3 font-medium">
                                  {row.categoryName}
                                </td>
                                <td className="tr-tabular py-2 pr-3 text-right">
                                  <MoneyAmount>
                                    {fmt(row.limitMinor, detail.project.currency)}
                                  </MoneyAmount>
                                </td>
                                <td className="tr-tabular py-2 pr-3 text-right">
                                  <MoneyAmount>
                                    {fmt(row.netSpentMinor, detail.project.currency)}
                                  </MoneyAmount>
                                </td>
                                <td className="py-2">
                                  {row.isOverrun ? (
                                    <span className="inline-flex items-center gap-1 font-medium text-[var(--tr-danger-fg)]">
                                      <AlertOctagon className="h-3.5 w-3.5" aria-hidden="true" />
                                      {t("projects.overruns.overrunBadge", {
                                        amount: fmt(
                                          row.overrunMinor,
                                          detail.project.currency,
                                        ),
                                      })}
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-[var(--tr-success)]">
                                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                      {t("projects.overruns.withinLimitBadge")}
                                    </span>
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

              {/* Documents */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <FileText className="h-4 w-4" aria-hidden="true" />
                    <span>{t("projects.documents.title")}</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  {detail.documents.length === 0 ? (
                    <p className="tr-muted text-sm">
                      {t("projects.documents.empty")}
                    </p>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {detail.documents.map((doc) => (
                        <li
                          key={doc.id}
                          className="flex items-center justify-between rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2"
                        >
                          <span>{doc.originalFilename ?? doc.documentId}</span>
                          <Badge variant="default">{doc.docType}</Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </>
      )}

      {/* Typical monthly spending comparison strip (positioned below active project so project comes first on mobile) */}
      {typical && (
        <Card data-testid="projects-typical-spend-card">
          <CardHeader>
            <CardTitle className="text-base">{t("projects.typical.title")}</CardTitle>
            <CardDescription>{t("projects.typical.description")}</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
              <p className="tr-muted text-xs font-medium">
                {t("projects.typical.withoutExcluded")}
              </p>
              <p className="tr-tabular mt-1 text-lg font-semibold text-[var(--tr-fg)]">
                {typical.withoutExcludedProjects.value !== null ? (
                  <MoneyAmount>
                    {fmt(typical.withoutExcludedProjects.value, typical.baseCurrency)}
                  </MoneyAmount>
                ) : (
                  t("projects.kpi.incompleteValue")
                )}
              </p>
            </div>
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
              <p className="tr-muted text-xs font-medium">
                {t("projects.typical.withProjects")}
              </p>
              <p className="tr-tabular mt-1 text-lg font-semibold text-[var(--tr-fg)]">
                {typical.withProjects.value !== null ? (
                  <MoneyAmount>
                    {fmt(typical.withProjects.value, typical.baseCurrency)}
                  </MoneyAmount>
                ) : (
                  t("projects.kpi.incompleteValue")
                )}
              </p>
            </div>
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
              <p className="tr-muted text-xs font-medium">
                {t("projects.typical.delta")}
              </p>
              <p className="tr-tabular mt-1 text-lg font-semibold text-[var(--tr-fg)]">
                {typical.excludedProjectsDeltaMinor !== null ? (
                  <MoneyAmount>
                    {fmt(typical.excludedProjectsDeltaMinor, typical.baseCurrency)}
                  </MoneyAmount>
                ) : (
                  "—"
                )}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Create / Edit Project Dialog */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingProject
                ? t("projects.form.editTitle")
                : t("projects.form.createTitle")}
            </DialogTitle>
            <DialogDescription>{t("projects.description")}</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleSaveProject(e)} className="space-y-3">
            <div>
              <label htmlFor="proj-form-name" className="mb-1 block text-xs font-medium">
                {t("projects.form.nameLabel")}
              </label>
              <input
                id="proj-form-name"
                type="text"
                className={INPUT_CLASS}
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder={t("projects.form.namePlaceholder")}
                required
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="proj-form-currency" className="mb-1 block text-xs font-medium">
                  {t("projects.form.currencyLabel")}
                </label>
                <select
                  id="proj-form-currency"
                  className={INPUT_CLASS}
                  value={formCurrency}
                  disabled={editingProject !== null}
                  onChange={(e) => setFormCurrency(e.target.value)}
                >
                  {SUPPORTED_CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="proj-form-budget" className="mb-1 block text-xs font-medium">
                  {t("projects.form.budgetLabel", { currency: formCurrency })}
                </label>
                <input
                  id="proj-form-budget"
                  type="text"
                  inputMode="decimal"
                  className={INPUT_CLASS}
                  value={formBudget}
                  onChange={(e) => setFormBudget(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="proj-form-status" className="mb-1 block text-xs font-medium">
                  {t("projects.form.statusLabel")}
                </label>
                <select
                  id="proj-form-status"
                  className={INPUT_CLASS}
                  value={formStatus}
                  onChange={(e) =>
                    setFormStatus(e.target.value as ProjectLifecycleStatus)
                  }
                >
                  {PROJECT_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {t(`projects.statuses.${s}`)}
                    </option>
                  ))}
                </select>
              </div>
              {!editingProject && (
                <div>
                  <label htmlFor="proj-form-visibility" className="mb-1 block text-xs font-medium">
                    {t("projects.form.visibilityLabel")}
                  </label>
                  <select
                    id="proj-form-visibility"
                    className={INPUT_CLASS}
                    value={formVisibility}
                    onChange={(e) =>
                      setFormVisibility(e.target.value as Visibility)
                    }
                  >
                    <option value="private">
                      {t("projects.form.visibilityPrivate")}
                    </option>
                    <option value="shared">
                      {t("projects.form.visibilityShared")}
                    </option>
                  </select>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="proj-form-starts-on" className="mb-1 block text-xs font-medium">
                  {t("projects.form.startsOnLabel")}
                </label>
                <input
                  id="proj-form-starts-on"
                  type="date"
                  className={INPUT_CLASS}
                  value={formStartsOn}
                  onChange={(e) => setFormStartsOn(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="proj-form-ends-on" className="mb-1 block text-xs font-medium">
                  {t("projects.form.endsOnLabel")}
                </label>
                <input
                  id="proj-form-ends-on"
                  type="date"
                  className={INPUT_CLASS}
                  value={formEndsOn}
                  onChange={(e) => setFormEndsOn(e.target.value)}
                />
              </div>
            </div>

            <label className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-sm">
              <Switch
                checked={formExcludeTypical}
                onCheckedChange={setFormExcludeTypical}
              />
              <span>
                <span className="block font-medium">
                  {t("projects.form.excludeTypicalLabel")}
                </span>
                <span className="tr-muted block text-xs">
                  {t("projects.form.excludeTypicalHint")}
                </span>
              </span>
            </label>

            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setEditorOpen(false)}
              >
                {t("projects.form.cancelButton")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingProject}
              >
                {savingProject
                  ? t("projects.form.saving")
                  : t("projects.form.saveButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Add Planned Item / Expected Refund Dialog */}
      <Dialog open={plannedOpen} onOpenChange={setPlannedOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("projects.form.plannedTitle")}</DialogTitle>
            <DialogDescription>
              {t("projects.form.scenarioFxHint")}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleAddPlanned(e)} className="space-y-3">
            <div>
              <label htmlFor="proj-planned-kind" className="mb-1 block text-xs font-medium">
                {t("projects.form.plannedKindLabel")}
              </label>
              <select
                id="proj-planned-kind"
                className={INPUT_CLASS}
                value={plannedKind}
                onChange={(e) =>
                  setPlannedKind(
                    e.target.value as "planned_expense" | "expected_refund",
                  )
                }
              >
                <option value="planned_expense">
                  {t("projects.partKinds.planned_expense")}
                </option>
                <option value="expected_refund">
                  {t("projects.partKinds.expected_refund")}
                </option>
              </select>
            </div>
            <div>
              <label htmlFor="proj-planned-label" className="mb-1 block text-xs font-medium">
                {t("projects.form.plannedLabel")}
              </label>
              <input
                id="proj-planned-label"
                type="text"
                className={INPUT_CLASS}
                value={plannedLabel}
                onChange={(e) => setPlannedLabel(e.target.value)}
                placeholder={t("projects.form.plannedLabelPlaceholder")}
                required
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="proj-planned-date" className="mb-1 block text-xs font-medium">
                  {t("projects.form.plannedDateLabel")}
                </label>
                <input
                  id="proj-planned-date"
                  type="date"
                  className={INPUT_CLASS}
                  value={plannedDate}
                  onChange={(e) => setPlannedDate(e.target.value)}
                  required
                />
              </div>
              <div>
                <label htmlFor="proj-planned-currency" className="mb-1 block text-xs font-medium">
                  {t("projects.form.plannedCurrencyLabel")}
                </label>
                <select
                  id="proj-planned-currency"
                  className={INPUT_CLASS}
                  value={plannedCurrency}
                  onChange={(e) => setPlannedCurrency(e.target.value)}
                >
                  {SUPPORTED_CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="proj-planned-amount" className="mb-1 block text-xs font-medium">
                  {t("projects.form.plannedAmountLabel")}
                </label>
                <input
                  id="proj-planned-amount"
                  type="text"
                  inputMode="decimal"
                  className={INPUT_CLASS}
                  value={plannedAmount}
                  onChange={(e) => setPlannedAmount(e.target.value)}
                  required
                />
              </div>
            </div>
            {detail && plannedCurrency !== detail.project.currency && (
              <div>
                <label htmlFor="proj-planned-fx" className="mb-1 block text-xs font-medium">
                  {t("projects.form.scenarioFxLabel", {
                    currency: detail.project.currency,
                  })}
                </label>
                <input
                  id="proj-planned-fx"
                  type="text"
                  inputMode="decimal"
                  className={INPUT_CLASS}
                  value={plannedScenarioFx}
                  onChange={(e) => setPlannedScenarioFx(e.target.value)}
                  placeholder="0.04"
                />
              </div>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setPlannedOpen(false)}
              >
                {t("projects.form.cancelButton")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingPlanned}
              >
                {t("projects.form.addPlannedSubmit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingDeletePart !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeletePart(null);
        }}
        testId="project-part-delete-confirm-dialog"
        confirmTestId="project-part-delete-confirm-btn"
        cancelTestId="project-part-delete-cancel-btn"
        variant={
          pendingDeletePart &&
          (pendingDeletePart.partKind === "expense" ||
            pendingDeletePart.partKind === "refund")
            ? "warn"
            : "danger"
        }
        title={
          pendingDeletePart &&
          (pendingDeletePart.partKind === "expense" ||
            pendingDeletePart.partKind === "refund")
            ? t("confirm.projectPartDetachTitle")
            : t("confirm.projectPartDeleteTitle")
        }
        description={
          pendingDeletePart &&
          (pendingDeletePart.partKind === "expense" ||
            pendingDeletePart.partKind === "refund")
            ? t("confirm.projectPartDetachDesc", {
                label:
                  pendingDeletePart.label ?? t("pickers.transactionUntitled"),
              })
            : t("confirm.projectPartDeleteDesc", {
                label:
                  pendingDeletePart?.label ?? t("pickers.transactionUntitled"),
              })
        }
        confirmLabel={
          pendingDeletePart &&
          (pendingDeletePart.partKind === "expense" ||
            pendingDeletePart.partKind === "refund")
            ? t("confirm.projectPartDetachAction")
            : t("common.delete")
        }
        confirmingLabel={t("confirm.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={deletingPart}
        onConfirm={async () => {
          if (!pendingDeletePart) return;
          setDeletingPart(true);
          try {
            await handleDeletePart(pendingDeletePart.id);
            setPendingDeletePart(null);
          } finally {
            setDeletingPart(false);
          }
        }}
      />
    </div>
  );
}
