import {
  assertNoCardSecretsInText,
  formatMinorDecimal,
  minor,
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
  formatMoney,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FileText,
  ListChecks,
  Plus,
  RefreshCw,
  Settings,
  ShieldAlert,
  Sparkles,
  Tag,
  Trash2,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { subscribeSessionClear } from "../session.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export type AiDraftKind =
  | "receipt_ocr"
  | "category_suggestion"
  | "bank_pdf_preview";
export type AiDraftStatus = "pending" | "approved" | "rejected" | "expired";
export type AiActiveProviderMode = "cloud_byok" | "local_operator";

interface AiSettingsSummaryDto {
  readonly providerMode: "disabled" | "cloud_byok" | "local_operator";
  readonly effectiveRecipientHost: string | null;
  readonly consents: {
    readonly receiptOcr: boolean;
    readonly categorySuggestions: boolean;
    readonly bankPdfPreview: boolean;
    readonly assistant: boolean;
  };
}

interface AiReceiptDraftItemDto {
  readonly label: string;
  readonly minor: string;
  readonly categoryId: string | null;
}

interface AiReceiptOcrPayloadDto {
  readonly vendor: string | null;
  readonly day: string | null;
  readonly currency: string | null;
  readonly minor: string | null;
  readonly items: readonly AiReceiptDraftItemDto[];
  readonly suggestedTransactionIds: readonly string[];
}

interface AiCategorySuggestionPayloadDto {
  readonly transactionId: string;
  readonly categoryId: string;
  readonly categoryName: string;
  readonly rationale: string | null;
}

interface AiBankPdfPreviewRowDto {
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly memo: string;
}

interface AiBankPdfPreviewPayloadDto {
  readonly rows: readonly AiBankPdfPreviewRowDto[];
}

interface AiDraftDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly draftKind: AiDraftKind;
  readonly documentId: string | null;
  readonly transactionId: string | null;
  readonly status: AiDraftStatus;
  readonly aiGenerated: true;
  readonly requiresApproval: boolean;
  readonly providerMode: AiActiveProviderMode;
  readonly modelName: string;
  readonly receiptOcr: AiReceiptOcrPayloadDto | null;
  readonly categorySuggestion: AiCategorySuggestionPayloadDto | null;
  readonly bankPdfPreview: AiBankPdfPreviewPayloadDto | null;
  readonly createdByUserId: string;
  readonly decidedByUserId: string | null;
  readonly decidedAt: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
}

interface ListAiDraftsResponseDto {
  readonly view: View;
  readonly moduleEnabled: boolean;
  readonly receiptsModuleEnabled: boolean;
  readonly aiAssistantModuleEnabled: boolean;
  readonly canWrite: boolean;
  readonly drafts: readonly AiDraftDto[];
}

interface CategoryOption {
  readonly id: string;
  readonly scopeId: string;
  readonly name: string;
  readonly kind: "expense" | "income" | "transfer";
  readonly archivedAt: string | null;
}

interface EditableReceiptItem {
  readonly key: string;
  readonly label: string;
  readonly amountDecimal: string;
  readonly categoryId: string;
}

interface ReceiptDraftFormState {
  readonly vendor: string;
  readonly day: string;
  readonly currency: string;
  readonly totalDecimal: string;
  readonly items: readonly EditableReceiptItem[];
  readonly applyItems: boolean;
  readonly targetTransactionId: string;
}

interface EditableBankPdfRow {
  readonly key: string;
  readonly bookedOn: string;
  readonly amountDecimal: string;
  readonly currency: string;
  readonly payee: string;
  readonly memo: string;
}

export interface SuggestionsProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly initialDocumentId?: string | null;
  readonly onOpenAiSettings: () => void;
  readonly onOpenDocument: (documentId: string) => void;
  readonly onOpenImport: () => void;
  readonly onOpenSetup: () => void;
  readonly onNavigate?: (path: string) => void;
}

const INPUT_CLASS = "tr-input";

const NONE_VALUE = "__none__";
const FILTER_ALL = "__all__";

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

function safeMinorFromDecimal(raw: string, currency: string): bigint | null {
  const norm = normalizeDecimalInput(raw);
  if (!norm) return null;
  try {
    return minor(norm, currency);
  } catch {
    return null;
  }
}

function formatDateTimeDisplay(iso: string | null, fmtLocale: string): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function buildInitialReceiptForm(
  draft: AiDraftDto,
  baseCurrency: string,
): ReceiptDraftFormState {
  const payload = draft.receiptOcr;
  const cur = payload?.currency ?? baseCurrency;
  return {
    vendor: payload?.vendor ?? "",
    day: payload?.day ?? "",
    currency: cur,
    totalDecimal:
      payload?.minor !== null && payload?.minor !== undefined
        ? formatMinorDecimal(BigInt(payload.minor), cur)
        : "",
    items: (payload?.items ?? []).map((item, idx) => ({
      key: `${draft.id}-item-${idx}`,
      label: item.label,
      amountDecimal: formatMinorDecimal(BigInt(item.minor), cur),
      categoryId: item.categoryId ?? NONE_VALUE,
    })),
    applyItems: false,
    targetTransactionId: NONE_VALUE,
  };
}

function buildInitialBankPdfRows(draft: AiDraftDto): EditableBankPdfRow[] {
  const rows = draft.bankPdfPreview?.rows ?? [];
  return rows.map((row, idx) => ({
    key: `${draft.id}-row-${idx}`,
    bookedOn: row.bookedOn,
    amountDecimal: formatMinorDecimal(BigInt(row.amountMinor), row.currency),
    currency: row.currency,
    payee: row.payee,
    memo: row.memo,
  }));
}

