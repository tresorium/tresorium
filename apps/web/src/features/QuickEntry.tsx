import { VirtualSpacer } from "../components/VirtualSpacer.js";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ASSET_COST_KINDS,
  type AssetCostKind,
  type CategoryKind,
  currencyScale,
  formatMinorDecimal,
  getRecommendedCostKindsForAsset,
  MoneyOverflowError,
  minor,
  type PropertyAssetKind,
  type View,
  type Visibility,
  type WorkspaceKind,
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
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  ArrowRightLeft,
  Ban,
  Check,
  Lock,
  Minus,
  Plus,
  Sparkles,
  Split,
  Tag,
  Trash2,
  Users,
  Wallet,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import {
  parseTransactionsFilter,
  type QuickEntryKind,
} from "../lib/quickEntryFilter.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import type { AccountItemDto } from "./Accounts.js";
import { resolveQuickEntryView } from "./viewSync.js";

export interface CategoryItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parentCategoryId: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

export interface SplitItemDto {
  readonly id: string;
  readonly transactionId: string;
  readonly position: number;
  readonly categoryId: string;
  readonly amountMinor: string;
  readonly baseAmountMinor: string;
  readonly note: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

export interface TagSummaryItemDto {
  readonly id: string;
  readonly name: string;
  readonly color: string | null;
}

export interface TagOptionDto {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly color: string | null;
}

interface LearnPreviewItemDto {
  readonly transactionId: string;
  readonly categoryId: string;
  readonly sourceFingerprint: string;
  readonly suggestedName: string;
  readonly filters: {
    readonly payee?: string;
    readonly title?: string;
  };
  readonly matchingTransactionCount: number;
  readonly uncategorizedMatchingCount: number;
  readonly action: "create" | "update";
  readonly existingRuleId: string | null;
  readonly existingRuleCategoryId: string | null;
}

const UNCATEGORIZED_VALUE = "__uncategorized__";

const TAG_DOT_CLASSES: Readonly<Record<string, string>> = {
  emerald: "bg-emerald-500",
  sky: "bg-sky-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
  violet: "bg-violet-500",
  teal: "bg-teal-500",
  orange: "bg-orange-500",
  slate: "bg-slate-500",
};

function getTagDotClass(color: string | null | undefined): string {
  if (!color) return "bg-slate-400";
  return TAG_DOT_CLASSES[color.toLowerCase()] ?? "bg-[var(--tr-accent)]";
}

export interface TransactionItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly accountId: string;
  readonly bookedOn: string;
  readonly occurredOn: string | null;
  readonly amountMinor: string;
  readonly currency: string;
  readonly baseAmountMinor: string | null;
  readonly baseCurrency: string | null;
  readonly fxSnapshotId: string | null;
  readonly payee: string;
  readonly title: string;
  readonly categoryId: string | null;
  readonly source: string;
  readonly sourceId: string | null;
  readonly fingerprint: string | null;
  readonly status: "posted" | "voided";
  readonly voidedAt: string | null;
  readonly taxDeductiblePctBps: number | null;
  readonly costCenter: string | null;
  readonly createdAt: string;
  readonly revision: string;
  readonly splits: SplitItemDto[];
  readonly tags: TagSummaryItemDto[];
}

interface ListAccountsPayload {
  readonly workspaceKind: WorkspaceKind;
  readonly day: string;
  readonly accounts: AccountItemDto[];
}

interface ListCategoriesPayload {
  readonly categories: CategoryItemDto[];
}

interface ListTransactionsPayload {
  readonly workspaceKind: WorkspaceKind;
  readonly baseCurrency: string;
  readonly day: string;
  readonly transactions: TransactionItemDto[];
  readonly nextCursor: string | null;
}

export interface QuickEntryProps {
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly projectsEnabled?: boolean;
  readonly personalLoansEnabled?: boolean;
  readonly assetCostsEnabled?: boolean;
  readonly filterQuery?: string;
  readonly navTriggerSeq?: number;
  readonly onClearFilters?: () => void;
  readonly onOpenAccounts: () => void;
  readonly onNavigate?: (path: string) => void;
}

interface SplitFormRow {
  readonly key: string;
  categoryId: string;
  sign: "-" | "+";
  amountText: string;
  note: string;
}

function splitSignedParts(
  amountMinor: bigint,
  currency: string,
  defaultSign: "-" | "+",
): { sign: "-" | "+"; amountText: string } {
  const sign: "-" | "+" =
    amountMinor < 0n ? "-" : amountMinor > 0n ? "+" : defaultSign;
  const absMinor = amountMinor < 0n ? -amountMinor : amountMinor;
  return {
    sign,
    amountText: formatMinorDecimal(absMinor, currency),
  };
}

function parseSplitRowMinor(row: SplitFormRow, currency: string): bigint {
  const normalized = normalizeDecimalInput(row.amountText);
  const parsed = minor(normalized, currency);
  if (normalized.startsWith("-") || normalized.startsWith("+")) {
    return parsed;
  }
  const absMinor = parsed < 0n ? -parsed : parsed;
  if (absMinor === 0n) return 0n;
  return row.sign === "-" ? -absMinor : absMinor;
}

const INPUT_CLASS =
  "min-h-[42px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF_MISSING");
  }
  return data.csrfToken;
}

function normalizeDecimalInput(raw: string): string {
  return raw.trim().replace(/\s+/g, "").replace(",", ".");
}

