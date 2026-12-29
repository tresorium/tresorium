import {
  assertNoCardSecretsInText,
  type ModuleKey,
  type ReadonlyAiToolName,
  type TresoQuickActionId,
  type View,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  Badge,
  Button,
  formatDecimalForInput,
  formatMoney,
  parseLocaleDecimalToMinor,
  PRIVACY_MASK_TEXT,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Camera,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Eye,
  EyeOff,
  PiggyBank,
  Receipt,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Target,
  TrendingUp,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import {
  EMPTY_TRESO_REFERENCE_DATA,
  filterAccountsByScope,
  filterCategoriesByScope,
  sanitizeSafeImageDataUrl,
  type TresoReferenceData,
} from "./ActionPreviewCard.js";
import { isMobileDrawerViewport } from "./context/focusRegistry.js";
import { usePrivacyMode } from "./PrivacyModeContext.js";
import { ProposalCard } from "./ProposalCard.js";
import {
  createTresoLocalProposal,
  executeTresoCommand,
  executeTresoReport,
  readBlobAsDataUrl,
  stageTresoReceipt,
} from "./proposalHandoff.js";
import { rankModeAQuickActions } from "./ranking/rankActions.js";
import type {
  AiProposalViewDto,
  TresoReceiptStageMeta,
} from "./tresoChatStore.js";

const MAX_RECEIPT_FILE_BYTES = 20 * 1024 * 1024;
const PRIVACY_MASK = PRIVACY_MASK_TEXT;

export interface TresoInstantReportItem {
  readonly id: string;
  readonly toolName: ReadonlyAiToolName;
  readonly view: View;
  readonly result: Readonly<Record<string, unknown>>;
}

export interface TresoLocalWorkbenchProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly workspaceKind: WorkspaceKind;
  readonly workspaceRole?: "owner" | "member" | "viewer";
  readonly workspaceTimeZone?: string;
  readonly enabledModules: readonly ModuleKey[];
  readonly canWrite: boolean;
  readonly screenId?: string;
  readonly realSignals?: ReadonlySet<string> | readonly string[];
  readonly modeBActive?: boolean;
  readonly initialCommand?: string;
  readonly referenceData?: TresoReferenceData;
  readonly persistedProposals?: readonly AiProposalViewDto[];
  readonly initialReports?: readonly TresoInstantReportItem[];
  readonly onNavigate: (path: string) => void;
  readonly onOpenGuide?: () => void;
  readonly onUserInteracted?: () => void;
  readonly onEditProposal?: (proposal: AiProposalViewDto) => void;
  readonly onProposalUpdated?: (updated: AiProposalViewDto) => void;
  readonly onRefreshProposals?: () => void;
  readonly onRequestExpand?: () => void;
}

export type LocalQuickDraftKind =
  | "new_expense"
  | "new_income"
  | "new_transfer"
  | "new_budget"
  | "new_goal";

export interface LocalQuickFormDraft {
  readonly kind: LocalQuickDraftKind;
  readonly scopeVisibility: Visibility;
  readonly accountId: string;
  readonly counterAccountId: string;
  readonly categoryId: string;
  readonly amountDecimal: string;
  readonly counterAmountDecimal: string;
  readonly titleOrPayee: string;
  readonly bookedOn: string;
  readonly currency: string;
}

export function createEmptyLocalQuickDraft(
  kind: LocalQuickDraftKind,
  params: {
    readonly scopeVisibility: Visibility;
    readonly accountId?: string;
    readonly counterAccountId?: string;
    readonly categoryId?: string;
    readonly currency: string;
    readonly bookedOn: string;
  },
): LocalQuickFormDraft {
  return {
    kind,
    scopeVisibility: params.scopeVisibility,
    accountId: params.accountId ?? "",
    counterAccountId: params.counterAccountId ?? "",
    categoryId: params.categoryId ?? "",
    amountDecimal: "",
    counterAmountDecimal: "",
    titleOrPayee: "",
    bookedOn: params.bookedOn,
    currency: params.currency,
  };
}