export function Suggestions({
  locale,
  baseCurrency,
  view,
  initialDocumentId = null,
  onOpenAiSettings,
  onOpenDocument,
  onOpenImport,
  onOpenSetup,
  onNavigate,
}: SuggestionsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [loadState, setLoadState] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [settings, setSettings] = React.useState<AiSettingsSummaryDto | null>(
    null,
  );
  const [draftsMeta, setDraftsMeta] = React.useState<{
    readonly canWrite: boolean;
    readonly receiptsModuleEnabled: boolean;
    readonly aiAssistantModuleEnabled: boolean;
  }>({
    canWrite: false,
    receiptsModuleEnabled: false,
    aiAssistantModuleEnabled: false,
  });
  const [drafts, setDrafts] = React.useState<readonly AiDraftDto[]>([]);
  const [categories, setCategories] = React.useState<readonly CategoryOption[]>(
    [],
  );

  // Filters
  const [statusFilter, setStatusFilter] = React.useState<string>("pending");
  const [kindFilter, setKindFilter] = React.useState<string>(FILTER_ALL);
  const [documentFilter, setDocumentFilter] = React.useState<string | null>(
    initialDocumentId,
  );

  React.useEffect(() => {
    setDocumentFilter(initialDocumentId);
  }, [initialDocumentId]);

  // Per-draft editable form maps (keyed by draft.id)
  const [receiptForms, setReceiptForms] = React.useState<
    Record<string, ReceiptDraftFormState>
  >({});
  const [categoryForms, setCategoryForms] = React.useState<
    Record<string, string>
  >({});
  const [bankPdfForms, setBankPdfForms] = React.useState<
    Record<string, readonly EditableBankPdfRow[]>
  >({});

  // Action feedback
  const [busyDraftId, setBusyDraftId] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  const mountedRef = React.useRef(true);
  const opSeqRef = React.useRef(0);
  const loadControllerRef = React.useRef<AbortController | null>(null);
  const mutationControllerRef = React.useRef<AbortController | null>(null);

  const initDraftForms = React.useCallback(
    (incoming: readonly AiDraftDto[], resetIds?: ReadonlySet<string>) => {
      setReceiptForms((prev) => {
        const next: Record<string, ReceiptDraftFormState> = {};
        for (const draft of incoming) {
          if (draft.draftKind === "receipt_ocr") {
            next[draft.id] =
              !resetIds?.has(draft.id) && prev[draft.id]
                ? prev[draft.id]!
                : buildInitialReceiptForm(draft, baseCurrency);
          }
        }
        return next;
      });
      setCategoryForms((prev) => {
        const next: Record<string, string> = {};
        for (const draft of incoming) {
          if (draft.draftKind === "category_suggestion") {
            next[draft.id] =
              !resetIds?.has(draft.id) && prev[draft.id] !== undefined
                ? prev[draft.id]!
                : (draft.categorySuggestion?.categoryId ?? NONE_VALUE);
          }
        }
        return next;
      });
      setBankPdfForms((prev) => {
        const next: Record<string, readonly EditableBankPdfRow[]> = {};
        for (const draft of incoming) {
          if (draft.draftKind === "bank_pdf_preview") {
            next[draft.id] =
              !resetIds?.has(draft.id) && prev[draft.id]
                ? prev[draft.id]!
                : buildInitialBankPdfRows(draft);
          }
        }
        return next;
      });
    },
    [baseCurrency],
  );

  const loadAll = React.useCallback(
    async (resetIds?: ReadonlySet<string>) => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const seq = ++opSeqRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      seq === opSeqRef.current;

    setLoadState((prev) => (prev === "ready" ? "ready" : "loading"));

    const qs = new URLSearchParams();
    qs.set("view", view);
    if (statusFilter !== FILTER_ALL) {
      qs.set("status", statusFilter);
    }
    if (kindFilter !== FILTER_ALL) {
      qs.set("draftKind", kindFilter);
    }
    if (documentFilter) {
      qs.set("documentId", documentFilter);
    }

    try {
      const [draftsRes, settingsRes, categoriesRes] = await Promise.all([
        fetch(`/api/v1/ai/drafts?${qs.toString()}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch("/api/v1/ai/settings", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/v1/categories?view=${encodeURIComponent(view)}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
      ]);

      if (!isCurrent()) return;

      if (!draftsRes.ok) {
        setLoadState("error");
        return;
      }

      const draftsPayload = (await draftsRes.json()) as ListAiDraftsResponseDto;
      const settingsPayload = settingsRes.ok
        ? ((await settingsRes.json()) as AiSettingsSummaryDto)
        : null;
      const categoriesPayload = categoriesRes.ok
        ? ((await categoriesRes.json()) as {
            readonly categories?: readonly CategoryOption[];
          })
        : null;

      if (!isCurrent()) return;

      setDrafts(draftsPayload.drafts);
      setDraftsMeta({
        canWrite: draftsPayload.canWrite,
        receiptsModuleEnabled: draftsPayload.receiptsModuleEnabled,
        aiAssistantModuleEnabled: draftsPayload.aiAssistantModuleEnabled,
      });
      setSettings(settingsPayload);
      setCategories(categoriesPayload?.categories ?? []);
      initDraftForms(draftsPayload.drafts, resetIds);
      setLoadState("ready");
    } catch {
      if (isCurrent()) {
        setLoadState("error");
      }
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
    }
  }, [view, statusFilter, kindFilter, documentFilter, initDraftForms]);

  React.useEffect(() => {
    mountedRef.current = true;
    void loadAll();
    return () => {
      mountedRef.current = false;
      opSeqRef.current += 1;
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      mutationControllerRef.current?.abort();
      mutationControllerRef.current = null;
    };
  }, [loadAll]);

  React.useEffect(() => {
    const unsubscribe = subscribeSessionClear(() => {
      opSeqRef.current += 1;
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      mutationControllerRef.current?.abort();
      mutationControllerRef.current = null;
      if (mountedRef.current) {
        setDrafts([]);
        setCategories([]);
        setSettings(null);
        setReceiptForms({});
        setCategoryForms({});
        setBankPdfForms({});
        setNotice(null);
        setBusyDraftId(null);
      }
    });
    return unsubscribe;
  }, []);

  const mapServerError = React.useCallback(
    (code: string | undefined, status: number): string => {
      if (code === "CARD_SECRET_FORBIDDEN") {
        return t("suggestions.errors.cardSecretForbidden");
      }
      if (code === "AI_DRAFT_EXPIRED") {
        return t("suggestions.errors.draftExpired");
      }
      if (code === "AI_DRAFT_ALREADY_DECIDED") {
        return t("suggestions.errors.alreadyDecided");
      }
      if (code === "SETTLEMENT_MANAGED_DOCUMENT") {
        return t("suggestions.errors.settlementManaged");
      }
      if (code === "SPLIT_CATEGORY_CONFLICT") {
        return t("suggestions.errors.splitCategoryConflict");
      }
      if (code === "TRANSFER_CATEGORY_FORBIDDEN") {
        return t("suggestions.errors.transferCategoryForbidden");
      }
      if (code === "MODULE_DISABLED") {
        return t("suggestions.errors.moduleDisabled");
      }
      if (code === "AI_EXTRACTION_INVALID") {
        return t("suggestions.errors.invalidDraft");
      }
      if (code === "INVALID_CATEGORY" || code === "CATEGORY_ARCHIVED") {
        return t("suggestions.errors.invalidCategory");
      }
      if (status === 403 || code === "FORBIDDEN") {
        return t("suggestions.errors.forbidden");
      }
      return t("suggestions.errors.generic");
    },
    [t],
  );

  const { masked: privacyMasked } = useUiPrivacyMask();
  const [revealedDraftIds, setRevealedDraftIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set());
  React.useEffect(() => {
    setRevealedDraftIds(new Set());
  }, [privacyMasked, view]);

  const canDecideDraft = React.useCallback(
    (draft: AiDraftDto): boolean => {
      if (!draftsMeta.canWrite || draft.status !== "pending") return false;
      if (draft.draftKind === "category_suggestion") {
        return draftsMeta.aiAssistantModuleEnabled;
      }
      return draftsMeta.receiptsModuleEnabled;
    },
    [draftsMeta],
  );

  const handleApproveDraft = async (draft: AiDraftDto) => {
    const draftHasMonetaryFields =
      draft.draftKind === "receipt_ocr" ||
      draft.draftKind === "bank_pdf_preview";
    if (
      privacyMasked &&
      draftHasMonetaryFields &&
      !revealedDraftIds.has(draft.id)
    ) {
      return;
    }
    if (!canDecideDraft(draft) || busyDraftId !== null) return;
    setNotice(null);

    const payload: Record<string, unknown> = {};

    if (draft.draftKind === "receipt_ocr") {
      const form = receiptForms[draft.id];
      if (!form) return;

      const trimmedVendor = form.vendor.trim();
      try {
        assertNoCardSecretsInText(trimmedVendor || null, "vendor");
      } catch {
        setNotice({
          tone: "error",
          text: t("suggestions.errors.cardSecretForbidden"),
        });
        return;
      }

      payload.vendor = trimmedVendor.length > 0 ? trimmedVendor : null;
      payload.day = form.day.trim().length > 0 ? form.day.trim() : null;
      payload.currency = form.currency || baseCurrency;

      if (form.totalDecimal.trim().length > 0) {
        const parsedTotal = safeMinorFromDecimal(
          form.totalDecimal,
          form.currency || baseCurrency,
        );
        if (parsedTotal === null || parsedTotal <= 0n) {
          setNotice({
            tone: "error",
            text: t("suggestions.errors.invalidAmount"),
          });
          return;
        }
        payload.minor = parsedTotal.toString();
      } else {
        payload.minor = null;
      }

      const serializedItems: Array<{
        label: string;
        minor: string;
        categoryId: string | null;
      }> = [];
      let sumItems = 0n;
      for (const row of form.items) {
        const trimmedLabel = row.label.trim();
        if (!trimmedLabel) {
          setNotice({
            tone: "error",
            text: t("suggestions.errors.itemLabelRequired"),
          });
          return;
        }
        try {
          assertNoCardSecretsInText(trimmedLabel, "item.label");
        } catch {
          setNotice({
            tone: "error",
            text: t("suggestions.errors.cardSecretForbidden"),
          });
          return;
        }
        const parsedMinor = safeMinorFromDecimal(
          row.amountDecimal,
          form.currency || baseCurrency,
        );
        if (parsedMinor === null) {
          setNotice({
            tone: "error",
            text: t("suggestions.errors.invalidAmount"),
          });
          return;
        }
        sumItems += parsedMinor;
        serializedItems.push({
          label: trimmedLabel,
          minor: parsedMinor.toString(),
          categoryId: row.categoryId === NONE_VALUE ? null : row.categoryId,
        });
      }

      if (
        payload.minor !== null &&
        typeof payload.minor === "string" &&
        serializedItems.length > 0 &&
        sumItems !== BigInt(payload.minor)
      ) {
        setNotice({
          tone: "error",
          text: t("suggestions.errors.sumMismatch"),
        });
        return;
      }

      payload.items = serializedItems;
      if (form.applyItems) {
        payload.applyItems = true;
        if (form.targetTransactionId !== NONE_VALUE) {
          payload.transactionId = form.targetTransactionId;
        }
      }
    } else if (draft.draftKind === "category_suggestion") {
      const selectedCategoryId = categoryForms[draft.id];
      if (!selectedCategoryId || selectedCategoryId === NONE_VALUE) {
        setNotice({
          tone: "error",
          text: t("suggestions.errors.invalidCategory"),
        });
        return;
      }
      payload.categoryId = selectedCategoryId;
    } else if (draft.draftKind === "bank_pdf_preview") {
      const rows = bankPdfForms[draft.id] ?? [];
      const serializedRows: Array<{
        bookedOn: string;
        amountMinor: string;
        currency: string;
        payee: string;
        memo: string;
      }> = [];
      for (const row of rows) {
        const trimmedPayee = row.payee.trim();
        const trimmedMemo = row.memo.trim();
        try {
          assertNoCardSecretsInText(trimmedPayee || null, "payee");
          assertNoCardSecretsInText(trimmedMemo || null, "memo");
        } catch {
          setNotice({
            tone: "error",
            text: t("suggestions.errors.cardSecretForbidden"),
          });
          return;
        }
        const parsedAmount = safeMinorFromDecimal(
          row.amountDecimal,
          row.currency || baseCurrency,
        );
        if (parsedAmount === null || parsedAmount === 0n || !row.bookedOn) {
          setNotice({
            tone: "error",
            text: t("suggestions.errors.invalidAmount"),
          });
          return;
        }
        serializedRows.push({
          bookedOn: row.bookedOn,
          amountMinor: parsedAmount.toString(),
          currency: row.currency || baseCurrency,
          payee: trimmedPayee,
          memo: trimmedMemo,
        });
      }
      payload.rows = serializedRows;
    }

    mutationControllerRef.current?.abort();
    const controller = new AbortController();
    mutationControllerRef.current = controller;
    const seq = ++opSeqRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      seq === opSeqRef.current;

    setBusyDraftId(draft.id);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;

      const res = await fetch(
        `/api/v1/ai/drafts/${encodeURIComponent(draft.id)}/approve`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("ai-draft-approve"),
          },
          body: JSON.stringify(payload),
        },
      );
      if (!isCurrent()) return;

      const body = (await res.json().catch(() => null)) as {
        readonly code?: string;
      } | null;
      if (!res.ok) {
        setNotice({
          tone: "error",
          text: mapServerError(body?.code, res.status),
        });
        return;
      }

      setNotice({
        tone: "success",
        text:
          draft.draftKind === "bank_pdf_preview"
            ? t("suggestions.notices.bankPdfApproved")
            : t("suggestions.notices.approved"),
      });
      await loadAll(new Set([draft.id]));
    } catch {
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("suggestions.errors.generic"),
        });
      }
    } finally {
      if (mutationControllerRef.current === controller) {
        mutationControllerRef.current = null;
      }
      if (mountedRef.current) {
        setBusyDraftId(null);
      }
    }
  };

  const handleRejectDraft = async (draft: AiDraftDto) => {
    if (!canDecideDraft(draft) || busyDraftId !== null) return;
    setNotice(null);

    mutationControllerRef.current?.abort();
    const controller = new AbortController();
    mutationControllerRef.current = controller;
    const seq = ++opSeqRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      seq === opSeqRef.current;

    setBusyDraftId(draft.id);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;

      const res = await fetch(
        `/api/v1/ai/drafts/${encodeURIComponent(draft.id)}/reject`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("ai-draft-reject"),
          },
          body: JSON.stringify({}),
        },
      );
      if (!isCurrent()) return;

      const body = (await res.json().catch(() => null)) as {
        readonly code?: string;
      } | null;
      if (!res.ok) {
        setNotice({
          tone: "error",
          text: mapServerError(body?.code, res.status),
        });
        return;
      }

      setNotice({
        tone: "success",
        text: t("suggestions.notices.rejected"),
      });
      await loadAll(new Set([draft.id]));
    } catch {
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("suggestions.errors.generic"),
        });
      }
    } finally {
      if (mutationControllerRef.current === controller) {
        mutationControllerRef.current = null;
      }
      if (mountedRef.current) {
        setBusyDraftId(null);
      }
    }
  };

  const anySuggestionConsentOn = Boolean(
    settings &&
      settings.providerMode !== "disabled" &&
      (settings.consents.receiptOcr ||
        settings.consents.categorySuggestions ||
        settings.consents.bankPdfPreview),
  );
  const assistantChatActive = Boolean(
    settings &&
      settings.providerMode !== "disabled" &&
      settings.consents.assistant,
  );

  const suggestionsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (loadState !== "ready") return [];
    const out: TresoSignalId[] = [];
    if (drafts.some((d) => d.status === "pending")) {
      out.push("ai_pending_drafts", "suggestions_pending_review");
    }
    if (!anySuggestionConsentOn) {
      out.push("ai_consent_missing");
    }
    return out;
  }, [loadState, drafts, anySuggestionConsentOn]);

  useTresoScreen({
    screenId: "suggestions",
    subTab: statusFilter === FILTER_ALL ? "all" : statusFilter,
    realSignals: suggestionsSignals,
    dataState: loadState,
  });

  if (loadState === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="suggestions-loading-state"
        title={t("suggestions.loadingTitle")}
        description={t("suggestions.loadingDescription")}
      />
    );
  }

  if (loadState === "error") {
    return (
      <StatePanel
        state="error"
        testId="suggestions-error-state"
        title={t("suggestions.errorTitle")}
        description={t("suggestions.errorDescription")}
        action={
          <Button variant="primary" size="sm" onClick={() => void loadAll()}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  return (
    <section
      className="space-y-6"
      aria-labelledby="suggestions-heading"
      data-testid="suggestions-screen"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1
              id="suggestions-heading"
              className="text-2xl font-semibold tracking-tight"
            >
              {t("suggestions.title")}
            </h1>
            <Badge variant="warn" data-testid="suggestions-human-loop-badge">
              <Sparkles className="mr-1 h-3 w-3" aria-hidden="true" />
              <span>{t("suggestions.humanInLoopBadge")}</span>
            </Badge>
            {!draftsMeta.canWrite ? (
              <Badge variant="outline" data-testid="suggestions-readonly-badge">
                <Eye className="mr-1 h-3 w-3" aria-hidden="true" />
                <span>{t("suggestions.readOnlyBadge")}</span>
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted max-w-2xl text-sm">
            {t("suggestions.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onNavigate ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="suggestions-goto-assistant-btn"
              onClick={() => onNavigate("/assistant")}
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <span>{t("suggestions.actions.openAssistantQueue")}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="suggestions-refresh-btn"
            disabled={busyDraftId !== null}
            onClick={() => void loadAll()}
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>{t("suggestions.actions.refresh")}</span>
          </Button>
          {anySuggestionConsentOn ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="suggestions-open-ai-settings-btn"
              onClick={onOpenAiSettings}
            >
              <Settings className="h-4 w-4" aria-hidden="true" />
              <span>{t("suggestions.actions.openAiSettings")}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {/* Explicit opt-in status banner when AI consents or provider are OFF (single consolidated AI CTA) */}
      {!anySuggestionConsentOn ? (
        <div
          role="note"
          data-testid="suggestions-optin-off-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-4 py-3.5 text-sm"
        >
          <div className="flex items-start gap-2.5">
            <ShieldAlert
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <div className="space-y-0.5">
              <p className="font-semibold">
                {assistantChatActive
                  ? t("suggestions.optInBanner.partialOffTitle")
                  : t("suggestions.optInBanner.offTitle")}
              </p>
              <p className="tr-muted text-xs">
                {assistantChatActive
                  ? t("suggestions.optInBanner.partialOffDescription")
                  : t("suggestions.optInBanner.offDescription")}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="suggestions-open-ai-settings-btn"
            onClick={onOpenAiSettings}
          >
            <Bot className="h-4 w-4" aria-hidden="true" />
            <span>{t("suggestions.optInBanner.configureCta")}</span>
          </Button>
        </div>
      ) : (
        <div
          role="status"
          data-testid="suggestions-optin-active-strip"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              {t("suggestions.optInBanner.activeLabel")}
            </span>
            <Badge
              variant={settings?.consents.receiptOcr ? "accent" : "outline"}
            >
              {t("suggestions.kinds.receipt_ocr")}:{" "}
              {settings?.consents.receiptOcr
                ? t("suggestions.optInBanner.on")
                : t("suggestions.optInBanner.off")}
            </Badge>
            <Badge
              variant={
                settings?.consents.categorySuggestions ? "accent" : "outline"
              }
            >
              {t("suggestions.kinds.category_suggestion")}:{" "}
              {settings?.consents.categorySuggestions
                ? t("suggestions.optInBanner.on")
                : t("suggestions.optInBanner.off")}
            </Badge>
            <Badge
              variant={
                settings?.consents.bankPdfPreview ? "accent" : "outline"
              }
            >
              {t("suggestions.kinds.bank_pdf_preview")}:{" "}
              {settings?.consents.bankPdfPreview
                ? t("suggestions.optInBanner.on")
                : t("suggestions.optInBanner.off")}
            </Badge>
          </div>
          {settings?.effectiveRecipientHost ? (
            <span className="tr-muted font-mono">
              {settings.effectiveRecipientHost}
            </span>
          ) : null}
        </div>
      )}

      {!draftsMeta.receiptsModuleEnabled || !draftsMeta.aiAssistantModuleEnabled ? (
        <div
          role="note"
          data-testid="suggestions-module-note"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-3 text-sm text-[var(--tr-warn-fg)]"
        >
          <span>{t("suggestions.modulePartialNotice")}</span>
          <Button variant="secondary" size="sm" onClick={onOpenSetup}>
            {t("suggestions.actions.openSetup")}
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="suggestions-notice-banner"
          className={
            notice.tone === "error"
              ? "flex items-start gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
              : "flex items-start gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-success-fg)]"
          }
        >
          {notice.tone === "error" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{notice.text}</span>
        </div>
      ) : null}

      {/* Filter Bar */}
      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 py-4">
          <div className="min-w-[160px] space-y-1">
            <label
              htmlFor="suggestions-status-filter"
              className="text-xs font-semibold"
            >
              {t("suggestions.filters.statusLabel")}
            </label>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger id="suggestions-status-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="pending">
                    {t("suggestions.statuses.pending")}
                  </SelectItem>
                  <SelectItem value="approved">
                    {t("suggestions.statuses.approved")}
                  </SelectItem>
                  <SelectItem value="rejected">
                    {t("suggestions.statuses.rejected")}
                  </SelectItem>
                  <SelectItem value={FILTER_ALL}>
                    {t("suggestions.filters.allStatuses")}
                  </SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div className="min-w-[200px] space-y-1">
            <label
              htmlFor="suggestions-kind-filter"
              className="text-xs font-semibold"
            >
              {t("suggestions.filters.kindLabel")}
            </label>
            <Select value={kindFilter} onValueChange={setKindFilter}>
              <SelectTrigger id="suggestions-kind-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value={FILTER_ALL}>
                    {t("suggestions.filters.allKinds")}
                  </SelectItem>
                  <SelectItem value="receipt_ocr">
                    {t("suggestions.kinds.receipt_ocr")}
                  </SelectItem>
                  <SelectItem value="category_suggestion">
                    {t("suggestions.kinds.category_suggestion")}
                  </SelectItem>
                  <SelectItem value="bank_pdf_preview">
                    {t("suggestions.kinds.bank_pdf_preview")}
                  </SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          {documentFilter ? (
            <div className="flex items-center gap-2 pb-1">
              <Badge variant="accent">
                {t("suggestions.filters.documentScoped")}
              </Badge>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setDocumentFilter(null)}
              >
                {t("suggestions.filters.clearDocument")}
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Draft Cards */}
      {drafts.length === 0 ? (
        <StatePanel
          state="empty"
          testId="suggestions-empty-state"
          title={
            statusFilter === "pending" &&
            kindFilter === FILTER_ALL &&
            !documentFilter
              ? t("suggestions.emptyQueueTitle")
              : t("suggestions.emptyTitle")
          }
          description={t("suggestions.emptyDescription")}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {statusFilter !== FILTER_ALL ||
              kindFilter !== FILTER_ALL ||
              documentFilter ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="suggestions-reset-filters-btn"
                  onClick={() => {
                    setStatusFilter(FILTER_ALL);
                    setKindFilter(FILTER_ALL);
                    setDocumentFilter(null);
                  }}
                >
                  {t("suggestions.actions.showAllDrafts")}
                </Button>
              ) : null}
              {onNavigate && draftsMeta.receiptsModuleEnabled ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="suggestions-empty-capture-cta"
                  onClick={() => onNavigate("/capture")}
                >
                  <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("suggestions.actions.addReceiptCta")}</span>
                </Button>
              ) : null}
              {onNavigate ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="suggestions-empty-transactions-cta"
                  onClick={() => onNavigate("/transactions")}
                >
                  <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("suggestions.actions.openTransactionsCta")}</span>
                </Button>
              ) : null}
              {onNavigate ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="suggestions-empty-assistant-cta"
                  onClick={() => onNavigate("/assistant")}
                >
                  <span>{t("suggestions.actions.openAssistantQueue")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          }
        />
      ) : (
        <div className="space-y-5" data-testid="suggestions-draft-list">
          {drafts.map((draft) => {
            const isPending = draft.status === "pending";
            const editable = canDecideDraft(draft);
            const isBusy = busyDraftId === draft.id;
            const sameScopeCategories = categories.filter(
              (c) => c.scopeId === draft.scopeId && c.archivedAt === null,
            );
            const receiptForm = receiptForms[draft.id];
            const bankPdfRows = bankPdfForms[draft.id] ?? [];

            // Live sum check for receipt OCR
            let receiptSumMismatch = false;
            let receiptItemsSumMinor = 0n;
            if (draft.draftKind === "receipt_ocr" && receiptForm) {
              const cur = receiptForm.currency || baseCurrency;
              const parsedTotal = safeMinorFromDecimal(
                receiptForm.totalDecimal,
                cur,
              );
              let allItemsValid = true;
              for (const row of receiptForm.items) {
                const m = safeMinorFromDecimal(row.amountDecimal, cur);
                if (m === null) {
                  allItemsValid = false;
                } else {
                  receiptItemsSumMinor += m;
                }
              }
              if (
                allItemsValid &&
                parsedTotal !== null &&
                receiptForm.items.length > 0 &&
                receiptItemsSumMinor !== parsedTotal
              ) {
                receiptSumMismatch = true;
              }
            }

            const draftHasMonetaryFields =
              draft.draftKind === "receipt_ocr" ||
              draft.draftKind === "bank_pdf_preview";
            const isDraftPrivacyHidden =
              privacyMasked &&
              draftHasMonetaryFields &&
              !revealedDraftIds.has(draft.id);

            return (
              <Card
                key={draft.id}
                data-testid={`ai-draft-card-${draft.draftKind}`}
              >
                <CardHeader className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          isPending
                            ? "warn"
                            : draft.status === "approved"
                              ? "accent"
                              : "outline"
                        }
                        data-testid="ai-draft-badge"
                      >
                        <Bot className="mr-1 h-3 w-3" aria-hidden="true" />
                        <span>
                          {isPending
                            ? t("suggestions.badges.aiDraftRequiresApproval")
                            : t(`suggestions.statuses.${draft.status}`)}
                        </span>
                      </Badge>

                      <Badge variant="accent">
                        {draft.draftKind === "receipt_ocr" ? (
                          <FileText
                            className="mr-1 h-3 w-3"
                            aria-hidden="true"
                          />
                        ) : draft.draftKind === "category_suggestion" ? (
                          <Tag className="mr-1 h-3 w-3" aria-hidden="true" />
                        ) : (
                          <FileSpreadsheet
                            className="mr-1 h-3 w-3"
                            aria-hidden="true"
                          />
                        )}
                        <span>{t(`suggestions.kinds.${draft.draftKind}`)}</span>
                      </Badge>

                      <Badge variant="outline">
                        {draft.providerMode === "local_operator"
                          ? t("suggestions.providers.local_operator")
                          : t("suggestions.providers.cloud_byok")}
                        {" · "}
                        {draft.modelName}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--tr-fg-subtle)]">
                      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {t("suggestions.expiresAt", {
                          date: formatDateTimeDisplay(
                            draft.expiresAt,
                            fmtLocale,
                          ),
                        })}
                      </span>
                      {draft.documentId ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => onOpenDocument(draft.documentId!)}
                        >
                          <ExternalLink
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("suggestions.actions.openDocument")}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  <CardTitle className="text-base">
                    {draft.draftKind === "receipt_ocr"
                      ? draft.receiptOcr?.vendor ||
                        t("suggestions.untitledReceipt")
                      : draft.draftKind === "category_suggestion"
                        ? draft.categorySuggestion?.categoryName ||
                          t("suggestions.kinds.category_suggestion")
                        : t("suggestions.bankPdfTitle", {
                            count: draft.bankPdfPreview?.rows.length ?? 0,
                          })}
                  </CardTitle>
                  <CardDescription>
                    {t(`suggestions.kindDescriptions.${draft.draftKind}`)}
                  </CardDescription>
                </CardHeader>

                <CardContent className="space-y-4">
                  {/* 1. Receipt OCR editable form */}
                  {draft.draftKind === "receipt_ocr" && receiptForm ? (
                    <div className="space-y-4">
                      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <div className="space-y-1">
                          <label
                            htmlFor={`vendor-${draft.id}`}
                            className="text-xs font-semibold"
                          >
                            {t("suggestions.receipt.vendorLabel")}
                          </label>
                          <input
                            id={`vendor-${draft.id}`}
                            type="text"
                            maxLength={200}
                            disabled={!editable || isBusy}
                            value={receiptForm.vendor}
                            onChange={(e) =>
                              setReceiptForms((prev) => ({
                                ...prev,
                                [draft.id]: {
                                  ...receiptForm,
                                  vendor: e.target.value,
                                },
                              }))
                            }
                            placeholder={t(
                              "suggestions.receipt.vendorPlaceholder",
                            )}
                            className={INPUT_CLASS}
                          />
                        </div>

                        <div className="space-y-1">
                          <label
                            htmlFor={`day-${draft.id}`}
                            className="text-xs font-semibold"
                          >
                            {t("suggestions.receipt.dayLabel")}
                          </label>
                          <input
                            id={`day-${draft.id}`}
                            type="date"
                            disabled={!editable || isBusy}
                            value={receiptForm.day}
                            onChange={(e) =>
                              setReceiptForms((prev) => ({
                                ...prev,
                                [draft.id]: {
                                  ...receiptForm,
                                  day: e.target.value,
                                },
                              }))
                            }
                            className={INPUT_CLASS}
                          />
                        </div>

                        <div className="space-y-1">
                          <label
                            htmlFor={`total-${draft.id}`}
                            className="text-xs font-semibold"
                          >
                            {t("suggestions.receipt.totalLabel")}
                          </label>
                          {isDraftPrivacyHidden ? (
                            <div
                              data-testid="suggestion-masked-total"
                              className={`${INPUT_CLASS} flex items-center bg-[var(--tr-surface-2)] font-mono text-[var(--tr-fg-muted)]`}
                            >
                              {PRIVACY_MASK_TEXT}
                            </div>
                          ) : (
                            <input
                              id={`total-${draft.id}`}
                              type="text"
                              inputMode="decimal"
                              disabled={!editable || isBusy}
                              value={receiptForm.totalDecimal}
                              onChange={(e) =>
                                setReceiptForms((prev) => ({
                                  ...prev,
                                  [draft.id]: {
                                    ...receiptForm,
                                    totalDecimal: e.target.value,
                                  },
                                }))
                              }
                              placeholder="0.00"
                              className={INPUT_CLASS}
                            />
                          )}
                        </div>

                        <div className="space-y-1">
                          <label
                            htmlFor={`currency-${draft.id}`}
                            className="text-xs font-semibold"
                          >
                            {t("suggestions.receipt.currencyLabel")}
                          </label>
                          <Select
                            value={receiptForm.currency}
                            disabled={!editable || isBusy}
                            onValueChange={(nextCur) =>
                              setReceiptForms((prev) => ({
                                ...prev,
                                [draft.id]: {
                                  ...receiptForm,
                                  currency: nextCur,
                                },
                              }))
                            }
                          >
                            <SelectTrigger id={`currency-${draft.id}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {SUPPORTED_CURRENCIES.map((cur) => (
                                  <SelectItem key={cur} value={cur}>
                                    {cur}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      {/* Editable receipt line items */}
                      <div className="space-y-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold">
                            {t("suggestions.receipt.itemsHeading", {
                              count: receiptForm.items.length,
                            })}
                          </p>
                          {editable ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={isBusy}
                              onClick={() =>
                                setReceiptForms((prev) => ({
                                  ...prev,
                                  [draft.id]: {
                                    ...receiptForm,
                                    items: [
                                      ...receiptForm.items,
                                      {
                                        key: `${draft.id}-new-${Date.now()}`,
                                        label: "",
                                        amountDecimal: "0.00",
                                        categoryId: NONE_VALUE,
                                      },
                                    ],
                                  },
                                }))
                              }
                            >
                              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{t("suggestions.receipt.addItem")}</span>
                            </Button>
                          ) : null}
                        </div>

                        {receiptForm.items.length === 0 ? (
                          <p className="tr-muted text-xs">
                            {t("suggestions.receipt.noItems")}
                          </p>
                        ) : (
                          <div className="space-y-2">
                            {receiptForm.items.map((item, idx) => (
                              <div
                                key={item.key}
                                className="grid items-center gap-2 sm:grid-cols-12"
                              >
                                <input
                                  type="text"
                                  maxLength={200}
                                  aria-label={t("suggestions.receipt.itemLabel")}
                                  disabled={!editable || isBusy}
                                  value={item.label}
                                  placeholder={t("suggestions.receipt.itemLabel")}
                                  onChange={(e) => {
                                    const nextItems = receiptForm.items.map(
                                      (it, i) =>
                                        i === idx
                                          ? { ...it, label: e.target.value }
                                          : it,
                                    );
                                    setReceiptForms((prev) => ({
                                      ...prev,
                                      [draft.id]: {
                                        ...receiptForm,
                                        items: nextItems,
                                      },
                                    }));
                                  }}
                                  className={`${INPUT_CLASS} sm:col-span-5`}
                                />

                                {isDraftPrivacyHidden ? (
                                  <div
                                    data-testid="suggestion-masked-item-amount"
                                    className={`${INPUT_CLASS} flex items-center bg-[var(--tr-surface-2)] font-mono text-[var(--tr-fg-muted)] sm:col-span-2`}
                                  >
                                    {PRIVACY_MASK_TEXT}
                                  </div>
                                ) : (
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    aria-label={t(
                                      "suggestions.receipt.itemAmount",
                                    )}
                                    disabled={!editable || isBusy}
                                    value={item.amountDecimal}
                                    placeholder="0.00"
                                    onChange={(e) => {
                                      const nextItems = receiptForm.items.map(
                                        (it, i) =>
                                          i === idx
                                            ? {
                                                ...it,
                                                amountDecimal: e.target.value,
                                              }
                                            : it,
                                      );
                                      setReceiptForms((prev) => ({
                                        ...prev,
                                        [draft.id]: {
                                          ...receiptForm,
                                          items: nextItems,
                                        },
                                      }));
                                    }}
                                    className={`${INPUT_CLASS} sm:col-span-2`}
                                  />
                                )}

                                <div className="sm:col-span-4">
                                  <Select
                                    value={item.categoryId}
                                    disabled={!editable || isBusy}
                                    onValueChange={(nextCat) => {
                                      const nextItems = receiptForm.items.map(
                                        (it, i) =>
                                          i === idx
                                            ? { ...it, categoryId: nextCat }
                                            : it,
                                      );
                                      setReceiptForms((prev) => ({
                                        ...prev,
                                        [draft.id]: {
                                          ...receiptForm,
                                          items: nextItems,
                                        },
                                      }));
                                    }}
                                  >
                                    <SelectTrigger
                                      aria-label={t(
                                        "suggestions.receipt.itemCategory",
                                      )}
                                    >
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectGroup>
                                        <SelectItem value={NONE_VALUE}>
                                          {t("suggestions.receipt.noCategory")}
                                        </SelectItem>
                                        {sameScopeCategories.map((cat) => (
                                          <SelectItem
                                            key={cat.id}
                                            value={cat.id}
                                          >
                                            {cat.name}
                                          </SelectItem>
                                        ))}
                                      </SelectGroup>
                                    </SelectContent>
                                  </Select>
                                </div>

                                <div className="flex justify-end sm:col-span-1">
                                  {editable ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      aria-label={t(
                                        "suggestions.receipt.removeItem",
                                      )}
                                      disabled={isBusy}
                                      onClick={() => {
                                        const nextItems =
                                          receiptForm.items.filter(
                                            (_, i) => i !== idx,
                                          );
                                        setReceiptForms((prev) => ({
                                          ...prev,
                                          [draft.id]: {
                                            ...receiptForm,
                                            items: nextItems,
                                          },
                                        }));
                                      }}
                                    >
                                      <Trash2
                                        className="h-4 w-4"
                                        aria-hidden="true"
                                      />
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {receiptSumMismatch ? (
                          <p
                            role="alert"
                            className="flex items-center gap-1.5 text-xs font-medium text-[var(--tr-danger-fg)]"
                          >
                            <AlertTriangle
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {t("suggestions.receipt.sumMismatchHint", {
                                itemsSum: isDraftPrivacyHidden
                                  ? PRIVACY_MASK_TEXT
                                  : formatMoney(
                                      {
                                        minor: receiptItemsSumMinor,
                                        currency:
                                          receiptForm.currency || baseCurrency,
                                      },
                                      fmtLocale,
                                    ),
                              })}
                            </span>
                          </p>
                        ) : null}
                      </div>

                      {draft.receiptOcr &&
                      draft.receiptOcr.suggestedTransactionIds.length > 0 ? (
                        <div className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] px-3.5 py-2.5 text-xs">
                          <p className="font-medium">
                            {t("suggestions.receipt.suggestedHints", {
                              count:
                                draft.receiptOcr.suggestedTransactionIds.length,
                            })}
                          </p>
                          <p className="tr-muted">
                            {t("suggestions.receipt.suggestedHintsNote")}
                          </p>
                        </div>
                      ) : null}

                      {editable && receiptForm.items.length > 0 ? (
                        <label className="flex items-center gap-2 text-xs font-medium">
                          <input
                            type="checkbox"
                            checked={receiptForm.applyItems}
                            disabled={isBusy}
                            onChange={(e) =>
                              setReceiptForms((prev) => ({
                                ...prev,
                                [draft.id]: {
                                  ...receiptForm,
                                  applyItems: e.target.checked,
                                },
                              }))
                            }
                          />
                          <span>{t("suggestions.receipt.applySplitsLabel")}</span>
                        </label>
                      ) : null}
                    </div>
                  ) : null}

                  {/* 2. Category suggestion editable form */}
                  {draft.draftKind === "category_suggestion" &&
                  draft.categorySuggestion ? (
                    <div className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5">
                      {draft.categorySuggestion.rationale ? (
                        <p className="text-sm">
                          <span className="font-semibold">
                            {t("suggestions.category.rationaleLabel")}:{" "}
                          </span>
                          <span>{draft.categorySuggestion.rationale}</span>
                        </p>
                      ) : null}

                      <div className="max-w-sm space-y-1">
                        <label
                          htmlFor={`cat-select-${draft.id}`}
                          className="text-xs font-semibold"
                        >
                          {t("suggestions.category.selectLabel")}
                        </label>
                        <Select
                          value={categoryForms[draft.id] ?? NONE_VALUE}
                          disabled={!editable || isBusy}
                          onValueChange={(nextCat) =>
                            setCategoryForms((prev) => ({
                              ...prev,
                              [draft.id]: nextCat,
                            }))
                          }
                        >
                          <SelectTrigger id={`cat-select-${draft.id}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {sameScopeCategories.map((cat) => (
                                <SelectItem key={cat.id} value={cat.id}>
                                  {cat.name}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  ) : null}

                  {/* 3. Bank PDF preview editable rows */}
                  {draft.draftKind === "bank_pdf_preview" ? (
                    <div className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5">
                      <p className="tr-muted text-xs">
                        {t("suggestions.bankPdf.noAutoPostNote")}
                      </p>

                      {bankPdfRows.length === 0 ? (
                        <p className="tr-muted text-xs">
                          {t("suggestions.bankPdf.emptyRows")}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {bankPdfRows.map((row, idx) => (
                            <div
                              key={row.key}
                              className="grid items-center gap-2 sm:grid-cols-12"
                            >
                              <input
                                type="date"
                                aria-label={t("suggestions.bankPdf.bookedOn")}
                                disabled={!editable || isBusy}
                                value={row.bookedOn}
                                onChange={(e) => {
                                  const nextRows = bankPdfRows.map((r, i) =>
                                    i === idx
                                      ? { ...r, bookedOn: e.target.value }
                                      : r,
                                  );
                                  setBankPdfForms((prev) => ({
                                    ...prev,
                                    [draft.id]: nextRows,
                                  }));
                                }}
                                className={`${INPUT_CLASS} sm:col-span-2`}
                              />
                              {isDraftPrivacyHidden ? (
                                <div
                                  data-testid="suggestion-masked-bank-amount"
                                  className={`${INPUT_CLASS} flex items-center bg-[var(--tr-surface-2)] font-mono text-[var(--tr-fg-muted)] sm:col-span-2`}
                                >
                                  {PRIVACY_MASK_TEXT}
                                </div>
                              ) : (
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  aria-label={t("suggestions.bankPdf.amount")}
                                  disabled={!editable || isBusy}
                                  value={row.amountDecimal}
                                  onChange={(e) => {
                                    const nextRows = bankPdfRows.map((r, i) =>
                                      i === idx
                                        ? {
                                            ...r,
                                            amountDecimal: e.target.value,
                                          }
                                        : r,
                                    );
                                    setBankPdfForms((prev) => ({
                                      ...prev,
                                      [draft.id]: nextRows,
                                    }));
                                  }}
                                  className={`${INPUT_CLASS} sm:col-span-2`}
                                />
                              )}
                              <input
                                type="text"
                                maxLength={240}
                                aria-label={t("suggestions.bankPdf.payee")}
                                placeholder={t("suggestions.bankPdf.payee")}
                                disabled={!editable || isBusy}
                                value={row.payee}
                                onChange={(e) => {
                                  const nextRows = bankPdfRows.map((r, i) =>
                                    i === idx
                                      ? { ...r, payee: e.target.value }
                                      : r,
                                  );
                                  setBankPdfForms((prev) => ({
                                    ...prev,
                                    [draft.id]: nextRows,
                                  }));
                                }}
                                className={`${INPUT_CLASS} sm:col-span-3`}
                              />
                              <input
                                type="text"
                                maxLength={512}
                                aria-label={t("suggestions.bankPdf.memo")}
                                placeholder={t("suggestions.bankPdf.memo")}
                                disabled={!editable || isBusy}
                                value={row.memo}
                                onChange={(e) => {
                                  const nextRows = bankPdfRows.map((r, i) =>
                                    i === idx
                                      ? { ...r, memo: e.target.value }
                                      : r,
                                  );
                                  setBankPdfForms((prev) => ({
                                    ...prev,
                                    [draft.id]: nextRows,
                                  }));
                                }}
                                className={`${INPUT_CLASS} sm:col-span-4`}
                              />
                              <div className="flex justify-end sm:col-span-1">
                                {editable ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={t(
                                      "suggestions.bankPdf.removeRow",
                                    )}
                                    disabled={isBusy}
                                    onClick={() => {
                                      const nextRows = bankPdfRows.filter(
                                        (_, i) => i !== idx,
                                      );
                                      setBankPdfForms((prev) => ({
                                        ...prev,
                                        [draft.id]: nextRows,
                                      }));
                                    }}
                                  >
                                    <Trash2
                                      className="h-4 w-4"
                                      aria-hidden="true"
                                    />
                                  </Button>
                                ) : null}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {draft.status === "approved" ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={onOpenImport}
                        >
                          <ExternalLink
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("suggestions.bankPdf.openImport")}</span>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}

                  {privacyMasked && draftHasMonetaryFields ? (
                    <div
                      data-testid="suggestion-privacy-gate"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs"
                    >
                      <span className="flex items-center gap-1.5 text-[var(--tr-fg-muted)]">
                        {isDraftPrivacyHidden ? (
                          <EyeOff
                            className="h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <Eye
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                            aria-hidden="true"
                          />
                        )}
                        <span>
                          {isDraftPrivacyHidden && isPending
                            ? t("tresoPrivacy.confirmBlockedHint")
                            : t("tresoPrivacy.maskedNotice")}
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid={`suggestion-privacy-reveal-${draft.id}`}
                        onClick={() =>
                          setRevealedDraftIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(draft.id)) {
                              next.delete(draft.id);
                            } else {
                              next.add(draft.id);
                            }
                            return next;
                          })
                        }
                      >
                        {isDraftPrivacyHidden ? (
                          <>
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("tresoPrivacy.revealAction")}</span>
                          </>
                        ) : (
                          <>
                            <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("tresoPrivacy.hideAction")}</span>
                          </>
                        )}
                      </Button>
                    </div>
                  ) : null}

                  {/* Approve / Reject buttons */}
                  {isPending ? (
                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--tr-border)] pt-3">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="reject-draft-btn"
                        disabled={!editable || busyDraftId !== null}
                        onClick={() => void handleRejectDraft(draft)}
                      >
                        <XCircle className="h-4 w-4" aria-hidden="true" />
                        <span>{t("suggestions.actions.reject")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        data-testid="approve-draft-btn"
                        disabled={
                          !editable ||
                          busyDraftId !== null ||
                          receiptSumMismatch ||
                          isDraftPrivacyHidden
                        }
                        onClick={() => void handleApproveDraft(draft)}
                      >
                        <Check className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {isBusy
                            ? t("suggestions.actions.saving")
                            : t("suggestions.actions.approveAndSave")}
                        </span>
                      </Button>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}
