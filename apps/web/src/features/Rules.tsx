import {
  CATEGORY_KINDS,
  type CategoryKind,
  formatMinorDecimal,
  MAX_RULE_REGEX_LENGTH,
  minor,
  RULE_REGEX_FIELDS,
  type RuleRegexField,
  TAG_COLOR_PRESETS,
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
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  Archive,
  ArchiveRestore,
  CornerDownRight,
  FolderTree,
  Lock,
  Pencil,
  Plus,
  Sparkles,
  Tag,
  Trash2,
  Unlink,
  Users,
  Wand2,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  buildRulePrefillFromProposal,
  supersedeProposalAfterManualSave,
} from "../treso/proposalHandoff.js";
import type { AiProposalViewDto } from "../treso/tresoChatStore.js";
import type { AccountItemDto } from "./Accounts.js";
import type { CategoryItemDto } from "./QuickEntry.js";

const RulePack = React.lazy(() =>
  Promise.all([
    import("./RulePack.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.RulePack })),
);

export interface TagItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly color: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

export interface RuleFiltersItemDto {
  readonly payee?: string;
  readonly title?: string;
  readonly accountId?: string;
  readonly minAmountMinor?: string;
  readonly maxAmountMinor?: string;
  readonly regex?: string;
  readonly regexField?: RuleRegexField;
}

export interface RulePackOriginItemDto {
  readonly packId: string;
  readonly packVersion: string;
  readonly ruleKey: string;
  readonly categoryKey: string;
  readonly state: "active" | "disabled" | "detached";
}

export interface RuleItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly priority: number;
  readonly name: string;
  readonly filters: RuleFiltersItemDto;
  readonly categoryId: string;
  readonly enabled: boolean;
  readonly sourceFingerprint: string | null;
  readonly createdAt: string;
  readonly revision: string;
  readonly pack?: RulePackOriginItemDto | null;
}

export interface RulesProps {
  readonly baseCurrency: string;
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly prefillProposal?: AiProposalViewDto | null;
  readonly onPrefillProposalConsumed?: () => void;
}

type RulesTab = "categories" | "tags" | "rules";

const NO_OPTION = "__none__";

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

export const TAG_DOT_CLASSES: Readonly<Record<string, string>> = {
  emerald: "bg-emerald-500",
  sky: "bg-sky-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
  violet: "bg-violet-500",
  teal: "bg-teal-500",
  orange: "bg-orange-500",
  slate: "bg-slate-500",
};

export function getTagDotClass(color: string | null | undefined): string {
  if (!color) return "bg-slate-400";
  return TAG_DOT_CLASSES[color.toLowerCase()] ?? "bg-[var(--tr-accent)]";
}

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

export function Rules({
  baseCurrency,
  locale,
  view = "all",
  prefillProposal = null,
  onPrefillProposalConsumed,
}: RulesProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [activeTab, setActiveTab] = React.useState<RulesTab>("rules");
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [showArchivedCategories, setShowArchivedCategories] =
    React.useState(false);

  const [categories, setCategories] = React.useState<CategoryItemDto[]>([]);
  const [tags, setTags] = React.useState<TagItemDto[]>([]);
  const [rules, setRules] = React.useState<RuleItemDto[]>([]);
  const [accounts, setAccounts] = React.useState<AccountItemDto[]>([]);
  const [activeRulePackId, setActiveRulePackId] = React.useState<string | null>(
    null,
  );
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  // Category dialog state
  const [catDialogOpen, setCatDialogOpen] = React.useState(false);
  const [editingCategory, setEditingCategory] =
    React.useState<CategoryItemDto | null>(null);
  const [catName, setCatName] = React.useState("");
  const [catKind, setCatKind] = React.useState<CategoryKind>("expense");
  const [catVisibility, setCatVisibility] =
    React.useState<Visibility>("shared");
  const [catParentId, setCatParentId] = React.useState<string>(NO_OPTION);
  const [catError, setCatError] = React.useState<string | null>(null);
  const [catSubmitting, setCatSubmitting] = React.useState(false);

  // Tag dialog state
  const [tagDialogOpen, setTagDialogOpen] = React.useState(false);
  const [editingTag, setEditingTag] = React.useState<TagItemDto | null>(null);
  const [tagName, setTagName] = React.useState("");
  const [tagColor, setTagColor] = React.useState<string>("emerald");
  const [tagVisibility, setTagVisibility] =
    React.useState<Visibility>("shared");
  const [tagError, setTagError] = React.useState<string | null>(null);
  const [tagSubmitting, setTagSubmitting] = React.useState(false);

  // Rule dialog state
  const [ruleDialogOpen, setRuleDialogOpen] = React.useState(false);
  const [editingRule, setEditingRule] = React.useState<RuleItemDto | null>(null);
  const [ruleName, setRuleName] = React.useState("");
  const [rulePriority, setRulePriority] = React.useState("100");
  const [ruleVisibility, setRuleVisibility] =
    React.useState<Visibility>("shared");
  const [ruleCategoryId, setRuleCategoryId] = React.useState("");
  const [ruleEnabled, setRuleEnabled] = React.useState(true);
  const [filterPayee, setFilterPayee] = React.useState("");
  const [filterTitle, setFilterTitle] = React.useState("");
  const [filterAccountId, setFilterAccountId] = React.useState(NO_OPTION);
  const [filterMinAmount, setFilterMinAmount] = React.useState("");
  const [filterMaxAmount, setFilterMaxAmount] = React.useState("");
  const [filterRegex, setFilterRegex] = React.useState("");
  const [filterRegexField, setFilterRegexField] =
    React.useState<RuleRegexField>("both");
  const [ruleError, setRuleError] = React.useState<string | null>(null);
  const [ruleSubmitting, setRuleSubmitting] = React.useState(false);
  const supersededProposalIdRef = React.useRef<string | null>(null);

  const abortRef = React.useRef<AbortController | null>(null);
  const seqRef = React.useRef(0);

  const rulesSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready") return [];
    const activeRulesCount = rules.filter((r) => r.enabled).length;
    return activeRulesCount === 0 ? ["rules_no_active_rules"] : [];
  }, [status, rules]);

  useTresoScreen({
    screenId: "rules",
    subTab: activeTab,
    realSignals: rulesSignals,
    dataState: status,
  });

  const mapApiError = React.useCallback(
    (statusCode: number, code?: string): string => {
      if (statusCode === 403) return t("rules.errors.forbidden");
      if (code === "CATEGORY_MAX_DEPTH") return t("rules.errors.maxDepth");
      if (code === "CATEGORY_KIND_MISMATCH")
        return t("rules.errors.kindMismatch");
      if (code === "CATEGORY_ARCHIVED")
        return t("rules.errors.categoryArchived");
      if (code === "CATEGORY_HAS_ACTIVE_CHILDREN")
        return t("rules.errors.hasActiveChildren");
      if (code === "TAG_ALREADY_EXISTS") return t("rules.errors.tagExists");
      if (code === "INVALID_RULE_REGEX") return t("rules.errors.invalidRegex");
      if (code === "INVALID_AMOUNT_RANGE")
        return t("rules.errors.invalidAmountRange");
      if (code === "EMPTY_RULE_FILTERS") return t("rules.errors.emptyFilters");
      if (code === "REVISION_CONFLICT")
        return t("rules.errors.revisionConflict");
      return t("rules.errors.generic");
    },
    [t],
  );

  const loadAll = React.useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;

    setStatus("loading");
    setActionError(null);
    try {
      const catQs = new URLSearchParams({ includeArchived: "true", view });
      const scopeQs = new URLSearchParams({ view });
      const [catRes, tagRes, ruleRes, accRes, prefRes] = await Promise.all([
        fetch(`/api/v1/categories?${catQs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch(`/api/v1/tags?${scopeQs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch(`/api/v1/rules?${scopeQs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch(`/api/v1/accounts?${scopeQs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch("/api/v1/preferences", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }).catch(() => null),
      ]);

      if (seq !== seqRef.current) return;
      if (!catRes.ok || !tagRes.ok || !ruleRes.ok || !accRes.ok) {
        setStatus("error");
        return;
      }

      const [catData, tagData, ruleData, accData, prefData] = (await Promise.all([
        catRes.json(),
        tagRes.json(),
        ruleRes.json(),
        accRes.json(),
        prefRes?.ok ? prefRes.json().catch(() => null) : Promise.resolve(null),
      ])) as [
        { categories: CategoryItemDto[] },
        { tags: TagItemDto[] },
        { rules: RuleItemDto[] },
        { accounts: AccountItemDto[] },
        {
          enabledModules?: readonly string[];
          availableRulePacks?: readonly { id: string; version: string }[];
        } | null,
      ];

      if (seq !== seqRef.current) return;
      setCategories(catData.categories);
      setTags(tagData.tags);
      setRules(ruleData.rules);
      setAccounts(accData.accounts);
      const matchedPack =
        prefData?.enabledModules?.includes("country_packs") &&
        Array.isArray(prefData.availableRulePacks)
          ? (prefData.availableRulePacks[0]?.id ?? null)
          : null;
      setActiveRulePackId(matchedPack);
      setStatus("ready");
    } catch (err) {
      if (
        seq !== seqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setStatus("error");
    }
  }, [view]);

  // Immediately clear stale categories/tags/rules when scope view changes
  React.useEffect(() => {
    setCategories([]);
    setTags([]);
    setRules([]);
    setAccounts([]);
  }, [view]);

  React.useEffect(() => {
    void loadAll();
    void ensureNamespacesLoaded(["day0"]);
    return () => abortRef.current?.abort();
  }, [loadAll]);

  const categoryById = React.useMemo(
    () => new Map(categories.map((c) => [c.id, c])),
    [categories],
  );
  const accountById = React.useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );

  const childrenByParentId = React.useMemo(() => {
    const map = new Map<string, CategoryItemDto[]>();
    for (const cat of categories) {
      if (!cat.parentCategoryId) continue;
      const list = map.get(cat.parentCategoryId) ?? [];
      list.push(cat);
      map.set(cat.parentCategoryId, list);
    }
    return map;
  }, [categories]);

  const visibleCategories = React.useMemo(
    () =>
      categories.filter(
        (c) => showArchivedCategories || c.archivedAt === null,
      ),
    [categories, showArchivedCategories],
  );

  const rootCategoriesByKind = React.useMemo(() => {
    const visibleIds = new Set(visibleCategories.map((c) => c.id));
    const map = new Map<CategoryKind, CategoryItemDto[]>();
    for (const kind of CATEGORY_KINDS) {
      map.set(kind, []);
    }
    for (const cat of visibleCategories) {
      // Defense-in-depth: also surface active subcategories whose parent is hidden/archived
      if (cat.parentCategoryId === null || !visibleIds.has(cat.parentCategoryId)) {
        map.get(cat.kind)?.push(cat);
      }
    }
    return map;
  }, [visibleCategories]);

  const formatCategoryPath = React.useCallback(
    (categoryId: string): string => {
      const cat = categoryById.get(categoryId);
      if (!cat) return categoryId;
      if (cat.parentCategoryId) {
        const parent = categoryById.get(cat.parentCategoryId);
        if (parent) {
          return `${parent.name} / ${cat.name}`;
        }
      }
      return cat.name;
    },
    [categoryById],
  );

  // Eligible 1st-level parent candidates for category dialog (enforces max depth 2 + kind + scope)
  const editingCategoryHasChildren = editingCategory
    ? (childrenByParentId.get(editingCategory.id)?.length ?? 0) > 0
    : false;

  const eligibleParentCategories = React.useMemo(() => {
    return categories.filter((c) => {
      if (c.archivedAt !== null) return false;
      if (c.parentCategoryId !== null) return false; // only roots can be parents
      if (c.kind !== catKind) return false;
      if (editingCategory) {
        if (c.id === editingCategory.id) return false;
        if (c.scopeId !== editingCategory.scopeId) return false;
      } else if (c.visibility !== catVisibility) {
        return false;
      }
      return true;
    });
  }, [categories, catKind, catVisibility, editingCategory]);

  // Scoped active categories & accounts for rule dialog
  const ruleScopeCategories = React.useMemo(() => {
    return categories.filter((c) => {
      if (c.archivedAt !== null) return false;
      if (editingRule) {
        return c.scopeId === editingRule.scopeId;
      }
      return c.visibility === ruleVisibility;
    });
  }, [categories, editingRule, ruleVisibility]);

  const ruleScopeAccounts = React.useMemo(() => {
    return accounts.filter((a) => {
      if (a.archivedAt !== null) return false;
      if (editingRule) {
        return a.scopeId === editingRule.scopeId;
      }
      return a.visibility === ruleVisibility;
    });
  }, [accounts, editingRule, ruleVisibility]);

  const ruleCurrency = React.useMemo(() => {
    if (filterAccountId !== NO_OPTION) {
      const acc = accountById.get(filterAccountId);
      if (acc) return acc.currency;
    }
    return baseCurrency;
  }, [accountById, baseCurrency, filterAccountId]);

  // -------------------------------------------------------------------------
  // Category actions
  // -------------------------------------------------------------------------
  const openCreateCategory = () => {
    setEditingCategory(null);
    setCatName("");
    setCatKind("expense");
    setCatVisibility("shared");
    setCatParentId(NO_OPTION);
    setCatError(null);
    setCatDialogOpen(true);
  };

  const openEditCategory = (cat: CategoryItemDto) => {
    setEditingCategory(cat);
    setCatName(cat.name);
    setCatKind(cat.kind);
    setCatVisibility(cat.visibility);
    setCatParentId(cat.parentCategoryId ?? NO_OPTION);
    setCatError(null);
    setCatDialogOpen(true);
  };

  const handleSaveCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    setCatError(null);
    const trimmed = catName.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      setCatError(t("rules.errors.nameRequired"));
      return;
    }

    setCatSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const parentVal = catParentId === NO_OPTION ? null : catParentId;

      const res = editingCategory
        ? await fetch(`/api/v1/categories/${editingCategory.id}`, {
            method: "PATCH",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("cat-edit"),
            },
            body: JSON.stringify({
              revision: editingCategory.revision,
              name: trimmed,
              kind: catKind,
              parentCategoryId: editingCategoryHasChildren ? null : parentVal,
            }),
          })
        : await fetch("/api/v1/categories", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("cat-create"),
            },
            body: JSON.stringify({
              name: trimmed,
              kind: catKind,
              visibility: catVisibility,
              parentCategoryId: parentVal,
            }),
          });

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setCatError(mapApiError(res.status, errJson.code));
        return;
      }

      setCatDialogOpen(false);
      await loadAll();
    } catch {
      setCatError(t("rules.errors.generic"));
    } finally {
      setCatSubmitting(false);
    }
  };

  const handleToggleArchiveCategory = async (cat: CategoryItemDto) => {
    setBusyId(cat.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/categories/${cat.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("cat-archive"),
        },
        body: JSON.stringify({
          revision: cat.revision,
          archived: cat.archivedAt === null,
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadAll();
    } catch {
      setActionError(t("rules.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  // -------------------------------------------------------------------------
  // Tag actions
  // -------------------------------------------------------------------------
  const openCreateTag = () => {
    setEditingTag(null);
    setTagName("");
    setTagColor("emerald");
    setTagVisibility("shared");
    setTagError(null);
    setTagDialogOpen(true);
  };

  const openEditTag = (tag: TagItemDto) => {
    setEditingTag(tag);
    setTagName(tag.name);
    setTagColor(tag.color ?? "emerald");
    setTagVisibility(tag.visibility);
    setTagError(null);
    setTagDialogOpen(true);
  };

  const handleSaveTag = async (e: React.FormEvent) => {
    e.preventDefault();
    setTagError(null);
    const trimmed = tagName.trim();
    if (trimmed.length < 1 || trimmed.length > 60) {
      setTagError(t("rules.errors.nameRequired"));
      return;
    }

    setTagSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = editingTag
        ? await fetch(`/api/v1/tags/${editingTag.id}`, {
            method: "PATCH",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("tag-edit"),
            },
            body: JSON.stringify({
              revision: editingTag.revision,
              name: trimmed,
              color: tagColor,
            }),
          })
        : await fetch("/api/v1/tags", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("tag-create"),
            },
            body: JSON.stringify({
              name: trimmed,
              color: tagColor,
              visibility: tagVisibility,
            }),
          });

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setTagError(mapApiError(res.status, errJson.code));
        return;
      }

      setTagDialogOpen(false);
      await loadAll();
    } catch {
      setTagError(t("rules.errors.generic"));
    } finally {
      setTagSubmitting(false);
    }
  };

  const [pendingDeleteTag, setPendingDeleteTag] =
    React.useState<TagItemDto | null>(null);
  const [pendingDeleteRule, setPendingDeleteRule] =
    React.useState<RuleItemDto | null>(null);

  const handleDeleteTag = async (tag: TagItemDto) => {
    setBusyId(tag.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/tags/${tag.id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tag-del"),
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadAll();
    } catch {
      setActionError(t("rules.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  // -------------------------------------------------------------------------
  // Rule actions
  // -------------------------------------------------------------------------
  const openCreateRule = () => {
    const defaultCat = categories.find(
      (c) => c.archivedAt === null && c.visibility === "shared",
    );
    setEditingRule(null);
    setRuleName("");
    setRulePriority("100");
    setRuleVisibility("shared");
    setRuleCategoryId(defaultCat?.id ?? "");
    setRuleEnabled(true);
    setFilterPayee("");
    setFilterTitle("");
    setFilterAccountId(NO_OPTION);
    setFilterMinAmount("");
    setFilterMaxAmount("");
    setFilterRegex("");
    setFilterRegexField("both");
    setRuleError(null);
    supersededProposalIdRef.current = null;
    setRuleDialogOpen(true);
  };

  React.useEffect(() => {
    if (!prefillProposal || status !== "ready") return;
    const prefill = buildRulePrefillFromProposal(prefillProposal);
    if (!prefill) return;
    setActiveTab("rules");
    setEditingRule(null);
    setRuleName(prefill.name);
    setRulePriority(String(prefill.priority));
    setRuleVisibility(prefill.visibility);
    setRuleCategoryId(prefill.categoryId);
    setRuleEnabled(true);
    setFilterPayee(prefill.filterPayee);
    setFilterTitle(prefill.filterTitle);
    setFilterAccountId(NO_OPTION);
    setFilterMinAmount("");
    setFilterMaxAmount("");
    setFilterRegex(prefill.filterRegex);
    setFilterRegexField(prefill.filterRegexField);
    setRuleError(null);
    supersededProposalIdRef.current = prefill.proposalId;
    setRuleDialogOpen(true);
    onPrefillProposalConsumed?.();
  }, [prefillProposal, status, onPrefillProposalConsumed]);

  const openEditRule = (rule: RuleItemDto) => {
    const accCurrency =
      (rule.filters.accountId
        ? accountById.get(rule.filters.accountId)?.currency
        : undefined) ?? baseCurrency;

    setEditingRule(rule);
    setRuleName(rule.name);
    setRulePriority(String(rule.priority));
    setRuleVisibility(rule.visibility);
    setRuleCategoryId(rule.categoryId);
    setRuleEnabled(rule.enabled);
    setFilterPayee(rule.filters.payee ?? "");
    setFilterTitle(rule.filters.title ?? "");
    setFilterAccountId(rule.filters.accountId ?? NO_OPTION);
    setFilterMinAmount(
      rule.filters.minAmountMinor !== undefined
        ? formatMinorDecimal(BigInt(rule.filters.minAmountMinor), accCurrency)
        : "",
    );
    setFilterMaxAmount(
      rule.filters.maxAmountMinor !== undefined
        ? formatMinorDecimal(BigInt(rule.filters.maxAmountMinor), accCurrency)
        : "",
    );
    setFilterRegex(rule.filters.regex ?? "");
    setFilterRegexField(rule.filters.regexField ?? "both");
    setRuleError(null);
    supersededProposalIdRef.current = null;
    setRuleDialogOpen(true);
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setRuleError(null);

    const trimmedName = ruleName.trim();
    if (trimmedName.length < 1 || trimmedName.length > 120) {
      setRuleError(t("rules.errors.nameRequired"));
      return;
    }
    if (!ruleCategoryId) {
      setRuleError(t("rules.errors.categoryRequired"));
      return;
    }

    const parsedPriority = Number.parseInt(rulePriority.trim(), 10);
    if (!Number.isInteger(parsedPriority)) {
      setRuleError(t("rules.errors.generic"));
      return;
    }

    const filtersPayload: Record<string, unknown> = {};
    if (filterPayee.trim()) {
      filtersPayload.payee = filterPayee.trim();
    }
    if (filterTitle.trim()) {
      filtersPayload.title = filterTitle.trim();
    }
    if (filterAccountId !== NO_OPTION) {
      filtersPayload.accountId = filterAccountId;
    }
    if (filterMinAmount.trim()) {
      try {
        filtersPayload.minAmountMinor = minor(
          normalizeDecimalInput(filterMinAmount),
          ruleCurrency,
        ).toString();
      } catch {
        setRuleError(t("rules.errors.invalidAmountRange"));
        return;
      }
    }
    if (filterMaxAmount.trim()) {
      try {
        filtersPayload.maxAmountMinor = minor(
          normalizeDecimalInput(filterMaxAmount),
          ruleCurrency,
        ).toString();
      } catch {
        setRuleError(t("rules.errors.invalidAmountRange"));
        return;
      }
    }
    if (filterRegex.length > 0) {
      if (filterRegex.length > MAX_RULE_REGEX_LENGTH) {
        setRuleError(t("rules.errors.invalidRegex"));
        return;
      }
      filtersPayload.regex = filterRegex;
      filtersPayload.regexField = filterRegexField;
    }

    if (Object.keys(filtersPayload).length === 0) {
      setRuleError(t("rules.errors.emptyFilters"));
      return;
    }

    setRuleSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = editingRule
        ? await fetch(`/api/v1/rules/${editingRule.id}`, {
            method: "PATCH",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("rule-edit"),
            },
            body: JSON.stringify({
              revision: editingRule.revision,
              name: trimmedName,
              priority: parsedPriority,
              categoryId: ruleCategoryId,
              enabled: ruleEnabled,
              filters: filtersPayload,
            }),
          })
        : await fetch("/api/v1/rules", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("rule-create"),
            },
            body: JSON.stringify({
              name: trimmedName,
              priority: parsedPriority,
              visibility: ruleVisibility,
              categoryId: ruleCategoryId,
              enabled: ruleEnabled,
              filters: filtersPayload,
            }),
          });

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setRuleError(mapApiError(res.status, errJson.code));
        return;
      }

      setRuleDialogOpen(false);
      if (!editingRule && supersededProposalIdRef.current) {
        const toSupersede = supersededProposalIdRef.current;
        supersededProposalIdRef.current = null;
        await supersedeProposalAfterManualSave(toSupersede, {
          proposalKind: "propose_rule",
        });
      }
      await loadAll();
    } catch {
      setRuleError(t("rules.errors.generic"));
    } finally {
      setRuleSubmitting(false);
    }
  };

  const handleToggleRuleEnabled = async (rule: RuleItemDto) => {
    setBusyId(rule.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/rules/${rule.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("rule-toggle"),
        },
        body: JSON.stringify({
          revision: rule.revision,
          enabled: !rule.enabled,
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadAll();
    } catch {
      setActionError(t("rules.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const handleDetachRule = async (rule: RuleItemDto) => {
    setBusyId(rule.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/rules/${rule.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("rule-detach"),
        },
        body: JSON.stringify({
          revision: rule.revision,
          detachFromPack: true,
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadAll();
    } catch {
      setActionError(t("rules.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteRule = async (rule: RuleItemDto) => {
    setBusyId(rule.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/rules/${rule.id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("rule-del"),
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadAll();
    } catch {
      setActionError(t("rules.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const activeCategoryCount = categories.filter(
    (c) => c.archivedAt === null,
  ).length;

  return (
    <div data-testid="rules-view" className="mx-auto max-w-5xl space-y-6">
      <div className="space-y-1">
        <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
          {t("rules.title")}
        </h1>
        <p className="tr-muted text-sm">{t("rules.subtitle")}</p>
      </div>

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="rules-loading"
          title={t("rules.loadingTitle")}
          description={t("rules.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="rules-error"
          title={t("rules.errorTitle")}
          description={t("rules.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadAll()}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(next) =>
            setActiveTab(next as "rules" | "categories" | "tags")
          }
          className="space-y-4"
        >
          {/* Accessible 3-tab switcher (Radix Tabs with full arrow-key navigation; icons hidden <sm so "Kategorie" never truncates) */}
          <TabsList
            aria-label={t("rules.title")}
            className="grid w-full grid-cols-3 gap-1.5"
          >
            {(
              [
                {
                  id: "rules" as const,
                  label: t("rules.tabs.rules"),
                  count: rules.length,
                  icon: (
                    <Wand2
                      className="hidden h-4 w-4 shrink-0 sm:inline-block"
                      aria-hidden="true"
                    />
                  ),
                },
                {
                  id: "categories" as const,
                  label: t("rules.tabs.categories"),
                  count: activeCategoryCount,
                  icon: (
                    <FolderTree
                      className="hidden h-4 w-4 shrink-0 sm:inline-block"
                      aria-hidden="true"
                    />
                  ),
                },
                {
                  id: "tags" as const,
                  label: t("rules.tabs.tags"),
                  count: tags.length,
                  icon: (
                    <Tag
                      className="hidden h-4 w-4 shrink-0 sm:inline-block"
                      aria-hidden="true"
                    />
                  ),
                },
              ] as const
            ).map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <TabsTrigger
                  key={tab.id}
                  value={tab.id}
                  data-testid={`rules-tab-${tab.id}`}
                  className="flex min-h-[40px] items-center justify-center gap-1.5 px-2 text-xs font-bold sm:gap-2 sm:px-3 sm:text-sm"
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  <Badge
                    variant={selected ? "accent" : "default"}
                    className="px-1.5 py-0 text-[10px]"
                  >
                    {tab.count}
                  </Badge>
                </TabsTrigger>
              );
            })}
          </TabsList>

          {actionError ? (
            <div
              role="alert"
              aria-live="polite"
              data-testid="rules-action-error"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
            >
              {actionError}
            </div>
          ) : null}

          {/* TAB 1: CATEGORIZATION RULES */}
          <TabsContent
            value="rules"
            data-testid="rules-panel-rules"
            className="space-y-4"
          >
              {activeRulePackId ? (
                <React.Suspense fallback={null}>
                  <RulePack
                    context="rules"
                    packId={activeRulePackId}
                    available
                    locale={locale}
                    view={view}
                    categories={categories}
                    onApplied={() => void loadAll()}
                  />
                </React.Suspense>
              ) : null}

              <Card>
                <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle>{t("rules.rulesList.title")}</CardTitle>
                    <CardDescription>
                      {t("rules.rulesList.description")}
                    </CardDescription>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={openCreateRule}
                    data-testid="rules-add-rule-btn"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>{t("rules.rulesList.addButton")}</span>
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                {rules.length === 0 ? (
                  <StatePanel
                    state="empty"
                    testId="rules-empty-rules"
                    title={t("rules.rulesList.emptyTitle")}
                    description={t("rules.rulesList.emptyDescription")}
                    action={
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={openCreateRule}
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span>{t("rules.rulesList.addButton")}</span>
                      </Button>
                    }
                  />
                ) : (
                  <div className="space-y-2.5">
                    {rules.map((rule) => {
                      const isBusy = busyId === rule.id;
                      const acc = rule.filters.accountId
                        ? accountById.get(rule.filters.accountId)
                        : undefined;
                      const amountCurrency = acc?.currency ?? baseCurrency;

                      return (
                        <div
                          key={rule.id}
                          data-testid={`rule-row-${rule.id}`}
                          className={`rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3.5 transition ${
                            rule.enabled ? "" : "opacity-65"
                          }`}
                        >
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0 space-y-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="outline" className="tr-mono px-2 py-0.5 text-[11px]">
                                  {t("rules.rulesList.priorityBadge", {
                                    priority: rule.priority,
                                  })}
                                </Badge>
                                <span className="truncate text-sm font-bold">
                                  {rule.name}
                                </span>
                                <Badge variant="accent" className="px-2 py-0.5 text-[11px]">
                                  {formatCategoryPath(rule.categoryId)}
                                </Badge>
                                <Badge
                                  variant={
                                    rule.visibility === "shared"
                                      ? "default"
                                      : "outline"
                                  }
                                  className="px-2 py-0.5 text-[11px]"
                                >
                                  {rule.visibility === "shared" ? (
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
                                  {t(`accounts.scopes.${rule.visibility}`)}
                                </Badge>
                                {rule.sourceFingerprint ? (
                                  <Badge
                                    variant="outline"
                                    className="px-2 py-0.5 text-[11px]"
                                  >
                                    <Sparkles
                                      className="h-3 w-3"
                                      aria-hidden="true"
                                    />
                                    {t("rules.rulesList.learnedBadge")}
                                  </Badge>
                                ) : null}
                                {rule.pack ? (
                                  <Badge
                                    variant={
                                      rule.pack.state === "detached"
                                        ? "default"
                                        : rule.pack.state === "disabled"
                                          ? "warn"
                                          : "outline"
                                    }
                                    data-testid={`rule-pack-badge-${rule.id}`}
                                    className="px-2 py-0.5 text-[11px]"
                                  >
                                    {rule.pack.state === "detached"
                                      ? t("day0.rulePack.ruleBadgeDetached", {
                                          packId: rule.pack.packId,
                                          version: rule.pack.packVersion,
                                        })
                                      : rule.pack.state === "disabled"
                                        ? t("day0.rulePack.ruleBadgeDisabled", {
                                            packId: rule.pack.packId,
                                            version: rule.pack.packVersion,
                                          })
                                        : t("day0.rulePack.ruleBadgeActive", {
                                            packId: rule.pack.packId,
                                            version: rule.pack.packVersion,
                                          })}
                                  </Badge>
                                ) : null}
                              </div>

                              {/* AND condition chips */}
                              <div className="flex flex-wrap gap-1.5">
                                {rule.filters.payee ? (
                                  <span className="rounded bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg-muted)]">
                                    {t("rules.rulesList.filterPayee", {
                                      value: rule.filters.payee,
                                    })}
                                  </span>
                                ) : null}
                                {rule.filters.title ? (
                                  <span className="rounded bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg-muted)]">
                                    {t("rules.rulesList.filterTitle", {
                                      value: rule.filters.title,
                                    })}
                                  </span>
                                ) : null}
                                {rule.filters.accountId ? (
                                  <span className="rounded bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg-muted)]">
                                    {t("rules.rulesList.filterAccount", {
                                      value: acc?.name ?? rule.filters.accountId,
                                    })}
                                  </span>
                                ) : null}
                                {rule.filters.minAmountMinor !== undefined ? (
                                  <span className="tr-mono rounded bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg-muted)]">
                                    {t("rules.rulesList.filterMin", {
                                      value: formatMoney(
                                        {
                                          minor: BigInt(
                                            rule.filters.minAmountMinor,
                                          ),
                                          currency: amountCurrency,
                                        },
                                        fmtLocale,
                                      ),
                                    })}
                                  </span>
                                ) : null}
                                {rule.filters.maxAmountMinor !== undefined ? (
                                  <span className="tr-mono rounded bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg-muted)]">
                                    {t("rules.rulesList.filterMax", {
                                      value: formatMoney(
                                        {
                                          minor: BigInt(
                                            rule.filters.maxAmountMinor,
                                          ),
                                          currency: amountCurrency,
                                        },
                                        fmtLocale,
                                      ),
                                    })}
                                  </span>
                                ) : null}
                                {rule.filters.regex ? (
                                  <span className="tr-mono rounded border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg)]">
                                    {t("rules.rulesList.filterRegex", {
                                      field: t(
                                        `rules.rulesList.regexFields.${rule.filters.regexField ?? "both"}`,
                                      ),
                                      value: rule.filters.regex,
                                    })}
                                  </span>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                              <Switch
                                checked={rule.enabled}
                                disabled={isBusy}
                                onCheckedChange={() =>
                                  void handleToggleRuleEnabled(rule)
                                }
                                aria-label={t("rules.rulesList.enabledLabel")}
                                data-testid={`rule-toggle-${rule.id}`}
                              />
                              {rule.pack && rule.pack.state !== "detached" ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => void handleDetachRule(rule)}
                                  data-testid={`rule-detach-${rule.id}`}
                                >
                                  <Unlink
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {t("day0.rulePack.detachRuleButton")}
                                  </span>
                                </Button>
                              ) : null}
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => openEditRule(rule)}
                                data-testid={`rule-edit-${rule.id}`}
                              >
                                <Pencil
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                                <span>{t("rules.rulesList.edit")}</span>
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => setPendingDeleteRule(rule)}
                                data-testid={`rule-delete-${rule.id}`}
                              >
                                <Trash2
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                                <span>{t("rules.rulesList.delete")}</span>
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 2: 2-LEVEL CATEGORIES */}
          <TabsContent value="categories" data-testid="rules-panel-categories">
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle>{t("rules.categories.title")}</CardTitle>
                    <CardDescription>
                      {t("rules.categories.description")}
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5">
                      <Switch
                        id="categories-show-archived"
                        checked={showArchivedCategories}
                        onCheckedChange={setShowArchivedCategories}
                        aria-label={t("rules.categories.showArchived")}
                        data-testid="categories-show-archived"
                      />
                      <label
                        htmlFor="categories-show-archived"
                        className="cursor-pointer text-xs font-semibold"
                      >
                        {t("rules.categories.showArchived")}
                      </label>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={openCreateCategory}
                      data-testid="rules-add-category-btn"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>{t("rules.categories.addButton")}</span>
                    </Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-5">
                {visibleCategories.length === 0 ? (
                  <StatePanel
                    state="empty"
                    testId="rules-empty-categories"
                    title={t("rules.categories.emptyTitle")}
                    description={t("rules.categories.emptyDescription")}
                    action={
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={openCreateCategory}
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span>{t("rules.categories.addButton")}</span>
                      </Button>
                    }
                  />
                ) : (
                  CATEGORY_KINDS.map((kind) => {
                    const roots = rootCategoriesByKind.get(kind) ?? [];
                    if (roots.length === 0) return null;

                    return (
                      <div key={kind} className="space-y-2">
                        <h2 className="tr-muted text-xs font-bold uppercase tracking-wider">
                          {t(`rules.categories.kinds.${kind}`)}
                        </h2>
                        <div className="space-y-2">
                          {roots.map((root) => {
                            const children = (
                              childrenByParentId.get(root.id) ?? []
                            ).filter(
                              (ch) =>
                                showArchivedCategories || ch.archivedAt === null,
                            );

                            return (
                              <div
                                key={root.id}
                                data-testid={`category-row-${root.id}`}
                                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`text-sm font-bold ${
                                        root.archivedAt ? "opacity-60" : ""
                                      }`}
                                    >
                                      {root.name}
                                    </span>
                                    {root.parentCategoryId !== null ? (
                                      <Badge
                                        variant="outline"
                                        className="px-2 py-0.5 text-[11px]"
                                      >
                                        {t("rules.categories.subcategoryOf", {
                                          parent:
                                            categoryById.get(
                                              root.parentCategoryId,
                                            )?.name ?? root.parentCategoryId,
                                        })}
                                      </Badge>
                                    ) : null}
                                    <Badge
                                      variant={
                                        root.visibility === "shared"
                                          ? "accent"
                                          : "outline"
                                      }
                                      className="px-2 py-0.5 text-[11px]"
                                    >
                                      {t(`accounts.scopes.${root.visibility}`)}
                                    </Badge>
                                    {root.archivedAt ? (
                                      <Badge
                                        variant="warn"
                                        className="px-2 py-0.5 text-[11px]"
                                      >
                                        {t("rules.categories.archivedBadge")}
                                      </Badge>
                                    ) : null}
                                  </div>
                                  <div className="flex items-center gap-1.5">
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      disabled={busyId === root.id}
                                      onClick={() => openEditCategory(root)}
                                      data-testid={`category-edit-${root.id}`}
                                    >
                                      <Pencil
                                        className="h-3.5 w-3.5"
                                        aria-hidden="true"
                                      />
                                      <span>{t("rules.categories.edit")}</span>
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      disabled={busyId === root.id}
                                      onClick={() =>
                                        void handleToggleArchiveCategory(root)
                                      }
                                      data-testid={`category-archive-${root.id}`}
                                    >
                                      {root.archivedAt ? (
                                        <>
                                          <ArchiveRestore
                                            className="h-3.5 w-3.5"
                                            aria-hidden="true"
                                          />
                                          <span>
                                            {t("rules.categories.restore")}
                                          </span>
                                        </>
                                      ) : (
                                        <>
                                          <Archive
                                            className="h-3.5 w-3.5"
                                            aria-hidden="true"
                                          />
                                          <span>
                                            {t("rules.categories.archive")}
                                          </span>
                                        </>
                                      )}
                                    </Button>
                                  </div>
                                </div>

                                {/* 2nd-level child subcategories */}
                                {children.length > 0 ? (
                                  <ul className="mt-2.5 space-y-1.5 border-l-2 border-[var(--tr-border)] pl-3">
                                    {children.map((child) => (
                                      <li
                                        key={child.id}
                                        data-testid={`category-row-${child.id}`}
                                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] px-3 py-2"
                                      >
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <CornerDownRight
                                            className="h-3.5 w-3.5 text-[var(--tr-fg-muted)]"
                                            aria-hidden="true"
                                          />
                                          <span
                                            className={`text-xs font-semibold ${
                                              child.archivedAt
                                                ? "opacity-60"
                                                : ""
                                            }`}
                                          >
                                            {child.name}
                                          </span>
                                          {child.archivedAt ? (
                                            <Badge
                                              variant="warn"
                                              className="px-1.5 py-0 text-[10px]"
                                            >
                                              {t(
                                                "rules.categories.archivedBadge",
                                              )}
                                            </Badge>
                                          ) : null}
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                          <Button
                                            variant="secondary"
                                            size="sm"
                                            disabled={busyId === child.id}
                                            onClick={() =>
                                              openEditCategory(child)
                                            }
                                            data-testid={`category-edit-${child.id}`}
                                          >
                                            <Pencil
                                              className="h-3 w-3"
                                              aria-hidden="true"
                                            />
                                            <span>
                                              {t("rules.categories.edit")}
                                            </span>
                                          </Button>
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            disabled={busyId === child.id}
                                            onClick={() =>
                                              void handleToggleArchiveCategory(
                                                child,
                                              )
                                            }
                                            data-testid={`category-archive-${child.id}`}
                                          >
                                            {child.archivedAt ? (
                                              <ArchiveRestore
                                                className="h-3 w-3"
                                                aria-hidden="true"
                                              />
                                            ) : (
                                              <Archive
                                                className="h-3 w-3"
                                                aria-hidden="true"
                                              />
                                            )}
                                            <span>
                                              {child.archivedAt
                                                ? t("rules.categories.restore")
                                                : t("rules.categories.archive")}
                                            </span>
                                          </Button>
                                        </div>
                                      </li>
                                    ))}
                                  </ul>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 3: N:M TAGS */}
          <TabsContent value="tags" data-testid="rules-panel-tags">
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle>{t("rules.tags.title")}</CardTitle>
                    <CardDescription>
                      {t("rules.tags.description")}
                    </CardDescription>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={openCreateTag}
                    data-testid="rules-add-tag-btn"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>{t("rules.tags.addButton")}</span>
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {tags.length === 0 ? (
                  <StatePanel
                    state="empty"
                    testId="rules-empty-tags"
                    title={t("rules.tags.emptyTitle")}
                    description={t("rules.tags.emptyDescription")}
                    action={
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={openCreateTag}
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span>{t("rules.tags.addButton")}</span>
                      </Button>
                    }
                  />
                ) : (
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {tags.map((tag) => {
                      const isBusy = busyId === tag.id;
                      return (
                        <div
                          key={tag.id}
                          data-testid={`tag-row-${tag.id}`}
                          className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-3 w-3 shrink-0 rounded-full ${getTagDotClass(tag.color)}`}
                              aria-hidden="true"
                            />
                            <span className="truncate text-sm font-semibold">
                              {tag.name}
                            </span>
                            <Badge
                              variant={
                                tag.visibility === "shared"
                                  ? "accent"
                                  : "outline"
                              }
                              className="px-2 py-0.5 text-[10px]"
                            >
                              {t(`accounts.scopes.${tag.visibility}`)}
                            </Badge>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => openEditTag(tag)}
                              data-testid={`tag-edit-${tag.id}`}
                            >
                              <Pencil
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>{t("rules.tags.edit")}</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => setPendingDeleteTag(tag)}
                              data-testid={`tag-delete-${tag.id}`}
                            >
                              <Trash2
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>{t("rules.tags.delete")}</span>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}

      {/* CATEGORY DIALOG */}
      <Dialog open={catDialogOpen} onOpenChange={setCatDialogOpen}>
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="category-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {editingCategory
                ? t("rules.categories.dialog.editTitle")
                : t("rules.categories.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingCategory
                ? t("rules.categories.dialog.editDescription")
                : t("rules.categories.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveCategory(e)}
            noValidate
            className="space-y-4"
          >
            {catError ? (
              <div
                role="alert"
                data-testid="category-dialog-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                {catError}
              </div>
            ) : null}

            <div className="space-y-1">
              <label htmlFor="cat-name-input" className="block text-xs font-semibold">
                {t("rules.categories.dialog.nameLabel")}
              </label>
              <input
                id="cat-name-input"
                type="text"
                maxLength={80}
                value={catName}
                onChange={(e) => setCatName(e.target.value)}
                placeholder={t("rules.categories.dialog.namePlaceholder")}
                data-testid="category-name-input"
                className={INPUT_CLASS}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="cat-kind-select" className="block text-xs font-semibold">
                  {t("rules.categories.dialog.kindLabel")}
                </label>
                <Select
                  value={catKind}
                  onValueChange={(val) => {
                    setCatKind(val as CategoryKind);
                    setCatParentId(NO_OPTION);
                  }}
                  disabled={editingCategoryHasChildren}
                >
                  <SelectTrigger id="cat-kind-select" data-testid="category-kind-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CATEGORY_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {t(`rules.categories.kinds.${k}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              {!editingCategory ? (
                <div className="space-y-1">
                  <label htmlFor="cat-scope-select" className="block text-xs font-semibold">
                    {t("rules.categories.dialog.scopeLabel")}
                  </label>
                  <Select
                    value={catVisibility}
                    onValueChange={(val) => {
                      setCatVisibility(val as Visibility);
                      setCatParentId(NO_OPTION);
                    }}
                  >
                    <SelectTrigger id="cat-scope-select" data-testid="category-scope-select">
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
                </div>
              ) : null}
            </div>

            <div className="space-y-1">
              <label htmlFor="cat-parent-select" className="block text-xs font-semibold">
                {t("rules.categories.dialog.parentLabel")}
              </label>
              <Select
                value={catParentId}
                onValueChange={setCatParentId}
                disabled={editingCategoryHasChildren}
              >
                <SelectTrigger id="cat-parent-select" data-testid="category-parent-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value={NO_OPTION}>
                      {t("rules.categories.dialog.parentNone")}
                    </SelectItem>
                    {eligibleParentCategories.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              {editingCategoryHasChildren ? (
                <p className="tr-muted text-[11px]">
                  {t("rules.categories.dialog.hasChildrenHint")}
                </p>
              ) : null}
            </div>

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
                disabled={catSubmitting}
                data-testid="category-dialog-submit"
              >
                {catSubmitting
                  ? t("rules.categories.dialog.submitting")
                  : editingCategory
                    ? t("rules.categories.dialog.submitEdit")
                    : t("rules.categories.dialog.submitCreate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* TAG DIALOG */}
      <Dialog open={tagDialogOpen} onOpenChange={setTagDialogOpen}>
        <DialogContent closeLabel={t("common.close")} data-testid="tag-dialog">
          <DialogHeader>
            <DialogTitle>
              {editingTag
                ? t("rules.tags.dialog.editTitle")
                : t("rules.tags.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingTag
                ? t("rules.tags.dialog.editDescription")
                : t("rules.tags.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveTag(e)}
            noValidate
            className="space-y-4"
          >
            {tagError ? (
              <div
                role="alert"
                data-testid="tag-dialog-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                {tagError}
              </div>
            ) : null}

            <div className="space-y-1">
              <label htmlFor="tag-name-input" className="block text-xs font-semibold">
                {t("rules.tags.dialog.nameLabel")}
              </label>
              <input
                id="tag-name-input"
                type="text"
                maxLength={60}
                value={tagName}
                onChange={(e) => setTagName(e.target.value)}
                placeholder={t("rules.tags.dialog.namePlaceholder")}
                data-testid="tag-name-input"
                className={INPUT_CLASS}
              />
            </div>

            {!editingTag ? (
              <div className="space-y-1">
                <label htmlFor="tag-scope-select" className="block text-xs font-semibold">
                  {t("rules.tags.dialog.scopeLabel")}
                </label>
                <Select
                  value={tagVisibility}
                  onValueChange={(val) => setTagVisibility(val as Visibility)}
                >
                  <SelectTrigger id="tag-scope-select" data-testid="tag-scope-select">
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
              </div>
            ) : null}

            <div className="space-y-2">
              <span className="block text-xs font-semibold">
                {t("rules.tags.dialog.colorLabel")}
              </span>
              <div
                role="group"
                aria-label={t("rules.tags.dialog.colorLabel")}
                className="flex flex-wrap gap-2"
              >
                {TAG_COLOR_PRESETS.map((preset) => {
                  const selected = tagColor === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setTagColor(preset)}
                      data-testid={`tag-color-${preset}`}
                      className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition ${
                        selected
                          ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg)] hover:border-[var(--tr-border-strong)]"
                      }`}
                    >
                      <span
                        className={`h-2.5 w-2.5 rounded-full ${getTagDotClass(preset)}`}
                        aria-hidden="true"
                      />
                      <span>{t(`rules.tags.colors.${preset}`)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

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
                disabled={tagSubmitting}
                data-testid="tag-dialog-submit"
              >
                {tagSubmitting
                  ? t("rules.tags.dialog.submitting")
                  : editingTag
                    ? t("rules.tags.dialog.submitEdit")
                    : t("rules.tags.dialog.submitCreate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* RULE DIALOG */}
      <Dialog open={ruleDialogOpen} onOpenChange={setRuleDialogOpen}>
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="rule-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {editingRule
                ? t("rules.rulesList.dialog.editTitle")
                : t("rules.rulesList.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingRule
                ? t("rules.rulesList.dialog.editDescription")
                : t("rules.rulesList.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveRule(e)}
            noValidate
            className="space-y-4"
          >
            {ruleError ? (
              <div
                role="alert"
                data-testid="rule-dialog-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                {ruleError}
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor="rule-name-input" className="block text-xs font-semibold">
                  {t("rules.rulesList.dialog.nameLabel")}
                </label>
                <input
                  id="rule-name-input"
                  type="text"
                  maxLength={120}
                  value={ruleName}
                  onChange={(e) => setRuleName(e.target.value)}
                  placeholder={t("rules.rulesList.dialog.namePlaceholder")}
                  data-testid="rule-name-input"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="rule-priority-input"
                  className="block text-xs font-semibold"
                >
                  {t("rules.rulesList.dialog.priorityLabel")}
                </label>
                <input
                  id="rule-priority-input"
                  type="number"
                  value={rulePriority}
                  onChange={(e) => setRulePriority(e.target.value)}
                  data-testid="rule-priority-input"
                  className={`${INPUT_CLASS} tr-mono`}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {!editingRule ? (
                <div className="space-y-1">
                  <label htmlFor="rule-scope-select" className="block text-xs font-semibold">
                    {t("rules.rulesList.dialog.scopeLabel")}
                  </label>
                  <Select
                    value={ruleVisibility}
                    onValueChange={(val) => {
                      setRuleVisibility(val as Visibility);
                      setRuleCategoryId("");
                      setFilterAccountId(NO_OPTION);
                    }}
                  >
                    <SelectTrigger id="rule-scope-select" data-testid="rule-scope-select">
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
                </div>
              ) : null}

              <div className="space-y-1">
                <label htmlFor="rule-cat-select" className="block text-xs font-semibold">
                  {t("rules.rulesList.dialog.categoryLabel")}
                </label>
                <Select value={ruleCategoryId} onValueChange={setRuleCategoryId}>
                  <SelectTrigger id="rule-cat-select" data-testid="rule-category-select">
                    <SelectValue
                      placeholder={t("rules.rulesList.dialog.categoryPlaceholder")}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {ruleScopeCategories.map((cat) => (
                        <SelectItem key={cat.id} value={cat.id}>
                          {formatCategoryPath(cat.id)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
              <p className="text-xs font-bold uppercase tracking-wider text-[var(--tr-fg-muted)]">
                {t("rules.rulesList.dialog.filtersHeading")}
              </p>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="rule-payee-input" className="block text-xs font-semibold">
                    {t("rules.rulesList.dialog.payeeLabel")}
                  </label>
                  <input
                    id="rule-payee-input"
                    type="text"
                    maxLength={240}
                    value={filterPayee}
                    onChange={(e) => setFilterPayee(e.target.value)}
                    placeholder={t("rules.rulesList.dialog.payeePlaceholder")}
                    data-testid="rule-filter-payee"
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="rule-title-input" className="block text-xs font-semibold">
                    {t("rules.rulesList.dialog.titleLabel")}
                  </label>
                  <input
                    id="rule-title-input"
                    type="text"
                    maxLength={512}
                    value={filterTitle}
                    onChange={(e) => setFilterTitle(e.target.value)}
                    placeholder={t("rules.rulesList.dialog.titlePlaceholder")}
                    data-testid="rule-filter-title"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="rule-account-select" className="block text-xs font-semibold">
                  {t("rules.rulesList.dialog.accountLabel")}
                </label>
                <Select
                  value={filterAccountId}
                  onValueChange={setFilterAccountId}
                >
                  <SelectTrigger id="rule-account-select" data-testid="rule-filter-account">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_OPTION}>
                        {t("rules.rulesList.dialog.accountAny")}
                      </SelectItem>
                      {ruleScopeAccounts.map((acc) => (
                        <SelectItem key={acc.id} value={acc.id}>
                          {acc.name} ({acc.currency})
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="rule-min-input" className="block text-xs font-semibold">
                    {t("rules.rulesList.dialog.minAmountLabel")} ({ruleCurrency})
                  </label>
                  <input
                    id="rule-min-input"
                    type="text"
                    inputMode="decimal"
                    value={filterMinAmount}
                    onChange={(e) => setFilterMinAmount(e.target.value)}
                    placeholder="-200.00"
                    data-testid="rule-filter-min"
                    className={`${INPUT_CLASS} tr-mono`}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="rule-max-input" className="block text-xs font-semibold">
                    {t("rules.rulesList.dialog.maxAmountLabel")} ({ruleCurrency})
                  </label>
                  <input
                    id="rule-max-input"
                    type="text"
                    inputMode="decimal"
                    value={filterMaxAmount}
                    onChange={(e) => setFilterMaxAmount(e.target.value)}
                    placeholder="-10.00"
                    data-testid="rule-filter-max"
                    className={`${INPUT_CLASS} tr-mono`}
                  />
                </div>
              </div>
              <p className="tr-muted text-[11px]">
                {t("rules.rulesList.dialog.amountHint")}
              </p>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="rule-regex-input" className="block text-xs font-semibold">
                      {t("rules.rulesList.dialog.regexLabel")}
                    </label>
                    <span className="tr-mono tr-muted text-[11px]">
                      {filterRegex.length}/{MAX_RULE_REGEX_LENGTH}
                    </span>
                  </div>
                  <input
                    id="rule-regex-input"
                    type="text"
                    maxLength={MAX_RULE_REGEX_LENGTH}
                    value={filterRegex}
                    onChange={(e) => setFilterRegex(e.target.value)}
                    placeholder={t("rules.rulesList.dialog.regexPlaceholder")}
                    data-testid="rule-filter-regex"
                    className={`${INPUT_CLASS} tr-mono`}
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="rule-regex-field-select"
                    className="block text-xs font-semibold"
                  >
                    {t("rules.rulesList.dialog.regexFieldLabel")}
                  </label>
                  <Select
                    value={filterRegexField}
                    onValueChange={(v) => setFilterRegexField(v as RuleRegexField)}
                  >
                    <SelectTrigger
                      id="rule-regex-field-select"
                      data-testid="rule-filter-regex-field"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {RULE_REGEX_FIELDS.map((field) => (
                          <SelectItem key={field} value={field}>
                            {t(`rules.rulesList.regexFields.${field}`)}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Switch
                id="rule-enabled-switch"
                checked={ruleEnabled}
                onCheckedChange={setRuleEnabled}
                data-testid="rule-enabled-switch"
              />
              <label
                htmlFor="rule-enabled-switch"
                className="cursor-pointer text-xs font-semibold"
              >
                {t("rules.rulesList.dialog.enabledLabel")}
              </label>
            </div>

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
                disabled={ruleSubmitting}
                data-testid="rule-dialog-submit"
              >
                {ruleSubmitting
                  ? t("rules.rulesList.dialog.submitting")
                  : editingRule
                    ? t("rules.rulesList.dialog.submitEdit")
                    : t("rules.rulesList.dialog.submitCreate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingDeleteRule !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteRule(null);
        }}
        testId="rule-delete-confirm-dialog"
        confirmTestId="rule-delete-confirm-btn"
        cancelTestId="rule-delete-cancel-btn"
        title={t("confirm.ruleDeleteTitle")}
        description={t("confirm.ruleDeleteDesc", {
          name: pendingDeleteRule?.name ?? "",
        })}
        confirmLabel={t("rules.rulesList.delete")}
        confirmingLabel={t("confirm.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={pendingDeleteRule !== null && busyId === pendingDeleteRule.id}
        secondaryAction={
          pendingDeleteRule?.enabled
            ? {
                label: t("confirm.ruleDisableInstead"),
                testId: "rule-disable-instead-btn",
                onClick: () => {
                  const target = pendingDeleteRule;
                  setPendingDeleteRule(null);
                  void handleToggleRuleEnabled(target);
                },
              }
            : undefined
        }
        onConfirm={async () => {
          if (!pendingDeleteRule) return;
          const target = pendingDeleteRule;
          await handleDeleteRule(target);
          setPendingDeleteRule(null);
        }}
      />

      <ConfirmDestructiveDialog
        open={pendingDeleteTag !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteTag(null);
        }}
        testId="tag-delete-confirm-dialog"
        confirmTestId="tag-delete-confirm-btn"
        cancelTestId="tag-delete-cancel-btn"
        title={t("confirm.tagDeleteTitle", {
          name: pendingDeleteTag?.name ?? "",
        })}
        description={t("confirm.tagDeleteDesc")}
        confirmLabel={t("rules.tags.delete")}
        confirmingLabel={t("confirm.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={pendingDeleteTag !== null && busyId === pendingDeleteTag.id}
        onConfirm={async () => {
          if (!pendingDeleteTag) return;
          const target = pendingDeleteTag;
          await handleDeleteTag(target);
          setPendingDeleteTag(null);
        }}
      />
    </div>
  );
}