function getLocalIsoToday(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function QuickEntry({
  locale,
  view: controlledView,
  projectsEnabled = false,
  personalLoansEnabled = false,
  assetCostsEnabled = false,
  filterQuery,
  navTriggerSeq = 0,
  onClearFilters,
  onOpenAccounts,
  onNavigate,
}: QuickEntryProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);
  const activeFilter = React.useMemo(
    () => parseTransactionsFilter(filterQuery),
    [filterQuery],
  );
  const effectiveView: View = resolveQuickEntryView(
    controlledView,
    activeFilter.view,
  );
  const hasActiveFilter = Boolean(
    activeFilter.view ||
      activeFilter.from ||
      activeFilter.to ||
      activeFilter.accountId ||
      activeFilter.categoryId ||
      activeFilter.uncategorized ||
      activeFilter.direction ||
      activeFilter.q,
  );
  const [pendingVoidTx, setPendingVoidTx] =
    React.useState<TransactionItemDto | null>(null);
  const highlightedRowRef = React.useRef<HTMLDivElement | null>(null);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [workspaceKind, setWorkspaceKind] =
    React.useState<WorkspaceKind>("personal");
  const [todayDay, setTodayDay] = React.useState<string>(getLocalIsoToday);
  const [accounts, setAccounts] = React.useState<AccountItemDto[]>([]);
  const [categories, setCategories] = React.useState<CategoryItemDto[]>([]);
  const [availableTags, setAvailableTags] = React.useState<TagOptionDto[]>([]);
  const [transactions, setTransactions] = React.useState<TransactionItemDto[]>(
    [],
  );
  const ledgerScrollRef = React.useRef<HTMLDivElement | null>(null);
  const virtualizeLedger = transactions.length > 50;
  const ledgerVirtualizer = useVirtualizer({
    count: virtualizeLedger ? transactions.length : 0,
    getScrollElement: () => ledgerScrollRef.current,
    estimateSize: () => 116,
    overscan: 6,
  });
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [showVoided, setShowVoided] = React.useState(false);

  // Quick Entry form state (pure in-memory React state, zero localStorage financial storage)
  const [entrySign, setEntrySign] = React.useState<QuickEntryKind>(
    () => activeFilter.entryKind ?? "expense",
  );
  React.useEffect(() => {
    if (activeFilter.entryKind) {
      setEntrySign(activeFilter.entryKind);
      setFormError(null);
      setSavedNotice(false);
    }
  }, [activeFilter.entryKind, navTriggerSeq]);
  const [amountText, setAmountText] = React.useState("");
  const [selectedAccountId, setSelectedAccountId] = React.useState("");
  const [transferTargetAccountId, setTransferTargetAccountId] =
    React.useState("");
  const [transferTargetAmountText, setTransferTargetAmountText] =
    React.useState("");
  const [bookedOn, setBookedOn] = React.useState<string>(getLocalIsoToday);
  const [selectedCategoryId, setSelectedCategoryId] = React.useState<string>(
    "",
  );
  const [payee, setPayee] = React.useState("");
  const [title, setTitle] = React.useState("");
  const [selectedProjectId, setSelectedProjectId] = React.useState("");
  const [availableProjects, setAvailableProjects] = React.useState<
    ReadonlyArray<{ readonly id: string; readonly scopeId: string; readonly name: string; readonly currency: string }>
  >([]);
  const [availableParties, setAvailableParties] = React.useState<
    ReadonlyArray<{ readonly id: string; readonly scopeId: string; readonly alias: string }>
  >([]);
  const [availableAssets, setAvailableAssets] = React.useState<
    ReadonlyArray<{
      readonly id: string;
      readonly scopeId: string;
      readonly name: string;
      readonly assetKind: PropertyAssetKind;
      readonly currency: string;
      readonly archivedAt: string | null;
    }>
  >([]);
  const [selectedAssetId, setSelectedAssetId] = React.useState("");
  const [selectedAssetCostKind, setSelectedAssetCostKind] =
    React.useState<AssetCostKind>("other");
  const [personalLoanMode, setPersonalLoanMode] = React.useState<
    "" | "expense" | "lent" | "borrowed"
  >("");
  const [personalLoanAlias, setPersonalLoanAlias] = React.useState("");
  const [personalLoanOwnText, setPersonalLoanOwnText] = React.useState("");
  const [taxDeductiblePct, setTaxDeductiblePct] = React.useState("");
  const [costCenter, setCostCenter] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [savedNotice, setSavedNotice] = React.useState(false);

  // Inline quick category creation
  const [addingCategory, setAddingCategory] = React.useState(false);
  const [newCategoryName, setNewCategoryName] = React.useState("");
  const [creatingCategory, setCreatingCategory] = React.useState(false);

  // Row action, Learn-once banner, Tags dialog & Split dialog state
  const [busyTxId, setBusyTxId] = React.useState<string | null>(null);
  const [listError, setListError] = React.useState<string | null>(null);
  const [learnPreview, setLearnPreview] =
    React.useState<LearnPreviewItemDto | null>(null);
  const [learnBusy, setLearnBusy] = React.useState(false);
  const [learnStatusNotice, setLearnStatusNotice] = React.useState<
    string | null
  >(null);
  const [tagsTarget, setTagsTarget] = React.useState<TransactionItemDto | null>(
    null,
  );
  const [selectedTagIds, setSelectedTagIds] = React.useState<string[]>([]);
  const [tagsError, setTagsError] = React.useState<string | null>(null);
  const [tagsSubmitting, setTagsSubmitting] = React.useState(false);
  const [splitTarget, setSplitTarget] =
    React.useState<TransactionItemDto | null>(null);
  const [splitRows, setSplitRows] = React.useState<SplitFormRow[]>([]);
  const [splitError, setSplitError] = React.useState<string | null>(null);
  const [splitSubmitting, setSplitSubmitting] = React.useState(false);

  const amountInputRef = React.useRef<HTMLInputElement | null>(null);
  const requestSeqRef = React.useRef(0);
  const abortRef = React.useRef<AbortController | null>(null);
  const loadMoreAbortRef = React.useRef<AbortController | null>(null);
  const hasLoadedOnceRef = React.useRef(false);
  const initialFocusDoneRef = React.useRef(false);

  const isBusinessWorkspace = workspaceKind === "business";

  const activeAccounts = React.useMemo(
    () => accounts.filter((a) => a.archivedAt === null),
    [accounts],
  );

  const accountById = React.useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );

  const categoryById = React.useMemo(
    () => new Map(categories.map((c) => [c.id, c])),
    [categories],
  );

  const selectedAccount = React.useMemo(
    () =>
      activeAccounts.find((a) => a.id === selectedAccountId) ??
      activeAccounts[activeAccounts.length - 1] ??
      null,
    [activeAccounts, selectedAccountId],
  );

  const activeCurrency = selectedAccount?.currency ?? "PLN";
  const activeScale = React.useMemo(() => {
    try {
      return currencyScale(activeCurrency);
    } catch {
      return 2;
    }
  }, [activeCurrency]);

  const transferTargetAccounts = React.useMemo(() => {
    if (!selectedAccount) return [];
    return activeAccounts.filter(
      (a) =>
        a.id !== selectedAccount.id && a.scopeId === selectedAccount.scopeId,
    );
  }, [activeAccounts, selectedAccount]);

  const selectedTransferTarget = React.useMemo(
    () =>
      transferTargetAccounts.find((a) => a.id === transferTargetAccountId) ??
      transferTargetAccounts[0] ??
      null,
    [transferTargetAccounts, transferTargetAccountId],
  );

  React.useEffect(() => {
    if (
      transferTargetAccountId &&
      !transferTargetAccounts.some((a) => a.id === transferTargetAccountId)
    ) {
      setTransferTargetAccountId(transferTargetAccounts[0]?.id ?? "");
    }
  }, [transferTargetAccounts, transferTargetAccountId]);

  const isCrossCurrencyTransfer = Boolean(
    entrySign === "transfer" &&
      selectedAccount &&
      selectedTransferTarget &&
      selectedTransferTarget.currency !== selectedAccount.currency,
  );

  // Scope-matched active categories for the selected account
  const scopedCategories = React.useMemo(() => {
    if (!selectedAccount) return [];
    const sameScope = categories.filter(
      (c) => c.archivedAt === null && c.scopeId === selectedAccount.scopeId,
    );
    const matchingKind = sameScope.filter(
      (c) => c.kind === entrySign || c.kind === "transfer",
    );
    return matchingKind.length > 0 ? matchingKind : sameScope;
  }, [categories, entrySign, selectedAccount]);

  React.useEffect(() => {
    if (
      selectedCategoryId &&
      !scopedCategories.some((c) => c.id === selectedCategoryId)
    ) {
      setSelectedCategoryId("");
    }
  }, [scopedCategories, selectedCategoryId]);

  const mapApiError = React.useCallback(
    (statusCode: number, code?: string): string => {
      if (statusCode === 403) return t("quickEntry.errors.forbidden");
      if (code === "SPLIT_SUM_MISMATCH") {
        return t("quickEntry.errors.splitSumMismatch");
      }
      if (code === "REVISION_CONFLICT") {
        return t("quickEntry.errors.revisionConflict");
      }
      if (code === "TRANSACTION_VOIDED") {
        return t("quickEntry.errors.voidedConflict");
      }
      if (code === "MISSING_FIX") {
        return t("quickEntry.errors.missingFx");
      }
      if (code === "MONEY_OVERFLOW") {
        return t("quickEntry.errors.overflow");
      }
      return t("quickEntry.errors.generic");
    },
    [t],
  );

  const loadLedger = React.useCallback(
    async (includeVoided: boolean, options?: { keepSelection?: boolean }) => {
      abortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      setLoadingMore(false);
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (!hasLoadedOnceRef.current && !options?.keepSelection) {
        setStatus("loading");
      }
      setListError(null);

      try {
        const scopeQs = new URLSearchParams({ view: effectiveView });
        const txQs = new URLSearchParams({ limit: "25", view: effectiveView });
        if (includeVoided) txQs.set("includeVoided", "true");
        if (activeFilter.accountId) {
          txQs.set("accountId", activeFilter.accountId);
        }
        if (activeFilter.from) txQs.set("from", activeFilter.from);
        if (activeFilter.to) txQs.set("to", activeFilter.to);
        if (activeFilter.categoryId) {
          txQs.set("categoryId", activeFilter.categoryId);
        }
        if (activeFilter.uncategorized) {
          txQs.set("uncategorized", "true");
        }
        if (activeFilter.direction) {
          txQs.set("direction", activeFilter.direction);
        }
        if (activeFilter.q) {
          txQs.set("q", activeFilter.q);
        }

        const [accRes, catRes, txRes, tagRes] = await Promise.all([
          fetch(`/api/v1/accounts?${scopeQs.toString()}`, {
            credentials: "include",
            signal: controller.signal,
          }),
          fetch(`/api/v1/categories?${scopeQs.toString()}`, {
            credentials: "include",
            signal: controller.signal,
          }),
          fetch(`/api/v1/transactions?${txQs.toString()}`, {
            credentials: "include",
            signal: controller.signal,
          }),
          fetch(`/api/v1/tags?${scopeQs.toString()}`, {
            credentials: "include",
            signal: controller.signal,
          }),
        ]);

        if (seq !== requestSeqRef.current) return;
        if (!accRes.ok || !catRes.ok || !txRes.ok) {
          if (!hasLoadedOnceRef.current) {
            setStatus("error");
          } else {
            setListError(t("quickEntry.errorDescription"));
          }
          return;
        }

        const [accData, catData, txData, tagData] = (await Promise.all([
          accRes.json(),
          catRes.json(),
          txRes.json(),
          tagRes.ok ? tagRes.json() : Promise.resolve({ tags: [] }),
        ])) as [
          ListAccountsPayload,
          ListCategoriesPayload,
          ListTransactionsPayload,
          { tags: TagOptionDto[] },
        ];

        if (seq !== requestSeqRef.current) return;

        const visibleActive = accData.accounts.filter(
          (a) => a.archivedAt === null,
        );
        const serverDay = txData.day || accData.day || getLocalIsoToday();

        setWorkspaceKind(txData.workspaceKind);
        setTodayDay(serverDay);
        setAccounts(accData.accounts);
        setCategories(catData.categories);
        setAvailableTags(tagData.tags ?? []);
        setTransactions(txData.transactions);
        setNextCursor(txData.nextCursor);

        // Auto-select explicitly requested accountId, kept selection, or last visible active account
        setSelectedAccountId((prev) => {
          if (
            activeFilter.accountId &&
            visibleActive.some((a) => a.id === activeFilter.accountId)
          ) {
            return activeFilter.accountId;
          }
          if (
            options?.keepSelection &&
            prev &&
            visibleActive.some((a) => a.id === prev)
          ) {
            return prev;
          }
          return visibleActive[visibleActive.length - 1]?.id ?? "";
        });
        setBookedOn((prev) =>
          options?.keepSelection && prev ? prev : serverDay,
        );
        hasLoadedOnceRef.current = true;
        setStatus("ready");
      } catch (err) {
        if (
          seq !== requestSeqRef.current ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        if (!hasLoadedOnceRef.current) {
          setStatus("error");
        } else {
          setListError(t("quickEntry.errorDescription"));
        }
      }
    },
    [t, activeFilter, effectiveView],
  );

  React.useEffect(() => {
    if (!projectsEnabled) {
      setAvailableProjects([]);
      setSelectedProjectId("");
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["projects"]);
    void fetch(`/api/v1/projects?view=${encodeURIComponent(effectiveView)}`, {
      credentials: "include",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { projects?: Array<{ id: string; scopeId: string; name: string; currency: string }> } | null) => {
        if (!cancelled && Array.isArray(json?.projects)) {
          setAvailableProjects(json.projects);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectsEnabled, effectiveView]);

  const scopedProjects = React.useMemo(() => {
    if (!projectsEnabled || !selectedAccount) return [];
    return availableProjects.filter((p) => p.scopeId === selectedAccount.scopeId);
  }, [projectsEnabled, selectedAccount, availableProjects]);

  React.useEffect(() => {
    if (
      selectedProjectId &&
      !scopedProjects.some((p) => p.id === selectedProjectId)
    ) {
      setSelectedProjectId("");
    }
  }, [selectedProjectId, scopedProjects]);

  React.useEffect(() => {
    if (!personalLoansEnabled) {
      setAvailableParties([]);
      setPersonalLoanMode("");
      setPersonalLoanAlias("");
      setPersonalLoanOwnText("");
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["personalLoans"]);
    void fetch(`/api/v1/local-parties?view=${encodeURIComponent(effectiveView)}`, {
      credentials: "include",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { parties?: Array<{ id: string; scopeId: string; alias: string }> } | null) => {
        if (!cancelled && Array.isArray(json?.parties)) {
          setAvailableParties(json.parties);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [personalLoansEnabled, effectiveView]);

  const scopedParties = React.useMemo(() => {
    if (!personalLoansEnabled || !selectedAccount) return [];
    return availableParties.filter((p) => p.scopeId === selectedAccount.scopeId);
  }, [personalLoansEnabled, selectedAccount, availableParties]);

  React.useEffect(() => {
    if (!assetCostsEnabled) {
      setAvailableAssets([]);
      setSelectedAssetId("");
      setSelectedAssetCostKind("other");
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["assetCosts"]);
    void fetch(
      `/api/v1/assets/overview?view=${encodeURIComponent(effectiveView)}`,
      { credentials: "include" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          json: {
            properties?: Array<{
              id: string;
              scopeId: string;
              name: string;
              assetKind: PropertyAssetKind;
              currency: string;
              archivedAt: string | null;
            }>;
          } | null,
        ) => {
          if (!cancelled && Array.isArray(json?.properties)) {
            setAvailableAssets(
              json.properties.filter((p) => p.archivedAt === null),
            );
          }
        },
      )
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [assetCostsEnabled, effectiveView]);

  const scopedAssets = React.useMemo(() => {
    if (!assetCostsEnabled || !selectedAccount) return [];
    return availableAssets.filter((a) => a.scopeId === selectedAccount.scopeId);
  }, [assetCostsEnabled, selectedAccount, availableAssets]);

  const selectedAssetObj = React.useMemo(
    () => scopedAssets.find((a) => a.id === selectedAssetId) ?? null,
    [scopedAssets, selectedAssetId],
  );

  const assetCostKindsForSelected = React.useMemo(
    () =>
      selectedAssetObj
        ? getRecommendedCostKindsForAsset(selectedAssetObj.assetKind)
        : ASSET_COST_KINDS,
    [selectedAssetObj],
  );

  React.useEffect(() => {
    if (
      selectedAssetId &&
      (!scopedAssets.some((a) => a.id === selectedAssetId) ||
        entrySign !== "expense")
    ) {
      setSelectedAssetId("");
    }
  }, [selectedAssetId, scopedAssets, entrySign]);

  React.useEffect(() => {
    if (
      selectedAssetObj &&
      !assetCostKindsForSelected.includes(selectedAssetCostKind)
    ) {
      setSelectedAssetCostKind(assetCostKindsForSelected[0] ?? "other");
    }
  }, [selectedAssetObj, assetCostKindsForSelected, selectedAssetCostKind]);

  // Clear typed personal-loan alias whenever the selected account switches scope
  // so a private pseudonym can NEVER cross into a shared-scope transaction!
  const prevAccountScopeIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const nextScopeId = selectedAccount?.scopeId ?? null;
    if (
      prevAccountScopeIdRef.current !== null &&
      nextScopeId !== null &&
      prevAccountScopeIdRef.current !== nextScopeId
    ) {
      setPersonalLoanAlias("");
    }
    prevAccountScopeIdRef.current = nextScopeId;
  }, [selectedAccount?.scopeId]);

  React.useEffect(() => {
    if (
      (entrySign === "income" &&
        (personalLoanMode === "expense" || personalLoanMode === "lent")) ||
      (entrySign === "expense" && personalLoanMode === "borrowed")
    ) {
      setPersonalLoanMode("");
      setPersonalLoanOwnText("");
    }
  }, [entrySign, personalLoanMode]);

  // Immediately clear stale ledger rows and suggestions when scope view changes
  React.useEffect(() => {
    hasLoadedOnceRef.current = false;
    setAccounts([]);
    setCategories([]);
    setAvailableTags([]);
    setTransactions([]);
    setSelectedProjectId("");
    setPersonalLoanMode("");
    setPersonalLoanAlias("");
    setPersonalLoanOwnText("");
    setNextCursor(null);
    setLearnPreview(null);
    setLearnStatusNotice(null);
    setStatus("loading");
  }, [effectiveView]);

  React.useEffect(() => {
    void loadLedger(showVoided, { keepSelection: hasLoadedOnceRef.current });
    return () => {
      abortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [loadLedger, showVoided]);

  // Immediately focus amount input when Quick Entry becomes ready with an active account
  React.useEffect(() => {
    if (
      status === "ready" &&
      activeAccounts.length > 0 &&
      !initialFocusDoneRef.current
    ) {
      initialFocusDoneRef.current = true;
      amountInputRef.current?.focus();
    }
  }, [status, activeAccounts.length]);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const seq = requestSeqRef.current;

    setLoadingMore(true);
    setListError(null);
    try {
      const qs = new URLSearchParams({
        limit: "25",
        cursor: nextCursor,
        view: effectiveView,
      });
      if (showVoided) qs.set("includeVoided", "true");
      if (activeFilter.accountId) {
        qs.set("accountId", activeFilter.accountId);
      }
      if (activeFilter.from) qs.set("from", activeFilter.from);
      if (activeFilter.to) qs.set("to", activeFilter.to);
      if (activeFilter.categoryId) {
        qs.set("categoryId", activeFilter.categoryId);
      }
      if (activeFilter.uncategorized) {
        qs.set("uncategorized", "true");
      }
      if (activeFilter.direction) {
        qs.set("direction", activeFilter.direction);
      }
      if (activeFilter.q) {
        qs.set("q", activeFilter.q);
      }
      const res = await fetch(`/api/v1/transactions?${qs.toString()}`, {
        credentials: "include",
        signal: controller.signal,
      });
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      if (!res.ok) {
        setListError(t("quickEntry.errorDescription"));
        return;
      }
      const data = (await res.json()) as ListTransactionsPayload;
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      setTransactions((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const appended = data.transactions.filter((item) => !seen.has(item.id));
        return [...prev, ...appended];
      });
      setNextCursor(data.nextCursor);
    } catch (err) {
      if (
        seq !== requestSeqRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setListError(t("quickEntry.errorDescription"));
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
      }
      if (seq === requestSeqRef.current) {
        setLoadingMore(false);
      }
    }
  };

  const handleQuickAddCategory = async () => {
    if (!selectedAccount) return;
    const trimmed = newCategoryName.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      setFormError(t("quickEntry.errors.categoryNameRequired"));
      return;
    }
    setCreatingCategory(true);
    setFormError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/categories", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("cat-create"),
        },
        body: JSON.stringify({
          name: trimmed,
          kind: entrySign,
          visibility: selectedAccount.visibility,
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setFormError(mapApiError(res.status, errJson.code));
        return;
      }
      const data = (await res.json()) as { category: CategoryItemDto };
      setCategories((prev) => [...prev, data.category]);
      setSelectedCategoryId(data.category.id);
      setNewCategoryName("");
      setAddingCategory(false);
    } catch {
      setFormError(t("quickEntry.errors.generic"));
    } finally {
      setCreatingCategory(false);
    }
  };

  const handleQuickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSavedNotice(false);

    if (!selectedAccount) {
      setFormError(t("quickEntry.errors.accountRequired"));
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bookedOn)) {
      setFormError(t("quickEntry.errors.dateRequired"));
      return;
    }

    const normalized = normalizeDecimalInput(amountText);
    let parsedUnsigned: bigint;
    try {
      parsedUnsigned = minor(normalized, selectedAccount.currency);
    } catch (err) {
      if (err instanceof MoneyOverflowError) {
        setFormError(t("quickEntry.errors.overflow"));
      } else {
        setFormError(
          t("quickEntry.errors.amountRequired", {
            currency: selectedAccount.currency,
            scale: activeScale,
          }),
        );
      }
      return;
    }

    if (parsedUnsigned === 0n) {
      setFormError(
        t("quickEntry.errors.amountRequired", {
          currency: selectedAccount.currency,
          scale: activeScale,
        }),
      );
      return;
    }

    const absMinor = parsedUnsigned < 0n ? -parsedUnsigned : parsedUnsigned;

    if (entrySign === "transfer") {
      if (!selectedTransferTarget) {
        setFormError(t("quickEntry.errors.transferTargetRequired"));
        return;
      }
      let targetAbsMinor = absMinor;
      if (selectedTransferTarget.currency !== selectedAccount.currency) {
        const normTarget = normalizeDecimalInput(transferTargetAmountText);
        let targetScale = 2;
        try {
          targetScale = currencyScale(selectedTransferTarget.currency);
        } catch {
          targetScale = 2;
        }
        try {
          const parsedTarget = minor(normTarget, selectedTransferTarget.currency);
          targetAbsMinor = parsedTarget < 0n ? -parsedTarget : parsedTarget;
        } catch (err) {
          if (err instanceof MoneyOverflowError) {
            setFormError(t("quickEntry.errors.overflow"));
          } else {
            setFormError(
              t("quickEntry.errors.amountRequired", {
                currency: selectedTransferTarget.currency,
                scale: targetScale,
              }),
            );
          }
          return;
        }
        if (targetAbsMinor === 0n) {
          setFormError(
            t("quickEntry.errors.amountRequired", {
              currency: selectedTransferTarget.currency,
              scale: targetScale,
            }),
          );
          return;
        }
      }

      setSubmitting(true);
      try {
        const csrfToken = await fetchCsrfToken();
        const transferTitle =
          title.trim() || t("quickEntry.transferDefaultTitle");
        const outRes = await fetch("/api/v1/transactions", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("tx-transfer-out"),
          },
          body: JSON.stringify({
            accountId: selectedAccount.id,
            bookedOn,
            amountMinor: (-absMinor).toString(),
            payee: selectedTransferTarget.name,
            title: transferTitle,
          }),
        });
        if (!outRes.ok) {
          const errJson = (await outRes.json().catch(() => ({}))) as {
            code?: string;
          };
          setFormError(mapApiError(outRes.status, errJson.code));
          return;
        }
        const outJson = (await outRes.json()) as {
          transaction?: { id?: string };
        };
        const leftId = outJson.transaction?.id;

        const inRes = await fetch("/api/v1/transactions", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("tx-transfer-in"),
          },
          body: JSON.stringify({
            accountId: selectedTransferTarget.id,
            bookedOn,
            amountMinor: targetAbsMinor.toString(),
            payee: selectedAccount.name,
            title: transferTitle,
          }),
        });
        if (!inRes.ok) {
          const errJson = (await inRes.json().catch(() => ({}))) as {
            code?: string;
          };
          setFormError(mapApiError(inRes.status, errJson.code));
          return;
        }
        const inJson = (await inRes.json()) as {
          transaction?: { id?: string };
        };
        const rightId = inJson.transaction?.id;

        if (leftId && rightId) {
          const pairRes = await fetch("/api/v1/transfers/pair", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("tx-transfer-pair"),
            },
            body: JSON.stringify({
              leftTransactionId: leftId,
              rightTransactionId: rightId,
            }),
          });
          if (!pairRes.ok) {
            const errJson = (await pairRes.json().catch(() => ({}))) as {
              code?: string;
            };
            setFormError(mapApiError(pairRes.status, errJson.code));
            await loadLedger(showVoided, { keepSelection: true });
            return;
          }
        }

        setAmountText("");
        setTransferTargetAmountText("");
        setTitle("");
        setSavedNotice(true);
        await loadLedger(showVoided, { keepSelection: true });
        amountInputRef.current?.focus();
      } catch {
        setFormError(t("quickEntry.errors.generic"));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const signedMinor = entrySign === "expense" ? -absMinor : absMinor;

    // Validate optional personal-loan inputs UP FRONT before committing the transaction
    let preparedPersonalLoan:
      | {
          readonly mode: "expense" | "lent" | "borrowed";
          readonly trimmedAlias: string;
          readonly matchedPartyId?: string;
          readonly ownMinorVal: bigint | null;
        }
      | null = null;

    if (personalLoansEnabled && personalLoanMode !== "") {
      const trimmedAlias = personalLoanAlias.trim();
      if (trimmedAlias.length === 0) {
        setFormError(t("personalLoans.errors.participantRequired"));
        return;
      }
      let ownMinorVal: bigint | null = null;
      if (personalLoanMode === "expense") {
        const rawOwn = personalLoanOwnText.trim().replace(",", ".");
        if (rawOwn.length > 0) {
          let parsedOwn: bigint;
          try {
            parsedOwn = minor(rawOwn, selectedAccount.currency);
          } catch {
            setFormError(t("personalLoans.errors.invalidAmount"));
            return;
          }
          if (parsedOwn < 0n || parsedOwn >= absMinor) {
            setFormError(t("personalLoans.errors.invalidAmount"));
            return;
          }
          ownMinorVal = parsedOwn;
        }
      }
      const matchedParty = scopedParties.find(
        (p) => p.alias.trim().toLowerCase() === trimmedAlias.toLowerCase(),
      );
      preparedPersonalLoan = {
        mode: personalLoanMode,
        trimmedAlias,
        ...(matchedParty ? { matchedPartyId: matchedParty.id } : {}),
        ownMinorVal,
      };
    }

    const payload: Record<string, unknown> = {
      accountId: selectedAccount.id,
      bookedOn,
      amountMinor: signedMinor.toString(),
      payee: payee.trim(),
      title: title.trim(),
      ...(selectedCategoryId ? { categoryId: selectedCategoryId } : {}),
    };

    if (isBusinessWorkspace) {
      const trimmedPct = taxDeductiblePct.trim();
      if (trimmedPct.length > 0) {
        const pctNum = Number.parseInt(trimmedPct, 10);
        if (Number.isInteger(pctNum) && pctNum >= 0 && pctNum <= 100) {
          payload.taxDeductiblePctBps = pctNum * 100;
        }
      }
      const trimmedCc = costCenter.trim();
      if (trimmedCc.length > 0) {
        payload.costCenter = trimmedCc;
      }
    }

    setSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/transactions", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tx-quick"),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setFormError(mapApiError(res.status, errJson.code));
        return;
      }

      const validProject =
        projectsEnabled && selectedProjectId
          ? (scopedProjects.find(
              (p) =>
                p.id === selectedProjectId &&
                p.scopeId === selectedAccount.scopeId,
            ) ?? null)
          : null;

      const validAsset =
        assetCostsEnabled && entrySign === "expense" && selectedAssetId
          ? (scopedAssets.find(
              (a) =>
                a.id === selectedAssetId &&
                a.scopeId === selectedAccount.scopeId,
            ) ?? null)
          : null;

      let createdTxId: string | undefined;
      let createdTxRevision: string | undefined;
      if (validProject || preparedPersonalLoan !== null || validAsset) {
        const createdJson = (await res.json().catch(() => null)) as {
          transaction?: { id?: string; revision?: string };
        } | null;
        createdTxId = createdJson?.transaction?.id;
        createdTxRevision = createdJson?.transaction?.revision;
      }

      const postAttachErrors: string[] = [];
      if (validProject) {
        if (!createdTxId) {
          postAttachErrors.push(t("projects.errors.quickAssignFailed"));
        } else {
          try {
            const partRes = await fetch(
              `/api/v1/projects/${validProject.id}/parts`,
              {
                method: "POST",
                credentials: "include",
                headers: {
                  "content-type": "application/json",
                  "x-csrf-token": csrfToken,
                  "idempotency-key": createIdempotencyKey("proj-quick"),
                },
                body: JSON.stringify({
                  partKind: entrySign === "expense" ? "expense" : "refund",
                  transactionId: createdTxId,
                  minor: absMinor.toString(10),
                }),
              },
            );
            if (!partRes.ok) {
              const partErr = (await partRes.json().catch(() => ({}))) as {
                code?: string;
              };
              postAttachErrors.push(
                partErr.code === "PROJECT_OVER_ALLOCATION"
                  ? t("projects.errors.overAllocation")
                  : partRes.status === 404
                    ? t("projects.errors.notFound")
                    : t("projects.errors.quickAssignFailed"),
              );
            }
          } catch {
            postAttachErrors.push(t("projects.errors.quickAssignFailed"));
          }
        }
      }

      if (preparedPersonalLoan !== null) {
        if (!createdTxId) {
          postAttachErrors.push(t("personalLoans.errors.quickAttachFailed"));
        } else {
          try {
            const partyTarget = preparedPersonalLoan.matchedPartyId
              ? { partyId: preparedPersonalLoan.matchedPartyId }
              : { partyAlias: preparedPersonalLoan.trimmedAlias };
            let plBody: Record<string, unknown>;
            if (preparedPersonalLoan.mode === "expense") {
              if (preparedPersonalLoan.ownMinorVal !== null) {
                plBody = {
                  kind: "expense",
                  transactionId: createdTxId,
                  ...partyTarget,
                  principalMinor: (
                    absMinor - preparedPersonalLoan.ownMinorVal
                  ).toString(10),
                  ownMinor: preparedPersonalLoan.ownMinorVal.toString(10),
                };
              } else {
                plBody = {
                  kind: "expense",
                  transactionId: createdTxId,
                  splitMode: "equal",
                  includeOwnShare: true,
                  participants: [partyTarget],
                };
              }
            } else {
              plBody = {
                kind: preparedPersonalLoan.mode,
                transactionId: createdTxId,
                ...partyTarget,
                principalMinor: absMinor.toString(10),
              };
            }

            const plRes = await fetch("/api/v1/personal-loans", {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
                "idempotency-key": createIdempotencyKey("pl-quick"),
              },
              body: JSON.stringify(plBody),
            });
            if (!plRes.ok) {
              const plErr = (await plRes.json().catch(() => ({}))) as {
                code?: string;
              };
              postAttachErrors.push(
                plErr.code === "PERSONAL_LOAN_OVER_ALLOCATION"
                  ? t("personalLoans.errors.overAllocation")
                  : plErr.code === "PERSONAL_LOAN_SIGN_MISMATCH"
                    ? t("personalLoans.errors.signMismatch")
                    : t("personalLoans.errors.quickAttachFailed"),
              );
            }
          } catch {
            postAttachErrors.push(t("personalLoans.errors.quickAttachFailed"));
          }
        }
      }

      if (validAsset) {
        if (!createdTxId || !createdTxRevision) {
          postAttachErrors.push(t("assetCosts.quickEntry.attachError"));
        } else {
          try {
            const assetRes = await fetch(
              `/api/v1/transactions/${encodeURIComponent(createdTxId)}/asset-parts`,
              {
                method: "PUT",
                credentials: "include",
                headers: {
                  "content-type": "application/json",
                  "x-csrf-token": csrfToken,
                  "idempotency-key": createIdempotencyKey("asset-quick"),
                },
                body: JSON.stringify({
                  revision: createdTxRevision,
                  parts: [
                    {
                      assetId: validAsset.id,
                      splitId: null,
                      minor: absMinor.toString(10),
                      kind: selectedAssetCostKind,
                    },
                  ],
                }),
              },
            );
            if (!assetRes.ok) {
              postAttachErrors.push(t("assetCosts.quickEntry.attachError"));
            }
          } catch {
            postAttachErrors.push(t("assetCosts.quickEntry.attachError"));
          }
        }
      }

      setAmountText("");
      setPayee("");
      setTitle("");
      setSelectedProjectId("");
      setSelectedAssetId("");
      setSelectedAssetCostKind("other");
      setPersonalLoanMode("");
      setPersonalLoanAlias("");
      setPersonalLoanOwnText("");
      setTaxDeductiblePct("");
      setCostCenter("");
      if (postAttachErrors.length > 0) {
        setSavedNotice(false);
        setFormError(postAttachErrors.join(" "));
      } else {
        setSavedNotice(true);
      }
      await loadLedger(showVoided, { keepSelection: true });
      amountInputRef.current?.focus();
    } catch {
      setFormError(t("quickEntry.errors.generic"));
    } finally {
      setSubmitting(false);
    }
  };

  const openSplitDialog = (txItem: TransactionItemDto) => {
    const scopeCats = categories.filter(
      (c) => c.archivedAt === null && c.scopeId === txItem.scopeId,
    );
    const fallbackCat = scopeCats[0]?.id ?? "";
    const secondCat = scopeCats[1]?.id ?? fallbackCat;
    const total = BigInt(txItem.amountMinor);
    const defaultSign: "-" | "+" = total > 0n ? "+" : "-";

    if (txItem.splits.length > 0) {
      setSplitRows(
        txItem.splits.map((sp, idx) => {
          const formatted = splitSignedParts(
            BigInt(sp.amountMinor),
            txItem.currency,
            defaultSign,
          );
          return {
            key: `sp-${idx}-${sp.id}`,
            categoryId: sp.categoryId,
            sign: formatted.sign,
            amountText: formatted.amountText,
            note: sp.note ?? "",
          };
        }),
      );
    } else {
      const half = total / 2n;
      const remainder = total - half;
      const halfFmt = splitSignedParts(half, txItem.currency, defaultSign);
      const remFmt = splitSignedParts(remainder, txItem.currency, defaultSign);
      setSplitRows([
        {
          key: `sp-new-0-${Date.now()}`,
          categoryId: txItem.categoryId ?? fallbackCat,
          sign: halfFmt.sign,
          amountText: halfFmt.amountText,
          note: "",
        },
        {
          key: `sp-new-1-${Date.now()}`,
          categoryId: secondCat,
          sign: remFmt.sign,
          amountText: remFmt.amountText,
          note: "",
        },
      ]);
    }
    setSplitError(null);
    setSplitPrivacyRevealed(false);
    setSplitTarget(txItem);
  };

  const [splitPrivacyRevealed, setSplitPrivacyRevealed] = React.useState(false);
  React.useEffect(() => {
    if (!privacyMasked) {
      setSplitPrivacyRevealed(false);
    }
  }, [privacyMasked]);

  const splitScopeCategories = React.useMemo(() => {
    if (!splitTarget) return [];
    return categories.filter(
      (c) => c.archivedAt === null && c.scopeId === splitTarget.scopeId,
    );
  }, [categories, splitTarget]);

  const splitSummary = React.useMemo(() => {
    if (!splitTarget) {
      return {
        targetMinor: 0n,
        allocatedMinor: 0n,
        remainingMinor: 0n,
        allRowsValid: false,
      };
    }
    const targetMinor = BigInt(splitTarget.amountMinor);
    let allocatedMinor = 0n;
    let allRowsValid = splitRows.length > 0;

    for (const row of splitRows) {
      if (!row.categoryId) {
        allRowsValid = false;
      }
      try {
        const parsed = parseSplitRowMinor(row, splitTarget.currency);
        allocatedMinor += parsed;
      } catch {
        allRowsValid = false;
      }
    }

    return {
      targetMinor,
      allocatedMinor,
      remainingMinor: targetMinor - allocatedMinor,
      allRowsValid,
    };
  }, [splitRows, splitTarget]);

  const handleSaveSplit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!splitTarget) return;
    setSplitError(null);

    const parsedParts: Array<{
      categoryId: string;
      amountMinor: string;
      note: string | null;
    }> = [];

    for (const row of splitRows) {
      if (!row.categoryId) {
        setSplitError(t("quickEntry.errors.splitPartsInvalid"));
        return;
      }
      try {
        const value = parseSplitRowMinor(row, splitTarget.currency);
        parsedParts.push({
          categoryId: row.categoryId,
          amountMinor: value.toString(),
          note: row.note.trim() || null,
        });
      } catch {
        setSplitError(t("quickEntry.errors.splitPartsInvalid"));
        return;
      }
    }

    if (splitSummary.remainingMinor !== 0n) {
      setSplitError(t("quickEntry.errors.splitSumMismatch"));
      return;
    }

    setSplitSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/transactions/${splitTarget.id}/split`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tx-split"),
        },
        body: JSON.stringify({
          revision: splitTarget.revision,
          parts: parsedParts,
        }),
      });

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setSplitError(mapApiError(res.status, errJson.code));
        return;
      }

      setSplitTarget(null);
      await loadLedger(showVoided, { keepSelection: true });
    } catch {
      setSplitError(t("quickEntry.errors.generic"));
    } finally {
      setSplitSubmitting(false);
    }
  };

  const handleChangeTransactionCategory = async (
    txItem: TransactionItemDto,
    nextVal: string,
  ) => {
    const nextCategoryId = nextVal === UNCATEGORIZED_VALUE ? null : nextVal;
    if (nextCategoryId === txItem.categoryId) return;

    setBusyTxId(txItem.id);
    setListError(null);
    setLearnStatusNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const patchRes = await fetch(`/api/v1/transactions/${txItem.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tx-cat"),
        },
        body: JSON.stringify({
          revision: txItem.revision,
          categoryId: nextCategoryId,
        }),
      });
      if (!patchRes.ok) {
        const errJson = (await patchRes.json().catch(() => ({}))) as {
          code?: string;
        };
        setListError(mapApiError(patchRes.status, errJson.code));
        return;
      }

      const patched = (await patchRes.json()) as {
        transaction: TransactionItemDto;
      };
      setTransactions((prev) =>
        prev.map((item) =>
          item.id === patched.transaction.id ? patched.transaction : item,
        ),
      );

      // Pure read-only learn preview after manual category change (0 rules created!)
      if (
        nextCategoryId !== null &&
        (txItem.payee.trim().length > 0 || txItem.title.trim().length > 0)
      ) {
        const previewRes = await fetch("/api/v1/rules/learn/preview", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            transactionId: txItem.id,
            categoryId: nextCategoryId,
            view: effectiveView,
          }),
        });
        if (previewRes.ok) {
          const previewData = (await previewRes.json()) as {
            preview: LearnPreviewItemDto;
          };
          setLearnPreview(previewData.preview);
        } else {
          setLearnPreview(null);
        }
      } else {
        setLearnPreview(null);
      }
    } catch {
      setListError(t("quickEntry.errors.generic"));
    } finally {
      setBusyTxId(null);
    }
  };

  const handleConfirmLearnRule = async () => {
    if (!learnPreview || learnBusy) return;
    setLearnBusy(true);
    setListError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/rules/learn", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("rule-learn"),
        },
        body: JSON.stringify({
          transactionId: learnPreview.transactionId,
          categoryId: learnPreview.categoryId,
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setListError(mapApiError(res.status, errJson.code));
        return;
      }
      const data = (await res.json()) as {
        action: "created" | "updated" | "unchanged";
      };
      setLearnPreview(null);
      setLearnStatusNotice(
        data.action === "created"
          ? t("quickEntry.learnBanner.savedToast")
          : data.action === "updated"
            ? t("quickEntry.learnBanner.updatedToast")
            : t("quickEntry.learnBanner.unchangedToast"),
      );
    } catch {
      setListError(t("quickEntry.errors.generic"));
    } finally {
      setLearnBusy(false);
    }
  };

  const openTagsDialog = (txItem: TransactionItemDto) => {
    setTagsTarget(txItem);
    setSelectedTagIds(txItem.tags.map((tag) => tag.id));
    setTagsError(null);
  };

  const handleSaveTransactionTags = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tagsTarget) return;
    setTagsSubmitting(true);
    setTagsError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/transactions/${tagsTarget.id}/tags`, {
        method: "PUT",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tx-tags"),
        },
        body: JSON.stringify({ tagIds: selectedTagIds }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setTagsError(mapApiError(res.status, errJson.code));
        return;
      }
      const data = (await res.json()) as { transaction: TransactionItemDto };
      setTransactions((prev) =>
        prev.map((item) =>
          item.id === data.transaction.id ? data.transaction : item,
        ),
      );
      setTagsError(null);
      setTagsTarget(null);
    } catch {
      setTagsError(t("quickEntry.errors.generic"));
    } finally {
      setTagsSubmitting(false);
    }
  };

  const handleVoidTransaction = async (txItem: TransactionItemDto) => {
    setBusyTxId(txItem.id);
    setListError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/transactions/${txItem.id}/void`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tx-void"),
        },
        body: JSON.stringify({ revision: txItem.revision }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setListError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadLedger(showVoided, { keepSelection: true });
    } catch {
      setListError(t("quickEntry.errors.generic"));
    } finally {
      setBusyTxId(null);
    }
  };

  React.useEffect(() => {
    if (!activeFilter.txId || status !== "ready") return;
    const node = highlightedRowRef.current;
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeFilter.txId, status, transactions]);

  const day0ReturnTarget = activeFilter.entryKind
    ? `/transactions?kind=${activeFilter.entryKind}`
    : "/transactions";

  const hasActiveListFilter = Boolean(
    hasActiveFilter || activeFilter.txId || showVoided,
  );

  const txSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    if (activeAccounts.length === 0) {
      sigs.push("day0_no_accounts");
    } else if (
      !hasActiveListFilter &&
      transactions.length === 0 &&
      nextCursor === null
    ) {
      sigs.push("day0_no_transactions");
    }
    if (
      transactions.some(
        (tx) =>
          tx.status === "posted" &&
          !tx.voidedAt &&
          tx.source !== "transfer" &&
          tx.categoryId === null &&
          (tx.splits?.length ?? 0) === 0,
      )
    ) {
      sigs.push("transactions_uncategorized");
    }
    return sigs;
  }, [status, activeAccounts.length, hasActiveListFilter, transactions, nextCursor]);

  useTresoScreen({
    screenId: "transactions",
    subTab: entrySign,
    realSignals: txSignals,
    entityHint: "transaction",
    dataState:
      status === "loading" ? "loading" : status === "error" ? "error" : "ready",
  });

  useTresoFocusTarget("transaction.category", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="quick-entry-category-select"], [data-testid="quick-entry-view"]',
    );
    focusDomElementSafely(el);
  });

  return (
    <div data-testid="quick-entry-view" className="mx-auto max-w-4xl space-y-6">
      <div className="space-y-1">
        <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
          {t("quickEntry.title")}
        </h1>
        <p className="tr-muted text-sm">{t("quickEntry.subtitle")}</p>
      </div>

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="quick-entry-loading"
          title={t("quickEntry.loadingTitle")}
          description={t("quickEntry.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="quick-entry-error"
          title={t("quickEntry.errorTitle")}
          description={t("quickEntry.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadLedger(showVoided)}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : activeAccounts.length === 0 ? (
        <StatePanel
          state="empty"
          testId="quick-entry-no-accounts"
          title={t("quickEntry.noAccountsTitle")}
          description={t("quickEntry.noAccountsDescription")}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="primary"
                size="md"
                data-testid="quick-entry-add-account-cta"
                className="min-h-[44px]"
                onClick={() => {
                  if (onNavigate) {
                    onNavigate(
                      `/accounts?create=1&returnTo=${encodeURIComponent(day0ReturnTarget)}`,
                    );
                  } else {
                    onOpenAccounts();
                  }
                }}
              >
                <Wallet className="h-4 w-4" aria-hidden="true" />
                <span>{t("quickEntry.addAccountAndReturn")}</span>
              </Button>
              {onNavigate ? (
                <Button
                  variant="secondary"
                  size="md"
                  data-testid="quick-entry-day0-import-cta"
                  className="min-h-[44px]"
                  onClick={() => onNavigate("/import")}
                >
                  <span>{t("nav.import")}</span>
                </Button>
              ) : null}
            </div>
          }
        />
      ) : (
        <>
          {/* Mobile-first Quick Entry Card (<= 5s entry) */}
          <Card data-testid="quick-entry-card">
            <form
              onSubmit={(e) => void handleQuickSubmit(e)}
              noValidate
              className="space-y-4"
              data-testid="quick-entry-form"
            >
              {formError ? (
                <div
                  role="alert"
                  data-testid="quick-entry-form-error"
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
                >
                  {formError}
                </div>
              ) : null}

              {savedNotice ? (
                <div
                  role="status"
                  data-testid="quick-entry-saved-notice"
                  className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--tr-accent-soft-fg)]"
                >
                  <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("quickEntry.savedToast")}</span>
                </div>
              ) : null}

              {/* Sign toggle + Auto-focused decimal amount input */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div
                  role="group"
                  aria-label={t("quickEntry.amountLabel")}
                  className="grid grid-cols-3 gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-1 sm:w-72 sm:shrink-0"
                >
                  <button
                    type="button"
                    data-testid="quick-entry-sign-expense"
                    aria-pressed={entrySign === "expense"}
                    onClick={() => setEntrySign("expense")}
                    className={`flex min-h-[40px] items-center justify-center gap-1 rounded-[var(--tr-radius-sm)] px-2 text-xs font-bold transition ${
                      entrySign === "expense"
                        ? "bg-[var(--tr-danger-solid-bg)] text-[var(--tr-danger-solid-fg)] shadow-sm"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    <Minus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("quickEntry.expense")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="quick-entry-sign-income"
                    aria-pressed={entrySign === "income"}
                    onClick={() => setEntrySign("income")}
                    className={`flex min-h-[40px] items-center justify-center gap-1 rounded-[var(--tr-radius-sm)] px-2 text-xs font-bold transition ${
                      entrySign === "income"
                        ? "bg-[var(--tr-accent)] text-[var(--tr-accent-fg)] shadow-sm"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("quickEntry.income")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="quick-entry-sign-transfer"
                    aria-pressed={entrySign === "transfer"}
                    onClick={() => setEntrySign("transfer")}
                    className={`flex min-h-[40px] items-center justify-center gap-1 rounded-[var(--tr-radius-sm)] px-2 text-xs font-bold transition ${
                      entrySign === "transfer"
                        ? "bg-[var(--tr-fg)] text-[var(--tr-surface)] shadow-sm"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("quickEntry.transfer")}</span>
                  </button>
                </div>

                <div className="min-w-0 flex-1 space-y-1">
                  <label
                    htmlFor="quick-entry-amount"
                    className="block text-xs font-semibold"
                  >
                    {t("quickEntry.amountLabel")}
                  </label>
                  <div className="relative flex items-center">
                    <input
                      ref={amountInputRef}
                      id="quick-entry-amount"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      autoFocus
                      placeholder={t("quickEntry.amountPlaceholder")}
                      value={amountText}
                      onChange={(e) => {
                        setAmountText(e.target.value);
                        if (savedNotice) setSavedNotice(false);
                      }}
                      data-testid="quick-entry-amount"
                      className="min-h-[50px] w-full rounded-[var(--tr-radius-sm)] border-2 border-[var(--tr-accent)] bg-[var(--tr-surface)] py-2 pl-3.5 pr-16 text-2xl font-bold tr-mono text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)]"
                    />
                    <span className="pointer-events-none absolute right-3 rounded bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs font-bold tr-mono text-[var(--tr-fg-muted)]">
                      {activeCurrency}
                    </span>
                  </div>
                </div>
              </div>

              {/* Pre-filled last visible account & today's date */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="quick-entry-account"
                    className="block text-xs font-semibold"
                  >
                    {entrySign === "transfer"
                      ? t("quickEntry.transferFromAccount")
                      : t("quickEntry.accountLabel")}
                  </label>
                  <Select
                    value={selectedAccount?.id ?? ""}
                    onValueChange={setSelectedAccountId}
                  >
                    <SelectTrigger
                      id="quick-entry-account"
                      data-testid="quick-entry-account"
                      aria-label={
                        entrySign === "transfer"
                          ? t("quickEntry.transferFromAccount")
                          : t("quickEntry.accountLabel")
                      }
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {activeAccounts.map((acc) => (
                          <SelectItem key={acc.id} value={acc.id}>
                            {acc.name} ({acc.currency})
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                {entrySign === "transfer" ? (
                  <div className="space-y-1">
                    <label
                      htmlFor="quick-entry-transfer-target"
                      className="block text-xs font-semibold"
                    >
                      {t("quickEntry.transferToAccount")}
                    </label>
                    {transferTargetAccounts.length > 0 ? (
                      <Select
                        value={selectedTransferTarget?.id ?? ""}
                        onValueChange={setTransferTargetAccountId}
                      >
                        <SelectTrigger
                          id="quick-entry-transfer-target"
                          data-testid="quick-entry-transfer-target"
                          aria-label={t("quickEntry.transferToAccount")}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {transferTargetAccounts.map((acc) => (
                              <SelectItem key={acc.id} value={acc.id}>
                                {acc.name} ({acc.currency})
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    ) : (
                      <div
                        data-testid="quick-entry-transfer-no-target"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs tr-muted"
                      >
                        <span>{t("quickEntry.transferNoTargetAccount")}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={onOpenAccounts}
                        >
                          {t("quickEntry.goToAccounts")}
                        </Button>
                      </div>
                    )}
                  </div>
                ) : null}

                {isCrossCurrencyTransfer && selectedTransferTarget ? (
                  <div className="space-y-1">
                    <label
                      htmlFor="quick-entry-transfer-target-amount"
                      className="block text-xs font-semibold"
                    >
                      {t("quickEntry.transferTargetAmountLabel", {
                        currency: selectedTransferTarget.currency,
                      })}
                    </label>
                    <input
                      id="quick-entry-transfer-target-amount"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder={t("quickEntry.amountPlaceholder")}
                      value={transferTargetAmountText}
                      onChange={(e) =>
                        setTransferTargetAmountText(e.target.value)
                      }
                      data-testid="quick-entry-transfer-target-amount"
                      className={`${INPUT_CLASS} tr-mono`}
                    />
                  </div>
                ) : null}

                <div className="space-y-1">
                  <label
                    htmlFor="quick-entry-date"
                    className="block text-xs font-semibold"
                  >
                    {t("quickEntry.dateLabel")}
                  </label>
                  <input
                    id="quick-entry-date"
                    type="date"
                    value={bookedOn}
                    onChange={(e) => setBookedOn(e.target.value)}
                    onBlur={() => {
                      if (!bookedOn.trim()) {
                        setBookedOn(todayDay);
                      }
                    }}
                    data-testid="quick-entry-date"
                    className={`${INPUT_CLASS} tr-mono`}
                  />
                </div>
              </div>

              {/* One-tap Category Pills + inline Quick Add (hidden for internal transfers) */}
              {entrySign !== "transfer" ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold">
                    {t("quickEntry.categoryLabel")}
                  </span>
                  <button
                    type="button"
                    data-testid="quick-entry-add-cat-toggle"
                    onClick={() => setAddingCategory((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-[var(--tr-radius-sm)] px-2 py-1 text-xs font-semibold text-[var(--tr-accent-soft-fg)] transition hover:bg-[var(--tr-surface-2)]"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("quickEntry.addCategory")}</span>
                  </button>
                </div>

                {addingCategory ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
                    <input
                      type="text"
                      maxLength={80}
                      placeholder={t("quickEntry.newCategoryPlaceholder")}
                      value={newCategoryName}
                      onChange={(e) => setNewCategoryName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleQuickAddCategory();
                        }
                      }}
                      data-testid="quick-entry-new-cat-input"
                      className={`${INPUT_CLASS} min-w-0 flex-1`}
                    />
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={creatingCategory}
                      onClick={() => void handleQuickAddCategory()}
                      data-testid="quick-entry-new-cat-submit"
                    >
                      {t("quickEntry.createCategory")}
                    </Button>
                  </div>
                ) : null}

                <div
                  role="group"
                  aria-label={t("quickEntry.categoryLabel")}
                  className="flex flex-wrap gap-2"
                >
                  {scopedCategories.map((cat) => {
                    const isSelected = selectedCategoryId === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        aria-pressed={isSelected}
                        data-testid={`quick-entry-cat-${cat.id}`}
                        data-category-name={cat.name}
                        onClick={() =>
                          setSelectedCategoryId(isSelected ? "" : cat.id)
                        }
                        className={`min-h-[40px] rounded-full border px-3.5 py-1.5 text-xs font-semibold transition ${
                          isSelected
                            ? "border-[var(--tr-accent)] bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                            : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg)] hover:border-[var(--tr-border-strong)]"
                        }`}
                      >
                        {cat.name}
                      </button>
                    );
                  })}
                </div>
              </div>
              ) : null}

              {/* Optional Project Allocation (only when projects module is enabled) */}
              {entrySign !== "transfer" && projectsEnabled && selectedAccount && scopedProjects.length > 0 && (
                <div className="space-y-1">
                  <label
                    htmlFor="quick-entry-project"
                    className="block text-xs font-semibold"
                  >
                    {t("projects.form.quickAssignLabel")}
                  </label>
                  <select
                    id="quick-entry-project"
                    data-testid="quick-entry-project-select"
                    value={selectedProjectId}
                    onChange={(e) => setSelectedProjectId(e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="">{t("projects.form.quickAssignNone")}</option>
                    {scopedProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.currency})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Optional Asset Cost Allocation (only when asset_costs module is enabled & expense) */}
              {assetCostsEnabled &&
                entrySign === "expense" &&
                selectedAccount &&
                scopedAssets.length > 0 && (
                  <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                    <div className="space-y-1">
                      <label
                        htmlFor="quick-entry-asset"
                        className="block text-xs font-semibold"
                      >
                        {t("assetCosts.quickEntry.assignLabel")}
                      </label>
                      <select
                        id="quick-entry-asset"
                        data-testid="quick-entry-asset-select"
                        value={selectedAssetId}
                        onChange={(e) => setSelectedAssetId(e.target.value)}
                        className={INPUT_CLASS}
                      >
                        <option value="">
                          {t("assetCosts.quickEntry.assignNone")}
                        </option>
                        {scopedAssets.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} ({a.currency})
                          </option>
                        ))}
                      </select>
                    </div>
                    {selectedAssetId ? (
                      <div className="space-y-1">
                        <label
                          htmlFor="quick-entry-asset-kind"
                          className="block text-xs font-medium"
                        >
                          {t("assetCosts.quickEntry.kindLabel")}
                        </label>
                        <select
                          id="quick-entry-asset-kind"
                          data-testid="quick-entry-asset-kind-select"
                          value={selectedAssetCostKind}
                          onChange={(e) =>
                            setSelectedAssetCostKind(
                              e.target.value as AssetCostKind,
                            )
                          }
                          className={INPUT_CLASS}
                        >
                          {assetCostKindsForSelected.map((k) => (
                            <option key={k} value={k}>
                              {t(`assetCosts.kinds.${k}`)}
                            </option>
                          ))}
                        </select>
                        <p className="text-[11px] text-[var(--tr-fg-muted)]">
                          {t("assetCosts.quickEntry.budgetUnchangedHint")}
                        </p>
                      </div>
                    ) : null}
                  </div>
                )}

              {/* Optional Shared Expense / Personal Loan tag (only when personal_loans module is enabled) */}
              {entrySign !== "transfer" && personalLoansEnabled && selectedAccount ? (
                <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="quick-entry-personal-loan-mode"
                      className="block text-xs font-semibold"
                    >
                      {t("personalLoans.quickEntry.toggleLabel")}
                    </label>
                    <select
                      id="quick-entry-personal-loan-mode"
                      data-testid="quick-entry-personal-loan-mode"
                      value={personalLoanMode}
                      onChange={(e) =>
                        setPersonalLoanMode(
                          e.target.value as "" | "expense" | "lent" | "borrowed",
                        )
                      }
                      className={INPUT_CLASS}
                    >
                      <option value="">
                        {t("personalLoans.quickEntry.modeNone")}
                      </option>
                      {entrySign === "expense" ? (
                        <>
                          <option value="expense">
                            {t("personalLoans.quickEntry.modeExpense")}
                          </option>
                          <option value="lent">
                            {t("personalLoans.quickEntry.modeLent")}
                          </option>
                        </>
                      ) : (
                        <option value="borrowed">
                          {t("personalLoans.quickEntry.modeBorrowed")}
                        </option>
                      )}
                    </select>
                  </div>
                  {personalLoanMode !== "" ? (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="quick-entry-personal-loan-alias"
                          className="block text-xs font-medium"
                        >
                          {t("personalLoans.quickEntry.aliasLabel")}
                        </label>
                        <input
                          id="quick-entry-personal-loan-alias"
                          data-testid="quick-entry-personal-loan-alias"
                          type="text"
                          list="quick-entry-local-parties"
                          maxLength={120}
                          placeholder={t(
                            "personalLoans.quickEntry.aliasPlaceholder",
                          )}
                          value={personalLoanAlias}
                          onChange={(e) => setPersonalLoanAlias(e.target.value)}
                          className={INPUT_CLASS}
                        />
                        <datalist id="quick-entry-local-parties">
                          {scopedParties.map((p) => (
                            <option key={p.id} value={p.alias} />
                          ))}
                        </datalist>
                      </div>
                      {personalLoanMode === "expense" ? (
                        <div className="space-y-1">
                          <label
                            htmlFor="quick-entry-personal-loan-own"
                            className="block text-xs font-medium"
                          >
                            {t("personalLoans.quickEntry.ownShareLabel")}
                          </label>
                          <input
                            id="quick-entry-personal-loan-own"
                            data-testid="quick-entry-personal-loan-own"
                            type="text"
                            inputMode="decimal"
                            placeholder="0.00"
                            value={personalLoanOwnText}
                            onChange={(e) =>
                              setPersonalLoanOwnText(e.target.value)
                            }
                            className={INPUT_CLASS}
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Optional Payee & Note */}
              <div className={entrySign === "transfer" ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
                {entrySign !== "transfer" ? (
                <div className="space-y-1">
                  <label
                    htmlFor="quick-entry-payee"
                    className="block text-xs font-semibold"
                  >
                    {t("quickEntry.payeeLabel")}
                  </label>
                  <input
                    id="quick-entry-payee"
                    type="text"
                    maxLength={240}
                    placeholder={t("quickEntry.payeePlaceholder")}
                    value={payee}
                    onChange={(e) => setPayee(e.target.value)}
                    data-testid="quick-entry-payee"
                    className={INPUT_CLASS}
                  />
                </div>
                ) : null}

                <div className="space-y-1">
                  <label
                    htmlFor="quick-entry-title"
                    className="block text-xs font-semibold"
                  >
                    {t("quickEntry.noteLabel")}
                  </label>
                  <input
                    id="quick-entry-title"
                    type="text"
                    maxLength={512}
                    placeholder={t("quickEntry.notePlaceholder")}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    data-testid="quick-entry-title"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              {/* B2B fields strictly rendered ONLY in business workspaces */}
              {isBusinessWorkspace && entrySign !== "transfer" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      htmlFor="quick-entry-tax-deductible"
                      className="block text-xs font-semibold"
                    >
                      {t("quickEntry.taxDeductibleLabel")}
                    </label>
                    <input
                      id="quick-entry-tax-deductible"
                      type="number"
                      min={0}
                      max={100}
                      value={taxDeductiblePct}
                      onChange={(e) => setTaxDeductiblePct(e.target.value)}
                      data-testid="quick-entry-tax-deductible"
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="quick-entry-cost-center"
                      className="block text-xs font-semibold"
                    >
                      {t("quickEntry.costCenterLabel")}
                    </label>
                    <input
                      id="quick-entry-cost-center"
                      type="text"
                      maxLength={120}
                      value={costCenter}
                      onChange={(e) => setCostCenter(e.target.value)}
                      data-testid="quick-entry-cost-center"
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              ) : null}

              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={
                  submitting ||
                  (entrySign === "transfer" && !selectedTransferTarget)
                }
                data-testid="quick-entry-submit"
                className="min-h-[44px] w-full"
              >
                {submitting
                  ? t("quickEntry.submitting")
                  : entrySign === "income"
                    ? t("quickEntry.saveIncome")
                    : entrySign === "transfer"
                      ? t("quickEntry.saveTransfer")
                      : t("quickEntry.saveExpense")}
              </Button>
            </form>
          </Card>

          {/* Recent Transactions List */}
          <Card data-testid="transactions-list-card">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle>
                  {hasActiveFilter
                    ? t("quickEntry.filteredTitle")
                    : t("quickEntry.listTitle")}
                </CardTitle>
                <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5">
                  <Switch
                    id="transactions-show-voided"
                    checked={showVoided}
                    onCheckedChange={setShowVoided}
                    aria-label={t("quickEntry.showVoided")}
                    data-testid="transactions-show-voided"
                  />
                  <label
                    htmlFor="transactions-show-voided"
                    className="cursor-pointer text-xs font-semibold"
                  >
                    {t("quickEntry.showVoided")}
                  </label>
                </div>
              </div>
              <CardDescription>
                {t("accounts.asOfDate", { day: todayDay })}
              </CardDescription>
              {hasActiveFilter ? (
                <div
                  role="region"
                  aria-label={t("quickEntry.activeFiltersLabel")}
                  data-testid="transactions-active-filters"
                  className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] px-3 py-2"
                >
                  {activeFilter.q ? (
                    <Badge
                      variant="accent"
                      data-testid="transactions-filter-query-badge"
                    >
                      {t("quickEntry.filterQueryBadge", {
                        query: activeFilter.q,
                      })}
                    </Badge>
                  ) : null}
                  {activeFilter.from && activeFilter.to ? (
                    <Badge variant="accent" className="tr-mono">
                      {t("quickEntry.filterRangeBadge", {
                        from: activeFilter.from,
                        to: activeFilter.to,
                      })}
                    </Badge>
                  ) : null}
                  {activeFilter.view ? (
                    <Badge variant="default">
                      {t("quickEntry.filterViewBadge", {
                        view: t(`viewSwitcher.${effectiveView}`),
                      })}
                    </Badge>
                  ) : null}
                  {activeFilter.accountId ? (
                    <Badge
                      variant="accent"
                      data-testid="transactions-filter-account-badge"
                    >
                      {t("quickEntry.filterAccountBadge", {
                        account:
                          accounts.find((a) => a.id === activeFilter.accountId)
                            ?.name ?? t("common.loading"),
                      })}
                    </Badge>
                  ) : null}
                  {activeFilter.categoryId ? (
                    <Badge variant="default">
                      {t("quickEntry.filterCategoryBadge", {
                        category:
                          categoryById.get(activeFilter.categoryId)?.name ??
                          activeFilter.categoryId,
                      })}
                    </Badge>
                  ) : null}
                  {activeFilter.uncategorized ? (
                    <Badge variant="default">
                      {t("quickEntry.filterUncategorizedBadge")}
                    </Badge>
                  ) : null}
                  {activeFilter.direction === "inflow" ? (
                    <Badge variant="accent">
                      {t("quickEntry.filterDirectionInflow")}
                    </Badge>
                  ) : activeFilter.direction === "outflow" ? (
                    <Badge variant="danger">
                      {t("quickEntry.filterDirectionOutflow")}
                    </Badge>
                  ) : null}
                  {onClearFilters ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-testid="transactions-clear-filters"
                      onClick={onClearFilters}
                      className="ml-auto"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("quickEntry.clearFilters")}</span>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </CardHeader>

            <CardContent className="space-y-3">
              {listError ? (
                <div
                  role="alert"
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
                >
                  {listError}
                </div>
              ) : null}

              {learnStatusNotice ? (
                <div
                  role="status"
                  data-testid="learn-once-status"
                  className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--tr-accent-soft-fg)]"
                >
                  <div className="flex items-center gap-2">
                    <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{learnStatusNotice}</span>
                  </div>
                  <button
                    type="button"
                    aria-label={t("quickEntry.learnBanner.dismiss")}
                    onClick={() => setLearnStatusNotice(null)}
                    className="rounded p-1 hover:bg-black/5"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              ) : null}

              {/* 1-click Learn-once confirmation banner (zero mass overwrite) */}
              {learnPreview ? (
                <div
                  role="region"
                  aria-live="polite"
                  data-testid="learn-once-banner"
                  className="flex flex-col gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] p-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--tr-accent-soft-fg)]">
                      <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>
                        {learnPreview.action === "update"
                          ? t("quickEntry.learnBanner.titleUpdate", {
                              match:
                                learnPreview.filters.payee ??
                                learnPreview.filters.title ??
                                learnPreview.suggestedName,
                            })
                          : t("quickEntry.learnBanner.titleCreate", {
                              match:
                                learnPreview.filters.payee ??
                                learnPreview.filters.title ??
                                learnPreview.suggestedName,
                            })}
                      </span>
                    </div>
                    <p className="text-xs font-medium text-[var(--tr-fg)]">
                      {t("quickEntry.learnBanner.categoryArrow", {
                        category:
                          categoryById.get(learnPreview.categoryId)?.name ??
                          learnPreview.categoryId,
                      })}
                    </p>
                    <p
                      data-testid="learn-once-hits"
                      className="tr-muted text-[11px]"
                    >
                      {t("quickEntry.learnBanner.hitsSummary", {
                        total: learnPreview.matchingTransactionCount,
                        uncategorized: learnPreview.uncategorizedMatchingCount,
                      })}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={learnBusy}
                      onClick={() => void handleConfirmLearnRule()}
                      data-testid="learn-once-confirm-btn"
                    >
                      {learnBusy
                        ? t("quickEntry.learnBanner.saving")
                        : learnPreview.action === "update"
                          ? t("quickEntry.learnBanner.updateButton")
                          : t("quickEntry.learnBanner.saveButton")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setLearnPreview(null)}
                      data-testid="learn-once-dismiss-btn"
                    >
                      {t("quickEntry.learnBanner.dismiss")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {transactions.length === 0 ? (
                <StatePanel
                  state="empty"
                  testId="transactions-empty-state"
                  title={t("quickEntry.emptyTitle")}
                  description={t("quickEntry.emptyDescription")}
                />
              ) : (
                <div
                  ref={ledgerScrollRef}
                  className={
                    virtualizeLedger
                      ? "max-h-[680px] overflow-y-auto pr-1"
                      : "space-y-2.5"
                  }
                  data-testid={
                    virtualizeLedger ? "transactions-virtual-scroll" : undefined
                  }
                >
                  {(() => {
                    const renderTxRow = (txItem: TransactionItemDto) => {
                      const amountVal = BigInt(txItem.amountMinor);
                      const acc = accountById.get(txItem.accountId);
                      const cat = txItem.categoryId
                        ? categoryById.get(txItem.categoryId)
                        : undefined;
                      const isVoided = txItem.status === "voided";
                      const isBusy = busyTxId === txItem.id;
                      const displayLabel =
                        txItem.payee ||
                        txItem.title ||
                        cat?.name ||
                        t("quickEntry.uncategorized");

                      const isHighlighted =
                        activeFilter.txId !== null &&
                        txItem.id === activeFilter.txId;

                      return (
                        <div
                          key={txItem.id}
                          ref={isHighlighted ? highlightedRowRef : undefined}
                          data-testid={`transaction-row-${txItem.id}`}
                          data-highlighted={isHighlighted ? "true" : undefined}
                          className={`rounded-[var(--tr-radius-sm)] border p-3.5 transition ${
                            isHighlighted
                              ? "tr-tx-highlight border-[var(--tr-accent)]"
                              : "border-[var(--tr-border)] bg-[var(--tr-surface)]"
                          } ${isVoided ? "opacity-65" : ""}`}
                        >
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`truncate text-sm font-bold ${
                                  isVoided ? "line-through" : ""
                                }`}
                              >
                                {displayLabel}
                              </span>
                              <Badge
                                variant={
                                  txItem.visibility === "shared"
                                    ? "accent"
                                    : "outline"
                                }
                                className="px-2 py-0.5 text-[11px]"
                              >
                                {txItem.visibility === "shared" ? (
                                  <Users
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Lock
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                )}
                                {t(`accounts.scopes.${txItem.visibility}`)}
                              </Badge>
                              {txItem.splits.length > 1 ? (
                                <Badge
                                  variant="default"
                                  className="px-2 py-0.5 text-[11px]"
                                >
                                  {t("quickEntry.splitBadge", {
                                    count: txItem.splits.length,
                                  })}
                                </Badge>
                              ) : cat ? (
                                <Badge
                                  variant="default"
                                  className="px-2 py-0.5 text-[11px]"
                                >
                                  {cat.name}
                                </Badge>
                              ) : null}
                              {isVoided ? (
                                <Badge
                                  variant="warn"
                                  className="px-2 py-0.5 text-[11px]"
                                >
                                  {t("quickEntry.voidedBadge")}
                                </Badge>
                              ) : null}
                            </div>

                            <p className="tr-muted text-xs">
                              <span className="tr-mono">{txItem.bookedOn}</span>
                              {acc ? ` · ${acc.name}` : ""}
                              {txItem.title && txItem.title !== displayLabel
                                ? ` · ${txItem.title}`
                                : ""}
                            </p>

                            {txItem.tags.length > 0 ? (
                              <div className="flex flex-wrap gap-1 pt-1">
                                {txItem.tags.map((tg) => (
                                  <span
                                    key={tg.id}
                                    data-testid={`tx-tag-chip-${txItem.id}-${tg.id}`}
                                    className="inline-flex items-center gap-1 rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2 py-0.5 text-[11px] font-semibold text-[var(--tr-fg)]"
                                  >
                                    <span
                                      className={`h-2 w-2 shrink-0 rounded-full ${getTagDotClass(tg.color)}`}
                                      aria-hidden="true"
                                    />
                                    <span>{tg.name}</span>
                                  </span>
                                ))}
                              </div>
                            ) : null}

                            {txItem.splits.length > 0 ? (
                              <ul className="mt-2 space-y-1 border-l-2 border-[var(--tr-border)] pl-3">
                                {txItem.splits.map((sp) => {
                                  const spCat = categoryById.get(sp.categoryId);
                                  return (
                                    <li
                                      key={sp.id}
                                      className="flex flex-wrap items-center justify-between gap-2 text-xs"
                                    >
                                      <span className="tr-muted">
                                        {spCat?.name ??
                                          t("quickEntry.uncategorized")}
                                        {sp.note ? ` · ${sp.note}` : ""}
                                      </span>
                                      <MoneyAmount
                                        className="tr-mono font-semibold"
                                        minor={BigInt(sp.amountMinor)}
                                        currency={txItem.currency}
                                        locale={fmtLocale}
                                      />
                                    </li>
                                  );
                                })}
                              </ul>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-3 sm:flex-col sm:items-end">
                            <div className="text-left sm:text-right">
                              <MoneyAmount
                                as="p"
                                className={`tr-balance-kpi ${
                                  amountVal < 0n
                                    ? "text-[var(--tr-danger)]"
                                    : "text-[var(--tr-accent-soft-fg)]"
                                } ${isVoided ? "line-through" : ""}`}
                                minor={amountVal}
                                currency={txItem.currency}
                                locale={fmtLocale}
                              />
                              {txItem.baseAmountMinor &&
                              txItem.baseCurrency &&
                              txItem.baseCurrency !== txItem.currency ? (
                                <MoneyAmount
                                  as="p"
                                  className="tr-muted tr-mono text-[11px]"
                                >
                                  {t("quickEntry.baseConverted", {
                                    amount: formatMoney(
                                      {
                                        minor: BigInt(txItem.baseAmountMinor),
                                        currency: txItem.baseCurrency,
                                      },
                                      fmtLocale,
                                    ),
                                  })}
                                </MoneyAmount>
                              ) : null}
                            </div>

                            {!isVoided ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {txItem.splits.length <= 1 ? (
                                  <div className="w-36 min-w-0">
                                    <Select
                                      value={
                                        txItem.categoryId ?? UNCATEGORIZED_VALUE
                                      }
                                      disabled={isBusy}
                                      onValueChange={(val) =>
                                        void handleChangeTransactionCategory(
                                          txItem,
                                          val,
                                        )
                                      }
                                    >
                                      <SelectTrigger
                                        aria-label={t(
                                          "quickEntry.changeCategoryLabel",
                                        )}
                                        data-testid={`tx-cat-select-${txItem.id}`}
                                      >
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectGroup>
                                          <SelectItem
                                            value={UNCATEGORIZED_VALUE}
                                          >
                                            {t("quickEntry.uncategorized")}
                                          </SelectItem>
                                          {categories
                                            .filter(
                                              (c) =>
                                                c.archivedAt === null &&
                                                c.scopeId === txItem.scopeId,
                                            )
                                            .map((c) => (
                                              <SelectItem
                                                key={c.id}
                                                value={c.id}
                                              >
                                                {c.name}
                                              </SelectItem>
                                            ))}
                                        </SelectGroup>
                                      </SelectContent>
                                    </Select>
                                  </div>
                                ) : null}
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => openTagsDialog(txItem)}
                                  data-testid={`tx-tags-btn-${txItem.id}`}
                                >
                                  <Tag
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>{t("quickEntry.tagsButton")}</span>
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => openSplitDialog(txItem)}
                                  data-testid={`tx-split-btn-${txItem.id}`}
                                >
                                  <Split
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>{t("quickEntry.splitButton")}</span>
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => setPendingVoidTx(txItem)}
                                  data-testid={`tx-void-btn-${txItem.id}`}
                                >
                                  <Ban
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>{t("quickEntry.voidButton")}</span>
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        </div>
                        </div>
                      );
                    };

                    if (!virtualizeLedger) {
                      return transactions.map(renderTxRow);
                    }
                    const items = ledgerVirtualizer.getVirtualItems();
                    const topPad = items[0]?.start ?? 0;
                    const bottomPad =
                      items.length > 0
                        ? ledgerVirtualizer.getTotalSize() -
                          (items[items.length - 1]?.end ?? 0)
                        : 0;
                    return (
                      <div className="space-y-2.5">
                        <VirtualSpacer heightPx={topPad} />
                        {items.map((vi) => {
                          const row = transactions[vi.index];
                          return row ? (
                            <div
                              key={row.id}
                              data-index={vi.index}
                              ref={ledgerVirtualizer.measureElement}
                            >
                              {renderTxRow(row)}
                            </div>
                          ) : null;
                        })}
                        <VirtualSpacer heightPx={bottomPad} />
                      </div>
                    );
                  })()}

                  {nextCursor ? (
                    <div className="pt-2 text-center">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={loadingMore}
                        onClick={() => void handleLoadMore()}
                        data-testid="transactions-load-more"
                      >
                        {loadingMore
                          ? t("quickEntry.loadingMore")
                          : t("quickEntry.loadMore")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      {/* Split Transaction Dialog with live remaining minor-unit delta */}
      <Dialog
        open={splitTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSplitTarget(null);
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="split-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("quickEntry.splitDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("quickEntry.splitDialog.description")}
            </DialogDescription>
          </DialogHeader>

          {splitTarget ? (
            <form
              onSubmit={(e) => void handleSaveSplit(e)}
              noValidate
              className="space-y-4"
            >
              {splitError ? (
                <div
                  role="alert"
                  data-testid="split-dialog-error"
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
                >
                  {splitError}
                </div>
              ) : null}

              {/* Live exact bigint target / allocated / remaining delta banner */}
              <div
                data-testid="split-delta-summary"
                className="grid grid-cols-3 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
              >
                <div>
                  <p className="tr-muted font-medium">
                    {t("quickEntry.splitDialog.totalLabel")}
                  </p>
                  <MoneyAmount
                    as="p"
                    className="tr-mono font-bold"
                    testId="split-total-amount"
                    privacyMasked={privacyMasked && !splitPrivacyRevealed}
                  >
                    {formatMoney(
                      {
                        minor: splitSummary.targetMinor,
                        currency: splitTarget.currency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                </div>
                <div>
                  <p className="tr-muted font-medium">
                    {t("quickEntry.splitDialog.allocatedLabel")}
                  </p>
                  <MoneyAmount
                    as="p"
                    className="tr-mono font-bold"
                    testId="split-allocated-amount"
                    privacyMasked={privacyMasked && !splitPrivacyRevealed}
                  >
                    {formatMoney(
                      {
                        minor: splitSummary.allocatedMinor,
                        currency: splitTarget.currency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                </div>
                <div>
                  <p className="tr-muted font-medium">
                    {t("quickEntry.splitDialog.remainingLabel")}
                  </p>
                  {splitSummary.remainingMinor === 0n &&
                  splitSummary.allRowsValid ? (
                    <p
                      data-testid="split-remaining-delta"
                      className="tr-mono font-bold text-[var(--tr-accent-soft-fg)]"
                    >
                      {t("quickEntry.splitDialog.balanced")}
                    </p>
                  ) : (
                    <MoneyAmount
                      as="p"
                      testId="split-remaining-delta"
                      className="tr-mono font-bold text-[var(--tr-danger)]"
                      privacyMasked={privacyMasked && !splitPrivacyRevealed}
                    >
                      {formatMoney(
                        {
                          minor: splitSummary.remainingMinor,
                          currency: splitTarget.currency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>
                  )}
                </div>
              </div>

              {privacyMasked && !splitPrivacyRevealed ? (
                <div
                  data-testid="split-privacy-gate"
                  className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4 text-xs"
                >
                  <p className="text-[var(--tr-fg)]">
                    {t("quickEntry.splitDialog.privacyHiddenNotice")}
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="split-privacy-reveal-btn"
                    onClick={() => setSplitPrivacyRevealed(true)}
                  >
                    {t("quickEntry.splitDialog.revealToEdit")}
                  </Button>
                </div>
              ) : (
                <>
                  <div className="space-y-2.5">
                {splitRows.map((row, idx) => (
                  <div
                    key={row.key}
                    className="grid gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-2.5 sm:grid-cols-12"
                  >
                    <div className="sm:col-span-4">
                      <Select
                        value={row.categoryId}
                        onValueChange={(val) =>
                          setSplitRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, categoryId: val } : item,
                            ),
                          )
                        }
                      >
                        <SelectTrigger
                          aria-label={t("quickEntry.splitDialog.categoryLabel")}
                          data-testid={`split-row-cat-${idx}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {splitScopeCategories.map((cat) => (
                              <SelectItem key={cat.id} value={cat.id}>
                                {cat.name}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex items-center gap-1.5 sm:col-span-4">
                      <button
                        type="button"
                        aria-label={t("quickEntry.splitDialog.toggleSign")}
                        aria-pressed={row.sign === "-"}
                        data-testid={`split-row-sign-${idx}`}
                        onClick={() =>
                          setSplitRows((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    sign: item.sign === "-" ? "+" : "-",
                                  }
                                : item,
                            ),
                          )
                        }
                        className={`flex min-h-[42px] w-10 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] border text-sm font-bold tr-mono transition ${
                          row.sign === "-"
                            ? "border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
                            : "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                        }`}
                      >
                        {row.sign}
                      </button>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={t("quickEntry.splitDialog.amountLabel")}
                        value={row.amountText}
                        onChange={(e) => {
                          const raw = e.target.value;
                          let nextSign = row.sign;
                          let cleaned = raw;
                          if (raw.trimStart().startsWith("-")) {
                            nextSign = "-";
                            cleaned = raw.trimStart().slice(1);
                          } else if (raw.trimStart().startsWith("+")) {
                            nextSign = "+";
                            cleaned = raw.trimStart().slice(1);
                          }
                          setSplitRows((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    sign: nextSign,
                                    amountText: cleaned,
                                  }
                                : item,
                            ),
                          );
                        }}
                        data-testid={`split-row-amount-${idx}`}
                        className={`${INPUT_CLASS} min-w-0 flex-1 tr-mono`}
                      />
                    </div>

                    <div className="flex items-center gap-1.5 sm:col-span-4">
                      <input
                        type="text"
                        maxLength={240}
                        placeholder={t(
                          "quickEntry.splitDialog.notePlaceholder",
                        )}
                        aria-label={t("quickEntry.splitDialog.noteLabel")}
                        value={row.note}
                        onChange={(e) =>
                          setSplitRows((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? { ...item, note: e.target.value }
                                : item,
                            ),
                          )
                        }
                        data-testid={`split-row-note-${idx}`}
                        className={`${INPUT_CLASS} min-w-0 flex-1`}
                      />
                      {splitRows.length > 1 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t("quickEntry.splitDialog.removeRow")}
                          onClick={() =>
                            setSplitRows((prev) =>
                              prev.filter((_, i) => i !== idx),
                            )
                          }
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>

              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="split-add-row-btn"
                onClick={() => {
                  const defaultSign: "-" | "+" =
                    BigInt(splitTarget.amountMinor) > 0n ? "+" : "-";
                  const remFmt = splitSignedParts(
                    splitSummary.remainingMinor,
                    splitTarget.currency,
                    defaultSign,
                  );
                  setSplitRows((prev) => [
                    ...prev,
                    {
                      key: `sp-add-${Date.now()}-${prev.length}`,
                      categoryId: splitScopeCategories[0]?.id ?? "",
                      sign: remFmt.sign,
                      amountText: remFmt.amountText,
                      note: "",
                    },
                  ]);
                }}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("quickEntry.splitDialog.addRow")}</span>
              </Button>
                </>
              )}

              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary" size="md">
                    {t("common.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  disabled={
                    splitSubmitting || (privacyMasked && !splitPrivacyRevealed)
                  }
                  data-testid="split-dialog-submit"
                >
                  {splitSubmitting
                    ? t("quickEntry.splitDialog.submitting")
                    : t("quickEntry.splitDialog.submit")}
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* N:M Transaction Tags Dialog */}
      <Dialog
        open={tagsTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTagsTarget(null);
            setTagsError(null);
          }
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="tx-tags-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("quickEntry.tagsDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("quickEntry.tagsDialog.description")}
            </DialogDescription>
          </DialogHeader>

          {tagsTarget ? (
            <form
              onSubmit={(e) => void handleSaveTransactionTags(e)}
              className="space-y-4"
            >
              {tagsError ? (
                <div
                  role="alert"
                  data-testid="tx-tags-dialog-error"
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
                >
                  {tagsError}
                </div>
              ) : null}
              {(() => {
                const scopeTags = availableTags.filter(
                  (tg) => tg.scopeId === tagsTarget.scopeId,
                );
                if (scopeTags.length === 0) {
                  return (
                    <p className="tr-muted text-sm">
                      {t("quickEntry.tagsDialog.empty")}
                    </p>
                  );
                }
                return (
                  <div className="flex flex-wrap gap-2">
                    {scopeTags.map((tg) => {
                      const active = selectedTagIds.includes(tg.id);
                      return (
                        <button
                          key={tg.id}
                          type="button"
                          aria-pressed={active}
                          data-testid={`tx-tags-option-${tg.id}`}
                          onClick={() =>
                            setSelectedTagIds((prev) =>
                              active
                                ? prev.filter((id) => id !== tg.id)
                                : [...prev, tg.id],
                            )
                          }
                          className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                            active
                              ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                              : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg)] hover:border-[var(--tr-border-strong)]"
                          }`}
                        >
                          <span
                            className={`h-2.5 w-2.5 rounded-full ${getTagDotClass(tg.color)}`}
                            aria-hidden="true"
                          />
                          <span>{tg.name}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })()}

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
                  disabled={tagsSubmitting}
                  data-testid="tx-tags-dialog-submit"
                >
                  {tagsSubmitting
                    ? t("quickEntry.tagsDialog.submitting")
                    : t("quickEntry.tagsDialog.submit")}
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingVoidTx !== null}
        onOpenChange={(open) => {
          if (!open) setPendingVoidTx(null);
        }}
        testId="tx-void-confirm-dialog"
        confirmTestId="tx-void-confirm-btn"
        cancelTestId="tx-void-cancel-btn"
        title={t("confirm.txVoidTitle")}
        description={t("confirm.txVoidDesc", {
          label:
            pendingVoidTx?.payee ||
            pendingVoidTx?.title ||
            t("pickers.transactionUntitled"),
          amount: pendingVoidTx
            ? privacyMasked
              ? PRIVACY_MASK_TEXT
              : formatMoney(
                  {
                    minor: BigInt(pendingVoidTx.amountMinor),
                    currency: pendingVoidTx.currency,
                  },
                  fmtLocale,
                )
            : "",
        })}
        confirmLabel={t("confirm.txVoidAction")}
        confirmingLabel={t("confirm.processing")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={pendingVoidTx !== null && busyTxId === pendingVoidTx.id}
        onConfirm={async () => {
          if (!pendingVoidTx) return;
          const target = pendingVoidTx;
          await handleVoidTransaction(target);
          setPendingVoidTx(null);
        }}
      />
    </div>
  );
}
