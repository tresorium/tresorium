import {
  assertNoCardSecretsInText,
  formatMinorDecimal,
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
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
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  Download,
  Eye,
  FileText,
  Link2,
  ListChecks,
  Plus,
  PlusCircle,
  Save,
  Sparkles,
  Split,
  Trash2,
  Unlink,
  Wand2,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { mergeCreatedTransactionLinks } from "../lib/receiptDraftState.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

type DocType = "receipt" | "invoice" | "bill";

interface DocumentSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly docType: DocType;
  readonly mimeType: "image/webp" | "application/pdf";
  readonly plainSizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly sha256Hex: string;
  readonly originalFilename: string | null;
  readonly capturedOn: string | null;
  readonly currency: string | null;
  readonly totalMinor: string | null;
  readonly vendorName: string | null;
  readonly notes: string | null;
  readonly warrantyUntil: string | null;
  readonly statutoryWarrantyUntil: string | null;
  readonly counterpartyTaxId: string | null;
  readonly netMinor: string | null;
  readonly vatMinor: string | null;
  readonly vatRateBps: number | null;
  readonly sourceSettlementId: string | null;
  readonly assetId: string | null;
  readonly version: number;
  readonly revision: string;
  readonly createdAt: string;
}

interface ReceiptItemDto {
  readonly id: string;
  readonly documentId: string;
  readonly lineNo: number;
  readonly label: string;
  readonly quantityMilli: number;
  readonly grossMinor: string;
  readonly discountMinor: string;
  readonly amountMinor: string;
  readonly categoryId: string | null;
  readonly assetId: string | null;
  readonly notes: string | null;
  readonly revision: string;
}

interface AssetOption {
  readonly id: string;
  readonly scopeId: string;
  readonly name: string;
  readonly currency: string;
  readonly archivedAt: string | null;
}

interface DocumentLinkDto {
  readonly id: string;
  readonly documentId: string;
  readonly transactionId: string;
  readonly allocatedMinor: string;
  readonly transactionBookedOn: string;
  readonly transactionAmountMinor: string;
  readonly transactionCurrency: string;
  readonly transactionPayee: string;
  readonly transactionTitle: string;
  readonly transactionAccountId: string;
  readonly transactionStatus: "posted" | "voided";
}

interface DocumentDetailPayload {
  readonly canWrite: boolean;
  readonly moduleEnabled: boolean;
  readonly document: DocumentSummary;
  readonly items: readonly ReceiptItemDto[];
  readonly links: readonly DocumentLinkDto[];
  readonly totals: {
    readonly allocatedTotalMinor: string;
    readonly itemsGrossMinor: string;
    readonly itemsDiscountMinor: string;
    readonly itemsNetMinor: string;
    readonly documentTotalMatchesItems: boolean | null;
  };
}

interface MatchCandidate {
  readonly transactionId: string;
  readonly accountId: string;
  readonly bookedOn: string;
  readonly occurredOn: string | null;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly dayDistance: number;
  readonly allocatedMinor: string;
  readonly remainingUnallocatedMinor: string;
  readonly alreadyLinkedToDocument: boolean;
}

interface AccountOption {
  readonly id: string;
  readonly scopeId: string;
  readonly name: string;
  readonly currency: string;
  readonly archivedAt: string | null;
}

interface CategoryOption {
  readonly id: string;
  readonly scopeId: string;
  readonly name: string;
  readonly kind: "expense" | "income" | "transfer";
  readonly archivedAt: string | null;
}

interface TransactionOption {
  readonly id: string;
  readonly scopeId: string;
  readonly accountId: string;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly status: "posted" | "voided";
}

interface EditableLinkRow {
  readonly transactionId: string;
  readonly allocatedDecimal: string;
  readonly bookedOn: string;
  readonly payee: string;
  readonly title: string;
  readonly amountMinor: string;
  readonly currency: string;
}

interface EditableItemRow {
  readonly key: string;
  readonly itemId: string | null;
  readonly itemRevision: string | null;
  readonly label: string;
  readonly quantity: string;
  readonly grossDecimal: string;
  readonly discountDecimal: string;
  readonly categoryId: string;
  readonly assetId: string;
  readonly notes: string;
}

export interface ReceiptProps {
  readonly documentId: string;
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly receiptsModuleEnabled: boolean;
  readonly assetCostsEnabled?: boolean;
  readonly personalInflationEnabled?: boolean;
  readonly onBack: () => void;
  readonly onOpenSetup: () => void;
  readonly onOpenSuggestions?: (documentId?: string) => void;
  readonly onOpenAiSettings?: () => void;
  readonly onRegisterLeaveGuard?: (
    guard: ((proceed: () => void) => boolean) | null,
  ) => void;
}

interface ReceiptBasketItemRecord {
  readonly receiptItemId: string;
  readonly productKey: string;
  readonly packAtoms: string;
  readonly packScale: number;
  readonly unit: "g" | "kg" | "ml" | "l" | "piece";
  readonly confirmed: boolean;
}

interface ReceiptBasketDraft {
  readonly productKey: string;
  readonly packText: string;
  readonly unit: "g" | "kg" | "ml" | "l" | "piece";
  readonly confirmed: boolean;
}

function parsePackDecimal(
  raw: string,
): { readonly atoms: string; readonly scale: number } | null {
  const norm = raw.trim().replace(/\s+/g, "").replace(",", ".");
  if (!/^\d+(?:\.\d{1,6})?$/.test(norm)) return null;
  const [intPart = "0", fracPart = ""] = norm.split(".");
  const combined = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (!combined) return null;
  return { atoms: combined, scale: fracPart.length };
}

function formatPackDecimal(atoms: string, scale: number): string {
  if (scale <= 0) return atoms;
  if (atoms.length <= scale) {
    return `0.${atoms.padStart(scale, "0")}`.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
  }
  const split = atoms.length - scale;
  return `${atoms.slice(0, split)}.${atoms.slice(split)}`
    .replace(/(\.\d*?[1-9])0+$/, "$1")
    .replace(/\.0+$/, "");
}

const INPUT_CLASS = "tr-input";

const NONE_VALUE = "__none__";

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

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatQuantityMilli(milli: number): string {
  if (milli % 1000 === 0) return String(milli / 1000);
  return (milli / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function parseQuantityToMilli(raw: string): number | null {
  const norm = normalizeDecimalInput(raw);
  if (!norm || !/^\d+(?:\.\d{1,3})?$/.test(norm)) return null;
  const [intPart = "0", fracPart = ""] = norm.split(".");
  const padded = `${fracPart}000`.slice(0, 3);
  const val = Number.parseInt(intPart, 10) * 1000 + Number.parseInt(padded, 10);
  if (!Number.isSafeInteger(val) || val <= 0 || val > 1_000_000_000) return null;
  return val;
}

function parseVatRateToBps(raw: string): number | null {
  const norm = normalizeDecimalInput(raw);
  if (!norm) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(norm)) return null;
  const [intPart = "0", fracPart = ""] = norm.split(".");
  const padded = `${fracPart}00`.slice(0, 2);
  const bps = Number.parseInt(intPart, 10) * 100 + Number.parseInt(padded, 10);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000) return null;
  return bps;
}

function safeMinorFromDecimal(raw: string, currency: string): bigint | null {
  const norm = normalizeDecimalInput(raw);
  if (!norm) return 0n;
  try {
    return minor(norm, currency);
  } catch {
    return null;
  }
}