export function getIsoTodayInTimeZone(
  timeZone?: string | null,
  now: Date = new Date(),
): string {
  const tz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (tz.length > 0) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(now);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d && /^\d{4}$/.test(y)) {
        return `${y}-${m}-${d}`;
      }
    } catch {
      // Fallback safely to local clock if Intl rejects unknown timezone
    }
  }
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function createLocalId(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function resolveDefaultScopeVisibility(
  view: View,
  workspaceKind: WorkspaceKind,
): Visibility {
  if (view === "mine") return "private";
  if (view === "ours") return "shared";
  return workspaceKind === "household" ? "shared" : "private";
}

function formatMoneyMaybeMasked(
  rawMinor: unknown,
  currency: string,
  fmtLocale: string,
  masked: boolean,
): string {
  if (masked) return PRIVACY_MASK;
  if (typeof rawMinor !== "string" && typeof rawMinor !== "number") return "—";
  const str = String(rawMinor).trim();
  if (!/^-?\d+$/.test(str)) return "—";
  try {
    return formatMoney({ minor: BigInt(str), currency }, fmtLocale);
  } catch {
    return "—";
  }
}

function mapAmbiguousMessageKey(messageCode: string): string {
  switch (messageCode) {
    case "ACCOUNT_NOT_FOUND":
      return "tresoWorkbench.ambiguous.accountNotFound";
    case "AMBIGUOUS_ACCOUNT":
      return "tresoWorkbench.ambiguous.ambiguousAccount";
    case "TRANSFER_ACCOUNTS_NOT_FOUND":
      return "tresoWorkbench.ambiguous.transferAccountsNotFound";
    case "AMBIGUOUS_TRANSFER_ACCOUNTS":
      return "tresoWorkbench.ambiguous.ambiguousTransferAccounts";
    case "CROSS_CURRENCY_TRANSFER_NEEDS_AMOUNT":
      return "tresoWorkbench.ambiguous.crossCurrencyTransfer";
    case "CATEGORY_NOT_FOUND":
      return "tresoWorkbench.ambiguous.categoryNotFound";
    case "AMBIGUOUS_CATEGORY":
      return "tresoWorkbench.ambiguous.ambiguousCategory";
    default:
      return "tresoWorkbench.ambiguous.defaultHint";
  }
}

function mapLocalErrorKey(
  errorCode: string | null | undefined,
  statusCode?: number,
): string {
  if (statusCode === 429 || errorCode === "RATE_LIMITED" || errorCode === "TOO_MANY_REQUESTS") {
    return "issues.rateLimited.title";
  }
  if (errorCode === "CARD_SECRET_FORBIDDEN") {
    return "assistant.errors.cardSecretForbidden";
  }
  if (errorCode === "MODULE_DISABLED") {
    return "tresoWorkbench.receiptsDisabledNotice";
  }
  if (errorCode === "FORBIDDEN") {
    return "assistant.errors.forbidden";
  }
  if (errorCode === "DOCUMENT_TOO_LARGE") {
    return "tresoWorkbench.errors.fileTooLarge";
  }
  if (errorCode === "SPOOFED_FILE_TYPE" || errorCode === "UNSUPPORTED_MEDIA_TYPE") {
    return "tresoWorkbench.errors.unsupportedFile";
  }
  return "tresoWorkbench.errors.generic";
}

function TresoInstantReportCard({
  report,
  baseCurrency,
  fmtLocale,
  masked,
  onDismiss,
}: {
  readonly report: TresoInstantReportItem;
  readonly baseCurrency: string;
  readonly fmtLocale: string;
  readonly masked: boolean;
  readonly onDismiss: () => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const data = report.result;
  const currency =
    typeof data.baseCurrency === "string"
      ? data.baseCurrency
      : typeof data.currency === "string"
        ? data.currency
        : baseCurrency;

  const title = t(`tresoWorkbench.reports.${report.toolName}`, {
    defaultValue: t("tresoWorkbench.reports.generic"),
  });

  const renderBody = (): React.ReactNode => {
    if (report.toolName === "get_spending_breakdown") {
      const expenseVal = data.expenseMinor ?? data.totalOutflowMinor;
      const incomeVal = data.incomeMinor ?? data.totalInflowMinor;
      const netVal = data.netMinor;
      const rawCategories = Array.isArray(data.categories)
        ? (data.categories as Array<{
            name?: string;
            kind?: string;
            isUncategorized?: boolean;
            amountMinor?: string;
            expenseMinor?: string;
            totalMinor?: string;
          }>)
        : [];
      const hasKindField = rawCategories.some((c) => typeof c.kind === "string");
      const categories = hasKindField
        ? rawCategories.filter((c) => c.kind === "expense")
        : rawCategories;
      return (
        <div className="space-y-2">
          <div className="grid grid-cols-3 gap-1.5 text-center">
            <div className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
              <div className="text-[10px] text-[var(--tr-fg-subtle)]">
                {t("tresoWorkbench.reportLabels.expenses")}
              </div>
              <div className="mt-0.5 truncate font-mono text-xs font-bold text-[var(--tr-fg)]">
                {formatMoneyMaybeMasked(expenseVal, currency, fmtLocale, masked)}
              </div>
            </div>
            <div className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
              <div className="text-[10px] text-[var(--tr-fg-subtle)]">
                {t("tresoWorkbench.reportLabels.income")}
              </div>
              <div className="mt-0.5 truncate font-mono text-xs font-bold text-[var(--tr-success)]">
                {formatMoneyMaybeMasked(incomeVal, currency, fmtLocale, masked)}
              </div>
            </div>
            <div className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
              <div className="text-[10px] text-[var(--tr-fg-subtle)]">
                {t("tresoWorkbench.reportLabels.net")}
              </div>
              <div className="mt-0.5 truncate font-mono text-xs font-bold text-[var(--tr-fg)]">
                {formatMoneyMaybeMasked(netVal, currency, fmtLocale, masked)}
              </div>
            </div>
          </div>
          {categories.length > 0 ? (
            <ul className="space-y-1 text-[11px]">
              {categories.slice(0, 4).map((cat, idx) => {
                const isUncat =
                  cat.isUncategorized === true ||
                  cat.name === "Uncategorized expenses" ||
                  cat.name === "Uncategorized income" ||
                  !cat.name;
                const displayName = isUncat
                  ? t("tresoWorkbench.reportLabels.uncategorizedCategory", {
                      defaultValue: t("quickEntry.uncategorized"),
                    })
                  : cat.name!;
                return (
                  <li
                    key={`${cat.name ?? "cat"}-${idx}`}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="min-w-0 truncate text-[var(--tr-fg-muted)]">
                      {displayName}
                    </span>
                    <span className="shrink-0 font-mono font-medium text-[var(--tr-fg)]">
                      {formatMoneyMaybeMasked(
                        cat.amountMinor ?? cat.expenseMinor ?? cat.totalMinor,
                        currency,
                        fmtLocale,
                        masked,
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      );
    }

    if (report.toolName === "get_budget_status") {
      const budgets = Array.isArray(data.budgets)
        ? (data.budgets as Array<{
            id?: string;
            name?: string;
            spentMinor?: string;
            effectiveLimitMinor?: string;
            usedPercentBps?: number;
          }>)
        : [];
      if (budgets.length === 0) {
        return (
          <p className="text-[11px] text-[var(--tr-fg-muted)]">
            {t("tresoWorkbench.reportLabels.noBudgets")}
          </p>
        );
      }
      return (
        <ul className="space-y-1.5 text-[11px]">
          {budgets.slice(0, 5).map((b, idx) => {
            const pct =
              typeof b.usedPercentBps === "number"
                ? Math.round(b.usedPercentBps / 100)
                : 0;
            return (
              <li
                key={b.id ?? `b-${idx}`}
                className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2 py-1.5"
              >
                <span className="min-w-0 truncate font-medium text-[var(--tr-fg)]">
                  {b.name ?? t("nav.budgets")}
                </span>
                <span className="shrink-0 font-mono text-[var(--tr-fg-muted)]">
                  {formatMoneyMaybeMasked(
                    b.spentMinor,
                    currency,
                    fmtLocale,
                    masked,
                  )}{" "}
                  /{" "}
                  {formatMoneyMaybeMasked(
                    b.effectiveLimitMinor,
                    currency,
                    fmtLocale,
                    masked,
                  )}{" "}
                  ({masked ? PRIVACY_MASK : `${pct}%`})
                </span>
              </li>
            );
          })}
        </ul>
      );
    }

    if (report.toolName === "run_cashflow_forecast") {
      const hasNeg = data.hasNegativeClosing === true;
      return (
        <div className="space-y-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
              <div className="text-[10px] text-[var(--tr-fg-subtle)]">
                {t("tresoWorkbench.reportLabels.closingBalance")}
              </div>
              <div className="mt-0.5 truncate font-mono text-xs font-bold text-[var(--tr-fg)]">
                {formatMoneyMaybeMasked(
                  data.closingBalanceMinor,
                  currency,
                  fmtLocale,
                  masked,
                )}
              </div>
            </div>
            <div className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
              <div className="text-[10px] text-[var(--tr-fg-subtle)]">
                {t("tresoWorkbench.reportLabels.lowestBalance")}
              </div>
              <div
                className={`mt-0.5 truncate font-mono text-xs font-bold ${
                  masked
                    ? "text-[var(--tr-fg)]"
                    : hasNeg
                      ? "text-[var(--tr-danger)]"
                      : "text-[var(--tr-success)]"
                }`}
              >
                {formatMoneyMaybeMasked(
                  data.lowestBalanceMinor,
                  currency,
                  fmtLocale,
                  masked,
                )}
              </div>
            </div>
          </div>
          {hasNeg && !masked ? (
            <p className="text-[11px] font-medium text-[var(--tr-warn)]">
              {t("tresoWorkbench.reportLabels.forecastNegativeWarning")}
            </p>
          ) : null}
        </div>
      );
    }

    return (
      <p className="text-[11px] text-[var(--tr-fg-muted)]">
        {t("tresoWorkbench.reportLabels.readySummary")}
      </p>
    );
  };

  return (
    <section
      data-testid="treso-report-card"
      data-report-tool={report.toolName}
      className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs shadow-[var(--tr-elev-1)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <BarChart3
            className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <h3 className="truncate text-xs font-bold text-[var(--tr-fg)]">
            {title}
          </h3>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("common.close")}
          className="inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded text-[var(--tr-fg-subtle)] hover:bg-[var(--tr-surface-2)] hover:text-[var(--tr-fg)] md:h-7 md:w-7"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {renderBody()}
    </section>
  );
}

export function TresoLocalWorkbench({
  locale,
  baseCurrency,
  view,
  workspaceKind,
  workspaceRole,
  workspaceTimeZone,
  enabledModules,
  canWrite,
  screenId = "dashboard",
  realSignals,
  modeBActive = false,
  initialCommand = "",
  referenceData = EMPTY_TRESO_REFERENCE_DATA,
  persistedProposals = [],
  initialReports = [],
  onNavigate,
  onOpenGuide,
  onUserInteracted,
  onEditProposal,
  onProposalUpdated,
  onRefreshProposals,
  onRequestExpand,
}: TresoLocalWorkbenchProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked } = usePrivacyMode();
  const fmtLocale = getFormattingLocale(locale);

  const [commandText, setCommandText] = React.useState(initialCommand);
  const [targetVisibility, setTargetVisibility] = React.useState<Visibility>(
    () => resolveDefaultScopeVisibility(view, workspaceKind),
  );
  const [busy, setBusy] = React.useState(false);
  const [stagingReceipt, setStagingReceipt] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [scopeMissingNotice, setScopeMissingNotice] = React.useState<{
    readonly kind: "account" | "transfer" | "category";
    readonly missingScope: Visibility;
    readonly alternateScope: Visibility | null;
  } | null>(null);
  const [showReceiptsDisabledNotice, setShowReceiptsDisabledNotice] =
    React.useState(false);
  const isOwner = workspaceRole === "owner";
  const [ambiguousState, setAmbiguousState] = React.useState<{
    readonly messageKey: string;
    readonly suggestedQuickActions: readonly string[];
  } | null>(null);
  const [localQuickDraft, setLocalQuickDraft] =
    React.useState<LocalQuickFormDraft | null>(null);
  const [quickFormErrorKey, setQuickFormErrorKey] = React.useState<
    string | null
  >(null);
  const [quickFormPrivacyRevealed, setQuickFormPrivacyRevealed] =
    React.useState(false);
  const [mobileQuickCatalogExpanded, setMobileQuickCatalogExpanded] =
    React.useState(false);

  const [localProposals, setLocalProposals] = React.useState<
    readonly AiProposalViewDto[]
  >([]);
  const [receiptMetaById, setReceiptMetaById] = React.useState<
    Readonly<Record<string, TresoReceiptStageMeta>>
  >({});
  const [reports, setReports] =
    React.useState<readonly TresoInstantReportItem[]>(initialReports);

  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const commandInputRef = React.useRef<HTMLInputElement | null>(null);
  const feedScrollRef = React.useRef<HTMLDivElement | null>(null);
  const quickFormRef = React.useRef<HTMLFormElement | null>(null);
  const sessionEpochRef = React.useRef<number>(0);

  React.useEffect(() => {
    setTargetVisibility(resolveDefaultScopeVisibility(view, workspaceKind));
    setScopeMissingNotice(null);
    setLocalQuickDraft(null);
    setQuickFormErrorKey(null);
    setQuickFormPrivacyRevealed(false);
    setMobileQuickCatalogExpanded(false);
  }, [view, workspaceKind]);

  React.useEffect(() => {
    setQuickFormPrivacyRevealed(false);
  }, [masked]);

  // On mobile, collapse the quick action chips when opening a quick form and scroll straight
  // to the first required input (`treso-quick-form-amount`) or Privacy Mode reveal gate.
  const activeQuickDraftKind = localQuickDraft?.kind ?? null;
  React.useEffect(() => {
    if (!activeQuickDraftKind) {
      setMobileQuickCatalogExpanded(false);
      return;
    }
    setMobileQuickCatalogExpanded(false);
    const frameId =
      typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(() => {
            const formEl = quickFormRef.current;
            const feedEl = feedScrollRef.current;
            if (!formEl) return;
            const focusTarget =
              (formEl.querySelector(
                '[data-testid="treso-quick-form-privacy-gate"]',
              ) as HTMLElement | null) ??
              (formEl.querySelector(
                '[data-testid="treso-quick-form-amount"]',
              ) as HTMLElement | null) ??
              formEl;
            if (feedEl) {
              const feedRect = feedEl.getBoundingClientRect();
              const formRect = formEl.getBoundingClientRect();
              const delta = formRect.top - feedRect.top - 8;
              if (Number.isFinite(delta)) {
                feedEl.scrollTop = Math.max(0, feedEl.scrollTop + delta);
              }
            } else if (typeof focusTarget.scrollIntoView === "function") {
              focusTarget.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }
            if (
              !isMobileDrawerViewport() &&
              focusTarget.tagName === "INPUT" &&
              typeof focusTarget.focus === "function"
            ) {
              focusTarget.focus({ preventScroll: true });
            }
          })
        : null;
    return () => {
      if (
        frameId !== null &&
        typeof window !== "undefined" &&
        typeof window.cancelAnimationFrame === "function"
      ) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [activeQuickDraftKind, masked]);

  // Wipe ephemeral local receipts, proposals, quick drafts, and reports synchronously on session clear / user change
  React.useEffect(() => {
    const wipeLocalWorkbenchState = () => {
      sessionEpochRef.current += 1;
      setBusy(false);
      setStagingReceipt(false);
      setLocalProposals([]);
      setReceiptMetaById({});
      setReports([]);
      setCommandText("");
      setErrorMessage(null);
      setScopeMissingNotice(null);
      setAmbiguousState(null);
      setShowReceiptsDisabledNotice(false);
      setLocalQuickDraft(null);
      setQuickFormErrorKey(null);
      setQuickFormPrivacyRevealed(false);
    };
    const unsubClear = subscribeSessionClear(wipeLocalWorkbenchState);
    const unsubUser = subscribeSessionUserChange(wipeLocalWorkbenchState);
    return () => {
      sessionEpochRef.current += 1;
      unsubClear();
      unsubUser();
    };
  }, []);

  React.useEffect(() => {
    if (initialCommand.trim().length > 0) {
      setCommandText(initialCommand);
    }
  }, [initialCommand]);

  const moduleSet = React.useMemo(
    () => new Set<ModuleKey>(enabledModules),
    [enabledModules],
  );
  const receiptsEnabled = moduleSet.has("receipts_invoices");
  const budgetsEnabled = moduleSet.has("budgets");
  const goalsEnabled = moduleSet.has("goals");
  const forecastEnabled = moduleSet.has("subscriptions_cards");

  const showScopePill = view === "all" && workspaceKind === "household";

  const mergedProposals = React.useMemo(() => {
    const byId = new Map<string, AiProposalViewDto>();
    const order: string[] = [];
    const pickNewer = (
      existing: AiProposalViewDto,
      incoming: AiProposalViewDto,
    ): AiProposalViewDto => {
      try {
        return BigInt(incoming.revision) > BigInt(existing.revision)
          ? incoming
          : existing;
      } catch {
        return existing;
      }
    };
    for (const p of localProposals) {
      const prev = byId.get(p.id);
      if (!prev) {
        order.push(p.id);
        byId.set(p.id, p);
      } else {
        byId.set(p.id, pickNewer(prev, p));
      }
    }
    for (const p of persistedProposals) {
      const prev = byId.get(p.id);
      if (!prev) {
        order.push(p.id);
        byId.set(p.id, p);
      } else {
        byId.set(p.id, pickNewer(prev, p));
      }
    }
    return order.map((id) => byId.get(id)!);
  }, [localProposals, persistedProposals]);

  const upsertLocalProposal = React.useCallback(
    (proposal: AiProposalViewDto) => {
      setLocalProposals((prev) => [
        proposal,
        ...prev.filter((item) => item.id !== proposal.id),
      ]);
      onRefreshProposals?.();
    },
    [onRefreshProposals],
  );

  const handleCommandSubmit = async (event?: React.FormEvent) => {
    if (event) event.preventDefault();
    const trimmed = commandText.trim();
    if (!trimmed || busy || stagingReceipt) return;

    setErrorMessage(null);
    setScopeMissingNotice(null);
    setAmbiguousState(null);
    setShowReceiptsDisabledNotice(false);

    try {
      assertNoCardSecretsInText(trimmed, "command");
    } catch {
      setErrorMessage(t("assistant.errors.cardSecretForbidden"));
      return;
    }

    const requestEpoch = sessionEpochRef.current;
    setBusy(true);
    const res = await executeTresoCommand({
      text: trimmed,
      view,
      scopeVisibility: targetVisibility,
    });
    if (sessionEpochRef.current !== requestEpoch) return;
    setBusy(false);

    if (!res.ok) {
      setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
      return;
    }

    if (res.data.kind === "proposal") {
      upsertLocalProposal(res.data.proposal);
      setCommandText("");
      onRequestExpand?.();
    } else if (res.data.kind === "report") {
      const reportData = res.data;
      setReports((prev) => [
        {
          id: createLocalId("report"),
          toolName: reportData.toolName,
          view: reportData.view,
          result: reportData.result,
        },
        ...prev.slice(0, 3),
      ]);
      setCommandText("");
      onRequestExpand?.();
    } else if (res.data.kind === "ambiguous") {
      setAmbiguousState({
        messageKey: mapAmbiguousMessageKey(res.data.messageCode),
        suggestedQuickActions: res.data.suggestedQuickActions,
      });
    }
  };

  const handleReceiptSelected = async (file: File) => {
    setErrorMessage(null);
    setAmbiguousState(null);
    if (!receiptsEnabled) {
      setShowReceiptsDisabledNotice(true);
      return;
    }
    if (!canWrite) {
      setErrorMessage(t("assistant.errors.forbidden"));
      return;
    }
    if (file.size > MAX_RECEIPT_FILE_BYTES) {
      setErrorMessage(t("tresoWorkbench.errors.fileTooLarge"));
      return;
    }

    const requestEpoch = sessionEpochRef.current;
    setStagingReceipt(true);
    let clientThumbDataUrl: string | null = null;
    const isPdf =
      file.type.toLowerCase().includes("pdf") ||
      file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf && file.type.toLowerCase().startsWith("image/")) {
      try {
        const rawUrl = await readBlobAsDataUrl(file);
        if (sessionEpochRef.current !== requestEpoch) return;
        clientThumbDataUrl = sanitizeSafeImageDataUrl(rawUrl);
      } catch {
        if (sessionEpochRef.current !== requestEpoch) return;
        clientThumbDataUrl = null;
      }
    }

    const res = await stageTresoReceipt({
      file,
      view,
      visibility: targetVisibility,
      noAi: true,
      aiPolicy: "local_only",
    });
    if (sessionEpochRef.current !== requestEpoch) return;
    setStagingReceipt(false);

    if (!res.ok) {
      if (res.errorCode === "MODULE_DISABLED") {
        setShowReceiptsDisabledNotice(true);
        return;
      }
      setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
      return;
    }

    const staged = res.data;
    setReceiptMetaById((prev) => ({
      ...prev,
      [staged.proposal.id]: {
        thumbnailDataUrl: clientThumbDataUrl,
        mimeType: staged.document?.mimeType ?? file.type ?? null,
        originalFilename:
          staged.document?.originalFilename ?? file.name ?? null,
        candidates: staged.candidates ?? [],
        ocrUsed: staged.ocrUsed,
        ocrWarningCode: staged.ocrWarningCode,
      },
    }));
    upsertLocalProposal(staged.proposal);
    onRequestExpand?.();
  };

  const handleQuickAction = async (actionId: TresoQuickActionId | string) => {
    if (busy || stagingReceipt) return;
    setErrorMessage(null);
    setScopeMissingNotice(null);
    setAmbiguousState(null);
    setShowReceiptsDisabledNotice(false);

    if (actionId === "attach_receipt") {
      if (!receiptsEnabled) {
        setShowReceiptsDisabledNotice(true);
        return;
      }
      fileInputRef.current?.click();
      return;
    }

    const requestEpoch = sessionEpochRef.current;

    if (actionId === "report_spending") {
      setBusy(true);
      const res = await executeTresoReport({
        toolName: "get_spending_breakdown",
        view,
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setReports((prev) => [
        {
          id: createLocalId("report"),
          toolName: res.toolName,
          view: res.view,
          result: res.result,
        },
        ...prev.slice(0, 3),
      ]);
      onRequestExpand?.();
      return;
    }

    if (actionId === "report_budgets") {
      setBusy(true);
      const res = await executeTresoReport({
        toolName: "get_budget_status",
        view,
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setReports((prev) => [
        {
          id: createLocalId("report"),
          toolName: res.toolName,
          view: res.view,
          result: res.result,
        },
        ...prev.slice(0, 3),
      ]);
      onRequestExpand?.();
      return;
    }

    if (actionId === "report_forecast") {
      setBusy(true);
      const res = await executeTresoReport({
        toolName: "run_cashflow_forecast",
        view,
        args: { months: 3 },
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setReports((prev) => [
        {
          id: createLocalId("report"),
          toolName: res.toolName,
          view: res.view,
          result: res.result,
        },
        ...prev.slice(0, 3),
      ]);
      onRequestExpand?.();
      return;
    }

    if (!canWrite) {
      setErrorMessage(t("assistant.errors.forbidden"));
      return;
    }

    const today = getIsoTodayInTimeZone(workspaceTimeZone);
    const targetAccounts = filterAccountsByScope(
      referenceData.accounts,
      targetVisibility,
    );
    const otherVisibility: Visibility =
      targetVisibility === "shared" ? "private" : "shared";
    const otherScopeAccounts = showScopePill
      ? filterAccountsByScope(referenceData.accounts, otherVisibility)
      : [];
    // P0-5: Strictly NEVER silently fall back to an account from another visibility scope!
    const primaryAcc = targetAccounts[0] ?? null;

    if (actionId === "refresh_free_quotes") {
      setBusy(true);
      const res = await createTresoLocalProposal({
        proposalKind: "propose_refresh_free_quotes",
        view,
        args: {
          title: t("tresoWorkbench.quickActions.refresh_free_quotes"),
          rationale: t("tresoAction.refreshHint"),
        },
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok || !res.proposal) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      upsertLocalProposal(res.proposal);
      onRequestExpand?.();
      return;
    }

    // P1-03: Zero fictitious default amounts (`10/100/1000/5000`) persisted to API on click.
    // Open a clean empty local draft form in React memory; persist proposal only after explicit real-amount submit.
    if (actionId === "new_expense" || actionId === "new_income") {
      if (!primaryAcc) {
        setScopeMissingNotice({
          kind: "account",
          missingScope: targetVisibility,
          alternateScope:
            otherScopeAccounts.length > 0 ? otherVisibility : null,
        });
        return;
      }
      setQuickFormErrorKey(null);
      setLocalQuickDraft(
        createEmptyLocalQuickDraft(actionId, {
          scopeVisibility: primaryAcc.visibility,
          accountId: primaryAcc.id,
          currency: primaryAcc.currency || baseCurrency,
          bookedOn: today,
        }),
      );
      onRequestExpand?.();
      return;
    }

    if (actionId === "new_transfer") {
      const sameScopePool = primaryAcc
        ? targetAccounts.filter((a) => a.scopeId === primaryAcc.scopeId)
        : [];
      if (sameScopePool.length < 2) {
        const altPool =
          otherScopeAccounts.length >= 2 &&
          otherScopeAccounts.some(
            (a) =>
              a.scopeId === otherScopeAccounts[0]!.scopeId &&
              a.id !== otherScopeAccounts[0]!.id,
          )
            ? otherVisibility
            : null;
        setScopeMissingNotice({
          kind: "transfer",
          missingScope: targetVisibility,
          alternateScope: altPool,
        });
        return;
      }
      let fromAcc = sameScopePool[0]!;
      let toAcc = sameScopePool[1]!;
      if (fromAcc.currency !== toAcc.currency) {
        outer: for (let i = 0; i < sameScopePool.length; i += 1) {
          for (let j = i + 1; j < sameScopePool.length; j += 1) {
            if (sameScopePool[i]!.currency === sameScopePool[j]!.currency) {
              fromAcc = sameScopePool[i]!;
              toAcc = sameScopePool[j]!;
              break outer;
            }
          }
        }
      }
      setQuickFormErrorKey(null);
      setLocalQuickDraft(
        createEmptyLocalQuickDraft("new_transfer", {
          scopeVisibility: fromAcc.visibility,
          accountId: fromAcc.id,
          counterAccountId: toAcc.id,
          currency: fromAcc.currency || baseCurrency,
          bookedOn: today,
        }),
      );
      onRequestExpand?.();
      return;
    }

    if (actionId === "new_budget") {
      const expenseCats = filterCategoriesByScope(
        referenceData.categories,
        targetVisibility,
        "expense",
      );
      const otherScopeExpenseCats = showScopePill
        ? filterCategoriesByScope(
            referenceData.categories,
            otherVisibility,
            "expense",
          )
        : [];
      // P0-5: Strictly NEVER silently fall back to a category from another visibility scope!
      const cat = expenseCats[0] ?? null;
      if (!cat) {
        setScopeMissingNotice({
          kind: "category",
          missingScope: targetVisibility,
          alternateScope:
            otherScopeExpenseCats.length > 0 ? otherVisibility : null,
        });
        return;
      }
      setQuickFormErrorKey(null);
      setLocalQuickDraft(
        createEmptyLocalQuickDraft("new_budget", {
          scopeVisibility: cat.visibility,
          categoryId: cat.id,
          currency: baseCurrency,
          bookedOn: today,
        }),
      );
      onRequestExpand?.();
      return;
    }

    if (actionId === "new_goal") {
      setQuickFormErrorKey(null);
      setLocalQuickDraft(
        createEmptyLocalQuickDraft("new_goal", {
          scopeVisibility: targetVisibility,
          currency: baseCurrency,
          bookedOn: today,
        }),
      );
      onRequestExpand?.();
    }
  };

  const handleLocalQuickDraftSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!localQuickDraft || busy || stagingReceipt) return;
    if (masked && !quickFormPrivacyRevealed) return;
    setErrorMessage(null);
    setQuickFormErrorKey(null);

    const draft = localQuickDraft;
    const trimmedText = draft.titleOrPayee.trim();
    if (trimmedText.length > 0) {
      try {
        assertNoCardSecretsInText(trimmedText, "quickForm");
      } catch {
        setQuickFormErrorKey("assistant.errors.cardSecretForbidden");
        return;
      }
    }

    const requestEpoch = sessionEpochRef.current;

    if (draft.kind === "new_expense" || draft.kind === "new_income") {
      const scopedAccounts = filterAccountsByScope(
        referenceData.accounts,
        draft.scopeVisibility,
      );
      const chosenAcc = scopedAccounts.find((a) => a.id === draft.accountId);
      if (!chosenAcc) {
        setQuickFormErrorKey("tresoAction.validation.accountRequired");
        return;
      }
      const currency = chosenAcc.currency || baseCurrency;
      const minorBig = parseLocaleDecimalToMinor(draft.amountDecimal, currency);
      if (minorBig === null || minorBig <= 0n) {
        setQuickFormErrorKey("tresoAction.validation.amountRequired");
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.bookedOn)) {
        setQuickFormErrorKey("tresoAction.validation.dateRequired");
        return;
      }
      setBusy(true);
      const res = await createTresoLocalProposal({
        proposalKind: "propose_transaction",
        view,
        args: {
          title:
            trimmedText.length > 0
              ? trimmedText
              : t(`tresoWorkbench.quickActions.${draft.kind}`),
          rationale: t("tresoWorkbench.localDraftRationale"),
          kind: draft.kind === "new_income" ? "income" : "expense",
          accountId: chosenAcc.id,
          amountMinor: minorBig.toString(),
          currency,
          bookedOn: draft.bookedOn,
          ...(trimmedText.length > 0 ? { payee: trimmedText } : {}),
          scopeVisibility: chosenAcc.visibility,
        },
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok || !res.proposal) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setLocalQuickDraft(null);
      upsertLocalProposal(res.proposal);
      return;
    }

    if (draft.kind === "new_transfer") {
      const scopedAccounts = filterAccountsByScope(
        referenceData.accounts,
        draft.scopeVisibility,
      );
      const fromAcc = scopedAccounts.find((a) => a.id === draft.accountId);
      const toAcc = scopedAccounts.find((a) => a.id === draft.counterAccountId);
      if (!fromAcc) {
        setQuickFormErrorKey("tresoAction.validation.accountRequired");
        return;
      }
      if (!toAcc || toAcc.id === fromAcc.id || toAcc.scopeId !== fromAcc.scopeId) {
        setQuickFormErrorKey("tresoAction.validation.counterAccountRequired");
        return;
      }
      const fromCurrency = fromAcc.currency || baseCurrency;
      const toCurrency = toAcc.currency || baseCurrency;
      const minorBig = parseLocaleDecimalToMinor(
        draft.amountDecimal,
        fromCurrency,
      );
      if (minorBig === null || minorBig <= 0n) {
        setQuickFormErrorKey("tresoAction.validation.amountRequired");
        return;
      }
      const isCrossCurrency = fromCurrency !== toCurrency;
      let counterMinorStr: string | undefined;
      if (isCrossCurrency) {
        const counterBig = parseLocaleDecimalToMinor(
          draft.counterAmountDecimal,
          toCurrency,
        );
        if (counterBig === null || counterBig <= 0n) {
          setQuickFormErrorKey("tresoAction.validation.counterAmountRequired");
          return;
        }
        counterMinorStr = counterBig.toString();
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.bookedOn)) {
        setQuickFormErrorKey("tresoAction.validation.dateRequired");
        return;
      }
      setBusy(true);
      const res = await createTresoLocalProposal({
        proposalKind: "propose_transaction",
        view,
        args: {
          title:
            trimmedText.length > 0
              ? trimmedText
              : t("tresoWorkbench.quickActions.new_transfer"),
          rationale: t("tresoWorkbench.localDraftRationale"),
          kind: "transfer",
          accountId: fromAcc.id,
          counterAccountId: toAcc.id,
          amountMinor: minorBig.toString(),
          currency: fromCurrency,
          ...(counterMinorStr ? { counterAmountMinor: counterMinorStr } : {}),
          bookedOn: draft.bookedOn,
          scopeVisibility: fromAcc.visibility,
        },
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok || !res.proposal) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setLocalQuickDraft(null);
      upsertLocalProposal(res.proposal);
      return;
    }

    if (draft.kind === "new_budget") {
      const expenseCats = filterCategoriesByScope(
        referenceData.categories,
        draft.scopeVisibility,
        "expense",
      );
      const chosenCat = expenseCats.find((c) => c.id === draft.categoryId);
      if (!chosenCat) {
        setQuickFormErrorKey("tresoAction.validation.categoryRequired");
        return;
      }
      const limitBig = parseLocaleDecimalToMinor(
        draft.amountDecimal,
        baseCurrency,
      );
      if (limitBig === null || limitBig <= 0n) {
        setQuickFormErrorKey("tresoAction.validation.amountRequired");
        return;
      }
      setBusy(true);
      const res = await createTresoLocalProposal({
        proposalKind: "propose_budget",
        view,
        args: {
          title: `${t("nav.budgets")}: ${chosenCat.name}`,
          rationale: t("tresoWorkbench.localDraftRationale"),
          categoryId: chosenCat.id,
          limitMinor: limitBig.toString(),
          currency: baseCurrency,
          scopeVisibility: chosenCat.visibility,
        },
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok || !res.proposal) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setLocalQuickDraft(null);
      upsertLocalProposal(res.proposal);
      return;
    }

    if (draft.kind === "new_goal") {
      if (trimmedText.length === 0) {
        setQuickFormErrorKey("tresoAction.validation.nameRequired");
        return;
      }
      const targetBig = parseLocaleDecimalToMinor(
        draft.amountDecimal,
        baseCurrency,
      );
      if (targetBig === null || targetBig <= 0n) {
        setQuickFormErrorKey("tresoAction.validation.amountRequired");
        return;
      }
      setBusy(true);
      const res = await createTresoLocalProposal({
        proposalKind: "propose_goal",
        view,
        args: {
          title: trimmedText,
          rationale: t("tresoWorkbench.localDraftRationale"),
          name: trimmedText,
          targetMinor: targetBig.toString(),
          currency: baseCurrency,
          scopeVisibility: draft.scopeVisibility,
        },
      });
      if (sessionEpochRef.current !== requestEpoch) return;
      setBusy(false);
      if (!res.ok || !res.proposal) {
        setErrorMessage(t(mapLocalErrorKey(res.errorCode, res.statusCode)));
        return;
      }
      setLocalQuickDraft(null);
      upsertLocalProposal(res.proposal);
    }
  };

  const handleProposalMutated = (updated: AiProposalViewDto) => {
    upsertLocalProposal(updated);
    onProposalUpdated?.(updated);
  };

  const quickDraftAccounts = React.useMemo(
    () =>
      localQuickDraft
        ? filterAccountsByScope(
            referenceData.accounts,
            localQuickDraft.scopeVisibility,
          )
        : [],
    [localQuickDraft, referenceData.accounts],
  );

  const quickDraftCategories = React.useMemo(
    () =>
      localQuickDraft
        ? filterCategoriesByScope(
            referenceData.categories,
            localQuickDraft.scopeVisibility,
            "expense",
          )
        : [],
    [localQuickDraft, referenceData.categories],
  );

  const quickDraftFromAcc = React.useMemo(
    () =>
      localQuickDraft
        ? quickDraftAccounts.find((a) => a.id === localQuickDraft.accountId) ??
          null
        : null,
    [localQuickDraft, quickDraftAccounts],
  );

  const quickDraftToAcc = React.useMemo(
    () =>
      localQuickDraft
        ? quickDraftAccounts.find(
            (a) => a.id === localQuickDraft.counterAccountId,
          ) ?? null
        : null,
    [localQuickDraft, quickDraftAccounts],
  );

  const rankedQuickActions = React.useMemo(
    () =>
      rankModeAQuickActions({
        screenId,
        realSignals,
        enabledModules,
        canWrite,
        privacyMasked: masked,
      }),
    [screenId, realSignals, enabledModules, canWrite, masked],
  );

  const renderQuickActionIcon = (id: TresoQuickActionId): React.JSX.Element => {
    switch (id) {
      case "new_expense":
        return (
          <ArrowUpRight
            className="h-3.5 w-3.5 text-[var(--tr-danger)]"
            aria-hidden="true"
          />
        );
      case "new_income":
        return (
          <ArrowDownLeft
            className="h-3.5 w-3.5 text-[var(--tr-success)]"
            aria-hidden="true"
          />
        );
      case "new_transfer":
        return (
          <ArrowRightLeft
            className="h-3.5 w-3.5 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
        );
      case "attach_receipt":
        return (
          <Receipt
            className="h-3.5 w-3.5 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
        );
      case "new_budget":
        return (
          <Wallet
            className="h-3.5 w-3.5 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
        );
      case "new_goal":
        return (
          <Target
            className="h-3.5 w-3.5 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
        );
      case "refresh_free_quotes":
        return (
          <RefreshCw
            className="h-3.5 w-3.5 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
        );
      case "report_spending":
        return <BarChart3 className="h-3 w-3" aria-hidden="true" />;
      case "report_budgets":
        return <PiggyBank className="h-3 w-3" aria-hidden="true" />;
      case "report_forecast":
      default:
        return <TrendingUp className="h-3 w-3" aria-hidden="true" />;
    }
  };

  return (
    <div
      data-testid="treso-local-workbench"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--tr-surface)] md:overflow-hidden"
    >
      {/* Mode A Command + Unified Receipt Attachment Bar */}
      <form
        onSubmit={(e) => void handleCommandSubmit(e)}
        className="shrink-0 space-y-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-3"
      >
        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,application/pdf,.jpg,.jpeg,.png,.webp,.pdf"
            data-testid="treso-receipt-input"
            aria-label={t("tresoWorkbench.attachReceipt")}
            disabled={busy || stagingReceipt || !canWrite}
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleReceiptSelected(file);
            }}
          />

          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy || stagingReceipt || !canWrite}
            data-testid="treso-receipt-attach-btn"
            aria-label={t("tresoWorkbench.attachReceipt")}
            title={t("tresoWorkbench.attachReceipt")}
            onClick={() => {
              if (!receiptsEnabled) {
                setShowReceiptsDisabledNotice(true);
                return;
              }
              fileInputRef.current?.click();
            }}
            className="!h-[44px] !min-h-[44px] w-[44px] min-w-[44px] shrink-0 p-0 md:!h-9 md:!min-h-0 md:w-9 md:min-w-0"
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
          </Button>

          <input
            ref={commandInputRef}
            type="text"
            data-testid="treso-command-input"
            value={commandText}
            onChange={(e) => {
              setCommandText(e.target.value);
              onUserInteracted?.();
            }}
            disabled={busy || stagingReceipt}
            maxLength={1000}
            placeholder={
              masked
                ? t("tresoWorkbench.commandPlaceholderMasked")
                : t("tresoWorkbench.commandPlaceholder")
            }
            aria-label={t("tresoWorkbench.commandPlaceholder")}
            className="tr-input !min-h-[44px] min-w-0 flex-1 py-1.5 md:!min-h-[36px]"
          />

          <Button
            type="submit"
            size="sm"
            data-testid="treso-command-submit"
            disabled={busy || stagingReceipt || commandText.trim().length === 0}
            aria-label={t("tresoWorkbench.commandSubmit")}
            className="!h-[44px] !min-h-[44px] min-w-[44px] shrink-0 px-3 md:!h-9 md:!min-h-0 md:min-w-0 md:px-2.5"
          >
            <CornerDownLeft className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        {/* Explicit Target Visibility (separated from readView) + Mode A Strict Local-Only Receipt Indicator */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {showScopePill ? (
              <button
                type="button"
                data-testid="treso-receipt-scope-pill"
                onClick={() => {
                  setScopeMissingNotice(null);
                  setLocalQuickDraft(null);
                  setQuickFormErrorKey(null);
                  setTargetVisibility((prev) =>
                    prev === "shared" ? "private" : "shared",
                  );
                }}
                aria-label={t("tresoWorkbench.scopeToggleLabel")}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3 py-1 text-[11px] font-semibold text-[var(--tr-fg)] transition hover:border-[var(--tr-accent)] md:min-h-[28px] md:px-2.5 md:py-0.5"
              >
                <span data-testid="treso-target-visibility-hint">
                  {t("tresoWorkbench.targetVisibilityToggle", {
                    scope:
                      targetVisibility === "shared"
                        ? t("viewSwitcher.ours")
                        : t("viewSwitcher.mine"),
                  })}
                </span>
              </button>
            ) : (
              <span
                data-testid="treso-target-visibility-hint"
                className="tr-muted inline-flex items-center rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-0.5 text-[11px]"
              >
                {t("tresoWorkbench.targetVisibilityReadonly", {
                  scope:
                    targetVisibility === "shared"
                      ? t("viewSwitcher.ours")
                      : t("viewSwitcher.mine"),
                })}
              </span>
            )}

            {receiptsEnabled ? (
              <span
                data-testid="treso-receipt-local-only-badge"
                className="inline-flex items-center gap-1 rounded-full border border-[var(--tr-accent)]/40 bg-[var(--tr-accent-soft)]/50 px-2 py-0.5 text-[11px] font-medium text-[var(--tr-accent-soft-fg)]"
              >
                <ShieldOff className="h-3 w-3" aria-hidden="true" />
                <span>{t("tresoWorkbench.localOnlyReceiptBadge")}</span>
              </span>
            ) : null}
          </div>

          {stagingReceipt ? (
            <span className="text-[11px] font-medium text-[var(--tr-accent-soft-fg)]">
              {t("tresoWorkbench.stagingReceiptStatus")}
            </span>
          ) : null}
        </div>
      </form>

      {/* Scrollable Workbench Feed */}
      <div
        ref={feedScrollRef}
        data-testid="treso-workbench-feed"
        className="flex-1 space-y-3 bg-[var(--tr-surface)] px-4 py-3.5 md:overflow-y-auto"
      >
        {/* Receipts Module Disabled Inline Notice (owner -> 1-click propose_workspace_modules + /onboarding Setup CTA; member/viewer -> friendly notice only) */}
        {showReceiptsDisabledNotice ? (
          <div
            role="status"
            data-testid="treso-receipts-disabled-notice"
            className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] p-3 text-xs text-[var(--tr-warn-fg)]"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                aria-hidden="true"
              />
              <p className="leading-relaxed">
                {isOwner
                  ? t("tresoWorkbench.receiptsDisabledNotice")
                  : t("tresoWorkbench.receiptsDisabledMemberNotice")}
              </p>
            </div>
            {isOwner ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  data-testid="treso-enable-receipts-proposal-btn"
                  onClick={async () => {
                    if (busy) return;
                    const requestEpoch = sessionEpochRef.current;
                    setBusy(true);
                    const res = await createTresoLocalProposal({
                      proposalKind: "propose_workspace_modules",
                      view,
                      args: {
                        title: t("tresoWorkbench.enableReceiptsProposalTitle"),
                        rationale: t(
                          "tresoWorkbench.enableReceiptsProposalRationale",
                        ),
                        enableModules: ["receipts_invoices"],
                      },
                    });
                    if (sessionEpochRef.current !== requestEpoch) return;
                    setBusy(false);
                    if (!res.ok || !res.proposal) {
                      setErrorMessage(
                        t(mapLocalErrorKey(res.errorCode, res.statusCode)),
                      );
                      return;
                    }
                    setShowReceiptsDisabledNotice(false);
                    upsertLocalProposal(res.proposal);
                    onRequestExpand?.();
                  }}
                  className="min-h-[44px] md:min-h-[32px]"
                >
                  <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("tresoWorkbench.enableReceiptsQuickProposal")}</span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="treso-receipts-open-setup-btn"
                  onClick={() => onNavigate("/onboarding")}
                  className="min-h-[44px] md:min-h-[32px]"
                >
                  <span>{t("assistant.openSetup")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {scopeMissingNotice ? (
          <div
            role="status"
            data-testid="treso-scope-missing-notice"
            className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] p-3 text-xs text-[var(--tr-warn-fg)]"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                aria-hidden="true"
              />
              <p className="leading-relaxed">
                {scopeMissingNotice.kind === "account"
                  ? t("tresoWorkbench.scopeMissing.noAccountInScope", {
                      scope:
                        scopeMissingNotice.missingScope === "shared"
                          ? t("viewSwitcher.ours")
                          : t("viewSwitcher.mine"),
                    })
                  : scopeMissingNotice.kind === "transfer"
                    ? t(
                        "tresoWorkbench.scopeMissing.noTransferAccountsInScope",
                        {
                          scope:
                            scopeMissingNotice.missingScope === "shared"
                              ? t("viewSwitcher.ours")
                              : t("viewSwitcher.mine"),
                        },
                      )
                    : t("tresoWorkbench.scopeMissing.noCategoryInScope", {
                        scope:
                          scopeMissingNotice.missingScope === "shared"
                            ? t("viewSwitcher.ours")
                            : t("viewSwitcher.mine"),
                      })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {scopeMissingNotice.alternateScope ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="treso-scope-missing-switch-btn"
                  onClick={() => {
                    setTargetVisibility(scopeMissingNotice.alternateScope!);
                    setScopeMissingNotice(null);
                  }}
                  className="min-h-[44px] md:min-h-[32px]"
                >
                  {t("tresoWorkbench.scopeMissing.switchScopeCta", {
                    scope:
                      scopeMissingNotice.alternateScope === "shared"
                        ? t("viewSwitcher.ours")
                        : t("viewSwitcher.mine"),
                  })}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="treso-scope-missing-navigate-btn"
                onClick={() =>
                  onNavigate(
                    scopeMissingNotice.kind === "category"
                      ? "/rules"
                      : "/accounts",
                  )
                }
                className="min-h-[44px] md:min-h-[32px]"
              >
                <span>
                  {scopeMissingNotice.kind === "category"
                    ? t("tresoWorkbench.scopeMissing.openRulesCta")
                    : t("tresoWorkbench.scopeMissing.openAccountsCta")}
                </span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            data-testid="treso-workbench-error"
            className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)]/50 px-3 py-2 text-xs text-[var(--tr-danger)]"
          >
            <AlertTriangle
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {/* Ambiguous Command Fallback with 3 Closest Quick Actions */}
        {ambiguousState ? (
          <div
            data-testid="treso-ambiguous-fallback"
            className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
          >
            <p className="leading-relaxed text-[var(--tr-fg)]">
              {t(ambiguousState.messageKey)}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {ambiguousState.suggestedQuickActions.map((qaId) => (
                <Button
                  key={qaId}
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleQuickAction(qaId)}
                  className="min-h-[44px] px-3 text-[11px] md:h-7 md:min-h-0 md:px-2.5"
                >
                  {t(`tresoWorkbench.quickActions.${qaId}`, {
                    defaultValue: qaId,
                  })}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {/* Contextual Quick Action Chips (Zero-LLM, prioritized by screenId + realSignals) */}
        <section
          aria-label={t("tresoWorkbench.quickActionsHeading")}
          data-testid="treso-quick-actions-section"
          data-suppress-financial={
            rankedQuickActions.suppressFinancialPromotion ? "true" : "false"
          }
          className="space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--tr-fg-subtle)]">
              {t("tresoWorkbench.quickActionsHeading")}
            </p>
            {localQuickDraft ? (
              <button
                type="button"
                data-testid="treso-quick-actions-mobile-toggle"
                aria-expanded={mobileQuickCatalogExpanded}
                onClick={() =>
                  setMobileQuickCatalogExpanded((prev) => !prev)
                }
                className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-1 text-xs font-medium text-[var(--tr-fg-muted)] md:hidden"
              >
                <span>
                  {mobileQuickCatalogExpanded
                    ? t("tresoWorkbench.hideQuickActions")
                    : t("tresoWorkbench.showQuickActions")}
                </span>
                {mobileQuickCatalogExpanded ? (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            ) : null}
          </div>

          <div
            className={
              localQuickDraft && !mobileQuickCatalogExpanded
                ? "hidden space-y-2 md:block"
                : "space-y-2"
            }
          >
          {rankedQuickActions.suppressFinancialPromotion ? (
            <div
              data-testid="treso-security-actions-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs"
            >
              <span className="flex items-center gap-1.5 text-[var(--tr-fg-muted)]">
                <ShieldCheck
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <span>{t("tresoWorkbench.securityScreenHelpHint")}</span>
              </span>
              {onOpenGuide ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="treso-security-open-guide-btn"
                  onClick={onOpenGuide}
                  className="min-h-[44px] md:min-h-[30px]"
                >
                  <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("tresoGuide.openTopic")}</span>
                </Button>
              ) : null}
            </div>
          ) : null}

          {!rankedQuickActions.suppressFinancialPromotion &&
          rankedQuickActions.writeActions.length > 0 ? (
            <div
              data-testid="treso-quick-write-actions"
              className="flex flex-wrap gap-1.5"
            >
              {rankedQuickActions.writeActions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={busy || stagingReceipt}
                  data-testid={`treso-quick-action-${item.id}`}
                  data-promoted={item.promoted ? "true" : undefined}
                  onClick={() => {
                    onUserInteracted?.();
                    void handleQuickAction(item.id);
                  }}
                  className={`inline-flex min-h-[44px] items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition md:min-h-[32px] md:px-2.5 ${
                    item.promoted
                      ? "border-[var(--tr-accent)]/60 bg-[var(--tr-accent-soft)]/35 text-[var(--tr-fg)] hover:border-[var(--tr-accent)]"
                      : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg)] hover:border-[var(--tr-accent)] hover:bg-[var(--tr-surface-2)]"
                  }`}
                >
                  {renderQuickActionIcon(item.id)}
                  <span>{t(`tresoWorkbench.quickActions.${item.id}`)}</span>
                </button>
              ))}
            </div>
          ) : null}

          {/* Instant 0-LLM Reports Row (available to all roles including viewer) */}
          {rankedQuickActions.reportActions.length > 0 ? (
            <div
              data-testid="treso-quick-report-actions"
              className="flex flex-wrap gap-1.5 pt-0.5"
            >
              {rankedQuickActions.reportActions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={busy}
                  data-testid={`treso-quick-action-${item.id}`}
                  data-promoted={item.promoted ? "true" : undefined}
                  onClick={() => {
                    onUserInteracted?.();
                    void handleQuickAction(item.id);
                  }}
                  className={`inline-flex min-h-[44px] items-center gap-1 rounded-full border px-3 py-1 text-[11px] font-medium transition md:min-h-[30px] md:px-2.5 ${
                    item.promoted
                      ? "border-[var(--tr-accent)]/60 bg-[var(--tr-accent-soft)]/35 text-[var(--tr-fg)] hover:border-[var(--tr-accent)]"
                      : "border-[var(--tr-border)] bg-[var(--tr-surface-2)] text-[var(--tr-fg-muted)] hover:border-[var(--tr-accent)] hover:text-[var(--tr-fg)]"
                  }`}
                >
                  {renderQuickActionIcon(item.id)}
                  <span>{t(`tresoWorkbench.quickActions.${item.id}`)}</span>
                </button>
              ))}
            </div>
          ) : null}
          </div>
        </section>

        {/* P1-03: Empty Local Quick-Action Form (zero fictitious default amounts persisted before submit) */}
        {localQuickDraft ? (
          <form
            ref={quickFormRef}
            onSubmit={(e) => void handleLocalQuickDraftSubmit(e)}
            data-testid="treso-local-quick-form"
            data-quick-kind={localQuickDraft.kind}
            className="space-y-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-accent)]/60 bg-[var(--tr-surface-2)] p-3 text-xs shadow-[var(--tr-elev-1)]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-xs font-bold text-[var(--tr-fg)]">
                  {t(`tresoWorkbench.quickForm.title_${localQuickDraft.kind}`)}
                </h3>
                <p className="tr-muted mt-0.5 text-[11px] leading-snug">
                  {t("tresoWorkbench.quickForm.hint")}
                </p>
              </div>
              <button
                type="button"
                data-testid="treso-quick-form-close"
                aria-label={t("tresoWorkbench.quickForm.cancelAction")}
                onClick={() => {
                  setLocalQuickDraft(null);
                  setQuickFormErrorKey(null);
                }}
                className="inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded text-[var(--tr-fg-subtle)] hover:bg-[var(--tr-surface)] hover:text-[var(--tr-fg)] md:h-7 md:w-7"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {masked && !quickFormPrivacyRevealed ? (
              <div
                data-testid="treso-quick-form-privacy-gate"
                className="space-y-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5"
              >
                <p className="flex items-center gap-1.5 text-[11px] text-[var(--tr-fg-muted)]">
                  <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("tresoWorkbench.quickForm.privacyBlockedHint")}</span>
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="treso-quick-form-privacy-reveal"
                  onClick={() => setQuickFormPrivacyRevealed(true)}
                  className="min-h-[44px] w-full md:min-h-[32px]"
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("tresoPrivacy.revealAction")}</span>
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                {localQuickDraft.kind === "new_expense" ||
                localQuickDraft.kind === "new_income" ? (
                  <>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-account"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.accountLabel")}
                      </label>
                      <select
                        id="treso-qf-account"
                        data-testid="treso-quick-form-account"
                        value={localQuickDraft.accountId}
                        onChange={(e) => {
                          const nextAcc = quickDraftAccounts.find(
                            (a) => a.id === e.target.value,
                          );
                          setLocalQuickDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  accountId: e.target.value,
                                  currency:
                                    nextAcc?.currency || baseCurrency,
                                }
                              : null,
                          );
                        }}
                        className="tr-input !min-h-[44px] w-full text-xs md:!min-h-[34px]"
                      >
                        {quickDraftAccounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.name} ({acc.currency})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-amount"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.amountLabel", {
                          currency:
                            quickDraftFromAcc?.currency ||
                            localQuickDraft.currency,
                        })}
                      </label>
                      <input
                        id="treso-qf-amount"
                        type="text"
                        inputMode="decimal"
                        data-testid="treso-quick-form-amount"
                        value={localQuickDraft.amountDecimal}
                        onChange={(e) => {
                          setQuickFormErrorKey(null);
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, amountDecimal: e.target.value }
                              : null,
                          );
                        }}
                        placeholder={
                          masked
                            ? t("tresoPrivacy.amountPlaceholderNeutral")
                            : formatDecimalForInput(
                                t("tresoWorkbench.quickForm.amountPlaceholder"),
                                fmtLocale,
                              )
                        }
                        className="tr-input !min-h-[44px] w-full font-mono text-xs md:!min-h-[34px]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-payee"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.payeeLabel")}
                      </label>
                      <input
                        id="treso-qf-payee"
                        type="text"
                        maxLength={160}
                        data-testid="treso-quick-form-title"
                        value={localQuickDraft.titleOrPayee}
                        onChange={(e) =>
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, titleOrPayee: e.target.value }
                              : null,
                          )
                        }
                        placeholder={t(
                          "tresoWorkbench.quickForm.payeePlaceholder",
                        )}
                        className="tr-input !min-h-[44px] w-full text-xs md:!min-h-[34px]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-date"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.dateLabel")}
                      </label>
                      <input
                        id="treso-qf-date"
                        type="date"
                        lang={fmtLocale}
                        data-testid="treso-quick-form-date"
                        value={localQuickDraft.bookedOn}
                        onChange={(e) =>
                          setLocalQuickDraft((prev) =>
                            prev ? { ...prev, bookedOn: e.target.value } : null,
                          )
                        }
                        className="tr-input !min-h-[44px] w-full font-mono text-xs md:!min-h-[34px]"
                      />
                    </div>
                  </>
                ) : null}

                {localQuickDraft.kind === "new_transfer" ? (
                  <>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-from"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.fromAccountLabel")}
                      </label>
                      <select
                        id="treso-qf-from"
                        data-testid="treso-quick-form-from-account"
                        value={localQuickDraft.accountId}
                        onChange={(e) =>
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, accountId: e.target.value }
                              : null,
                          )
                        }
                        className="tr-input !min-h-[44px] w-full text-xs md:!min-h-[34px]"
                      >
                        {quickDraftAccounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.name} ({acc.currency})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-to"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.toAccountLabel")}
                      </label>
                      <select
                        id="treso-qf-to"
                        data-testid="treso-quick-form-to-account"
                        value={localQuickDraft.counterAccountId}
                        onChange={(e) =>
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, counterAccountId: e.target.value }
                              : null,
                          )
                        }
                        className="tr-input !min-h-[44px] w-full text-xs md:!min-h-[34px]"
                      >
                        {quickDraftAccounts
                          .filter(
                            (acc) =>
                              !quickDraftFromAcc ||
                              (acc.scopeId === quickDraftFromAcc.scopeId &&
                                acc.id !== quickDraftFromAcc.id),
                          )
                          .map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name} ({acc.currency})
                            </option>
                          ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-amount"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.amountLabel", {
                          currency:
                            quickDraftFromAcc?.currency || baseCurrency,
                        })}
                      </label>
                      <input
                        id="treso-qf-amount"
                        type="text"
                        inputMode="decimal"
                        data-testid="treso-quick-form-amount"
                        value={localQuickDraft.amountDecimal}
                        onChange={(e) => {
                          setQuickFormErrorKey(null);
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, amountDecimal: e.target.value }
                              : null,
                          );
                        }}
                        placeholder={
                          masked
                            ? t("tresoPrivacy.amountPlaceholderNeutral")
                            : formatDecimalForInput(
                                t("tresoWorkbench.quickForm.amountPlaceholder"),
                                fmtLocale,
                              )
                        }
                        className="tr-input !min-h-[44px] w-full font-mono text-xs md:!min-h-[34px]"
                      />
                    </div>
                    {quickDraftFromAcc &&
                    quickDraftToAcc &&
                    quickDraftFromAcc.currency !== quickDraftToAcc.currency ? (
                      <div className="space-y-1">
                        <label
                          htmlFor="treso-qf-counter-amount"
                          className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("tresoWorkbench.quickForm.counterAmountLabel", {
                            currency: quickDraftToAcc.currency,
                          })}
                        </label>
                        <input
                          id="treso-qf-counter-amount"
                          type="text"
                          inputMode="decimal"
                          data-testid="treso-quick-form-counter-amount"
                          value={localQuickDraft.counterAmountDecimal}
                          onChange={(e) => {
                            setQuickFormErrorKey(null);
                            setLocalQuickDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    counterAmountDecimal: e.target.value,
                                  }
                                : null,
                            );
                          }}
                          placeholder={
                            masked
                              ? t("tresoPrivacy.amountPlaceholderNeutral")
                              : formatDecimalForInput(
                                  t("tresoWorkbench.quickForm.amountPlaceholder"),
                                  fmtLocale,
                                )
                          }
                          className="tr-input !min-h-[44px] w-full font-mono text-xs md:!min-h-[34px]"
                        />
                      </div>
                    ) : null}
                  </>
                ) : null}

                {localQuickDraft.kind === "new_budget" ? (
                  <>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-category"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.categoryLabel")}
                      </label>
                      <select
                        id="treso-qf-category"
                        data-testid="treso-quick-form-category"
                        value={localQuickDraft.categoryId}
                        onChange={(e) =>
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, categoryId: e.target.value }
                              : null,
                          )
                        }
                        className="tr-input !min-h-[44px] w-full text-xs md:!min-h-[34px]"
                      >
                        {quickDraftCategories.map((cat) => (
                          <option key={cat.id} value={cat.id}>
                            {cat.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-amount"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.limitLabel", {
                          currency: baseCurrency,
                        })}
                      </label>
                      <input
                        id="treso-qf-amount"
                        type="text"
                        inputMode="decimal"
                        data-testid="treso-quick-form-amount"
                        value={localQuickDraft.amountDecimal}
                        onChange={(e) => {
                          setQuickFormErrorKey(null);
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, amountDecimal: e.target.value }
                              : null,
                          );
                        }}
                        placeholder={
                          masked
                            ? t("tresoPrivacy.amountPlaceholderNeutral")
                            : formatDecimalForInput(
                                t("tresoWorkbench.quickForm.amountPlaceholder"),
                                fmtLocale,
                              )
                        }
                        className="tr-input !min-h-[44px] w-full font-mono text-xs md:!min-h-[34px]"
                      />
                    </div>
                  </>
                ) : null}

                {localQuickDraft.kind === "new_goal" ? (
                  <>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-goal-name"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.goalNameLabel")}
                      </label>
                      <input
                        id="treso-qf-goal-name"
                        type="text"
                        maxLength={120}
                        data-testid="treso-quick-form-title"
                        value={localQuickDraft.titleOrPayee}
                        onChange={(e) => {
                          setQuickFormErrorKey(null);
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, titleOrPayee: e.target.value }
                              : null,
                          );
                        }}
                        placeholder={t(
                          "tresoWorkbench.quickForm.goalNamePlaceholder",
                        )}
                        className="tr-input !min-h-[44px] w-full text-xs md:!min-h-[34px]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="treso-qf-amount"
                        className="block text-[11px] font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("tresoWorkbench.quickForm.targetLabel", {
                          currency: baseCurrency,
                        })}
                      </label>
                      <input
                        id="treso-qf-amount"
                        type="text"
                        inputMode="decimal"
                        data-testid="treso-quick-form-amount"
                        value={localQuickDraft.amountDecimal}
                        onChange={(e) => {
                          setQuickFormErrorKey(null);
                          setLocalQuickDraft((prev) =>
                            prev
                              ? { ...prev, amountDecimal: e.target.value }
                              : null,
                          );
                        }}
                        placeholder={
                          masked
                            ? t("tresoPrivacy.amountPlaceholderNeutral")
                            : formatDecimalForInput(
                                t("tresoWorkbench.quickForm.amountPlaceholder"),
                                fmtLocale,
                              )
                        }
                        className="tr-input !min-h-[44px] w-full font-mono text-xs md:!min-h-[34px]"
                      />
                    </div>
                  </>
                ) : null}

                {quickFormErrorKey ? (
                  <p
                    role="alert"
                    data-testid="treso-quick-form-error"
                    className="text-[11px] font-medium text-[var(--tr-danger)]"
                  >
                    {t(quickFormErrorKey)}
                  </p>
                ) : null}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="treso-quick-form-cancel"
                    onClick={() => {
                      setLocalQuickDraft(null);
                      setQuickFormErrorKey(null);
                    }}
                    className="min-h-[44px] md:min-h-[32px]"
                  >
                    {t("tresoWorkbench.quickForm.cancelAction")}
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    data-testid="treso-quick-form-submit"
                    className="min-h-[44px] md:min-h-[32px]"
                  >
                    <span>{t("tresoWorkbench.quickForm.submitAction")}</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            )}
          </form>
        ) : null}

        {/* Instant 0-LLM Report Cards */}
        {reports.length > 0 ? (
          <div className="space-y-2.5">
            {reports.map((report) => (
              <TresoInstantReportCard
                key={report.id}
                report={report}
                baseCurrency={baseCurrency}
                fmtLocale={fmtLocale}
                masked={masked}
                onDismiss={() =>
                  setReports((prev) => prev.filter((r) => r.id !== report.id))
                }
              />
            ))}
          </div>
        ) : null}

        {/* Active & Pending Inline-Editable Action Preview Cards */}
        {mergedProposals.length > 0 ? (
          <div
            data-testid="treso-workbench-proposals"
            className="space-y-2.5"
          >
            {mergedProposals.map((proposal) => (
              <ProposalCard
                key={proposal.id}
                proposal={proposal}
                locale={locale}
                baseCurrency={baseCurrency}
                view={view}
                workspaceKind={workspaceKind}
                canWrite={canWrite}
                compact={true}
                referenceData={referenceData}
                receiptMeta={receiptMetaById[proposal.id] ?? null}
                onApproved={handleProposalMutated}
                onRejected={handleProposalMutated}
                onEdit={onEditProposal}
                onBeginEdit={onRequestExpand}
                onNavigate={onNavigate}
                onRefresh={onRefreshProposals}
              />
            ))}
          </div>
        ) : null}

        {/* Honest BYOK / Local Ollama Optional Upgrade Card (shown when Mode B is off) */}
        {!modeBActive ? (
          <section
            data-testid="treso-upgrade-card"
            className="space-y-2 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4 shadow-[var(--tr-elev-1)]"
          >
            <div className="flex items-center gap-2">
              <Sparkles
                className="h-4 w-4 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tr-accent-soft-fg)]">
                {t("treso.upgradeTitle")}
              </h3>
            </div>
            <p className="tr-muted text-xs leading-relaxed">
              {t("treso.upgradeDescription")}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onNavigate("/settings/ai")}
              data-testid="treso-upgrade-cta"
              className="min-h-[44px] md:min-h-[34px]"
            >
              <span>{t("treso.upgradeCta")}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </section>
        ) : null}
      </div>
    </div>
  );
}