export function Receipt({
  documentId,
  locale,
  baseCurrency,
  view = "all",
  receiptsModuleEnabled,
  assetCostsEnabled = false,
  personalInflationEnabled = false,
  onBack,
  onOpenSetup,
  onOpenSuggestions,
  onOpenAiSettings,
  onRegisterLeaveGuard,
}: ReceiptProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [detail, setDetail] = React.useState<DocumentDetailPayload | null>(null);
  const [candidates, setCandidates] = React.useState<readonly MatchCandidate[]>(
    [],
  );
  const [accounts, setAccounts] = React.useState<readonly AccountOption[]>([]);
  const [categories, setCategories] = React.useState<readonly CategoryOption[]>(
    [],
  );
  const [recentTransactions, setRecentTransactions] = React.useState<
    readonly TransactionOption[]
  >([]);

  // Metadata editor state
  const [docType, setDocType] = React.useState<DocType>("receipt");
  const [vendorName, setVendorName] = React.useState("");
  const [capturedOn, setCapturedOn] = React.useState("");
  const [currency, setCurrency] = React.useState(baseCurrency);
  const [totalDecimal, setTotalDecimal] = React.useState("");
  const [warrantyUntil, setWarrantyUntil] = React.useState("");
  const [statutoryWarrantyUntil, setStatutoryWarrantyUntil] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [counterpartyTaxId, setCounterpartyTaxId] = React.useState("");
  const [netDecimal, setNetDecimal] = React.useState("");
  const [vatDecimal, setVatDecimal] = React.useState("");
  const [vatRatePercent, setVatRatePercent] = React.useState("");

  // N:M links editor state
  const [linkRows, setLinkRows] = React.useState<readonly EditableLinkRow[]>([]);
  const [manualTxIdToAdd, setManualTxIdToAdd] = React.useState(NONE_VALUE);

  // Create new transaction form state
  const [showCreateTxForm, setShowCreateTxForm] = React.useState(false);
  const [newTxAccountId, setNewTxAccountId] = React.useState(NONE_VALUE);
  const [newTxBookedOn, setNewTxBookedOn] = React.useState("");
  const [newTxAmountDecimal, setNewTxAmountDecimal] = React.useState("");
  const [newTxPayee, setNewTxPayee] = React.useState("");
  const [newTxTitle, setNewTxTitle] = React.useState("");
  const [newTxCategoryId, setNewTxCategoryId] = React.useState(NONE_VALUE);

  // Manual receipt items editor state
  const [itemRows, setItemRows] = React.useState<readonly EditableItemRow[]>([]);
  const [activeTab, setActiveTab] = React.useState<"summary" | "items" | "metadata">("summary");
  const [expandedItemKeys, setExpandedItemKeys] = React.useState<Record<string, boolean>>({});

  // Optional asset link (evidence-only, M3v2-27)
  const [scopedAssets, setScopedAssets] = React.useState<readonly AssetOption[]>(
    [],
  );
  const [documentAssetId, setDocumentAssetId] =
    React.useState<string>(NONE_VALUE);

  // Optional private personal inflation basket tagging (M3v2-35)
  const [basketRevision, setBasketRevision] = React.useState<string>("0");
  const [basketConsentGranted, setBasketConsentGranted] = React.useState(false);
  const [basketSharedOptIn, setBasketSharedOptIn] = React.useState(false);
  const [basketItemsAll, setBasketItemsAll] = React.useState<
    readonly ReceiptBasketItemRecord[]
  >([]);
  const [basketDrafts, setBasketDrafts] = React.useState<
    Record<string, ReceiptBasketDraft>
  >({});

  // Action feedback states
  const [busyAction, setBusyAction] = React.useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = React.useState<string | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [showAiSettingsLink, setShowAiSettingsLink] = React.useState(false);

  // Section baselines for independent dirty tracking (P0-07)
  const [metadataBaseline, setMetadataBaseline] = React.useState<{
    readonly docType: DocType;
    readonly vendorName: string;
    readonly capturedOn: string;
    readonly currency: string;
    readonly totalDecimal: string;
    readonly warrantyUntil: string;
    readonly statutoryWarrantyUntil: string;
    readonly notes: string;
    readonly counterpartyTaxId: string;
    readonly netDecimal: string;
    readonly vatDecimal: string;
    readonly vatRatePercent: string;
    readonly documentAssetId: string;
  } | null>(null);
  const [linksBaseline, setLinksBaseline] = React.useState<
    readonly { readonly transactionId: string; readonly allocatedDecimal: string }[]
  >([]);
  const [itemsBaseline, setItemsBaseline] = React.useState<
    readonly EditableItemRow[]
  >([]);

  const effectiveCurrency = detail?.document.currency ?? currency ?? baseCurrency;
  const canWrite = detail ? detail.canWrite : false;
  const effectiveModuleEnabled = detail
    ? detail.moduleEnabled && receiptsModuleEnabled
    : receiptsModuleEnabled;
  const canMutate = canWrite && effectiveModuleEnabled;

  const isMetadataDirty = React.useMemo(() => {
    if (!metadataBaseline) return false;
    return (
      docType !== metadataBaseline.docType ||
      vendorName !== metadataBaseline.vendorName ||
      capturedOn !== metadataBaseline.capturedOn ||
      currency !== metadataBaseline.currency ||
      totalDecimal !== metadataBaseline.totalDecimal ||
      warrantyUntil !== metadataBaseline.warrantyUntil ||
      statutoryWarrantyUntil !== metadataBaseline.statutoryWarrantyUntil ||
      notes !== metadataBaseline.notes ||
      counterpartyTaxId !== metadataBaseline.counterpartyTaxId ||
      netDecimal !== metadataBaseline.netDecimal ||
      vatDecimal !== metadataBaseline.vatDecimal ||
      vatRatePercent !== metadataBaseline.vatRatePercent ||
      documentAssetId !== metadataBaseline.documentAssetId
    );
  }, [
    metadataBaseline,
    docType,
    vendorName,
    capturedOn,
    currency,
    totalDecimal,
    warrantyUntil,
    statutoryWarrantyUntil,
    notes,
    counterpartyTaxId,
    netDecimal,
    vatDecimal,
    vatRatePercent,
    documentAssetId,
  ]);

  const isLinksDirty = React.useMemo(() => {
    if (linkRows.length !== linksBaseline.length) return true;
    for (let i = 0; i < linkRows.length; i += 1) {
      const a = linkRows[i]!;
      const b = linksBaseline[i]!;
      if (
        a.transactionId !== b.transactionId ||
        a.allocatedDecimal !== b.allocatedDecimal
      ) {
        return true;
      }
    }
    return false;
  }, [linkRows, linksBaseline]);

  const isItemsDirty = React.useMemo(() => {
    if (itemRows.length !== itemsBaseline.length) return true;
    for (let i = 0; i < itemRows.length; i += 1) {
      const a = itemRows[i]!;
      const b = itemsBaseline[i]!;
      if (
        a.itemId !== b.itemId ||
        a.label !== b.label ||
        a.quantity !== b.quantity ||
        a.grossDecimal !== b.grossDecimal ||
        a.discountDecimal !== b.discountDecimal ||
        a.categoryId !== b.categoryId ||
        a.assetId !== b.assetId ||
        a.notes !== b.notes
      ) {
        return true;
      }
    }
    return false;
  }, [itemRows, itemsBaseline]);

  const isMetadataDirtyRef = React.useRef(false);
  isMetadataDirtyRef.current = isMetadataDirty;
  const isLinksDirtyRef = React.useRef(false);
  isLinksDirtyRef.current = isLinksDirty;
  const isItemsDirtyRef = React.useRef(false);
  isItemsDirtyRef.current = isItemsDirty;
  const showCreateTxFormRef = React.useRef(false);
  showCreateTxFormRef.current = showCreateTxForm;

  const isAnyDirty = isMetadataDirty || isLinksDirty || isItemsDirty;
  const isAnyDirtyRef = React.useRef(false);
  isAnyDirtyRef.current = isAnyDirty;
  const [pendingNavAction, setPendingNavAction] = React.useState<
    (() => void) | null
  >(null);

  const requestSafeNavigation = React.useCallback((action: () => void) => {
    if (!isAnyDirtyRef.current) {
      action();
      return;
    }
    setPendingNavAction(() => action);
  }, []);

  React.useEffect(() => {
    if (!onRegisterLeaveGuard) return;
    onRegisterLeaveGuard((proceed: () => void) => {
      if (!isAnyDirtyRef.current) return false;
      setPendingNavAction(() => proceed);
      return true;
    });
    return () => {
      onRegisterLeaveGuard(null);
    };
  }, [onRegisterLeaveGuard]);

  React.useEffect(() => {
    if (!isAnyDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [isAnyDirty]);

  const syncMetadataFromDetail = React.useCallback(
    (payload: DocumentDetailPayload) => {
      const doc = payload.document;
      const docCur = doc.currency ?? baseCurrency;
      const nextBaseline = {
        docType: doc.docType,
        vendorName: doc.vendorName ?? "",
        capturedOn: doc.capturedOn ?? "",
        currency: docCur,
        totalDecimal:
          doc.totalMinor !== null
            ? formatMinorDecimal(BigInt(doc.totalMinor), docCur)
            : "",
        warrantyUntil: doc.warrantyUntil ?? "",
        statutoryWarrantyUntil: doc.statutoryWarrantyUntil ?? "",
        notes: doc.notes ?? "",
        counterpartyTaxId: doc.counterpartyTaxId ?? "",
        netDecimal:
          doc.netMinor !== null
            ? formatMinorDecimal(BigInt(doc.netMinor), docCur)
            : "",
        vatDecimal:
          doc.vatMinor !== null
            ? formatMinorDecimal(BigInt(doc.vatMinor), docCur)
            : "",
        vatRatePercent:
          doc.vatRateBps !== null
            ? (doc.vatRateBps / 100).toFixed(2).replace(/\.00$/, "")
            : "",
        documentAssetId: doc.assetId ?? NONE_VALUE,
      };
      setDocType(nextBaseline.docType);
      setVendorName(nextBaseline.vendorName);
      setCapturedOn(nextBaseline.capturedOn);
      setCurrency(nextBaseline.currency);
      setTotalDecimal(nextBaseline.totalDecimal);
      setWarrantyUntil(nextBaseline.warrantyUntil);
      setStatutoryWarrantyUntil(nextBaseline.statutoryWarrantyUntil);
      setNotes(nextBaseline.notes);
      setCounterpartyTaxId(nextBaseline.counterpartyTaxId);
      setNetDecimal(nextBaseline.netDecimal);
      setVatDecimal(nextBaseline.vatDecimal);
      setVatRatePercent(nextBaseline.vatRatePercent);
      setDocumentAssetId(nextBaseline.documentAssetId);
      setMetadataBaseline(nextBaseline);
    },
    [baseCurrency],
  );

  const syncLinksFromDetail = React.useCallback(
    (payload: DocumentDetailPayload, preserveUnsavedManual = false) => {
      const serverRows: EditableLinkRow[] = payload.links.map((l) => ({
        transactionId: l.transactionId,
        allocatedDecimal: formatMinorDecimal(
          BigInt(l.allocatedMinor),
          l.transactionCurrency,
        ),
        bookedOn: l.transactionBookedOn,
        payee: l.transactionPayee,
        title: l.transactionTitle,
        amountMinor: l.transactionAmountMinor,
        currency: l.transactionCurrency,
      }));
      if (preserveUnsavedManual) {
        setLinkRows((prevRows) =>
          mergeCreatedTransactionLinks({
            prevRows,
            serverRows,
            isLinksDirty: isLinksDirtyRef.current,
          }),
        );
      } else {
        setLinkRows(serverRows);
      }
      setLinksBaseline(
        serverRows.map((r) => ({
          transactionId: r.transactionId,
          allocatedDecimal: r.allocatedDecimal,
        })),
      );
    },
    [],
  );

  const syncItemsFromDetail = React.useCallback(
    (payload: DocumentDetailPayload) => {
      const docCur = payload.document.currency ?? baseCurrency;
      const nextRows: EditableItemRow[] = payload.items.map((item) => ({
        key: item.id,
        itemId: item.id,
        itemRevision: item.revision,
        label: item.label,
        quantity: formatQuantityMilli(item.quantityMilli),
        grossDecimal: formatMinorDecimal(BigInt(item.grossMinor), docCur),
        discountDecimal:
          BigInt(item.discountMinor) > 0n
            ? formatMinorDecimal(BigInt(item.discountMinor), docCur)
            : "",
        categoryId: item.categoryId ?? NONE_VALUE,
        assetId: item.assetId ?? NONE_VALUE,
        notes: item.notes ?? "",
      }));
      setItemRows(nextRows);
      setItemsBaseline(nextRows);
    },
    [baseCurrency],
  );

  const syncNewTxDefaultsFromDetail = React.useCallback(
    (payload: DocumentDetailPayload) => {
      const doc = payload.document;
      const docCur = doc.currency ?? baseCurrency;
      setNewTxBookedOn(
        doc.capturedOn ?? new Date().toISOString().slice(0, 10),
      );
      setNewTxAmountDecimal(
        doc.totalMinor !== null
          ? formatMinorDecimal(
              BigInt(doc.totalMinor) < 0n
                ? -BigInt(doc.totalMinor)
                : BigInt(doc.totalMinor),
              docCur,
            )
          : "",
      );
      setNewTxPayee(doc.vendorName ?? "");
      setNewTxTitle(doc.originalFilename ?? "");
    },
    [baseCurrency],
  );

  const syncFormsFromDetail = React.useCallback(
    (
      payload: DocumentDetailPayload,
      savedSection: "all" | "metadata" | "links" | "items" = "all",
    ) => {
      if (savedSection === "all") {
        syncMetadataFromDetail(payload);
        syncLinksFromDetail(payload);
        syncItemsFromDetail(payload);
        syncNewTxDefaultsFromDetail(payload);
        return;
      }
      if (savedSection === "metadata" || !isMetadataDirtyRef.current) {
        syncMetadataFromDetail(payload);
      }
      if (savedSection === "links" || !isLinksDirtyRef.current) {
        syncLinksFromDetail(payload);
      }
      if (savedSection === "items" || !isItemsDirtyRef.current) {
        syncItemsFromDetail(payload);
      }
      if (
        (savedSection === "metadata" || savedSection === "links") &&
        !showCreateTxFormRef.current
      ) {
        syncNewTxDefaultsFromDetail(payload);
      }
    },
    [
      syncMetadataFromDetail,
      syncLinksFromDetail,
      syncItemsFromDetail,
      syncNewTxDefaultsFromDetail,
    ],
  );

  const loadAll = React.useCallback(
    async (signal?: AbortSignal) => {
      setStatus("loading");
      setErrorMessage(null);
      try {
        const [detailRes, suggRes, accRes, catRes, txRes] = await Promise.all([
          fetch(`/api/v1/documents/${encodeURIComponent(documentId)}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch(
            `/api/v1/documents/${encodeURIComponent(documentId)}/suggestions`,
            {
              credentials: "include",
              cache: "no-store",
              ...(signal ? { signal } : {}),
            },
          ),
          fetch("/api/v1/accounts?view=all", {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch("/api/v1/categories?view=all", {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch("/api/v1/transactions?view=all&limit=50", {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
        ]);

        if (!detailRes.ok) {
          setStatus("error");
          return;
        }
        const detailJson = (await detailRes.json()) as DocumentDetailPayload;
        const docScopeId = detailJson.document.scopeId;
        setDetail(detailJson);
        syncFormsFromDetail(detailJson);

        if (suggRes.ok) {
          const suggJson = (await suggRes.json()) as {
            candidates?: readonly MatchCandidate[];
          };
          setCandidates(suggJson.candidates ?? []);
        } else {
          setCandidates([]);
        }

        if (accRes.ok) {
          const accJson = (await accRes.json()) as {
            accounts?: readonly AccountOption[];
          };
          const sameScopeAccs = (accJson.accounts ?? []).filter(
            (a) => a.scopeId === docScopeId && a.archivedAt === null,
          );
          setAccounts(sameScopeAccs);
          if (sameScopeAccs[0]) {
            setNewTxAccountId((prev) =>
              prev === NONE_VALUE ? sameScopeAccs[0]!.id : prev,
            );
          }
        }

        if (catRes.ok) {
          const catJson = (await catRes.json()) as {
            categories?: readonly CategoryOption[];
          };
          setCategories(
            (catJson.categories ?? []).filter(
              (c) => c.scopeId === docScopeId && c.archivedAt === null,
            ),
          );
        }

        if (txRes.ok) {
          const txJson = (await txRes.json()) as {
            transactions?: readonly TransactionOption[];
          };
          setRecentTransactions(
            (txJson.transactions ?? []).filter(
              (tx) => tx.scopeId === docScopeId && tx.status === "posted",
            ),
          );
        }

        setStatus("ready");
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") return;
        setStatus("error");
      }
    },
    [documentId, syncFormsFromDetail],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  React.useEffect(() => {
    if (!assetCostsEnabled || !detail) {
      setScopedAssets([]);
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["assetCosts"]);
    const docScopeId = detail.document.scopeId;
    const activeView = view ?? "all";
    void fetch(
      `/api/v1/assets/overview?view=${encodeURIComponent(activeView)}`,
      { credentials: "include", cache: "no-store" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { properties?: readonly AssetOption[] } | null) => {
        if (!cancelled && Array.isArray(json?.properties)) {
          setScopedAssets(
            json.properties.filter(
              (a) => a.scopeId === docScopeId && a.archivedAt === null,
            ),
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [assetCostsEnabled, detail?.document.scopeId, view]);

  const canUsePrivateBasket =
    view !== "ours" && personalInflationEnabled && receiptsModuleEnabled;
  const canUsePrivateBasketRef = React.useRef(canUsePrivateBasket);
  canUsePrivateBasketRef.current = canUsePrivateBasket;
  const basketAccessEpochRef = React.useRef(0);
  const basketMutAbortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    basketAccessEpochRef.current += 1;
    basketMutAbortRef.current?.abort();
    basketMutAbortRef.current = null;
    setBusyAction((prev) => (prev?.startsWith("basket-") ? null : prev));
    return () => {
      basketAccessEpochRef.current += 1;
      basketMutAbortRef.current?.abort();
      basketMutAbortRef.current = null;
    };
  }, [canUsePrivateBasket, view]);

  const getDefaultBasketDraft = (label: string): ReceiptBasketDraft => ({
    productKey: label,
    packText: "",
    unit: "g",
    confirmed: true,
  });

  React.useEffect(() => {
    if (!canUsePrivateBasket || !detail) {
      setBasketRevision("0");
      setBasketConsentGranted(false);
      setBasketSharedOptIn(false);
      setBasketItemsAll([]);
      setBasketDrafts({});
      return;
    }
    if (
      detail.document.docType !== "receipt" &&
      detail.document.docType !== "invoice"
    ) {
      setBasketItemsAll([]);
      setBasketDrafts({});
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["personalInflation"]);
    void fetch("/api/v1/personal-inflation/basket", {
      credentials: "include",
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          json: {
            revision?: string;
            consentGranted?: boolean;
            sharedSummaryOptIn?: boolean;
            items?: readonly ReceiptBasketItemRecord[];
          } | null,
        ) => {
          if (cancelled || !json) return;
          setBasketRevision(json.revision ?? "0");
          setBasketConsentGranted(Boolean(json.consentGranted));
          setBasketSharedOptIn(Boolean(json.sharedSummaryOptIn));
          const list = Array.isArray(json.items) ? json.items : [];
          setBasketItemsAll(list);
          const nextDrafts: Record<string, ReceiptBasketDraft> = {};
          for (const bi of list) {
            nextDrafts[bi.receiptItemId] = {
              productKey: bi.productKey,
              packText: formatPackDecimal(bi.packAtoms, bi.packScale),
              unit: bi.unit,
              confirmed: bi.confirmed,
            };
          }
          setBasketDrafts(nextDrafts);
        },
      )
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    canUsePrivateBasket,
    detail?.document.id,
    detail?.document.docType,
  ]);

  const handleSaveBasketItem = async (
    receiptItemId: string,
    remove = false,
    fallbackLabel = "",
  ) => {
    if (!detail || !canUsePrivateBasketRef.current) return;
    basketMutAbortRef.current?.abort();
    const controller = new AbortController();
    basketMutAbortRef.current = controller;
    const epoch = basketAccessEpochRef.current;
    setBusyAction(`basket-${receiptItemId}`);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const nextList: ReceiptBasketItemRecord[] = basketItemsAll.filter(
        (bi) => bi.receiptItemId !== receiptItemId,
      );
      if (!remove) {
        const draft =
          basketDrafts[receiptItemId] ?? getDefaultBasketDraft(fallbackLabel);
        const parsedPack = parsePackDecimal(draft.packText);
        if (!draft.productKey.trim() || !parsedPack) {
          setErrorMessage(t("personalInflation.receipt.basketError"));
          return;
        }
        nextList.push({
          receiptItemId,
          productKey: draft.productKey.trim(),
          packAtoms: parsedPack.atoms,
          packScale: parsedPack.scale,
          unit: draft.unit,
          confirmed: draft.confirmed,
        });
      }

      const csrfToken = await fetchCsrfToken(controller.signal);
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      const res = await fetch("/api/v1/personal-inflation/basket", {
        method: "PUT",
        credentials: "include",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("receipt-basket"),
        },
        body: JSON.stringify({
          expectedRevision: basketRevision,
          consentGranted: basketConsentGranted,
          sharedSummaryOptIn: basketConsentGranted ? basketSharedOptIn : false,
          items: nextList.map((it) => ({
            receiptItemId: it.receiptItemId,
            productKey: it.productKey,
            packAtoms: it.packAtoms,
            packScale: it.packScale,
            unit: it.unit,
            confirmed: it.confirmed,
            ...(!remove && it.receiptItemId === receiptItemId && it.confirmed
              ? { reconfirm: true }
              : {}),
          })),
        }),
      });
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      if (!res.ok) {
        setErrorMessage(t("personalInflation.receipt.basketError"));
        return;
      }
      const updated = (await res.json()) as {
        revision: string;
        consentGranted: boolean;
        sharedSummaryOptIn: boolean;
        items: readonly ReceiptBasketItemRecord[];
      };
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      setBasketRevision(updated.revision);
      setBasketConsentGranted(updated.consentGranted);
      setBasketSharedOptIn(updated.sharedSummaryOptIn);
      setBasketItemsAll(updated.items);
      if (remove) {
        setBasketDrafts((prev) => {
          const copy = { ...prev };
          delete copy[receiptItemId];
          return copy;
        });
        setFeedbackMessage(t("personalInflation.receipt.basketRemoved"));
      } else {
        setFeedbackMessage(t("personalInflation.receipt.basketSaved"));
      }
    } catch {
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      setErrorMessage(t("personalInflation.receipt.basketError"));
    } finally {
      if (epoch === basketAccessEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleSaveDocumentAsset = async () => {
    if (!detail || !canMutate || !assetCostsEnabled) return;
    setBusyAction("doc-asset");
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/asset`,
        {
          method: "PATCH",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-asset"),
          },
          body: JSON.stringify({
            assetId: documentAssetId === NONE_VALUE ? null : documentAssetId,
            revision: detail.document.revision,
          }),
        },
      );
      if (!res.ok) {
        setErrorMessage(t("assetCosts.receipt.assetSaveError"));
        return;
      }
      const updated = (await res.json()) as { document: DocumentSummary };
      setDetail((prev) =>
        prev ? { ...prev, document: updated.document } : prev,
      );
      setDocumentAssetId(updated.document.assetId ?? NONE_VALUE);
      setMetadataBaseline((prev) =>
        prev
          ? { ...prev, documentAssetId: updated.document.assetId ?? NONE_VALUE }
          : prev,
      );
      setFeedbackMessage(t("assetCosts.receipt.assetSaved"));
    } catch {
      setErrorMessage(t("assetCosts.receipt.assetSaveError"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveItemAsset = async (
    itemId: string,
    itemRevision: string,
    nextAssetId: string,
  ) => {
    if (!detail || !canMutate || !assetCostsEnabled) return;
    setBusyAction(`item-asset-${itemId}`);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/items/${encodeURIComponent(itemId)}/asset`,
        {
          method: "PATCH",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("item-asset"),
          },
          body: JSON.stringify({
            assetId: nextAssetId === NONE_VALUE ? null : nextAssetId,
            revision: itemRevision,
          }),
        },
      );
      if (!res.ok) {
        setErrorMessage(t("assetCosts.receipt.assetSaveError"));
        return;
      }
      const updated = (await res.json()) as {
        item: ReceiptItemDto;
        documentRevision: string;
      };
      setDetail((prev) => {
        if (!prev) return prev;
        // Only advance the local document revision when this PATCH is strictly
        // the next sequential revision (prev + 1). If another client mutated
        // the document concurrently (serverRev > prevRev + 1), keep the stale
        // revision so a subsequent PUT /documents/:id/items draft save fails
        // safely with 409 REVISION_CONFLICT instead of deleting concurrent edits.
        let nextDocRevision = prev.document.revision;
        try {
          const prevRev = BigInt(prev.document.revision);
          const serverRev = BigInt(updated.documentRevision);
          if (serverRev === prevRev + 1n) {
            nextDocRevision = updated.documentRevision;
          }
        } catch {
          // Preserve previous revision on parse error.
        }
        return {
          ...prev,
          document: {
            ...prev.document,
            revision: nextDocRevision,
          },
          items: prev.items.map((it) =>
            it.id === updated.item.id ? updated.item : it,
          ),
        };
      });
      setItemRows((prev) =>
        prev.map((row) =>
          row.itemId === itemId
            ? {
                ...row,
                itemRevision: updated.item.revision,
                assetId: updated.item.assetId ?? NONE_VALUE,
              }
            : row,
        ),
      );
      setItemsBaseline((prev) =>
        prev.map((row) =>
          row.itemId === itemId
            ? {
                ...row,
                itemRevision: updated.item.revision,
                assetId: updated.item.assetId ?? NONE_VALUE,
              }
            : row,
        ),
      );
      setFeedbackMessage(t("assetCosts.receipt.assetSaved"));
    } catch {
      setErrorMessage(t("assetCosts.receipt.assetSaveError"));
    } finally {
      setBusyAction(null);
    }
  };

  const refreshSuggestions = React.useCallback(async (docId: string) => {
    try {
      const suggRes = await fetch(
        `/api/v1/documents/${encodeURIComponent(docId)}/suggestions`,
        { credentials: "include", cache: "no-store" },
      );
      if (suggRes.ok) {
        const suggJson = (await suggRes.json()) as {
          candidates?: readonly MatchCandidate[];
        };
        setCandidates(suggJson.candidates ?? []);
      }
    } catch {
      // Non-fatal: keep last known candidates if refresh fails transiently
    }
  }, []);

  const mapServerError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      switch (code) {
        case "RECEIPT_ITEMS_SUM_MISMATCH":
          return t("receipt.errors.itemsSumMismatch");
        case "RECEIPT_ITEMS_EMPTY":
          return t("receipt.errors.itemsEmpty");
        case "RECEIPT_NOT_LINKED":
          return t("receipt.errors.notLinked");
        case "RECEIPT_MULTIPLE_LINKS":
          return t("receipt.errors.multipleLinks");
        case "RECEIPT_ITEM_CATEGORY_REQUIRED":
          return t("receipt.errors.categoryRequired");
        case "LINK_ALLOCATION_EXCEEDS_TRANSACTION":
          return t("receipt.errors.exceedsTransaction");
        case "LINK_ALLOCATION_EXCEEDS_DOCUMENT":
          return t("receipt.errors.exceedsDocument");
        case "SCOPE_MISMATCH":
          return t("receipt.errors.scopeMismatch");
        case "CURRENCY_MISMATCH":
          return t("receipt.errors.currencyMismatch");
        case "TRANSFER_LINK_FORBIDDEN":
          return t("receipt.errors.transferForbidden");
        case "CARD_SECRET_FORBIDDEN":
          return t("receipt.errors.cardSecretForbidden");
        case "MODULE_DISABLED":
          return t("receipt.errors.moduleDisabled");
        case "SETTLEMENT_MANAGED_DOCUMENT":
          return t("receipt.errors.forbidden");
        case "AI_CONSENT_REQUIRED":
          return t("receipt.errors.aiConsentRequired");
        case "AI_LOCAL_ENGINE_UNCONFIGURED":
        case "AI_LOCAL_PROFILE_INCOMPATIBLE":
          return t("receipt.errors.aiLocalUnavailable");
        case "AI_CAPABILITY_UNSUPPORTED":
          return t("aiSettings.errors.capabilityUnsupported");
        case "AI_EXTRACTION_INVALID":
          return t("receipt.errors.aiExtractionInvalid");
        case "RECEIPT_ITEM_IN_INFLATION_BASKET":
          return t("receipt.errors.itemInBasketError");
        case "RESOURCE_IN_USE":
          return t("receipt.errors.resourceInUse");
        default:
          if (httpStatus === 403) return t("receipt.errors.forbidden");
          return t("receipt.errors.generic");
      }
    },
    [t],
  );

  const handleRunAiOcrDraft = async () => {
    if (!detail || !canMutate || busyAction !== null) return;
    setBusyAction("ai-ocr");
    setErrorMessage(null);
    setFeedbackMessage(null);
    setShowAiSettingsLink(false);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/extract`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("receipt-ocr"),
          },
          body: JSON.stringify({}),
        },
      );
      const body = (await res.json().catch(() => null)) as {
        readonly code?: string;
      } | null;
      if (!res.ok) {
        if (body?.code === "AI_CONSENT_REQUIRED") {
          setShowAiSettingsLink(true);
        }
        setErrorMessage(mapServerError(res.status, body?.code));
        return;
      }
      if (onOpenSuggestions) {
        onOpenSuggestions(detail.document.id);
      } else {
        setFeedbackMessage(t("receipt.toasts.aiDraftCreated"));
      }
    } catch {
      setErrorMessage(t("receipt.errors.generic"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownload = async () => {
    if (!detail) return;
    setBusyAction("download");
    setErrorMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const ticketRes = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/ticket`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: { "X-CSRF-Token": csrfToken },
        },
      );
      if (!ticketRes.ok) {
        setErrorMessage(t("receipt.errors.downloadFailed"));
        return;
      }
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      const dlRes = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/download`,
        {
          method: "GET",
          credentials: "include",
          cache: "no-store",
          headers: { "X-Download-Ticket": ticket },
        },
      );
      if (!dlRes.ok) {
        setErrorMessage(t("receipt.errors.downloadFailed"));
        return;
      }
      const blob = await dlRes.blob();
      const ext = detail.document.mimeType === "application/pdf" ? "pdf" : "webp";
      const downloadName = `document-${detail.document.id}.${ext}`;
      const blobUrl = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = downloadName;
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }
    } catch {
      setErrorMessage(t("receipt.errors.downloadFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !canMutate) return;
    setErrorMessage(null);
    setFeedbackMessage(null);

    try {
      if (vendorName.trim()) assertNoCardSecretsInText(vendorName.trim(), "vendorName");
      if (notes.trim()) assertNoCardSecretsInText(notes.trim(), "notes");
      if (counterpartyTaxId.trim()) {
        assertNoCardSecretsInText(counterpartyTaxId.trim(), "counterpartyTaxId");
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        setErrorMessage(t("receipt.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    const parsedTotal = totalDecimal.trim()
      ? safeMinorFromDecimal(totalDecimal, currency)
      : null;
    if (totalDecimal.trim() && parsedTotal === null) {
      setErrorMessage(t("receipt.errors.invalidAmount"));
      return;
    }

    const parsedNet = netDecimal.trim()
      ? safeMinorFromDecimal(netDecimal, currency)
      : null;
    const parsedVat = vatDecimal.trim()
      ? safeMinorFromDecimal(vatDecimal, currency)
      : null;
    const parsedVatBps = vatRatePercent.trim()
      ? parseVatRateToBps(vatRatePercent)
      : null;
    if (
      (netDecimal.trim() && parsedNet === null) ||
      (vatDecimal.trim() && parsedVat === null) ||
      (vatRatePercent.trim() && parsedVatBps === null)
    ) {
      setErrorMessage(t("receipt.errors.invalidAmount"));
      return;
    }

    setBusyAction("metadata");
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}`,
        {
          method: "PATCH",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-meta"),
          },
          body: JSON.stringify({
            docType,
            vendorName: vendorName.trim() || null,
            capturedOn: capturedOn.trim() || null,
            currency: currency || null,
            totalMinor: parsedTotal !== null ? parsedTotal.toString(10) : null,
            warrantyUntil: warrantyUntil.trim() || null,
            statutoryWarrantyUntil: statutoryWarrantyUntil.trim() || null,
            notes: notes.trim() || null,
            counterpartyTaxId: counterpartyTaxId.trim() || null,
            netMinor: parsedNet !== null ? parsedNet.toString(10) : null,
            vatMinor: parsedVat !== null ? parsedVat.toString(10) : null,
            vatRateBps: parsedVatBps,
          }),
        },
      );
      const body = (await res.json().catch(() => null)) as
        | (DocumentDetailPayload & { code?: string })
        | null;
      if (!res.ok || !body?.document) {
        setErrorMessage(mapServerError(res.status, body?.code));
        return;
      }
      setDetail(body);
      syncFormsFromDetail(body, "metadata");
      setFeedbackMessage(t("receipt.toasts.metadataSaved"));
      // Reload ranked suggestions when amount/date/currency changes
      await refreshSuggestions(body.document.id);
    } catch {
      setErrorMessage(t("receipt.errors.generic"));
    } finally {
      setBusyAction(null);
    }
  };

  const saveLinksAtomically = async (nextRows: readonly EditableLinkRow[]) => {
    if (!detail || !canMutate) return;
    setErrorMessage(null);
    setFeedbackMessage(null);

    const payloadLinks: Array<{ transactionId: string; allocatedMinor: string }> =
      [];
    for (const row of nextRows) {
      const parsed = safeMinorFromDecimal(row.allocatedDecimal, row.currency);
      if (parsed === null || parsed <= 0n) {
        setErrorMessage(t("receipt.errors.invalidAmount"));
        return;
      }
      payloadLinks.push({
        transactionId: row.transactionId,
        allocatedMinor: parsed.toString(10),
      });
    }

    setBusyAction("links");
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/links`,
        {
          method: "PUT",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-links"),
          },
          body: JSON.stringify({ links: payloadLinks }),
        },
      );
      const body = (await res.json().catch(() => null)) as
        | (DocumentDetailPayload & { code?: string })
        | null;
      if (!res.ok || !body?.document) {
        setErrorMessage(mapServerError(res.status, body?.code));
        return;
      }
      setDetail(body);
      syncFormsFromDetail(body, "links");
      setFeedbackMessage(t("receipt.toasts.linksSaved"));
      await refreshSuggestions(body.document.id);
    } catch {
      setErrorMessage(t("receipt.errors.generic"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmCandidate = (candidate: MatchCandidate) => {
    const existing = linkRows.some(
      (r) => r.transactionId === candidate.transactionId,
    );
    if (existing) return;
    const defaultAllocMinor =
      BigInt(candidate.remainingUnallocatedMinor) > 0n
        ? BigInt(candidate.remainingUnallocatedMinor)
        : BigInt(candidate.amountMinor) < 0n
          ? -BigInt(candidate.amountMinor)
          : BigInt(candidate.amountMinor);
    const nextRows: EditableLinkRow[] = [
      ...linkRows,
      {
        transactionId: candidate.transactionId,
        allocatedDecimal: formatMinorDecimal(
          defaultAllocMinor,
          candidate.currency,
        ),
        bookedOn: candidate.bookedOn,
        payee: candidate.payee,
        title: candidate.title,
        amountMinor: candidate.amountMinor,
        currency: candidate.currency,
      },
    ];
    void saveLinksAtomically(nextRows);
  };

  const handleAddManualLinkRow = () => {
    if (manualTxIdToAdd === NONE_VALUE) return;
    if (linkRows.some((r) => r.transactionId === manualTxIdToAdd)) return;
    const tx = recentTransactions.find((tItem) => tItem.id === manualTxIdToAdd);
    if (!tx) return;
    const absAmt =
      BigInt(tx.amountMinor) < 0n
        ? -BigInt(tx.amountMinor)
        : BigInt(tx.amountMinor);
    setLinkRows((prev) => [
      ...prev,
      {
        transactionId: tx.id,
        allocatedDecimal: formatMinorDecimal(absAmt, tx.currency),
        bookedOn: tx.bookedOn,
        payee: tx.payee,
        title: tx.title,
        amountMinor: tx.amountMinor,
        currency: tx.currency,
      },
    ]);
    setManualTxIdToAdd(NONE_VALUE);
  };

  const handleCreateTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !canMutate) return;
    setErrorMessage(null);
    setFeedbackMessage(null);

    if (newTxAccountId === NONE_VALUE) {
      setErrorMessage(t("receipt.errors.accountRequired"));
      return;
    }
    const targetAcc = accounts.find((a) => a.id === newTxAccountId);
    const txCur = targetAcc?.currency ?? effectiveCurrency;
    const parsedPositive = safeMinorFromDecimal(newTxAmountDecimal, txCur);
    if (parsedPositive === null || parsedPositive <= 0n) {
      setErrorMessage(t("receipt.errors.invalidAmount"));
      return;
    }
    try {
      if (newTxPayee.trim()) assertNoCardSecretsInText(newTxPayee.trim(), "payee");
      if (newTxTitle.trim()) assertNoCardSecretsInText(newTxTitle.trim(), "title");
    } catch (err) {
      if (err instanceof ValidationError) {
        setErrorMessage(t("receipt.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    setBusyAction("create-tx");
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/create-transaction`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-create-tx"),
          },
          body: JSON.stringify({
            accountId: newTxAccountId,
            bookedOn: newTxBookedOn.trim() || undefined,
            amountMinor: (-parsedPositive).toString(10),
            payee: newTxPayee.trim(),
            title: newTxTitle.trim(),
            categoryId:
              newTxCategoryId !== NONE_VALUE ? newTxCategoryId : null,
          }),
        },
      );
      const body = (await res.json().catch(() => null)) as
        | (DocumentDetailPayload & { code?: string })
        | null;
      if (!res.ok || !body?.document) {
        setErrorMessage(mapServerError(res.status, body?.code));
        return;
      }
      setDetail(body);
      syncLinksFromDetail(body, true);
      if (!isMetadataDirtyRef.current) {
        syncMetadataFromDetail(body);
      }
      if (!isItemsDirtyRef.current) {
        syncItemsFromDetail(body);
      }
      setShowCreateTxForm(false);
      setFeedbackMessage(t("receipt.toasts.transactionCreated"));
      await refreshSuggestions(body.document.id);
    } catch {
      setErrorMessage(t("receipt.errors.generic"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddItemRow = () => {
    setItemRows((prev) => [
      ...prev,
      {
        key: `draft-${Date.now()}-${prev.length}`,
        itemId: null,
        itemRevision: null,
        label: "",
        quantity: "1",
        grossDecimal: "",
        discountDecimal: "",
        categoryId: NONE_VALUE,
        assetId: NONE_VALUE,
        notes: "",
      },
    ]);
  };

  const handleSaveItems = async (): Promise<boolean> => {
    if (!detail || !canMutate) return false;
    setErrorMessage(null);
    setFeedbackMessage(null);

    const payloadItems: Array<{
      id?: string;
      revision?: string;
      label: string;
      quantityMilli: number;
      grossMinor: string;
      discountMinor: string;
      categoryId: string | null;
      assetId?: string | null;
      notes: string | null;
    }> = [];

    for (const row of itemRows) {
      const label = row.label.trim();
      if (!label) {
        setErrorMessage(t("receipt.errors.itemLabelRequired"));
        return false;
      }
      try {
        assertNoCardSecretsInText(label, "label");
        if (row.notes.trim()) assertNoCardSecretsInText(row.notes.trim(), "notes");
      } catch (err) {
        if (err instanceof ValidationError) {
          setErrorMessage(t("receipt.errors.cardSecretForbidden"));
          return false;
        }
        throw err;
      }
      const qtyMilli = parseQuantityToMilli(row.quantity || "1");
      const grossMinorVal = safeMinorFromDecimal(
        row.grossDecimal || "0",
        effectiveCurrency,
      );
      const discountMinorVal = safeMinorFromDecimal(
        row.discountDecimal || "0",
        effectiveCurrency,
      );
      if (
        qtyMilli === null ||
        grossMinorVal === null ||
        grossMinorVal < 0n ||
        discountMinorVal === null ||
        discountMinorVal < 0n
      ) {
        setErrorMessage(t("receipt.errors.invalidAmount"));
        return false;
      }
      payloadItems.push({
        ...(row.itemId ? { id: row.itemId } : {}),
        ...(row.itemId && row.itemRevision ? { revision: row.itemRevision } : {}),
        label,
        quantityMilli: qtyMilli,
        grossMinor: grossMinorVal.toString(10),
        discountMinor: discountMinorVal.toString(10),
        categoryId: row.categoryId !== NONE_VALUE ? row.categoryId : null,
        ...(assetCostsEnabled
          ? { assetId: row.assetId !== NONE_VALUE ? row.assetId : null }
          : {}),
        notes: row.notes.trim() || null,
      });
    }

    setBusyAction("items");
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/items`,
        {
          method: "PUT",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-items"),
          },
          body: JSON.stringify({
            items: payloadItems,
            expectedDocumentRevision: detail.document.revision,
          }),
        },
      );
      const body = (await res.json().catch(() => null)) as
        | (DocumentDetailPayload & { code?: string })
        | null;
      if (!res.ok || !body?.document) {
        setErrorMessage(mapServerError(res.status, body?.code));
        return false;
      }
      setDetail(body);
      syncFormsFromDetail(body, "items");
      setFeedbackMessage(t("receipt.toasts.itemsSaved"));
      return true;
    } catch {
      setErrorMessage(t("receipt.errors.generic"));
      return false;
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyItemsToSplit = async () => {
    if (!detail || !canMutate) return;
    const saved = await handleSaveItems();
    if (!saved) return;

    setBusyAction("apply-items");
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/documents/${encodeURIComponent(detail.document.id)}/apply-items`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-apply-items"),
          },
          body: JSON.stringify({}),
        },
      );
      const body = (await res.json().catch(() => null)) as
        | (DocumentDetailPayload & {
            appliedSplitsCount?: number;
            code?: string;
          })
        | null;
      if (!res.ok || !body?.document) {
        setErrorMessage(mapServerError(res.status, body?.code));
        return;
      }
      setDetail(body);
      syncFormsFromDetail(body, "items");
      setFeedbackMessage(
        t("receipt.toasts.splitsApplied", {
          count: body.appliedSplitsCount ?? body.items.length,
        }),
      );
    } catch {
      setErrorMessage(t("receipt.errors.generic"));
    } finally {
      setBusyAction(null);
    }
  };

  // Live running calculations for items editor
  const liveItemsSummary = React.useMemo(() => {
    let gross = 0n;
    let discount = 0n;
    let net = 0n;
    let valid = true;
    for (const row of itemRows) {
      const g = safeMinorFromDecimal(row.grossDecimal || "0", effectiveCurrency);
      const d = safeMinorFromDecimal(
        row.discountDecimal || "0",
        effectiveCurrency,
      );
      if (g === null || d === null || g < 0n || d < 0n) {
        valid = false;
        continue;
      }
      gross += g;
      discount += d;
      net += g - d;
    }
    const docTotalAbs =
      detail?.document.totalMinor !== null && detail?.document.totalMinor !== undefined
        ? BigInt(detail.document.totalMinor) < 0n
          ? -BigInt(detail.document.totalMinor)
          : BigInt(detail.document.totalMinor)
        : null;
    const diff = docTotalAbs !== null ? net - docTotalAbs : null;
    return { gross, discount, net, valid, docTotalAbs, diff };
  }, [itemRows, effectiveCurrency, detail]);

  const receiptSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || !detail) return [];
    const sigs: TresoSignalId[] = [];
    if (detail.links.length === 0) {
      sigs.push("receipt_unlinked_transaction");
    }
    if (
      liveItemsSummary.diff !== null &&
      itemRows.length > 0 &&
      liveItemsSummary.diff !== 0n
    ) {
      sigs.push("receipt_items_mismatch");
    }
    return sigs;
  }, [status, detail, liveItemsSummary.diff, itemRows.length]);

  useTresoScreen({
    screenId: "receipt",
    subTab: activeTab,
    realSignals: receiptSignals,
    entityHint: "receipt",
    dataState:
      status === "loading" ? "loading" : status === "error" ? "error" : "ready",
  });

  useTresoFocusTarget("receipt.links", () => {
    setActiveTab("summary");
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="receipt-links-list"], [data-testid="receipt-tab-summary"]',
      );
      focusDomElementSafely(el);
    }, 30);
  });

  useTresoFocusTarget("receipt.items", () => {
    setActiveTab("items");
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="receipt-tab-items"]',
      );
      focusDomElementSafely(el);
    }, 30);
  });

  useTresoFocusTarget("receipt.metadata", () => {
    setActiveTab("metadata");
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="receipt-tab-metadata"]',
      );
      focusDomElementSafely(el);
    }, 30);
  });

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="receipt-loading-state"
        title={t("receipt.loadingTitle")}
        description={t("receipt.loadingDescription")}
      />
    );
  }

  if (status === "error" || !detail) {
    return (
      <StatePanel
        state="error"
        testId="receipt-error-state"
        title={t("receipt.errorTitle")}
        description={t("receipt.errorDescription")}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="secondary" size="sm" onClick={onBack}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t("receipt.backToArchive")}</span>
            </Button>
            <Button variant="primary" size="sm" onClick={() => void loadAll()}>
              {t("common.retry")}
            </Button>
          </div>
        }
      />
    );
  }

  const doc = detail.document;
  const isB2b = docType === "invoice" || docType === "bill";

  return (
    <section
      className="space-y-6"
      aria-labelledby="receipt-heading"
      data-testid="receipt-detail-screen"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="receipt-back-btn"
            onClick={() => requestSafeNavigation(onBack)}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{t("receipt.backToArchive")}</span>
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <h1
              id="receipt-heading"
              className="text-2xl font-semibold tracking-tight"
            >
              {doc.vendorName || doc.originalFilename || t("receipt.untitled")}
            </h1>
            <Badge variant="accent">{t(`capture.docTypes.${doc.docType}`)}</Badge>
            <Badge variant="outline">{t(`capture.scopes.${doc.visibility}`)}</Badge>
            <Badge variant="default">
              {doc.mimeType === "application/pdf" ? "PDF" : "WebP"} ·{" "}
              {formatByteSize(doc.plainSizeBytes)}
            </Badge>
            {!canWrite ? (
              <Badge variant="warn" data-testid="receipt-readonly-badge">
                <Eye className="mr-1 h-3 w-3" aria-hidden="true" />
                <span>{t("receipt.readOnlyBadge")}</span>
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted text-sm">{t("receipt.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "receipt-lifecycle" }}
            testId="receipt-help-btn"
          />
          {canMutate ? (
            <Button
              type="button"
              variant="secondary"
              size="md"
              data-testid="receipt-run-ocr-btn"
              disabled={busyAction !== null}
              onClick={() => void handleRunAiOcrDraft()}
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <span>
                {busyAction === "ai-ocr"
                  ? t("receipt.actions.runningAiOcr")
                  : t("receipt.actions.runAiOcr")}
              </span>
            </Button>
          ) : null}
          {onOpenSuggestions ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              data-testid="receipt-open-suggestions-btn"
              disabled={busyAction !== null}
              onClick={() =>
                requestSafeNavigation(() => onOpenSuggestions(doc.id))
              }
            >
              <Wand2 className="h-4 w-4" aria-hidden="true" />
              <span>{t("receipt.actions.viewSuggestions")}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="md"
            data-testid="receipt-download-btn"
            disabled={busyAction !== null}
            onClick={() => void handleDownload()}
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>
              {busyAction === "download"
                ? t("receipt.actions.downloading")
                : t("receipt.actions.download")}
            </span>
          </Button>
        </div>
      </header>

      {!effectiveModuleEnabled ? (
        <div
          role="note"
          data-testid="receipt-module-disabled-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-3 text-sm text-[var(--tr-warn-fg)]"
        >
          <span>{t("receipt.moduleDisabledReadonly")}</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => requestSafeNavigation(onOpenSetup)}
          >
            {t("capture.enableModuleAction")}
          </Button>
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          data-testid="receipt-error-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
          {showAiSettingsLink && onOpenAiSettings ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => requestSafeNavigation(onOpenAiSettings)}
            >
              {t("receipt.actions.openAiSettings")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {feedbackMessage ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="receipt-feedback-banner"
          className="flex items-start gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-success-fg)]"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{feedbackMessage}</span>
        </div>
      ) : null}

      {/* Summary KPI strip */}
      <div
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
        data-testid="receipt-summary-kpis"
      >
        <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
          <p className="tr-muted text-xs">{t("receipt.summaryKpi.total")}</p>
          <p className="mt-1 font-mono text-base font-semibold">
            {doc.totalMinor !== null ? (
              <MoneyAmount>
                {formatMoney(
                  { minor: BigInt(doc.totalMinor), currency: effectiveCurrency },
                  fmtLocale,
                )}
              </MoneyAmount>
            ) : (
              <span className="tr-muted font-sans text-xs font-normal">
                {t("receipt.summaryKpi.unset")}
              </span>
            )}
          </p>
        </div>
        <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
          <p className="tr-muted text-xs">{t("receipt.summaryKpi.date")}</p>
          <p className="mt-1 font-mono text-base font-semibold">
            {doc.capturedOn ?? "—"}
          </p>
        </div>
        <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
          <p className="tr-muted text-xs">{t("receipt.summaryKpi.links")}</p>
          <p className="mt-1 font-mono text-base font-semibold">
            <MoneyAmount>
              {formatMoney(
                { minor: BigInt(detail.totals.allocatedTotalMinor), currency: effectiveCurrency },
                fmtLocale,
              )}
            </MoneyAmount>
          </p>
        </div>
        <div
          className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
          data-testid="receipt-kpi-items-card"
        >
          <p className="tr-muted text-xs">{t("receipt.summaryKpi.items")}</p>
          <p
            className="mt-1 font-mono text-base font-semibold tabular-nums"
            data-testid="receipt-kpi-items-count"
          >
            {itemRows.length}
          </p>
          <p className="tr-muted mt-0.5 text-xs">
            {t("receipt.summaryKpi.itemsSum")}{" "}
            <MoneyAmount
              className="font-mono font-semibold text-[var(--tr-fg)]"
              testId="receipt-kpi-items-sum"
            >
              {formatMoney(
                { minor: liveItemsSummary.net, currency: effectiveCurrency },
                fmtLocale,
              )}
            </MoneyAmount>
          </p>
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as "summary" | "items" | "metadata")}
        data-testid="receipt-tabs"
      >
        <TabsList
          aria-label={t("receipt.subtitle")}
          className="flex-wrap sm:flex-nowrap"
        >
          <TabsTrigger value="summary" data-testid="receipt-tab-summary">
            <Link2 className="hidden h-4 w-4 sm:inline-block" aria-hidden="true" />
            <span>{t("receipt.tabs.summary")}</span>
            {isLinksDirty ? <Badge variant="warn">*</Badge> : null}
          </TabsTrigger>
          <TabsTrigger value="items" data-testid="receipt-tab-items">
            <ListChecks className="hidden h-4 w-4 sm:inline-block" aria-hidden="true" />
            <span>{t("receipt.tabs.items", { count: itemRows.length })}</span>
            {isItemsDirty ? <Badge variant="warn">*</Badge> : null}
          </TabsTrigger>
          <TabsTrigger value="metadata" data-testid="receipt-tab-metadata">
            <FileText className="hidden h-4 w-4 sm:inline-block" aria-hidden="true" />
            <span>{t("receipt.tabs.metadata")}</span>
            {isMetadataDirty ? <Badge variant="warn">*</Badge> : null}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="metadata" className="mt-4">
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <FileText className="h-4 w-4" aria-hidden="true" />
                <span>{t("receipt.metadata.title")}</span>
              </CardTitle>
              {isMetadataDirty ? (
                <Badge variant="warn" data-testid="receipt-metadata-dirty">
                  {t("receipt.unsavedBadge")}
                </Badge>
              ) : null}
            </div>
            <CardDescription>{t("receipt.metadata.description")}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={(e) => void handleSaveMetadata(e)}
              className="space-y-4"
            >
              <div className="space-y-1.5">
                <label htmlFor="receipt-vendor" className="text-xs font-semibold">
                  {t("receipt.metadata.vendorLabel")}
                </label>
                <input
                  id="receipt-vendor"
                  type="text"
                  maxLength={200}
                  disabled={!canMutate || busyAction !== null}
                  value={vendorName}
                  onChange={(e) => setVendorName(e.target.value)}
                  placeholder={t("receipt.metadata.vendorPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label htmlFor="receipt-type" className="text-xs font-semibold">
                    {t("capture.metadata.docTypeLabel")}
                  </label>
                  <Select
                    value={docType}
                    disabled={!canMutate || busyAction !== null}
                    onValueChange={(v) => setDocType(v as DocType)}
                  >
                    <SelectTrigger id="receipt-type">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="receipt">
                          {t("capture.docTypes.receipt")}
                        </SelectItem>
                        <SelectItem value="invoice">
                          {t("capture.docTypes.invoice")}
                        </SelectItem>
                        <SelectItem value="bill">
                          {t("capture.docTypes.bill")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="receipt-date" className="text-xs font-semibold">
                    {t("receipt.metadata.dateLabel")}
                  </label>
                  <input
                    id="receipt-date"
                    type="date"
                    disabled={!canMutate || busyAction !== null}
                    value={capturedOn}
                    onChange={(e) => setCapturedOn(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label htmlFor="receipt-total" className="text-xs font-semibold">
                    {t("receipt.metadata.totalLabel")}
                  </label>
                  <input
                    id="receipt-total"
                    type="text"
                    inputMode="decimal"
                    disabled={!canMutate || busyAction !== null}
                    value={totalDecimal}
                    onChange={(e) => setTotalDecimal(e.target.value)}
                    placeholder="0.00"
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="receipt-currency"
                    className="text-xs font-semibold"
                  >
                    {t("receipt.metadata.currencyLabel")}
                  </label>
                  <Select
                    value={currency}
                    disabled={!canMutate || busyAction !== null}
                    onValueChange={setCurrency}
                  >
                    <SelectTrigger id="receipt-currency">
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

              <div className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("receipt.metadata.warrantyHeading")}</span>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      htmlFor="receipt-warranty-until"
                      className="text-xs font-medium"
                    >
                      {t("receipt.metadata.warrantyUntilLabel")}
                    </label>
                    <input
                      id="receipt-warranty-until"
                      type="date"
                      disabled={!canMutate || busyAction !== null}
                      value={warrantyUntil}
                      onChange={(e) => setWarrantyUntil(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="receipt-statutory-warranty"
                      className="text-xs font-medium"
                    >
                      {t("receipt.metadata.statutoryWarrantyLabel")}
                    </label>
                    <input
                      id="receipt-statutory-warranty"
                      type="date"
                      disabled={!canMutate || busyAction !== null}
                      value={statutoryWarrantyUntil}
                      onChange={(e) => setStatutoryWarrantyUntil(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              </div>

              {isB2b ? (
                <div className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5">
                  <p className="text-xs font-semibold">{t("capture.b2b.heading")}</p>
                  <div className="space-y-1">
                    <label htmlFor="receipt-tax-id" className="text-xs font-medium">
                      {t("capture.b2b.taxIdLabel")}
                    </label>
                    <input
                      id="receipt-tax-id"
                      type="text"
                      maxLength={64}
                      disabled={!canMutate || busyAction !== null}
                      value={counterpartyTaxId}
                      onChange={(e) => setCounterpartyTaxId(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label htmlFor="receipt-net" className="text-xs font-medium">
                        {t("capture.b2b.netLabel", { currency })}
                      </label>
                      <input
                        id="receipt-net"
                        type="text"
                        inputMode="decimal"
                        disabled={!canMutate || busyAction !== null}
                        value={netDecimal}
                        onChange={(e) => setNetDecimal(e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="receipt-vat" className="text-xs font-medium">
                        {t("capture.b2b.vatLabel", { currency })}
                      </label>
                      <input
                        id="receipt-vat"
                        type="text"
                        inputMode="decimal"
                        disabled={!canMutate || busyAction !== null}
                        value={vatDecimal}
                        onChange={(e) => setVatDecimal(e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="receipt-vat-rate" className="text-xs font-medium">
                      {t("capture.b2b.vatRateLabel")}
                    </label>
                    <input
                      id="receipt-vat-rate"
                      type="text"
                      inputMode="decimal"
                      disabled={!canMutate || busyAction !== null}
                      value={vatRatePercent}
                      onChange={(e) => setVatRatePercent(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              ) : null}

              {assetCostsEnabled && scopedAssets.length > 0 ? (
                <div className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5">
                  <p className="text-xs font-semibold">
                    {t("assetCosts.receipt.assetSectionTitle")}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      id="receipt-document-asset"
                      data-testid="receipt-document-asset-select"
                      aria-label={t("assetCosts.receipt.assetLabel")}
                      disabled={!canMutate || busyAction !== null}
                      value={documentAssetId}
                      onChange={(e) => setDocumentAssetId(e.target.value)}
                      className={`${INPUT_CLASS} flex-1`}
                    >
                      <option value={NONE_VALUE}>
                        {t("assetCosts.receipt.assetNone")}
                      </option>
                      {scopedAssets.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.currency})
                        </option>
                      ))}
                    </select>
                    {canMutate ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="receipt-save-asset-btn"
                        disabled={busyAction !== null}
                        onClick={() => void handleSaveDocumentAsset()}
                      >
                        {busyAction === "doc-asset"
                          ? t("assetCosts.receipt.savingAsset")
                          : t("assetCosts.receipt.saveAsset")}
                      </Button>
                    ) : null}
                  </div>
                  <p className="tr-muted text-[11px]">
                    {t("assetCosts.receipt.evidenceOnlyHint")}
                  </p>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label htmlFor="receipt-notes" className="text-xs font-semibold">
                  {t("capture.metadata.notesLabel")}
                </label>
                <textarea
                  id="receipt-notes"
                  rows={3}
                  maxLength={2000}
                  disabled={!canMutate || busyAction !== null}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t("capture.metadata.notesPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              {canMutate ? (
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  className="w-full"
                  data-testid="receipt-save-metadata-btn"
                  disabled={busyAction !== null}
                >
                  <Save className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {busyAction === "metadata"
                      ? t("common.saving")
                      : t("receipt.actions.saveMetadata")}
                  </span>
                </Button>
              ) : null}
            </form>
          </CardContent>
        </Card>
        </TabsContent>

        <TabsContent value="summary" className="mt-4 space-y-6">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="flex items-center gap-2">
                    <Link2 className="h-4 w-4" aria-hidden="true" />
                    <span>{t("receipt.matching.title")}</span>
                  </CardTitle>
                  <CardDescription>
                    {t("receipt.matching.description")}
                  </CardDescription>
                </div>
                {canMutate ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="receipt-toggle-create-tx-btn"
                    onClick={() => setShowCreateTxForm((prev) => !prev)}
                  >
                    <PlusCircle className="h-4 w-4" aria-hidden="true" />
                    <span>{t("receipt.matching.createNewTx")}</span>
                  </Button>
                ) : null}
              </div>
            </CardHeader>
            <CardContent className="space-y-5">
              {/* Ranked Match Suggestions (NEVER auto-linked) */}
              <div className="space-y-2.5" data-testid="receipt-suggestions-panel">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wide">
                    {t("receipt.matching.suggestionsHeading")}
                  </h2>
                  <Badge variant="outline">
                    {t("receipt.matching.noAutoLinkBadge")}
                  </Badge>
                </div>

                {candidates.length === 0 ? (
                  <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-dashed border-[var(--tr-border)] px-3 py-3 text-xs">
                    {t("receipt.matching.noCandidates")}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {candidates.map((cand) => {
                      const isLinked = (detail?.links ?? []).some(
                        (r) => r.transactionId === cand.transactionId,
                      );
                      return (
                        <li
                          key={cand.transactionId}
                          data-testid={`suggestion-${cand.transactionId}`}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2.5 text-xs"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold">
                                {cand.payee || cand.title || t("receipt.matching.unnamedTx")}
                              </span>
                              <Badge variant="outline">
                                {cand.dayDistance === 0
                                  ? t("receipt.matching.sameDay")
                                  : t("receipt.matching.dayDistance", {
                                      days: cand.dayDistance,
                                    })}
                              </Badge>
                              <span className="tr-muted font-mono">
                                {cand.bookedOn}
                              </span>
                            </div>
                            <p className="tr-muted">
                              <MoneyAmount>
                                {formatMoney(
                                  {
                                    minor: BigInt(cand.amountMinor),
                                    currency: cand.currency,
                                  },
                                  fmtLocale,
                                )}
                              </MoneyAmount>{" "}
                              ·{" "}
                              {t("receipt.matching.remainingHint", {
                                amount: privacyMasked
                                  ? PRIVACY_MASK_TEXT
                                  : formatMoney(
                                      {
                                        minor: BigInt(
                                          cand.remainingUnallocatedMinor,
                                        ),
                                        currency: cand.currency,
                                      },
                                      fmtLocale,
                                    ),
                              })}
                            </p>
                          </div>

                          {canMutate ? (
                            isLinked ? (
                              <Badge variant="accent">
                                {t("receipt.matching.linkedBadge")}
                              </Badge>
                            ) : (
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                data-testid={`confirm-link-${cand.transactionId}`}
                                disabled={busyAction !== null}
                                onClick={() => handleConfirmCandidate(cand)}
                              >
                                <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t("receipt.matching.confirmLink")}</span>
                              </Button>
                            )
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* Create New Transaction Inline Panel */}
              {showCreateTxForm && canMutate ? (
                <form
                  onSubmit={(e) => void handleCreateTransaction(e)}
                  data-testid="receipt-create-tx-form"
                  className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-accent)] bg-[var(--tr-surface-2)] p-4"
                >
                  <p className="text-sm font-semibold">
                    {t("receipt.createTx.title")}
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label htmlFor="new-tx-account" className="text-xs font-medium">
                        {t("quickEntry.accountLabel")}
                      </label>
                      <Select
                        value={newTxAccountId}
                        onValueChange={setNewTxAccountId}
                      >
                        <SelectTrigger id="new-tx-account">
                          <SelectValue placeholder={t("quickEntry.accountLabel")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {accounts.map((acc) => (
                              <SelectItem key={acc.id} value={acc.id}>
                                {acc.name} ({acc.currency})
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="new-tx-date" className="text-xs font-medium">
                        {t("quickEntry.dateLabel")}
                      </label>
                      <input
                        id="new-tx-date"
                        type="date"
                        required
                        value={newTxBookedOn}
                        onChange={(e) => setNewTxBookedOn(e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="new-tx-amount" className="text-xs font-medium">
                        {t("receipt.createTx.expenseAmountLabel")}
                      </label>
                      <input
                        id="new-tx-amount"
                        type="text"
                        inputMode="decimal"
                        required
                        value={newTxAmountDecimal}
                        onChange={(e) => setNewTxAmountDecimal(e.target.value)}
                        placeholder="0.00"
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="new-tx-category" className="text-xs font-medium">
                        {t("quickEntry.categoryLabel")}
                      </label>
                      <Select
                        value={newTxCategoryId}
                        onValueChange={setNewTxCategoryId}
                      >
                        <SelectTrigger id="new-tx-category">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value={NONE_VALUE}>
                              {t("quickEntry.uncategorized")}
                            </SelectItem>
                            {categories.map((cat) => (
                              <SelectItem key={cat.id} value={cat.id}>
                                {cat.name}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="new-tx-payee" className="text-xs font-medium">
                        {t("quickEntry.payeeLabel")}
                      </label>
                      <input
                        id="new-tx-payee"
                        type="text"
                        maxLength={240}
                        value={newTxPayee}
                        onChange={(e) => setNewTxPayee(e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="new-tx-title" className="text-xs font-medium">
                        {t("quickEntry.noteLabel")}
                      </label>
                      <input
                        id="new-tx-title"
                        type="text"
                        maxLength={512}
                        value={newTxTitle}
                        onChange={(e) => setNewTxTitle(e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowCreateTxForm(false)}
                    >
                      {t("common.cancel")}
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      data-testid="receipt-create-tx-submit"
                      disabled={busyAction !== null}
                    >
                      {busyAction === "create-tx"
                        ? t("common.saving")
                        : t("receipt.createTx.submit")}
                    </Button>
                  </div>
                </form>
              ) : null}

              {/* N:M Linked Transactions Atomic Editor */}
              <div className="space-y-3 border-t border-[var(--tr-border)] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wide">
                      {t("receipt.links.heading")}
                    </h2>
                    {isLinksDirty ? (
                      <Badge variant="warn" data-testid="receipt-links-dirty">
                        {t("receipt.unsavedBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="tr-muted text-xs font-mono">
                    {t("receipt.links.allocatedTotal", {
                      amount: privacyMasked
                        ? PRIVACY_MASK_TEXT
                        : formatMoney(
                            {
                              minor: BigInt(detail.totals.allocatedTotalMinor),
                              currency: effectiveCurrency,
                            },
                            fmtLocale,
                          ),
                    })}
                  </span>
                </div>

                {linkRows.length === 0 ? (
                  <p className="tr-muted text-xs">{t("receipt.links.empty")}</p>
                ) : (
                  <div className="space-y-2.5" data-testid="receipt-links-list">
                    {linkRows.map((row, idx) => (
                      <div
                        key={row.transactionId}
                        className="grid grid-cols-1 items-center gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 sm:grid-cols-12"
                      >
                        <div className="min-w-0 sm:col-span-6">
                          <p className="truncate text-sm font-medium">
                            {row.payee || row.title || t("receipt.matching.unnamedTx")}
                          </p>
                          <p className="tr-muted text-xs font-mono">
                            {row.bookedOn} ·{" "}
                            <MoneyAmount>
                              {formatMoney(
                                {
                                  minor: BigInt(row.amountMinor),
                                  currency: row.currency,
                                },
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </p>
                        </div>
                        <div className="sm:col-span-4">
                          <label className="sr-only" htmlFor={`link-alloc-${idx}`}>
                            {t("receipt.links.allocatedLabel")}
                          </label>
                          <input
                            id={`link-alloc-${idx}`}
                            type="text"
                            inputMode="decimal"
                            disabled={!canMutate || busyAction !== null}
                            value={row.allocatedDecimal}
                            onChange={(e) => {
                              const val = e.target.value;
                              setLinkRows((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, allocatedDecimal: val }
                                    : item,
                                ),
                              );
                            }}
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div className="flex justify-end sm:col-span-2">
                          {canMutate ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={t("receipt.links.remove")}
                              disabled={busyAction !== null}
                              onClick={() =>
                                setLinkRows((prev) =>
                                  prev.filter((_, i) => i !== idx),
                                )
                              }
                            >
                              <Unlink className="h-4 w-4" aria-hidden="true" />
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {canMutate ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-[200px] flex-1">
                      <Select
                        value={manualTxIdToAdd}
                        onValueChange={setManualTxIdToAdd}
                      >
                        <SelectTrigger aria-label={t("receipt.links.addExistingLabel")}>
                          <SelectValue
                            placeholder={t("receipt.links.addExistingPlaceholder")}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value={NONE_VALUE}>
                              {t("receipt.links.addExistingPlaceholder")}
                            </SelectItem>
                            {recentTransactions
                              .filter(
                                (tx) =>
                                  !linkRows.some(
                                    (r) => r.transactionId === tx.id,
                                  ),
                              )
                              .map((tx) => (
                                <SelectItem key={tx.id} value={tx.id}>
                                  {tx.bookedOn} · {tx.payee || tx.title || "—"} (
                                  {formatMoney(
                                    {
                                      minor: BigInt(tx.amountMinor),
                                      currency: tx.currency,
                                    },
                                    fmtLocale,
                                  )}
                                  )
                                </SelectItem>
                              ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={
                        manualTxIdToAdd === NONE_VALUE || busyAction !== null
                      }
                      onClick={handleAddManualLinkRow}
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>{t("receipt.links.addButton")}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="receipt-save-links-btn"
                      disabled={busyAction !== null}
                      onClick={() => void saveLinksAtomically(linkRows)}
                    >
                      <Save className="h-4 w-4" aria-hidden="true" />
                      <span>
                        {busyAction === "links"
                          ? t("common.saving")
                          : t("receipt.links.saveAtomic")}
                      </span>
                    </Button>
                  </div>
                ) : null}
                <p className="tr-muted text-[11px]">
                  {t("receipt.links.noRedebitNote")}
                </p>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="items" className="mt-4">
          {/* Manual Receipt Line Items & Split Application */}
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <CardTitle className="flex items-center gap-2">
                    <ListChecks className="h-4 w-4" aria-hidden="true" />
                    <span>{t("receipt.items.title")}</span>
                  </CardTitle>
                  <CardDescription>
                    {t("receipt.items.description")}
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isItemsDirty ? (
                    <Badge variant="warn" data-testid="receipt-items-dirty">
                      {t("receipt.unsavedBadge")}
                    </Badge>
                  ) : null}
                  <Badge variant="outline" className="font-mono">
                    {t("receipt.items.netSumBadge", {
                      amount: privacyMasked
                        ? PRIVACY_MASK_TEXT
                        : formatMoney(
                            {
                              minor: liveItemsSummary.net,
                              currency: effectiveCurrency,
                            },
                            fmtLocale,
                          ),
                    })}
                  </Badge>
                  {liveItemsSummary.diff !== null && itemRows.length > 0 ? (
                    liveItemsSummary.diff === 0n ? (
                      <Badge variant="accent" data-testid="receipt-items-balanced">
                        {t("receipt.items.balancedBadge")}
                      </Badge>
                    ) : (
                      <Badge variant="danger" data-testid="receipt-items-mismatch">
                        {t("receipt.items.mismatchBadge", {
                          delta: privacyMasked
                            ? PRIVACY_MASK_TEXT
                            : formatMoney(
                                {
                                  minor: liveItemsSummary.diff,
                                  currency: effectiveCurrency,
                                },
                                fmtLocale,
                              ),
                        })}
                      </Badge>
                    )
                  ) : null}
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {itemRows.length === 0 ? (
                <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-dashed border-[var(--tr-border)] px-3 py-4 text-center text-xs">
                  {t("receipt.items.empty")}
                </p>
              ) : (
                <div className="space-y-3" data-testid="receipt-items-list">
                  {itemRows.map((row, idx) => {
                    const rowGross = safeMinorFromDecimal(
                      row.grossDecimal || "0",
                      effectiveCurrency,
                    );
                    const rowDisc = safeMinorFromDecimal(
                      row.discountDecimal || "0",
                      effectiveCurrency,
                    );
                    const rowNet =
                      rowGross !== null && rowDisc !== null
                        ? rowGross - rowDisc
                        : null;
                    const hasExtraValues = Boolean(
                      row.discountDecimal.trim() ||
                        row.notes.trim() ||
                        (assetCostsEnabled && row.assetId !== NONE_VALUE) ||
                        (row.itemId &&
                          basketItemsAll.some((bi) => bi.receiptItemId === row.itemId)),
                    );
                    const isRowExpanded = expandedItemKeys[row.key] ?? hasExtraValues;
                    return (
                      <div
                        key={row.key}
                        className="space-y-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                      >
                        <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-12">
                          <div className="sm:col-span-4">
                            <label
                              htmlFor={`item-label-${idx}`}
                              className="text-[11px] font-medium"
                            >
                              {t("receipt.items.colLabel")}
                            </label>
                            <input
                              id={`item-label-${idx}`}
                              type="text"
                              maxLength={200}
                              disabled={!canMutate || busyAction !== null}
                              value={row.label}
                              onChange={(e) => {
                                const val = e.target.value;
                                setItemRows((prev) =>
                                  prev.map((it, i) =>
                                    i === idx ? { ...it, label: val } : it,
                                  ),
                                );
                              }}
                              placeholder={t("receipt.items.labelPlaceholder")}
                              className={INPUT_CLASS}
                            />
                          </div>
                          <div className="sm:col-span-3">
                            <label className="text-[11px] font-medium">
                              {t("quickEntry.categoryLabel")}
                            </label>
                            <Select
                              value={row.categoryId}
                              disabled={!canMutate || busyAction !== null}
                              onValueChange={(val) =>
                                setItemRows((prev) =>
                                  prev.map((it, i) =>
                                    i === idx ? { ...it, categoryId: val } : it,
                                  ),
                                )
                              }
                            >
                              <SelectTrigger aria-label={t("quickEntry.categoryLabel")}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  <SelectItem value={NONE_VALUE}>
                                    {t("quickEntry.uncategorized")}
                                  </SelectItem>
                                  {categories.map((cat) => (
                                    <SelectItem key={cat.id} value={cat.id}>
                                      {cat.name}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="grid grid-cols-2 gap-2 sm:col-span-3">
                            <div>
                              <label
                                htmlFor={`item-qty-${idx}`}
                                className="text-[11px] font-medium"
                              >
                                {t("receipt.items.colQty")}
                              </label>
                              <input
                                id={`item-qty-${idx}`}
                                type="text"
                                inputMode="decimal"
                                disabled={!canMutate || busyAction !== null}
                                value={row.quantity}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setItemRows((prev) =>
                                    prev.map((it, i) =>
                                      i === idx ? { ...it, quantity: val } : it,
                                    ),
                                  );
                                }}
                                className={INPUT_CLASS}
                              />
                            </div>
                            <div>
                              <label
                                htmlFor={`item-gross-${idx}`}
                                className="text-[11px] font-medium"
                              >
                                {t("receipt.items.colGross")}
                              </label>
                              <input
                                id={`item-gross-${idx}`}
                                type="text"
                                inputMode="decimal"
                                disabled={!canMutate || busyAction !== null}
                                value={row.grossDecimal}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setItemRows((prev) =>
                                    prev.map((it, i) =>
                                      i === idx
                                        ? { ...it, grossDecimal: val }
                                        : it,
                                    ),
                                  );
                                }}
                                placeholder="0.00"
                                className={INPUT_CLASS}
                              />
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-1 sm:col-span-2 sm:justify-end">
                            <span className="font-mono text-xs font-semibold">
                              {rowNet !== null ? (
                                <MoneyAmount>
                                  {formatMoney(
                                    {
                                      minor: rowNet,
                                      currency: effectiveCurrency,
                                    },
                                    fmtLocale,
                                  )}
                                </MoneyAmount>
                              ) : (
                                "—"
                              )}
                            </span>
                            {canMutate ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-label={t("receipt.items.removeRow")}
                                disabled={busyAction !== null}
                                onClick={() =>
                                  setItemRows((prev) =>
                                    prev.filter((_, i) => i !== idx),
                                  )
                                }
                              >
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                              </Button>
                            ) : null}
                          </div>
                        </div>

                        <Collapsible
                          open={isRowExpanded}
                          onOpenChange={(open) =>
                            setExpandedItemKeys((prev) => ({
                              ...prev,
                              [row.key]: open,
                            }))
                          }
                        >
                          <CollapsibleTrigger asChild>
                            <button
                              type="button"
                              className="tr-muted inline-flex items-center gap-1 text-[11px] font-medium hover:text-[var(--tr-fg)]"
                            >
                              <ChevronDown
                                className={`h-3.5 w-3.5 transition-transform ${isRowExpanded ? "rotate-180" : ""}`}
                                aria-hidden="true"
                              />
                              <span>
                                {isRowExpanded
                                  ? t("receipt.items.hideMoreFields")
                                  : t("receipt.items.moreFields")}
                              </span>
                            </button>
                          </CollapsibleTrigger>
                          <CollapsibleContent className="mt-2 space-y-2 border-t border-[var(--tr-border)]/60 pt-2">
                            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                              <div className="sm:col-span-4">
                                <label
                                  htmlFor={`item-discount-${idx}`}
                                  className="text-[11px] font-medium"
                                >
                                  {t("receipt.items.colDiscount")}
                                </label>
                                <input
                                  id={`item-discount-${idx}`}
                                  type="text"
                                  inputMode="decimal"
                                  disabled={!canMutate || busyAction !== null}
                                  value={row.discountDecimal}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setItemRows((prev) =>
                                      prev.map((it, i) =>
                                        i === idx
                                          ? { ...it, discountDecimal: val }
                                          : it,
                                      ),
                                    );
                                  }}
                                  placeholder="0.00"
                                  className={INPUT_CLASS}
                                />
                              </div>
                              <div className="sm:col-span-8">
                                <label
                                  htmlFor={`item-notes-${idx}`}
                                  className="text-[11px] font-medium"
                                >
                                  {t("capture.metadata.notesLabel")}
                                </label>
                                <input
                                  id={`item-notes-${idx}`}
                                  type="text"
                                  maxLength={500}
                                  disabled={!canMutate || busyAction !== null}
                                  value={row.notes}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setItemRows((prev) =>
                                      prev.map((it, i) =>
                                        i === idx ? { ...it, notes: val } : it,
                                      ),
                                    );
                                  }}
                                  placeholder={t("receipt.items.notesPlaceholder")}
                                  className={INPUT_CLASS}
                                />
                              </div>
                            </div>
                            {assetCostsEnabled &&
                            row.itemId &&
                            row.itemRevision &&
                            scopedAssets.length > 0 ? (
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <label
                                  htmlFor={`item-asset-${idx}`}
                                  className="text-[11px] font-medium text-[var(--tr-fg-muted)]"
                                >
                                  {t("assetCosts.receipt.itemAssetLabel")}
                                </label>
                                <select
                                  id={`item-asset-${idx}`}
                                  data-testid={`receipt-item-asset-${row.itemId}`}
                                  disabled={!canMutate || busyAction !== null}
                                  value={row.assetId}
                                  onChange={(e) =>
                                    void handleSaveItemAsset(
                                      row.itemId!,
                                      row.itemRevision!,
                                      e.target.value,
                                    )
                                  }
                                  className="min-h-[34px] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)]"
                                >
                                  <option value={NONE_VALUE}>
                                    {t("assetCosts.receipt.assetNone")}
                                  </option>
                                  {scopedAssets.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      {a.name} ({a.currency})
                                    </option>
                                  ))}
                                </select>
                              </div>
                            ) : null}
                            {canUsePrivateBasket &&
                            row.itemId &&
                            detail &&
                            (detail.document.docType === "receipt" ||
                              detail.document.docType === "invoice") ? (
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <span className="text-[11px] font-medium text-[var(--tr-fg-muted)]">
                                  {t("personalInflation.receipt.basketLabel")}
                                </span>
                                <input
                                  type="text"
                                  data-testid={`receipt-item-basket-sku-${row.itemId}`}
                                  placeholder={t(
                                    "personalInflation.receipt.productKeyPlaceholder",
                                  )}
                                  value={
                                    basketDrafts[row.itemId]?.productKey ?? ""
                                  }
                                  onChange={(e) => {
                                    const id = row.itemId!;
                                    setBasketDrafts((prev) => {
                                      const base =
                                        prev[id] ?? getDefaultBasketDraft(row.label);
                                      return {
                                        ...prev,
                                        [id]: {
                                          ...base,
                                          productKey: e.target.value,
                                        },
                                      };
                                    });
                                  }}
                                  className="min-h-[34px] w-36 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                                />
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  data-testid={`receipt-item-basket-pack-${row.itemId}`}
                                  placeholder={t(
                                    "personalInflation.receipt.packPlaceholder",
                                  )}
                                  value={basketDrafts[row.itemId]?.packText ?? ""}
                                  onChange={(e) => {
                                    const id = row.itemId!;
                                    setBasketDrafts((prev) => {
                                      const base =
                                        prev[id] ?? getDefaultBasketDraft(row.label);
                                      return {
                                        ...prev,
                                        [id]: {
                                          ...base,
                                          packText: e.target.value,
                                        },
                                      };
                                    });
                                  }}
                                  className="min-h-[34px] w-20 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 font-mono text-xs text-[var(--tr-fg)]"
                                />
                                <select
                                  data-testid={`receipt-item-basket-unit-${row.itemId}`}
                                  value={basketDrafts[row.itemId]?.unit ?? "g"}
                                  onChange={(e) => {
                                    const id = row.itemId!;
                                    const nextUnit = e.target.value as
                                      | "g"
                                      | "kg"
                                      | "ml"
                                      | "l"
                                      | "piece";
                                    setBasketDrafts((prev) => {
                                      const base =
                                        prev[id] ?? getDefaultBasketDraft(row.label);
                                      return {
                                        ...prev,
                                        [id]: {
                                          ...base,
                                          unit: nextUnit,
                                        },
                                      };
                                    });
                                  }}
                                  className="min-h-[34px] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs text-[var(--tr-fg)]"
                                >
                                  <option value="g">g</option>
                                  <option value="kg">kg</option>
                                  <option value="ml">ml</option>
                                  <option value="l">l</option>
                                  <option value="piece">
                                    {t("personalInflation.units.piece")}
                                  </option>
                                </select>
                                <label className="inline-flex items-center gap-1 text-[11px]">
                                  <input
                                    type="checkbox"
                                    checked={
                                      basketDrafts[row.itemId]?.confirmed ?? true
                                    }
                                    onChange={(e) => {
                                      const id = row.itemId!;
                                      setBasketDrafts((prev) => {
                                        const base =
                                          prev[id] ?? getDefaultBasketDraft(row.label);
                                        return {
                                          ...prev,
                                          [id]: {
                                            ...base,
                                            confirmed: e.target.checked,
                                          },
                                        };
                                      });
                                    }}
                                  />
                                  <span>
                                    {t("personalInflation.receipt.confirmedLabel")}
                                  </span>
                                </label>
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  disabled={!canWrite || busyAction !== null}
                                  data-testid={`receipt-item-basket-save-${row.itemId}`}
                                  onClick={() =>
                                    void handleSaveBasketItem(
                                      row.itemId!,
                                      false,
                                      row.label,
                                    )
                                  }
                                >
                                  {t("personalInflation.receipt.saveBasketItem")}
                                </Button>
                                {basketItemsAll.some(
                                  (bi) => bi.receiptItemId === row.itemId,
                                ) ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={!canWrite || busyAction !== null}
                                    data-testid={`receipt-item-basket-remove-${row.itemId}`}
                                    onClick={() =>
                                      void handleSaveBasketItem(
                                        row.itemId!,
                                        true,
                                        row.label,
                                      )
                                    }
                                  >
                                    {t("personalInflation.receipt.removeBasketItem")}
                                  </Button>
                                ) : null}
                              </div>
                            ) : null}
                          </CollapsibleContent>
                        </Collapsible>
                      </div>
                    );
                  })}
                </div>
              )}

              {canMutate ? (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="receipt-add-item-btn"
                    disabled={busyAction !== null}
                    onClick={handleAddItemRow}
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>{t("receipt.items.addRow")}</span>
                  </Button>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid="receipt-save-items-btn"
                      disabled={busyAction !== null}
                      onClick={() => void handleSaveItems()}
                    >
                      <Save className="h-4 w-4" aria-hidden="true" />
                      <span>
                        {busyAction === "items"
                          ? t("common.saving")
                          : t("receipt.items.saveItems")}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="receipt-apply-splits-btn"
                      disabled={busyAction !== null || itemRows.length === 0}
                      onClick={() => void handleApplyItemsToSplit()}
                    >
                      <Split className="h-4 w-4" aria-hidden="true" />
                      <span>
                        {busyAction === "apply-items"
                          ? t("common.saving")
                          : t("receipt.items.applySplits")}
                      </span>
                    </Button>
                  </div>
                </div>
              ) : null}

              <p className="tr-muted text-[11px]">
                {t("receipt.items.splitInvariantNote")}
              </p>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog
        open={pendingNavAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNavAction(null);
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="receipt-dirty-nav-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("receipt.dirtyNavDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("receipt.dirtyNavDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="receipt-dirty-nav-stay"
              >
                {t("receipt.dirtyNavDialog.stay")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              data-testid="receipt-dirty-nav-discard"
              onClick={() => {
                const action = pendingNavAction;
                isAnyDirtyRef.current = false;
                setPendingNavAction(null);
                action?.();
              }}
            >
              {t("receipt.dirtyNavDialog.discard")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
