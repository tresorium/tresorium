import {
  assertNoCardSecretsInText,
  buildDeterministicImpactSummary,
  isRegisteredProposalKind,
  isWave2ProposalKind,
  isWave3ProposalKind,
  SUPPORTED_CURRENCIES,
  TRESO_ACTION_UI_METADATA,
  type View,
  type Visibility,
  WAVE1_ACTION_UI_METADATA,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  Badge,
  Button,
  CoinGlintBurst,
  formatDecimalForInput,
  formatMinorForInput,
  formatMoney,
  MoneyAmount,
  parseLocaleDecimalToMinor,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  FileText,
  Link2,
  Pencil,
  Receipt,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import {
  applyWave2ScopeToggle,
  buildWave2ApprovalOverrides,
  createInitialWave2Draft,
  Wave2ActionFields,
  type Wave2DraftState,
} from "./cards/Wave2ActionFields.js";
import {
  applyWave3ScopeToggle,
  buildWave3ApprovalOverrides,
  createInitialWave3Draft,
  Wave3ActionFields,
  type Wave3DraftState,
} from "./cards/Wave3ActionFields.js";
import { usePrivacyMode } from "./PrivacyModeContext.js";
import {
  approveProposalAndInvalidate,
  fetchStagedDocumentDataUrl,
  type ProposalActionResult,
  rejectProposalAction,
  resolveProposalEditorRoute,
} from "./proposalHandoff.js";
import type {
  AiProposalViewDto,
  DeterministicImpactDiffRowViewDto,
  DeterministicImpactSummaryViewDto,
  ReceiptMatchCandidateViewDto,
  TresoReceiptStageMeta,
} from "./tresoChatStore.js";

export interface TresoReferenceAccount {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: string;
  readonly currency: string;
  readonly archivedAt?: string | null;
}

export interface TresoReferenceCategory {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: "expense" | "income" | "transfer";
  readonly archivedAt?: string | null;
}

export interface TresoReferenceTag {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly color?: string | null;
}

export interface TresoReferencePaymentMethod {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly accountId: string;
  readonly label: string;
  readonly kind: string;
  readonly last4?: string | null;
  readonly archivedAt?: string | null;
}

export interface TresoReferenceLocalParty {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly alias: string;
}

export interface TresoReferencePortfolio {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly currency: string;
  readonly archivedAt?: string | null;
}

export interface TresoReferenceAsset {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly assetKind: string;
  readonly currency: string;
  readonly archivedAt?: string | null;
}

export interface TresoReferenceData {
  readonly accounts: readonly TresoReferenceAccount[];
  readonly categories: readonly TresoReferenceCategory[];
  readonly tags: readonly TresoReferenceTag[];
  readonly paymentMethods?: readonly TresoReferencePaymentMethod[];
  readonly localParties?: readonly TresoReferenceLocalParty[];
  readonly portfolios?: readonly TresoReferencePortfolio[];
  readonly assets?: readonly TresoReferenceAsset[];
}

export const EMPTY_TRESO_REFERENCE_DATA: TresoReferenceData = Object.freeze({
  accounts: [],
  categories: [],
  tags: [],
  paymentMethods: [],
  localParties: [],
  portfolios: [],
  assets: [],
});

export interface ProposalActionErrorState {
  readonly kind: "conflict" | "cooldown" | "error";
  readonly message: string;
}

export interface ReceiptLineItemDraft {
  readonly label: string;
  readonly quantity?: string;
  readonly totalMinor: string;
  readonly categoryId: string | null;
}

export interface ActionDraftState {
  readonly scopeVisibility: Visibility;
  // propose_transaction
  readonly txKind: "expense" | "income" | "transfer";
  readonly accountId: string;
  readonly counterAccountId: string;
  readonly amountDecimal: string;
  readonly counterAmountDecimal: string;
  readonly feeDecimal: string;
  readonly currency: string;
  readonly bookedOn: string;
  readonly payee: string;
  readonly transactionTitle: string;
  readonly memo: string;
  readonly categoryId: string;
  readonly tagIds: readonly string[];
  // propose_receipt_commit
  readonly commitMode: "create_transaction" | "link_existing" | "archive_only";
  readonly vendor: string;
  readonly totalDecimal: string;
  readonly linkTransactionId: string;
  readonly docType: "receipt" | "invoice" | "bill";
  readonly vatDecimal: string;
  readonly warrantyMonths: string;
  readonly warrantyUntil: string;
  readonly items: readonly ReceiptLineItemDraft[];
  readonly ocrUsed: boolean;
  readonly ocrWarningCode: string | null;
  // propose_rule
  readonly pattern: string;
  readonly matchField: "payee" | "title" | "both";
  readonly priority: string;
  // propose_budget
  readonly limitDecimal: string;
  readonly month: string;
  // propose_goal
  readonly goalName: string;
  readonly targetDecimal: string;
  readonly targetOn: string;
  readonly notes: string;
  // Wave 2 & Wave 3 modular domain draft state
  readonly wave2: Wave2DraftState;
  readonly wave3: Wave3DraftState;
}

export interface ActionPreviewCardProps {
  readonly proposal: AiProposalViewDto;
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly workspaceKind?: WorkspaceKind;
  readonly canWrite: boolean;
  readonly referenceData?: TresoReferenceData;
  readonly categoryNameById?: ReadonlyMap<string, string>;
  readonly receiptMeta?: TresoReceiptStageMeta | null;
  readonly initialErrorState?: ProposalActionErrorState | null;
  /** Compact container-width layout (1-column selects inside 400px drawer so account/category names never clip). */
  readonly compact?: boolean;
  readonly onBeginEdit?: () => void;
  readonly onApproved?: (updated: AiProposalViewDto) => void;
  readonly onRejected?: (updated: AiProposalViewDto) => void;
  readonly onEdit?: (proposal: AiProposalViewDto) => void;
  readonly onNavigate?: (path: string) => void;
  readonly onRefresh?: () => void;
}

const SELECT_NONE_SENTINEL = "__none__";
const SAFE_RASTER_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Strictly validates that an image preview URI is a CSP-safe raster `data:` URL
 * (rejects `blob:`, `http:`, `https:`, `javascript:`, and `image/svg+xml`).
 */
export function sanitizeSafeImageDataUrl(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SAFE_RASTER_DATA_URL_RE.test(trimmed)) return null;
  return trimmed;
}

function safeFormatMinorInput(
  rawMinor: unknown,
  currency: string,
  fmtLocale: string,
): string {
  if (typeof rawMinor !== "string" && typeof rawMinor !== "number") return "";
  const str = String(rawMinor).trim();
  if (!/^-?\d+$/.test(str)) return "";
  try {
    const big = BigInt(str);
    return formatMinorForInput(big < 0n ? -big : big, currency, fmtLocale);
  } catch {
    return "";
  }
}

function formatMinorSafe(
  minorStr: string,
  currency: string,
  fmtLocale: string,
): string {
  try {
    return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
  } catch {
    return `${minorStr} ${currency}`;
  }
}

function formatDateTimeDisplay(iso: string | null, fmtLocale: string): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function isProposalExpired(proposal: AiProposalViewDto): boolean {
  if (proposal.status !== "pending") return false;
  const expiresMs = Date.parse(proposal.expiresAt);
  return !Number.isNaN(expiresMs) && expiresMs <= Date.now();
}

function asRecord(val: unknown): Readonly<Record<string, unknown>> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Readonly<Record<string, unknown>>;
  }
  return {};
}

function asStr(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

function asStrArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is string => typeof x === "string" && x.length > 0);
}

export function filterAccountsByScope(
  accounts: readonly TresoReferenceAccount[],
  scopeVisibility: Visibility,
  pinnedScopeId?: string | null,
): TresoReferenceAccount[] {
  const active = accounts.filter((a) => !a.archivedAt);
  if (pinnedScopeId) {
    const exactScope = active.filter((a) => a.scopeId === pinnedScopeId);
    if (exactScope.length > 0) return exactScope;
  }
  return active.filter((a) => a.visibility === scopeVisibility);
}

export function filterCategoriesByScope(
  categories: readonly TresoReferenceCategory[],
  scopeVisibility: Visibility,
  kind?: "expense" | "income" | "transfer",
  pinnedScopeId?: string | null,
): TresoReferenceCategory[] {
  const active = categories.filter(
    (c) => !c.archivedAt && (!kind || c.kind === kind),
  );
  if (pinnedScopeId) {
    const exactScope = active.filter((c) => c.scopeId === pinnedScopeId);
    if (exactScope.length > 0) return exactScope;
  }
  return active.filter((c) => c.visibility === scopeVisibility);
}

export function filterTagsByScope(
  tags: readonly TresoReferenceTag[],
  scopeVisibility: Visibility,
  pinnedScopeId?: string | null,
): TresoReferenceTag[] {
  if (pinnedScopeId) {
    const exactScope = tags.filter((tg) => tg.scopeId === pinnedScopeId);
    if (exactScope.length > 0) return exactScope;
  }
  return tags.filter((tg) => tg.visibility === scopeVisibility);
}

export function createInitialActionDraft(
  proposal: AiProposalViewDto,
  baseCurrency: string,
  fmtLocale: string,
  referenceData: TresoReferenceData = EMPTY_TRESO_REFERENCE_DATA,
): ActionDraftState {
  const payload = asRecord(proposal.actionPayload);
  const before = asRecord(payload.before);

  const rawVis =
    payload.targetVisibility === "private" ||
    payload.targetVisibility === "shared"
      ? payload.targetVisibility
      : payload.scopeVisibility === "private" ||
          payload.scopeVisibility === "shared"
        ? payload.scopeVisibility
        : proposal.ruleProposal?.scopeVisibility ??
          proposal.budgetProposal?.scopeVisibility ??
          proposal.goalProposal?.scopeVisibility ??
          proposal.visibility;

  const currency =
    asStr(payload.currency) ||
    proposal.budgetProposal?.currency ||
    proposal.goalProposal?.currency ||
    baseCurrency;

  const accountId = asStr(payload.accountId);
  const counterAccountId = asStr(payload.counterAccountId);
  const counterAccount = referenceData.accounts.find(
    (a) => a.id === counterAccountId,
  );
  const counterCurrency = counterAccount?.currency || currency;

  const txKindRaw = payload.kind;
  const txKind: "expense" | "income" | "transfer" =
    txKindRaw === "income" || txKindRaw === "transfer" ? txKindRaw : "expense";

  const commitModeRaw = payload.commitMode;
  const commitMode: "create_transaction" | "link_existing" | "archive_only" =
    commitModeRaw === "link_existing" || commitModeRaw === "archive_only"
      ? commitModeRaw
      : "create_transaction";

  const docTypeRaw = payload.docType;
  const docType: "receipt" | "invoice" | "bill" =
    docTypeRaw === "invoice" || docTypeRaw === "bill" ? docTypeRaw : "receipt";

  const matchFieldRaw =
    payload.matchField ?? proposal.ruleProposal?.matchField ?? "both";
  const matchField: "payee" | "title" | "both" =
    matchFieldRaw === "payee" || matchFieldRaw === "title"
      ? matchFieldRaw
      : "both";

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items: ReceiptLineItemDraft[] = rawItems
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it) => ({
      label: asStr(it.label),
      ...(typeof it.quantity === "string" ? { quantity: it.quantity } : {}),
      totalMinor: asStr(it.totalMinor, "0"),
      categoryId: typeof it.categoryId === "string" ? it.categoryId : null,
    }));

  const isUpdate = proposal.proposalKind === "propose_transaction_update";
  const initialPayee = isUpdate
    ? payload.payee !== undefined
      ? asStr(payload.payee)
      : asStr(before.payee)
    : asStr(payload.payee);
  const initialTxTitle = isUpdate
    ? payload.transactionTitle !== undefined
      ? asStr(payload.transactionTitle)
      : asStr(before.transactionTitle ?? before.title)
    : asStr(payload.transactionTitle);
  const initialCategoryId = isUpdate
    ? payload.categoryId !== undefined
      ? asStr(payload.categoryId)
      : asStr(before.categoryId)
    : asStr(
        payload.categoryId ??
          proposal.ruleProposal?.categoryId ??
          proposal.budgetProposal?.categoryId,
      );
  const initialBookedOn = isUpdate
    ? payload.bookedOn !== undefined
      ? asStr(payload.bookedOn)
      : asStr(before.bookedOn)
    : asStr(payload.bookedOn);
  const initialTagIds = isUpdate
    ? payload.tagIds !== undefined
      ? asStrArray(payload.tagIds)
      : asStrArray(before.tagIds)
    : asStrArray(payload.tagIds);

  return {
    scopeVisibility: rawVis,
    txKind,
    accountId,
    counterAccountId,
    amountDecimal: safeFormatMinorInput(payload.amountMinor, currency, fmtLocale),
    counterAmountDecimal: safeFormatMinorInput(
      payload.counterAmountMinor,
      counterCurrency,
      fmtLocale,
    ),
    feeDecimal: safeFormatMinorInput(payload.feeMinor, baseCurrency, fmtLocale),
    currency,
    bookedOn: initialBookedOn,
    payee: initialPayee,
    transactionTitle: initialTxTitle,
    memo: asStr(payload.memo),
    categoryId: initialCategoryId,
    tagIds: initialTagIds,
    commitMode,
    vendor: asStr(payload.vendor),
    totalDecimal: safeFormatMinorInput(payload.totalMinor, currency, fmtLocale),
    linkTransactionId: asStr(payload.linkTransactionId),
    docType,
    vatDecimal: safeFormatMinorInput(payload.vatMinor, currency, fmtLocale),
    warrantyMonths:
      typeof payload.warrantyMonths === "number"
        ? String(payload.warrantyMonths)
        : "",
    warrantyUntil: asStr(payload.warrantyUntil),
    items,
    ocrUsed: payload.ocrUsed === true,
    ocrWarningCode:
      typeof payload.ocrWarningCode === "string"
        ? payload.ocrWarningCode
        : null,
    pattern: asStr(payload.pattern ?? proposal.ruleProposal?.pattern),
    matchField,
    priority: String(
      payload.priority ?? proposal.ruleProposal?.priority ?? 100,
    ),
    limitDecimal: safeFormatMinorInput(
      payload.limitMinor ?? proposal.budgetProposal?.limitMinor,
      currency,
      fmtLocale,
    ),
    month: asStr(payload.month ?? proposal.budgetProposal?.month),
    goalName: asStr(payload.name ?? proposal.goalProposal?.name ?? proposal.title),
    targetDecimal: safeFormatMinorInput(
      payload.targetMinor ?? proposal.goalProposal?.targetMinor,
      currency,
      fmtLocale,
    ),
    targetOn: asStr(payload.targetOn ?? proposal.goalProposal?.targetOn),
    notes: asStr(payload.notes ?? proposal.goalProposal?.notes),
    wave2: createInitialWave2Draft(proposal, baseCurrency, fmtLocale),
    wave3: createInitialWave3Draft(proposal, baseCurrency, fmtLocale),
  };
}

/**
 * Review Focus #1: Switching the Scope pill (`Moje` <-> `Nasze`) on a
 * `view=all` proposal card with `allowVisibilityOverride` IMMEDIATELY clears
 * stale scope-bound IDs (`accountId`, `counterAccountId`, `categoryId`, `tagIds`)
 * that do not belong to the new visibility scope!
 */
export function applyScopeVisibilityToggle(
  draft: ActionDraftState,
  nextVisibility: Visibility,
  referenceData: TresoReferenceData,
): ActionDraftState {
  if (draft.scopeVisibility === nextVisibility) {
    return draft;
  }

  const validAccountIds = new Set(
    filterAccountsByScope(referenceData.accounts, nextVisibility).map(
      (a) => a.id,
    ),
  );
  const validCategoryIds = new Set(
    filterCategoriesByScope(referenceData.categories, nextVisibility).map(
      (c) => c.id,
    ),
  );
  const validTagIds = new Set(
    filterTagsByScope(referenceData.tags, nextVisibility).map((tg) => tg.id),
  );

  return {
    ...draft,
    scopeVisibility: nextVisibility,
    accountId: validAccountIds.has(draft.accountId) ? draft.accountId : "",
    counterAccountId: validAccountIds.has(draft.counterAccountId)
      ? draft.counterAccountId
      : "",
    categoryId: validCategoryIds.has(draft.categoryId) ? draft.categoryId : "",
    tagIds: draft.tagIds.filter((id) => validTagIds.has(id)),
    wave2: applyWave2ScopeToggle(draft.wave2, nextVisibility, referenceData),
    wave3: applyWave3ScopeToggle(draft.wave3, nextVisibility, referenceData),
  };
}

export function applyTransactionKindChange(
  draft: ActionDraftState,
  nextKind: "expense" | "income" | "transfer",
): ActionDraftState {
  if (draft.txKind === nextKind) return draft;
  return {
    ...draft,
    txKind: nextKind,
    categoryId: "",
  };
}

function sameStringArray(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((val, idx) => val === b[idx]);
}

export interface BuildOverridesContext {
  readonly view?: View;
  readonly workspaceKind?: WorkspaceKind;
}

export function isVisibilityOverrideAllowed(
  proposal: AiProposalViewDto,
  view: View,
  workspaceKind: WorkspaceKind,
): boolean {
  return (
    view === "all" &&
    workspaceKind === "household" &&
    proposal.allowVisibilityOverride === true &&
    proposal.visibility === "private"
  );
}

export type BuildOverridesResult =
  | { readonly ok: true; readonly overrides: Record<string, unknown> }
  | { readonly ok: false; readonly errorKey: string };

function checkCardSecrets(values: ReadonlyArray<string>): boolean {
  for (const val of values) {
    if (!val) continue;
    try {
      assertNoCardSecretsInText(val, "field");
    } catch {
      return false;
    }
  }
  return true;
}

export function buildApprovalOverrides(
  proposal: AiProposalViewDto,
  draft: ActionDraftState,
  baseCurrency: string,
  referenceData: TresoReferenceData = EMPTY_TRESO_REFERENCE_DATA,
  context?: BuildOverridesContext,
): BuildOverridesResult {
  const allowVis =
    context?.view !== undefined && context?.workspaceKind !== undefined
      ? isVisibilityOverrideAllowed(proposal, context.view, context.workspaceKind)
      : proposal.allowVisibilityOverride === true &&
        proposal.visibility === "private";

  switch (proposal.proposalKind) {
    case "propose_transaction": {
      if (
        !checkCardSecrets([
          draft.payee,
          draft.transactionTitle,
          draft.memo,
        ])
      ) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (!draft.accountId) {
        return { ok: false, errorKey: "tresoAction.validation.accountRequired" };
      }
      const selectedAcc = referenceData.accounts.find(
        (a) => a.id === draft.accountId,
      );
      const effectiveCurrency = selectedAcc?.currency ?? draft.currency ?? baseCurrency;
      const minor = parseLocaleDecimalToMinor(
        draft.amountDecimal,
        effectiveCurrency,
      );
      if (minor === null || minor <= 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      if (!ISO_DAY_RE.test(draft.bookedOn.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }

      const overrides: Record<string, unknown> = {
        kind: draft.txKind,
        accountId: draft.accountId,
        amountMinor: minor.toString(10),
        currency: effectiveCurrency,
        bookedOn: draft.bookedOn.trim(),
        payee: draft.payee.trim() || null,
        transactionTitle: draft.transactionTitle.trim() || null,
        memo: draft.memo.trim() || null,
        tagIds: [...draft.tagIds],
      };

      if (draft.txKind === "transfer") {
        if (!draft.counterAccountId || draft.counterAccountId === draft.accountId) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.counterAccountRequired",
          };
        }
        overrides.counterAccountId = draft.counterAccountId;
        overrides.categoryId = null;

        const counterAcc = referenceData.accounts.find(
          (a) => a.id === draft.counterAccountId,
        );
        if (counterAcc && counterAcc.currency !== effectiveCurrency) {
          const counterMinor = parseLocaleDecimalToMinor(
            draft.counterAmountDecimal,
            counterAcc.currency,
          );
          if (counterMinor === null || counterMinor <= 0n) {
            return {
              ok: false,
              errorKey: "tresoAction.validation.counterAmountRequired",
            };
          }
          overrides.counterAmountMinor = counterMinor.toString(10);
        } else if (counterAcc) {
          // Explicitly clear any stale cross-currency counterAmountMinor only when counterAcc is resolved and shares currency
          overrides.counterAmountMinor = null;
        }
        if (draft.feeDecimal.trim().length > 0) {
          const feeMinor = parseLocaleDecimalToMinor(
            draft.feeDecimal,
            baseCurrency,
          );
          if (feeMinor === null || feeMinor < 0n) {
            return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
          }
          overrides.feeMinor = feeMinor.toString(10);
        }
      } else {
        overrides.counterAccountId = null;
        overrides.categoryId = draft.categoryId || null;
      }

      if (allowVis) {
        overrides.scopeVisibility = draft.scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_transaction_update": {
      if (!checkCardSecrets([draft.payee, draft.transactionTitle])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const payload = asRecord(proposal.actionPayload);
      const initial = createInitialActionDraft(
        proposal,
        baseCurrency,
        "en-US",
        referenceData,
      );
      const overrides: Record<string, unknown> = {};
      if (
        payload.payee !== undefined ||
        draft.payee.trim() !== initial.payee.trim()
      ) {
        overrides.payee = draft.payee.trim() || null;
      }
      if (
        payload.transactionTitle !== undefined ||
        draft.transactionTitle.trim() !== initial.transactionTitle.trim()
      ) {
        overrides.transactionTitle = draft.transactionTitle.trim() || null;
      }
      if (
        payload.categoryId !== undefined ||
        draft.categoryId !== initial.categoryId
      ) {
        overrides.categoryId = draft.categoryId || null;
      }
      if (
        ISO_DAY_RE.test(draft.bookedOn.trim()) &&
        (payload.bookedOn !== undefined ||
          draft.bookedOn.trim() !== initial.bookedOn.trim())
      ) {
        overrides.bookedOn = draft.bookedOn.trim();
      }
      if (
        payload.tagIds !== undefined ||
        !sameStringArray(draft.tagIds, initial.tagIds)
      ) {
        overrides.tagIds = [...draft.tagIds];
      }
      return { ok: true, overrides };
    }

    case "propose_receipt_commit": {
      if (!checkCardSecrets([draft.vendor])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const selectedAcc = referenceData.accounts.find(
        (a) => a.id === draft.accountId,
      );
      const effectiveCurrency = selectedAcc?.currency ?? draft.currency ?? baseCurrency;

      let totalMinorStr: string | null = null;
      if (draft.totalDecimal.trim().length > 0) {
        const parsed = parseLocaleDecimalToMinor(
          draft.totalDecimal,
          effectiveCurrency,
        );
        if (parsed === null || parsed <= 0n) {
          return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
        }
        totalMinorStr = parsed.toString(10);
      }

      if (draft.commitMode === "create_transaction") {
        if (!draft.accountId) {
          return { ok: false, errorKey: "tresoAction.validation.accountRequired" };
        }
        if (totalMinorStr === null) {
          return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
        }
        if (!ISO_DAY_RE.test(draft.bookedOn.trim())) {
          return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
        }
      } else if (draft.commitMode === "link_existing") {
        if (!draft.linkTransactionId) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.linkTransactionRequired",
          };
        }
      }

      const overrides: Record<string, unknown> = {
        commitMode: draft.commitMode,
        vendor: draft.vendor.trim() || null,
        totalMinor: totalMinorStr,
        currency: effectiveCurrency || null,
        bookedOn: ISO_DAY_RE.test(draft.bookedOn.trim())
          ? draft.bookedOn.trim()
          : null,
        accountId:
          draft.commitMode === "create_transaction"
            ? draft.accountId || null
            : null,
        categoryId: draft.categoryId || null,
        linkTransactionId:
          draft.commitMode === "link_existing"
            ? draft.linkTransactionId || null
            : null,
        docType: draft.docType,
      };

      if (draft.vatDecimal.trim().length > 0) {
        const vatMinor = parseLocaleDecimalToMinor(
          draft.vatDecimal,
          effectiveCurrency,
        );
        if (vatMinor === null || vatMinor < 0n) {
          return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
        }
        overrides.vatMinor = vatMinor.toString(10);
      }
      const initialPayload = asRecord(proposal.actionPayload);
      const hadInitialWarranty =
        typeof initialPayload.warrantyMonths === "number" ||
        (typeof initialPayload.warrantyUntil === "string" &&
          initialPayload.warrantyUntil.trim().length > 0);
      const hasValidWarrantyUntil = ISO_DAY_RE.test(draft.warrantyUntil.trim());
      if (draft.warrantyMonths.trim().length > 0) {
        const monthsNum = Number.parseInt(draft.warrantyMonths.trim(), 10);
        if (!Number.isInteger(monthsNum) || monthsNum < 0 || monthsNum > 240) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.warrantyInvalid",
          };
        }
        overrides.warrantyMonths = monthsNum;
      } else if (hadInitialWarranty && !hasValidWarrantyUntil) {
        overrides.warrantyMonths = null;
      }
      if (hasValidWarrantyUntil) {
        overrides.warrantyUntil = draft.warrantyUntil.trim();
      }

      return { ok: true, overrides };
    }

    case "propose_rule": {
      if (!checkCardSecrets([draft.pattern])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (draft.pattern.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.patternRequired" };
      }
      if (!draft.categoryId) {
        return { ok: false, errorKey: "tresoAction.validation.categoryRequired" };
      }
      const prio = Number.parseInt(draft.priority.trim(), 10);
      const overrides: Record<string, unknown> = {
        pattern: draft.pattern.trim(),
        matchField: draft.matchField,
        categoryId: draft.categoryId,
        priority: Number.isInteger(prio) && prio >= 1 && prio <= 10000 ? prio : 100,
      };
      if (allowVis) {
        overrides.scopeVisibility = draft.scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_budget": {
      if (!draft.categoryId) {
        return { ok: false, errorKey: "tresoAction.validation.categoryRequired" };
      }
      const limitMinor = parseLocaleDecimalToMinor(
        draft.limitDecimal,
        draft.currency || baseCurrency,
      );
      if (limitMinor === null || limitMinor <= 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const overrides: Record<string, unknown> = {
        categoryId: draft.categoryId,
        limitMinor: limitMinor.toString(10),
        currency: draft.currency || baseCurrency,
        month: ISO_MONTH_RE.test(draft.month.trim())
          ? draft.month.trim()
          : null,
      };
      if (allowVis) {
        overrides.scopeVisibility = draft.scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_goal": {
      if (!checkCardSecrets([draft.goalName, draft.notes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (draft.goalName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const targetMinor = parseLocaleDecimalToMinor(
        draft.targetDecimal,
        draft.currency || baseCurrency,
      );
      if (targetMinor === null || targetMinor <= 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: draft.goalName.trim(),
        targetMinor: targetMinor.toString(10),
        currency: draft.currency || baseCurrency,
        targetOn: ISO_DAY_RE.test(draft.targetOn.trim())
          ? draft.targetOn.trim()
          : null,
        notes: draft.notes.trim() || null,
      };
      if (allowVis) {
        overrides.scopeVisibility = draft.scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_refresh_free_quotes":
      return { ok: true, overrides: {} };

    default: {
      if (isWave2ProposalKind(proposal.proposalKind)) {
        return buildWave2ApprovalOverrides({
          proposal,
          w2: draft.wave2,
          scopeVisibility: draft.scopeVisibility,
          allowVis,
          baseCurrency,
        });
      }
      if (isWave3ProposalKind(proposal.proposalKind)) {
        return buildWave3ApprovalOverrides({
          proposal,
          w3: draft.wave3,
          scopeVisibility: draft.scopeVisibility,
          allowVis,
          baseCurrency,
        });
      }
      return { ok: true, overrides: {} };
    }
  }
}

export function mapProposalActionError(
  result: ProposalActionResult,
  t: (key: string, opts?: Record<string, unknown>) => string,
): ProposalActionErrorState {
  const code = result.errorCode ?? "";
  if (code === "REVISION_CONFLICT") {
    return {
      kind: "conflict",
      message: t("tresoAction.conflictBanner"),
    };
  }
  if (
    result.statusCode === 429 ||
    code === "RATE_LIMITED" ||
    code === "REFRESH_COOLDOWN" ||
    code === "COOLDOWN_ACTIVE" ||
    code === "TOO_MANY_REQUESTS"
  ) {
    const seconds = result.retryAfterSeconds ?? 60;
    return {
      kind: "cooldown",
      message: t("tresoAction.cooldownBanner", { seconds }),
    };
  }
  if (code === "SCOPE_MISMATCH" || code === "SCOPE_OVERRIDE_FORBIDDEN") {
    return { kind: "error", message: t("tresoAction.errors.scopeMismatch") };
  }
  if (code === "CARD_SECRET_FORBIDDEN") {
    return {
      kind: "error",
      message: t("assistant.errors.cardSecretForbidden"),
    };
  }
  if (code === "AI_PROPOSAL_EXPIRED") {
    return { kind: "error", message: t("assistant.errors.proposalExpired") };
  }
  if (code === "AI_PROPOSAL_ALREADY_DECIDED") {
    return { kind: "error", message: t("assistant.errors.alreadyDecided") };
  }
  if (code === "AI_PROPOSAL_APPLYING" || code === "ACCOUNT_ARCHIVED") {
    return { kind: "error", message: t("assistant.errors.decisionFailed") };
  }
  if (code === "MODULE_DISABLED") {
    return { kind: "error", message: t("assistant.errors.moduleDisabled") };
  }
  if (code === "FORBIDDEN") {
    return { kind: "error", message: t("assistant.errors.forbidden") };
  }
  if (result.statusCode === 409 && code === "") {
    return {
      kind: "conflict",
      message: t("tresoAction.conflictBanner"),
    };
  }
  return { kind: "error", message: t("assistant.errors.decisionFailed") };
}

export function isMonetaryProposalKind(
  proposalKind: AiProposalViewDto["proposalKind"],
): boolean {
  return (
    proposalKind !== "propose_rule" &&
    proposalKind !== "propose_rule_update" &&
    proposalKind !== "propose_refresh_free_quotes" &&
    proposalKind !== "propose_category" &&
    proposalKind !== "propose_tag" &&
    proposalKind !== "propose_workspace_modules"
  );
}

const ALL_CURRENCY_CODES_PATTERN = SUPPORTED_CURRENCIES.join("|");
const CURRENCY_SYMBOL_TOKENS =
  "zł|zl|€|\\$|£|¥|₩|₹|R\\$|₺|₪|₫|₴|kr|Fr|Kč|Ft|lei|лв|%";
const REDACT_MONETARY_RE = new RegExp(
  `[+\\-]?\\d[\\d\\s.,\\u00a0\\u202f]*(?:\\s*(?:${ALL_CURRENCY_CODES_PATTERN}|${CURRENCY_SYMBOL_TOKENS}))?`,
  "giu",
);
const CHIP_SENSITIVE_AMOUNT_RE = new RegExp(
  `(?:[+\\-]?\\d[\\d\\s.,\\u00a0\\u202f]*\\s*(?:${ALL_CURRENCY_CODES_PATTERN}|${CURRENCY_SYMBOL_TOKENS})\\b|(?:${CURRENCY_SYMBOL_TOKENS})\\s*\\d)`,
  "iu",
);

export function redactMonetaryTextForPrivacy(text: string): string {
  // Mask numeric amounts/balances/percentages across all 37 supported currencies
  return text.replace(REDACT_MONETARY_RE, (match) =>
    /\d/.test(match) ? PRIVACY_MASK_TEXT : match,
  );
}

export function chipContainsSensitiveAmount(chip: string): boolean {
  return CHIP_SENSITIVE_AMOUNT_RE.test(chip);
}

function normalizeAmountDecimalForLocale(
  raw: string,
  currency: string,
  fmtLocale: string,
): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const parsed = parseLocaleDecimalToMinor(trimmed, currency);
  if (parsed === null || parsed <= 0n) return raw;
  return formatMinorForInput(parsed, currency, fmtLocale);
}

export function detectChangedDraftFields(
  proposalKind: AiProposalViewDto["proposalKind"],
  initial: ActionDraftState,
  current: ActionDraftState,
): ReadonlySet<string> {
  const changed = new Set<string>();
  if (initial.scopeVisibility !== current.scopeVisibility) {
    changed.add("scopeVisibility");
  }
  switch (proposalKind) {
    case "propose_transaction": {
      if (initial.txKind !== current.txKind) changed.add("txKind");
      if (initial.accountId !== current.accountId) changed.add("accountId");
      if (initial.counterAccountId !== current.counterAccountId) {
        changed.add("counterAccountId");
      }
      if (initial.amountDecimal.trim() !== current.amountDecimal.trim()) {
        changed.add("amountDecimal");
      }
      if (
        initial.counterAmountDecimal.trim() !==
        current.counterAmountDecimal.trim()
      ) {
        changed.add("counterAmountDecimal");
      }
      if (initial.bookedOn.trim() !== current.bookedOn.trim()) {
        changed.add("bookedOn");
      }
      if (initial.categoryId !== current.categoryId) changed.add("categoryId");
      if (initial.payee.trim() !== current.payee.trim()) changed.add("payee");
      if (initial.transactionTitle.trim() !== current.transactionTitle.trim()) {
        changed.add("transactionTitle");
      }
      if (!sameStringArray(initial.tagIds, current.tagIds)) {
        changed.add("tagIds");
      }
      break;
    }
    case "propose_transaction_update": {
      if (initial.payee.trim() !== current.payee.trim()) changed.add("payee");
      if (initial.categoryId !== current.categoryId) changed.add("categoryId");
      if (initial.bookedOn.trim() !== current.bookedOn.trim()) {
        changed.add("bookedOn");
      }
      if (initial.transactionTitle.trim() !== current.transactionTitle.trim()) {
        changed.add("transactionTitle");
      }
      if (!sameStringArray(initial.tagIds, current.tagIds)) {
        changed.add("tagIds");
      }
      break;
    }
    case "propose_receipt_commit": {
      if (initial.commitMode !== current.commitMode) changed.add("commitMode");
      if (initial.linkTransactionId !== current.linkTransactionId) {
        changed.add("linkTransactionId");
      }
      if (initial.vendor.trim() !== current.vendor.trim()) changed.add("vendor");
      if (initial.totalDecimal.trim() !== current.totalDecimal.trim()) {
        changed.add("totalDecimal");
      }
      if (initial.bookedOn.trim() !== current.bookedOn.trim()) {
        changed.add("bookedOn");
      }
      if (initial.accountId !== current.accountId) changed.add("accountId");
      if (initial.categoryId !== current.categoryId) changed.add("categoryId");
      if (initial.docType !== current.docType) changed.add("docType");
      if (initial.warrantyMonths.trim() !== current.warrantyMonths.trim()) {
        changed.add("warrantyMonths");
      }
      break;
    }
    case "propose_rule": {
      if (initial.pattern.trim() !== current.pattern.trim()) {
        changed.add("pattern");
      }
      if (initial.categoryId !== current.categoryId) changed.add("categoryId");
      break;
    }
    case "propose_budget": {
      if (initial.limitDecimal.trim() !== current.limitDecimal.trim()) {
        changed.add("limitDecimal");
      }
      if (initial.categoryId !== current.categoryId) changed.add("categoryId");
      break;
    }
    case "propose_goal": {
      if (initial.goalName.trim() !== current.goalName.trim()) {
        changed.add("goalName");
      }
      if (initial.targetDecimal.trim() !== current.targetDecimal.trim()) {
        changed.add("targetDecimal");
      }
      if (initial.targetOn.trim() !== current.targetOn.trim()) {
        changed.add("targetOn");
      }
      break;
    }
    default: {
      if (isWave2ProposalKind(proposalKind)) {
        const initW2 = initial.wave2 as unknown as Record<string, unknown>;
        const currW2 = current.wave2 as unknown as Record<string, unknown>;
        const ignoredWave2MetaKeys = new Set([
          "subSplit",
          "loanInitialPrincipalDecimal",
        ]);
        for (const key of Object.keys(initW2)) {
          if (ignoredWave2MetaKeys.has(key)) continue;
          const prevVal = initW2[key];
          const nextVal = currW2[key];
          if (typeof prevVal === "string" && typeof nextVal === "string") {
            if (prevVal.trim() !== nextVal.trim()) changed.add(`wave2.${key}`);
          } else if (prevVal !== nextVal) {
            changed.add(`wave2.${key}`);
          }
        }
      } else if (isWave3ProposalKind(proposalKind)) {
        const initW3 = initial.wave3 as unknown as Record<string, unknown>;
        const currW3 = current.wave3 as unknown as Record<string, unknown>;
        const ignoredMetaKeys = new Set([
          "beforeEnabledModules",
          "initialEnableModules",
          "initialDisableModules",
          "autoAddedParentModules",
          "initialGoalName",
          "initialGoalTargetDecimal",
          "initialGoalCurrency",
          "initialGoalTargetOn",
          "initialGoalFundingMode",
          "initialGoalDedicatedAccountId",
          "initialGoalNotes",
          "initialGoalArchived",
          "initialRuleName",
          "initialRulePattern",
          "initialRuleMatchField",
          "initialRuleCategoryId",
          "initialRulePriority",
          "initialRuleEnabled",
        ]);
        for (const key of Object.keys(initW3)) {
          if (ignoredMetaKeys.has(key)) continue;
          const prevVal = initW3[key];
          const nextVal = currW3[key];
          if (Array.isArray(prevVal) && Array.isArray(nextVal)) {
            if (
              !sameStringArray(
                prevVal as readonly string[],
                nextVal as readonly string[],
              )
            ) {
              changed.add(`wave3.${key}`);
            }
          } else if (
            typeof prevVal === "string" &&
            typeof nextVal === "string"
          ) {
            if (prevVal.trim() !== nextVal.trim()) changed.add(`wave3.${key}`);
          } else if (prevVal !== nextVal) {
            changed.add(`wave3.${key}`);
          }
        }
      }
      break;
    }
  }
  return changed;
}

export interface LiveImpactSummaryResolution {
  readonly summary: DeterministicImpactSummaryViewDto;
  readonly valid: boolean;
  readonly validationErrorKey: string | null;
}

export function resolveLiveImpactSummary(params: {
  readonly proposal: AiProposalViewDto;
  readonly draft: ActionDraftState;
  readonly canDecide: boolean;
  readonly liveValidation: BuildOverridesResult;
  readonly baseCurrency: string;
  readonly fmtLocale: string;
  readonly accountNameById: ReadonlyMap<string, string>;
  readonly accountCurrencyById: ReadonlyMap<string, string>;
  readonly accountVisibilityById?: ReadonlyMap<string, Visibility>;
  readonly categoryNameById: ReadonlyMap<string, string>;
  readonly tagNameById: ReadonlyMap<string, string>;
  readonly paymentMethodNameById?: ReadonlyMap<string, string>;
  readonly partyNameById?: ReadonlyMap<string, string>;
  readonly portfolioNameById?: ReadonlyMap<string, string>;
  readonly assetNameById?: ReadonlyMap<string, string>;
}): LiveImpactSummaryResolution {
  const {
    proposal,
    draft,
    canDecide,
    liveValidation,
    baseCurrency,
    fmtLocale,
    accountNameById,
    accountCurrencyById,
    accountVisibilityById,
    categoryNameById,
    tagNameById,
    paymentMethodNameById,
    partyNameById,
    portfolioNameById,
    assetNameById,
  } = params;

  if (!canDecide) {
    return {
      summary: resolveImpactSummary(
        proposal,
        baseCurrency,
        fmtLocale,
        accountNameById,
        accountCurrencyById,
        categoryNameById,
        tagNameById,
        paymentMethodNameById,
        partyNameById,
        portfolioNameById,
        assetNameById,
        accountVisibilityById,
      ),
      valid: true,
      validationErrorKey: null,
    };
  }

  if (!liveValidation.ok) {
    return {
      summary: {
        headline: "",
        chips: [],
        cautionLevel: "caution",
      },
      valid: false,
      validationErrorKey: liveValidation.errorKey,
    };
  }

  if (isRegisteredProposalKind(proposal.proposalKind)) {
    const mergedPayload: Record<string, unknown> = {
      ...(proposal.actionPayload ?? {}),
      ...(proposal.ruleProposal ?? {}),
      ...(proposal.budgetProposal ?? {}),
      ...(proposal.goalProposal ?? {}),
      ...liveValidation.overrides,
      scopeVisibility: draft.scopeVisibility,
      targetVisibility: draft.scopeVisibility,
    };
    const built = buildDeterministicImpactSummary(
      proposal.proposalKind,
      mergedPayload,
      {
        locale: fmtLocale,
        baseCurrency,
        accountNames: accountNameById,
        accountCurrencies: accountCurrencyById,
        ...(accountVisibilityById
          ? { accountVisibilities: accountVisibilityById }
          : {}),
        categoryNames: categoryNameById,
        tagNames: tagNameById,
        ...(paymentMethodNameById
          ? { paymentMethodNames: paymentMethodNameById }
          : {}),
        ...(partyNameById ? { partyNames: partyNameById } : {}),
        ...(portfolioNameById ? { portfolioNames: portfolioNameById } : {}),
        ...(assetNameById ? { assetNames: assetNameById } : {}),
      },
    );
    return {
      summary: {
        headline: built.headline,
        chips: built.chips,
        ...(built.chipItems ? { chipItems: built.chipItems } : {}),
        ...(built.diffRows ? { diffRows: built.diffRows } : {}),
        cautionLevel: built.cautionLevel,
      },
      valid: true,
      validationErrorKey: null,
    };
  }

  return {
    summary: resolveImpactSummary(
      proposal,
      baseCurrency,
      fmtLocale,
      accountNameById,
      accountCurrencyById,
      categoryNameById,
      tagNameById,
      paymentMethodNameById,
      partyNameById,
      portfolioNameById,
      assetNameById,
      accountVisibilityById,
    ),
    valid: true,
    validationErrorKey: null,
  };
}

function resolveImpactSummary(
  proposal: AiProposalViewDto,
  baseCurrency: string,
  fmtLocale: string,
  accountNameById: ReadonlyMap<string, string>,
  accountCurrencyById: ReadonlyMap<string, string>,
  categoryNameById: ReadonlyMap<string, string>,
  tagNameById: ReadonlyMap<string, string>,
  paymentMethodNameById?: ReadonlyMap<string, string>,
  partyNameById?: ReadonlyMap<string, string>,
  portfolioNameById?: ReadonlyMap<string, string>,
  assetNameById?: ReadonlyMap<string, string>,
  accountVisibilityById?: ReadonlyMap<string, Visibility>,
): DeterministicImpactSummaryViewDto {
  if (proposal.deterministicSummary) {
    return proposal.deterministicSummary;
  }
  if (isRegisteredProposalKind(proposal.proposalKind)) {
    const rawPayload: Record<string, unknown> = {
      ...(proposal.actionPayload ?? {}),
      ...(proposal.ruleProposal ?? {}),
      ...(proposal.budgetProposal ?? {}),
      ...(proposal.goalProposal ?? {}),
    };
    const built = buildDeterministicImpactSummary(
      proposal.proposalKind,
      rawPayload,
      {
        locale: fmtLocale,
        baseCurrency,
        accountNames: accountNameById,
        accountCurrencies: accountCurrencyById,
        ...(accountVisibilityById
          ? { accountVisibilities: accountVisibilityById }
          : {}),
        categoryNames: categoryNameById,
        tagNames: tagNameById,
        ...(paymentMethodNameById
          ? { paymentMethodNames: paymentMethodNameById }
          : {}),
        ...(partyNameById ? { partyNames: partyNameById } : {}),
        ...(portfolioNameById ? { portfolioNames: portfolioNameById } : {}),
        ...(assetNameById ? { assetNames: assetNameById } : {}),
      },
    );
    return {
      headline: built.headline,
      chips: built.chips,
      ...(built.chipItems ? { chipItems: built.chipItems } : {}),
      ...(built.diffRows ? { diffRows: built.diffRows } : {}),
      cautionLevel: built.cautionLevel,
    };
  }
  return {
    headline: proposal.title,
    chips: [],
    cautionLevel:
      proposal.highImpact || proposal.destructiveHint ? "caution" : "normal",
  };
}

export function formatShortDayDisplay(
  isoDay: string | null | undefined,
  fmtLocale: string,
): string {
  if (!isoDay) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDay.trim());
  if (!match) return isoDay;
  const parsed = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  if (Number.isNaN(parsed.getTime())) return isoDay;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "UTC",
  }).format(parsed);
}

/**
 * Atomic `[Edytuj]` handoff helper (`A2-16`): merges any live inline `draft` edits
 * into a cloned `AiProposalViewDto` before opening `/rules`, `/budgets`, or `/goals`
 * so the user never loses edits already typed in the preview card.
 */
export function buildProposalWithDraftEdits(
  proposal: AiProposalViewDto,
  draft: ActionDraftState,
  baseCurrency: string,
): AiProposalViewDto {
  const nextVisibility: Visibility = draft.scopeVisibility;
  const nextActionPayload: Record<string, unknown> = {
    ...(proposal.actionPayload ?? {}),
    scopeVisibility: nextVisibility,
    targetVisibility: nextVisibility,
  };

  if (proposal.proposalKind === "propose_rule") {
    const prioParsed = Number.parseInt(draft.priority.trim(), 10);
    const nextPriority =
      Number.isInteger(prioParsed) && prioParsed >= 1 && prioParsed <= 10000
        ? prioParsed
        : (proposal.ruleProposal?.priority ?? 100);
    const nextPattern =
      draft.pattern.trim() || proposal.ruleProposal?.pattern || "";
    const nextCategoryId =
      draft.categoryId || proposal.ruleProposal?.categoryId || "";
    const nextRule = {
      ...(proposal.ruleProposal ?? {
        pattern: nextPattern,
        matchField: draft.matchField,
        categoryId: nextCategoryId,
        priority: nextPriority,
        scopeVisibility: nextVisibility,
      }),
      pattern: nextPattern,
      matchField: draft.matchField,
      categoryId: nextCategoryId,
      priority: nextPriority,
      scopeVisibility: nextVisibility,
    };
    nextActionPayload.pattern = nextRule.pattern;
    nextActionPayload.matchField = nextRule.matchField;
    nextActionPayload.categoryId = nextRule.categoryId;
    nextActionPayload.priority = nextRule.priority;
    return {
      ...proposal,
      visibility: nextVisibility,
      ruleProposal: nextRule,
      actionPayload: nextActionPayload,
    };
  }

  if (proposal.proposalKind === "propose_budget") {
    const currency = draft.currency || baseCurrency;
    const parsedLimit = parseLocaleDecimalToMinor(draft.limitDecimal, currency);
    const nextLimitMinor =
      parsedLimit !== null && parsedLimit > 0n
        ? parsedLimit.toString(10)
        : (proposal.budgetProposal?.limitMinor ?? "0");
    const nextCategoryId =
      draft.categoryId || proposal.budgetProposal?.categoryId || "";
    const nextMonth = ISO_MONTH_RE.test(draft.month.trim())
      ? draft.month.trim()
      : (proposal.budgetProposal?.month ?? null);
    const nextBudget = {
      ...(proposal.budgetProposal ?? {
        categoryId: nextCategoryId,
        limitMinor: nextLimitMinor,
        currency,
        month: nextMonth,
        scopeVisibility: nextVisibility,
      }),
      categoryId: nextCategoryId,
      limitMinor: nextLimitMinor,
      currency,
      month: nextMonth,
      scopeVisibility: nextVisibility,
    };
    nextActionPayload.categoryId = nextBudget.categoryId;
    nextActionPayload.limitMinor = nextBudget.limitMinor;
    nextActionPayload.currency = nextBudget.currency;
    nextActionPayload.month = nextBudget.month;
    return {
      ...proposal,
      visibility: nextVisibility,
      budgetProposal: nextBudget,
      actionPayload: nextActionPayload,
    };
  }

  if (proposal.proposalKind === "propose_goal") {
    const currency = draft.currency || baseCurrency;
    const parsedTarget = parseLocaleDecimalToMinor(
      draft.targetDecimal,
      currency,
    );
    const nextTargetMinor =
      parsedTarget !== null && parsedTarget > 0n
        ? parsedTarget.toString(10)
        : (proposal.goalProposal?.targetMinor ?? "0");
    const nextName =
      draft.goalName.trim() || proposal.goalProposal?.name || "";
    const nextTargetOn = ISO_DAY_RE.test(draft.targetOn.trim())
      ? draft.targetOn.trim()
      : (proposal.goalProposal?.targetOn ?? null);
    const nextNotes = draft.notes.trim() || null;
    const nextGoal = {
      ...(proposal.goalProposal ?? {
        name: nextName,
        targetMinor: nextTargetMinor,
        currency,
        targetOn: nextTargetOn,
        notes: nextNotes,
        scopeVisibility: nextVisibility,
      }),
      name: nextName,
      targetMinor: nextTargetMinor,
      currency,
      targetOn: nextTargetOn,
      notes: nextNotes,
      scopeVisibility: nextVisibility,
    };
    nextActionPayload.name = nextGoal.name;
    nextActionPayload.targetMinor = nextGoal.targetMinor;
    nextActionPayload.currency = nextGoal.currency;
    nextActionPayload.targetOn = nextGoal.targetOn;
    nextActionPayload.notes = nextGoal.notes;
    return {
      ...proposal,
      visibility: nextVisibility,
      goalProposal: nextGoal,
      actionPayload: nextActionPayload,
    };
  }

  return {
    ...proposal,
    visibility: nextVisibility,
    actionPayload: nextActionPayload,
  };
}

export function ActionPreviewCard({
  proposal,
  locale,
  baseCurrency,
  view = "all",
  workspaceKind = "personal",
  canWrite,
  referenceData = EMPTY_TRESO_REFERENCE_DATA,
  categoryNameById: externalCategoryNameById,
  receiptMeta,
  initialErrorState = null,
  compact = false,
  onBeginEdit,
  onApproved,
  onRejected,
  onEdit,
  onNavigate,
  onRefresh,
}: ActionPreviewCardProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked } = usePrivacyMode();
  const fmtLocale = getFormattingLocale(locale);

  const [draft, setDraft] = React.useState<ActionDraftState>(() =>
    createInitialActionDraft(proposal, baseCurrency, fmtLocale, referenceData),
  );
  const [busyAction, setBusyAction] = React.useState<
    "approve" | "reject" | null
  >(null);
  const [errorState, setErrorState] =
    React.useState<ProposalActionErrorState | null>(initialErrorState);
  const [justApproved, setJustApproved] = React.useState(false);
  const [privacyRevealed, setPrivacyRevealed] = React.useState(false);

  // Always re-mask when Privacy Mode toggles, proposal changes, view changes, or session resets
  React.useEffect(() => {
    setPrivacyRevealed(false);
  }, [masked, proposal.id, proposal.revision, view]);

  React.useEffect(() => {
    const resetReveal = () => setPrivacyRevealed(false);
    const unsubClear = subscribeSessionClear(resetReveal);
    const unsubUser = subscribeSessionUserChange(resetReveal);
    return () => {
      unsubClear();
      unsubUser();
    };
  }, []);

  const hasMonetaryContent = isMonetaryProposalKind(proposal.proposalKind);
  const isPrivacyHidden = masked && !privacyRevealed;
  const confirmBlockedByPrivacy = isPrivacyHidden && hasMonetaryContent;

  // CSP-safe receipt preview state (STRICTLY data: URL or PDF indicator — NEVER blob:)
  const initialSafeThumb = sanitizeSafeImageDataUrl(
    receiptMeta?.thumbnailDataUrl,
  );
  const isInitialPdf =
    receiptMeta?.mimeType?.toLowerCase().includes("pdf") === true;

  const [fetchedThumbUrl, setFetchedThumbUrl] = React.useState<string | null>(
    null,
  );
  const [fetchedIsPdf, setFetchedIsPdf] = React.useState<boolean>(false);

  React.useEffect(() => {
    setDraft(
      createInitialActionDraft(proposal, baseCurrency, fmtLocale, referenceData),
    );
  }, [proposal.id, proposal.revision, baseCurrency, fmtLocale]);

  React.useEffect(() => {
    if (
      proposal.proposalKind !== "propose_receipt_commit" ||
      !proposal.stagedDocumentId ||
      initialSafeThumb ||
      isInitialPdf
    ) {
      return;
    }
    const controller = new AbortController();
    let mounted = true;
    void fetchStagedDocumentDataUrl(proposal.stagedDocumentId, {
      signal: controller.signal,
    }).then((res) => {
      if (!mounted) return;
      if (res.kind === "image") {
        setFetchedThumbUrl(sanitizeSafeImageDataUrl(res.dataUrl));
        setFetchedIsPdf(false);
      } else if (res.kind === "pdf") {
        setFetchedThumbUrl(null);
        setFetchedIsPdf(true);
      }
    });
    return () => {
      mounted = false;
      controller.abort();
    };
  }, [
    proposal.proposalKind,
    proposal.stagedDocumentId,
    initialSafeThumb,
    isInitialPdf,
  ]);

  const accountNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of referenceData.accounts) {
      map.set(acc.id, acc.name);
    }
    return map;
  }, [referenceData.accounts]);

  const accountCurrencyById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of referenceData.accounts) {
      map.set(acc.id, acc.currency);
    }
    return map;
  }, [referenceData.accounts]);

  const accountVisibilityById = React.useMemo(() => {
    const map = new Map<string, Visibility>();
    for (const acc of referenceData.accounts) {
      map.set(acc.id, acc.visibility);
    }
    return map;
  }, [referenceData.accounts]);

  const categoryNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    if (externalCategoryNameById) {
      for (const [k, v] of externalCategoryNameById) {
        map.set(k, v);
      }
    }
    for (const cat of referenceData.categories) {
      map.set(cat.id, cat.name);
    }
    return map;
  }, [externalCategoryNameById, referenceData.categories]);

  const tagNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const tg of referenceData.tags) {
      map.set(tg.id, tg.name);
    }
    return map;
  }, [referenceData.tags]);

  const paymentMethodNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const pm of referenceData.paymentMethods ?? []) {
      map.set(pm.id, pm.last4 ? `${pm.label} · ${pm.last4}` : pm.label);
    }
    return map;
  }, [referenceData.paymentMethods]);

  const partyNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const party of referenceData.localParties ?? []) {
      map.set(party.id, party.alias);
    }
    return map;
  }, [referenceData.localParties]);

  const portfolioNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const pf of referenceData.portfolios ?? []) {
      map.set(pf.id, pf.name);
    }
    return map;
  }, [referenceData.portfolios]);

  const assetNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of referenceData.assets ?? []) {
      map.set(asset.id, asset.name);
    }
    return map;
  }, [referenceData.assets]);

  const expired = isProposalExpired(proposal);
  const statusKey = expired ? "expired" : proposal.status;
  const canDecide = canWrite && proposal.status === "pending" && !expired;
  const allowVisOverride =
    canDecide && isVisibilityOverrideAllowed(proposal, view, workspaceKind);

  const pinnedScopeId =
    proposal.allowVisibilityOverride === false ||
    proposal.proposalKind === "propose_receipt_commit" ||
    proposal.proposalKind === "propose_transaction_update"
      ? proposal.scopeId
      : null;

  const scopedAccounts = React.useMemo(
    () =>
      filterAccountsByScope(
        referenceData.accounts,
        draft.scopeVisibility,
        pinnedScopeId,
      ),
    [referenceData.accounts, draft.scopeVisibility, pinnedScopeId],
  );

  const categoryKindFilter =
    proposal.proposalKind === "propose_budget"
      ? "expense"
      : proposal.proposalKind === "propose_transaction" &&
          draft.txKind !== "transfer"
        ? draft.txKind
        : proposal.proposalKind === "propose_receipt_commit"
          ? "expense"
          : undefined;

  const scopedCategories = React.useMemo(
    () =>
      filterCategoriesByScope(
        referenceData.categories,
        draft.scopeVisibility,
        categoryKindFilter,
        pinnedScopeId,
      ),
    [
      referenceData.categories,
      draft.scopeVisibility,
      categoryKindFilter,
      pinnedScopeId,
    ],
  );

  const scopedTags = React.useMemo(
    () =>
      filterTagsByScope(
        referenceData.tags,
        draft.scopeVisibility,
        pinnedScopeId,
      ),
    [referenceData.tags, draft.scopeVisibility, pinnedScopeId],
  );

  const scopedPaymentMethods = React.useMemo(
    () =>
      (referenceData.paymentMethods ?? []).filter(
        (pm) =>
          !pm.archivedAt &&
          (pinnedScopeId
            ? pm.scopeId === pinnedScopeId
            : pm.visibility === draft.scopeVisibility),
      ),
    [referenceData.paymentMethods, draft.scopeVisibility, pinnedScopeId],
  );

  const scopedLocalParties = React.useMemo(
    () =>
      (referenceData.localParties ?? []).filter((p) =>
        pinnedScopeId
          ? p.scopeId === pinnedScopeId
          : p.visibility === draft.scopeVisibility,
      ),
    [referenceData.localParties, draft.scopeVisibility, pinnedScopeId],
  );

  const scopedPortfolios = React.useMemo(
    () =>
      (referenceData.portfolios ?? []).filter(
        (pf) =>
          !pf.archivedAt &&
          (pinnedScopeId
            ? pf.scopeId === pinnedScopeId
            : pf.visibility === draft.scopeVisibility),
      ),
    [referenceData.portfolios, draft.scopeVisibility, pinnedScopeId],
  );

  const scopedAssets = React.useMemo(
    () =>
      (referenceData.assets ?? []).filter(
        (a) =>
          !a.archivedAt &&
          (pinnedScopeId
            ? a.scopeId === pinnedScopeId
            : a.visibility === draft.scopeVisibility),
      ),
    [referenceData.assets, draft.scopeVisibility, pinnedScopeId],
  );

  const initialDraft = React.useMemo(
    () =>
      createInitialActionDraft(
        proposal,
        baseCurrency,
        fmtLocale,
        referenceData,
      ),
    [proposal.id, proposal.revision, baseCurrency, fmtLocale],
  );

  const changedFields = React.useMemo(
    () =>
      canDecide
        ? detectChangedDraftFields(proposal.proposalKind, initialDraft, draft)
        : new Set<string>(),
    [canDecide, proposal.proposalKind, initialDraft, draft],
  );

  const liveValidation = React.useMemo<BuildOverridesResult>(
    () =>
      canDecide
        ? buildApprovalOverrides(proposal, draft, baseCurrency, referenceData, {
            view,
            workspaceKind,
          })
        : { ok: true, overrides: {} },
    [canDecide, proposal, draft, baseCurrency, referenceData, view, workspaceKind],
  );

  const liveImpact = React.useMemo(
    () =>
      resolveLiveImpactSummary({
        proposal,
        draft,
        canDecide,
        liveValidation,
        baseCurrency,
        fmtLocale,
        accountNameById,
        accountCurrencyById,
        accountVisibilityById,
        categoryNameById,
        tagNameById,
        paymentMethodNameById,
        partyNameById,
        portfolioNameById,
        assetNameById,
      }),
    [
      proposal,
      draft,
      canDecide,
      liveValidation,
      baseCurrency,
      fmtLocale,
      accountNameById,
      accountCurrencyById,
      accountVisibilityById,
      categoryNameById,
      tagNameById,
      paymentMethodNameById,
      partyNameById,
      portfolioNameById,
      assetNameById,
    ],
  );
  const deterministicSummary = liveImpact.summary;

  const isCaution =
    proposal.highImpact === true ||
    proposal.destructiveHint === true ||
    !liveImpact.valid ||
    deterministicSummary.cautionLevel === "caution";

  const badgeVariant: "default" | "accent" | "warn" | "outline" =
    statusKey === "approved"
      ? "accent"
      : statusKey === "rejected" || statusKey === "expired"
        ? "default"
        : "warn";

  const effectiveThumbUrl = initialSafeThumb ?? fetchedThumbUrl;
  const effectiveIsPdf = isInitialPdf || fetchedIsPdf;
  const effectiveOcrUsed = draft.ocrUsed || receiptMeta?.ocrUsed === true;
  const effectiveOcrWarningCode =
    draft.ocrWarningCode ?? receiptMeta?.ocrWarningCode ?? null;
  const matchCandidates: readonly ReceiptMatchCandidateViewDto[] =
    receiptMeta?.candidates ?? [];

  const handleScopeSwitch = (nextVis: Visibility) => {
    if (!allowVisOverride) return;
    setErrorState(null);
    setDraft((prev) =>
      applyScopeVisibilityToggle(prev, nextVis, referenceData),
    );
  };

  const handleToggleTag = (tagId: string) => {
    setDraft((prev) => ({
      ...prev,
      tagIds: prev.tagIds.includes(tagId)
        ? prev.tagIds.filter((id) => id !== tagId)
        : [...prev.tagIds, tagId],
    }));
  };

  const handleConfirm = async () => {
    if (!canDecide || busyAction !== null || confirmBlockedByPrivacy) return;
    setErrorState(null);
    const built = buildApprovalOverrides(
      proposal,
      draft,
      baseCurrency,
      referenceData,
      { view, workspaceKind },
    );
    if (!built.ok) {
      setErrorState({ kind: "error", message: t(built.errorKey) });
      return;
    }

    setBusyAction("approve");
    const result = await approveProposalAndInvalidate(proposal, {
      view,
      overrides: built.overrides,
    });
    setBusyAction(null);

    if (!result.ok || !result.proposal) {
      setErrorState(
        mapProposalActionError(result, (key, opts) =>
          opts ? String(t(key, opts)) : String(t(key)),
        ),
      );
      return;
    }

    setJustApproved(true);
    onApproved?.(result.proposal);
  };

  const handleReject = async () => {
    if (!canDecide || busyAction !== null) return;
    setErrorState(null);
    setBusyAction("reject");
    const result = await rejectProposalAction(proposal);
    setBusyAction(null);
    if (!result.ok || !result.proposal) {
      setErrorState(
        mapProposalActionError(result, (key, opts) =>
          opts ? String(t(key, opts)) : String(t(key)),
        ),
      );
      return;
    }
    onRejected?.(result.proposal);
  };

  const reviewPath =
    proposal.reviewPath ?? resolveProposalEditorRoute(proposal.proposalKind);

  const selectedSourceAccount = scopedAccounts.find(
    (a) => a.id === draft.accountId,
  );
  const selectedCounterAccount = scopedAccounts.find(
    (a) => a.id === draft.counterAccountId,
  );
  const isCrossCurrencyTransfer =
    draft.txKind === "transfer" &&
    selectedSourceAccount &&
    selectedCounterAccount &&
    selectedSourceAccount.currency !== selectedCounterAccount.currency;

  const canOpenLegacyEditor =
    Boolean(onEdit) &&
    (proposal.proposalKind === "propose_rule" ||
      proposal.proposalKind === "propose_budget" ||
      proposal.proposalKind === "propose_goal");

  const diffRows: readonly DeterministicImpactDiffRowViewDto[] =
    deterministicSummary.diffRows ?? [];

  const showScopeToggle = allowVisOverride;

  const refreshSummaryText = React.useMemo(() => {
    if (
      proposal.proposalKind !== "propose_refresh_free_quotes" ||
      !proposal.appliedSummary
    ) {
      return null;
    }
    const fxCount =
      typeof proposal.appliedSummary.fxQuotesSaved === "number"
        ? proposal.appliedSummary.fxQuotesSaved
        : 0;
    const bondsCount =
      typeof proposal.appliedSummary.bondsComputed === "number"
        ? proposal.appliedSummary.bondsComputed
        : 0;
    return t("tresoAction.refreshSummary", {
      fx: fxCount,
      bonds: bondsCount,
    });
  }, [proposal.proposalKind, proposal.appliedSummary, t]);

  const fieldGridClass = compact
    ? "grid grid-cols-1 gap-2"
    : "grid grid-cols-1 gap-2 @[460px]:grid-cols-2";
  const fieldCardGridClass = compact
    ? "grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5"
    : "grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 @[460px]:grid-cols-2";
  const fieldFullSpanClass = compact ? "" : "@[460px]:col-span-2";

  return (
    <article
      data-testid={`proposal-card-${proposal.id}`}
      data-status={statusKey}
      data-proposal-kind={proposal.proposalKind}
      data-compact={compact ? "true" : "false"}
      onFocusCapture={() => {
        if (canDecide) {
          onBeginEdit?.();
        }
      }}
      className={`@container relative min-w-0 space-y-2.5 rounded-[var(--tr-radius-md)] border p-3.5 text-xs transition ${
        statusKey === "approved"
          ? "border-[var(--tr-success)]/45 bg-[var(--tr-success-soft)]/50"
          : isCaution
            ? "border-[var(--tr-warn)]/60 bg-[var(--tr-surface)] shadow-[var(--tr-elev-1)]"
            : "border-[var(--tr-border)] bg-[var(--tr-surface)] shadow-[var(--tr-elev-1)]"
      }`}
    >
      {justApproved ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center">
          <CoinGlintBurst active={justApproved} />
        </div>
      ) : null}

      {/* Header Badges + Expiration */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="accent" className="text-[10px]">
              {t(`assistant.proposalKinds.${proposal.proposalKind}`, {
                defaultValue: proposal.proposalKind,
              })}
            </Badge>
            <Badge variant={badgeVariant} className="text-[10px]">
              {t(`assistant.proposalStatus.${statusKey}`, {
                defaultValue: statusKey,
              })}
            </Badge>
            {showScopeToggle ? (
              <div
                role="group"
                aria-label={t("assistant.proposalFields.scope")}
                data-testid="proposal-scope-toggle"
                className="inline-flex rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-0.5"
              >
                <button
                  type="button"
                  data-testid="proposal-scope-private"
                  aria-pressed={draft.scopeVisibility === "private"}
                  onClick={() => handleScopeSwitch("private")}
                  className={`min-h-[44px] rounded-full px-3 py-1 text-xs font-semibold transition md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px] ${
                    draft.scopeVisibility === "private"
                      ? "bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                      : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                  }`}
                >
                  {t("viewSwitcher.mine")}
                </button>
                <button
                  type="button"
                  data-testid="proposal-scope-shared"
                  aria-pressed={draft.scopeVisibility === "shared"}
                  onClick={() => handleScopeSwitch("shared")}
                  className={`min-h-[44px] rounded-full px-3 py-1 text-xs font-semibold transition md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px] ${
                    draft.scopeVisibility === "shared"
                      ? "bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                      : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                  }`}
                >
                  {t("viewSwitcher.ours")}
                </button>
              </div>
            ) : (
              <Badge variant="outline" className="text-[10px]">
                {draft.scopeVisibility === "shared"
                  ? t("assistant.proposalFields.scopeShared")
                  : t("assistant.proposalFields.scopePrivate")}
              </Badge>
            )}
          </div>
          <h3 className="break-words text-sm font-semibold leading-snug text-[var(--tr-fg)]">
            {isPrivacyHidden && hasMonetaryContent
              ? redactMonetaryTextForPrivacy(proposal.title)
              : proposal.title}
          </h3>
        </div>

        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--tr-fg-muted)]">
          <Clock className="h-3 w-3" aria-hidden="true" />
          <span>
            {t("assistant.proposalFields.expiresAt", {
              time: formatDateTimeDisplay(proposal.expiresAt, fmtLocale),
            })}
          </span>
        </span>
      </div>

      {/* Privacy Mode conscious reveal gate for monetary proposals */}
      {masked && hasMonetaryContent ? (
        <div
          data-testid="proposal-privacy-gate"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-2.5 py-1.5 text-[11px]"
        >
          <span className="flex items-center gap-1.5 text-[var(--tr-fg-muted)]">
            {isPrivacyHidden ? (
              <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
            )}
            <span>
              {isPrivacyHidden && canDecide
                ? t("tresoPrivacy.confirmBlockedHint")
                : t("tresoPrivacy.maskedNotice")}
            </span>
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="proposal-privacy-reveal-btn"
            aria-pressed={privacyRevealed}
            onClick={() => setPrivacyRevealed((prev) => !prev)}
            className="min-h-[44px] px-2.5 text-xs md:h-7 md:min-h-0 md:px-2 md:text-[11px]"
          >
            {isPrivacyHidden ? (
              <>
                <Eye className="h-3 w-3" aria-hidden="true" />
                <span>{t("tresoPrivacy.revealAction")}</span>
              </>
            ) : (
              <>
                <EyeOff className="h-3 w-3" aria-hidden="true" />
                <span>{t("tresoPrivacy.hideAction")}</span>
              </>
            )}
          </Button>
        </div>
      ) : null}

      {/* OWASP ASI09 Caution Banner when highImpact || destructiveHint */}
      {isCaution ? (
        <div
          data-testid="proposal-caution-banner"
          role="note"
          className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/50 bg-[var(--tr-warn-soft)] px-2.5 py-2 text-[11px] font-medium text-[var(--tr-warn-fg)]"
        >
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-warn)]" aria-hidden="true" />
          <span>{t("tresoAction.cautionBanner")}</span>
        </div>
      ) : null}

      {/* OWASP ASI09 Live Deterministic Impact Header — ALWAYS ABOVE LLM rationale */}
      <section
        data-testid="proposal-deterministic-impact"
        aria-label={t("tresoAction.deterministicImpactLabel")}
        className={`space-y-1.5 rounded-[var(--tr-radius-sm)] border p-2.5 ${
          !liveImpact.valid
            ? "border-[var(--tr-danger)]/50 bg-[var(--tr-danger-soft)]/35"
            : "border-[var(--tr-accent)]/35 bg-[var(--tr-accent-soft)]/30"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--tr-accent-soft-fg)]">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t("tresoAction.deterministicImpactLabel")}</span>
          </div>
          {canDecide && changedFields.size > 0 ? (
            <Badge
              variant="warn"
              data-testid="proposal-modified-badge"
              className="text-[10px]"
            >
              {t("tresoAction.modifiedBadge")}
            </Badge>
          ) : null}
        </div>
        {!liveImpact.valid ? (
          <div
            role="alert"
            data-testid="proposal-impact-invalid"
            className="space-y-0.5 text-xs text-[var(--tr-danger)]"
          >
            <p className="font-semibold">
              {t(liveImpact.validationErrorKey ?? "tresoAction.validation.amountRequired")}
            </p>
            <p className="text-[11px] opacity-90">
              {t("tresoAction.invalidDraftSummary")}
            </p>
          </div>
        ) : (
          <>
            <p
              data-testid={
                isPrivacyHidden && hasMonetaryContent
                  ? "proposal-impact-masked"
                  : "proposal-impact-headline"
              }
              className="break-words text-sm font-bold leading-snug text-[var(--tr-fg)]"
            >
              {isPrivacyHidden && hasMonetaryContent
                ? PRIVACY_MASK_TEXT
                : deterministicSummary.headline}
            </p>
            {deterministicSummary.chips.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {deterministicSummary.chips.map((chip, idx) => {
                  const structuredChip = deterministicSummary.chipItems?.[idx];
                  const isSensitiveChip = structuredChip
                    ? structuredChip.sensitive
                    : chipContainsSensitiveAmount(chip);
                  const maskedChip =
                    isPrivacyHidden && hasMonetaryContent && isSensitiveChip;
                  return (
                    <span
                      key={`${chip}-${idx}`}
                      data-sensitive={isSensitiveChip ? "true" : undefined}
                      className="inline-flex max-w-full items-center truncate rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--tr-fg)]"
                    >
                      {maskedChip ? PRIVACY_MASK_TEXT : chip}
                    </span>
                  );
                })}
              </div>
            ) : null}
          </>
        )}

        {/* Before -> After Diff Table for propose_transaction_update */}
        {liveImpact.valid && diffRows.length > 0 ? (
          <div
            data-testid="proposal-diff-table"
            className="mt-2 overflow-x-auto rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)]"
          >
            <table className="w-full border-collapse text-left text-[11px]">
              <thead>
                <tr className="border-b border-[var(--tr-border)] bg-[var(--tr-surface-2)] text-[var(--tr-fg-subtle)]">
                  <th className="px-2 py-1 font-medium">
                    {t("tresoAction.diffField")}
                  </th>
                  <th className="px-2 py-1 font-medium">
                    {t("tresoAction.diffBefore")}
                  </th>
                  <th className="px-2 py-1 font-medium">
                    {t("tresoAction.diffAfter")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {diffRows.map((row) => {
                  const maskRow =
                    isPrivacyHidden &&
                    hasMonetaryContent &&
                    (row.sensitive === true ||
                      row.field.toLowerCase().includes("amount") ||
                      row.field.toLowerCase().includes("total") ||
                      chipContainsSensitiveAmount(row.before) ||
                      chipContainsSensitiveAmount(row.after));
                  return (
                    <tr
                      key={row.field}
                      className="border-b border-[var(--tr-border)] last:border-b-0"
                    >
                      <td className="px-2 py-1 font-medium text-[var(--tr-fg-muted)]">
                        {row.label}
                      </td>
                      <td className="px-2 py-1 text-[var(--tr-fg-subtle)] line-through">
                        {maskRow ? PRIVACY_MASK_TEXT : row.before}
                      </td>
                      <td className="px-2 py-1 font-semibold text-[var(--tr-fg)]">
                        {maskRow ? PRIVACY_MASK_TEXT : row.after}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      {/* Secondary LLM Rationale Note (strictly BELOW deterministic impact) */}
      <p
        data-testid="proposal-rationale"
        className="break-words text-[11px] leading-relaxed text-[var(--tr-fg-muted)]"
      >
        <span className="font-medium text-[var(--tr-fg-subtle)]">
          {t("assistant.proposalFields.rationale")}:{" "}
        </span>
        {isPrivacyHidden && hasMonetaryContent
          ? redactMonetaryTextForPrivacy(proposal.rationale)
          : proposal.rationale}
      </p>

      {/* Optional affectedCount line (strictly omitted when null) */}
      {proposal.affectedCount !== null &&
      proposal.affectedCount !== undefined ? (
        <p
          data-testid="proposal-affected-count"
          className="inline-flex items-center gap-1.5 rounded-[var(--tr-radius-xs)] bg-[var(--tr-accent-soft)]/60 px-2 py-1 text-[11px] font-semibold text-[var(--tr-accent-soft-fg)]"
        >
          <span>
            {t("tresoProposal.affectedCount", {
              count: proposal.affectedCount,
            })}
          </span>
        </p>
      ) : null}

      {/* ===================================================================== */}
      {/* Receipt Preview & 3-Way Commit Mode (propose_receipt_commit)          */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_receipt_commit" ? (
        <div className="space-y-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5">
          {/* CSP-safe thumbnail (data: URL ONLY) or PDF badge + OCR status */}
          <div className="flex items-center gap-2.5">
            {isPrivacyHidden ? (
              <div
                data-testid="receipt-thumbnail-masked"
                title={t("tresoPrivacy.receiptThumbnailHidden")}
                className="flex h-14 w-14 shrink-0 flex-col items-center justify-center gap-0.5 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
              >
                <EyeOff className="h-4 w-4" aria-hidden="true" />
                <span className="text-[9px] font-semibold">
                  {PRIVACY_MASK_TEXT}
                </span>
              </div>
            ) : effectiveThumbUrl ? (
              <img
                data-testid="receipt-thumbnail"
                src={effectiveThumbUrl}
                alt={t("tresoAction.receipt.thumbnailAlt")}
                className="h-14 w-14 shrink-0 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] object-cover"
              />
            ) : effectiveIsPdf ? (
              <div
                data-testid="receipt-pdf-badge"
                className="flex h-14 w-14 shrink-0 flex-col items-center justify-center gap-0.5 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-accent)]"
              >
                <FileText className="h-5 w-5" aria-hidden="true" />
                <span className="text-[9px] font-bold">PDF</span>
              </div>
            ) : (
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]">
                <Receipt className="h-5 w-5" aria-hidden="true" />
              </div>
            )}

            <div className="min-w-0 flex-1 space-y-1">
              {receiptMeta?.originalFilename ? (
                <p className="truncate text-xs font-medium text-[var(--tr-fg)]">
                  {isPrivacyHidden
                    ? t("tresoPrivacy.attachmentHidden")
                    : receiptMeta.originalFilename}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-1">
                <Badge
                  variant={effectiveOcrUsed ? "accent" : "outline"}
                  className="text-[10px]"
                >
                  {effectiveOcrUsed
                    ? t("tresoAction.receipt.ocrBadgeActive")
                    : t("tresoAction.receipt.ocrBadgeLocal")}
                </Badge>
              </div>
            </div>
          </div>

          {effectiveOcrWarningCode ? (
            <div
              role="status"
              data-testid="receipt-ocr-fallback-banner"
              className="flex items-start gap-1.5 rounded-[var(--tr-radius-xs)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] px-2 py-1.5 text-[11px] text-[var(--tr-warn-fg)]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-warn)]" aria-hidden="true" />
              <span>{t("tresoAction.receipt.ocrFallbackNotice")}</span>
            </div>
          ) : null}

          {/* 3-Way Segmented Commit Mode Toggle */}
          {canDecide ? (
            <div
              role="group"
              aria-label={t("tresoAction.receipt.commitModeLabel")}
              className={
                compact
                  ? "grid grid-cols-1 gap-1.5"
                  : "grid grid-cols-1 gap-1 @[460px]:grid-cols-3"
              }
            >
              {(
                [
                  "create_transaction",
                  "link_existing",
                  "archive_only",
                ] as const
              ).map((mode) => {
                const active = draft.commitMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    data-testid={`receipt-commit-mode-${mode}`}
                    aria-pressed={active}
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        commitMode: mode,
                        linkTransactionId:
                          mode === "link_existing" &&
                          !prev.linkTransactionId &&
                          matchCandidates[0]
                            ? matchCandidates[0].transactionId
                            : prev.linkTransactionId,
                      }))
                    }
                    className={`min-h-[44px] rounded-[var(--tr-radius-xs)] border px-2 py-1.5 text-[11px] font-semibold transition md:min-h-[34px] ${
                      active
                        ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                        : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {t(`tresoAction.receipt.modes.${mode}`)}
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Mode-Specific Editable Receipt Fields */}
          {canDecide ? (
            <div className={fieldGridClass}>
              {draft.commitMode === "link_existing" ? (
                <div className={`space-y-1 ${fieldFullSpanClass}`}>
                  <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                    {t("tresoAction.receipt.linkTransactionLabel")}
                  </label>
                  {matchCandidates.length > 0 ? (
                    <Select
                      value={draft.linkTransactionId || SELECT_NONE_SENTINEL}
                      onValueChange={(val) =>
                        setDraft((prev) => ({
                          ...prev,
                          linkTransactionId:
                            val === SELECT_NONE_SENTINEL ? "" : val,
                        }))
                      }
                    >
                      <SelectTrigger
                        data-testid="receipt-link-tx-select"
                        aria-label={t("tresoAction.receipt.linkTransactionLabel")}
                      >
                        <SelectValue
                          placeholder={t(
                            "tresoAction.receipt.linkTransactionPlaceholder",
                          )}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SELECT_NONE_SENTINEL}>
                          {t("tresoAction.receipt.linkTransactionPlaceholder")}
                        </SelectItem>
                        {matchCandidates.map((cand) => (
                          <SelectItem
                            key={cand.transactionId}
                            value={cand.transactionId}
                          >
                            {`${cand.bookedOn} · ${cand.payee || cand.title || t("pickers.transactionUntitled")} · ${
                              isPrivacyHidden
                                ? PRIVACY_MASK_TEXT
                                : formatMinorSafe(
                                    cand.amountMinor,
                                    cand.currency,
                                    fmtLocale,
                                  )
                            }`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="flex items-center gap-1.5 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 text-[11px] text-[var(--tr-fg-muted)]">
                      <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("tresoAction.receipt.noCandidatesHint")}</span>
                    </p>
                  )}
                </div>
              ) : null}

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("suggestions.receipt.vendorLabel")}
                </label>
                <input
                  type="text"
                  data-testid="proposal-input-vendor"
                  value={draft.vendor}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, vendor: e.target.value }))
                  }
                  placeholder={t("suggestions.receipt.vendorPlaceholder")}
                  aria-label={t("suggestions.receipt.vendorLabel")}
                  className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("suggestions.receipt.totalLabel")} ({draft.currency})
                  {changedFields.has("totalDecimal") ? (
                    <span className="ml-1 text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]">
                      · {t("tresoAction.fieldModifiedTag")}
                    </span>
                  ) : null}
                </label>
                {isPrivacyHidden ? (
                  <div
                    data-testid="proposal-masked-total"
                    className="flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]"
                  >
                    {PRIVACY_MASK_TEXT}
                  </div>
                ) : (
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid="proposal-input-total"
                    value={draft.totalDecimal}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        totalDecimal: e.target.value,
                      }))
                    }
                    onBlur={(e) => {
                      const formatted = normalizeAmountDecimalForLocale(
                        e.target.value,
                        draft.currency || baseCurrency,
                        fmtLocale,
                      );
                      if (formatted !== e.target.value) {
                        setDraft((prev) => ({ ...prev, totalDecimal: formatted }));
                      }
                    }}
                    placeholder={
                      masked
                        ? t("tresoPrivacy.amountPlaceholderNeutral")
                        : formatDecimalForInput(
                            t("quickEntry.amountPlaceholder"),
                            fmtLocale,
                          )
                    }
                    aria-label={t("suggestions.receipt.totalLabel")}
                    className={`min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px] ${
                      changedFields.has("totalDecimal")
                        ? "border-[var(--tr-accent)]"
                        : "border-[var(--tr-border)]"
                    }`}
                  />
                )}
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("suggestions.receipt.dayLabel")}
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="\d{4}-\d{2}-\d{2}"
                  placeholder="YYYY-MM-DD"
                  maxLength={10}
                  data-testid="proposal-input-date"
                  value={draft.bookedOn}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, bookedOn: e.target.value }))
                  }
                  aria-label={t("suggestions.receipt.dayLabel")}
                  className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]"
                />
              </div>

              {draft.commitMode === "create_transaction" ? (
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                    {t("quickEntry.accountLabel")}
                  </label>
                  <Select
                    value={draft.accountId || SELECT_NONE_SENTINEL}
                    onValueChange={(val) =>
                      setDraft((prev) => ({
                        ...prev,
                        accountId: val === SELECT_NONE_SENTINEL ? "" : val,
                      }))
                    }
                  >
                    <SelectTrigger
                      data-testid="proposal-select-account"
                      aria-label={t("quickEntry.accountLabel")}
                    >
                      <SelectValue
                        placeholder={t("tresoAction.pickAccount")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_NONE_SENTINEL}>
                        {t("tresoAction.pickAccount")}
                      </SelectItem>
                      {scopedAccounts.map((acc) => (
                        <SelectItem key={acc.id} value={acc.id}>
                          {`${acc.name} (${acc.currency})`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.categoryLabel")}
                </label>
                <Select
                  value={draft.categoryId || SELECT_NONE_SENTINEL}
                  onValueChange={(val) =>
                    setDraft((prev) => ({
                      ...prev,
                      categoryId: val === SELECT_NONE_SENTINEL ? "" : val,
                    }))
                  }
                >
                  <SelectTrigger
                    data-testid="proposal-select-category"
                    aria-label={t("quickEntry.categoryLabel")}
                  >
                    <SelectValue
                      placeholder={t("quickEntry.uncategorized")}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE_SENTINEL}>
                      {t("quickEntry.uncategorized")}
                    </SelectItem>
                    {scopedCategories.map((cat) => (
                      <SelectItem key={cat.id} value={cat.id}>
                        {cat.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("tresoAction.receipt.docTypeLabel")}
                </label>
                <Select
                  value={draft.docType}
                  onValueChange={(val) =>
                    setDraft((prev) => ({
                      ...prev,
                      docType:
                        val === "invoice" || val === "bill" ? val : "receipt",
                    }))
                  }
                >
                  <SelectTrigger aria-label={t("tresoAction.receipt.docTypeLabel")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="receipt">
                      {t("tresoAction.receipt.docTypes.receipt")}
                    </SelectItem>
                    <SelectItem value="invoice">
                      {t("tresoAction.receipt.docTypes.invoice")}
                    </SelectItem>
                    <SelectItem value="bill">
                      {t("tresoAction.receipt.docTypes.bill")}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("tresoAction.receipt.warrantyMonthsLabel")}
                </label>
                <input
                  type="number"
                  min={0}
                  max={240}
                  value={draft.warrantyMonths}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      warrantyMonths: e.target.value,
                    }))
                  }
                  placeholder={t("tresoAction.receipt.warrantyPlaceholder")}
                  aria-label={t("tresoAction.receipt.warrantyMonthsLabel")}
                  className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]"
                />
              </div>
            </div>
          ) : null}

          {/* Collapsible Extracted Line Items */}
          {draft.items.length > 0 ? (
            <details
              data-testid="receipt-line-items"
              className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-[11px]"
            >
              <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-[var(--tr-fg-muted)] md:min-h-[28px]">
                {t("suggestions.receipt.itemsHeading", {
                  count: draft.items.length,
                })}
              </summary>
              <ul className="mt-2 space-y-1">
                {draft.items.map((item, idx) => (
                  <li
                    key={`${item.label}-${idx}`}
                    className="flex items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-1 first:border-t-0 first:pt-0"
                  >
                    <span className="min-w-0 truncate text-[var(--tr-fg)]">
                      {item.label}
                      {item.categoryId && categoryNameById.has(item.categoryId)
                        ? ` · ${categoryNameById.get(item.categoryId)}`
                        : ""}
                    </span>
                    <span className="shrink-0 font-mono font-medium text-[var(--tr-fg)]">
                      {isPrivacyHidden ? (
                        PRIVACY_MASK_TEXT
                      ) : /^-?\d+$/.test(item.totalMinor.trim()) ? (
                        <MoneyAmount
                          minor={BigInt(item.totalMinor)}
                          currency={draft.currency}
                          locale={fmtLocale}
                          privacyMasked={isPrivacyHidden}
                        />
                      ) : (
                        formatMinorSafe(item.totalMinor, draft.currency, fmtLocale)
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Inline Controls: propose_transaction                                  */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_transaction" && canDecide ? (
        <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5">
          <div
            role="group"
            aria-label={t("tresoAction.transactionKindLabel")}
            className="grid grid-cols-3 gap-1"
          >
            {(["expense", "income", "transfer"] as const).map((txK) => (
              <button
                key={txK}
                type="button"
                aria-pressed={draft.txKind === txK}
                onClick={() =>
                  setDraft((prev) => applyTransactionKindChange(prev, txK))
                }
                className={`min-h-[44px] rounded-[var(--tr-radius-xs)] border px-2 py-1 text-xs font-semibold transition md:min-h-[30px] md:text-[11px] ${
                  draft.txKind === txK
                    ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                    : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
                }`}
              >
                {t(`tresoAction.txKinds.${txK}`)}
              </button>
            ))}
          </div>

          <div className={fieldGridClass}>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.amountLabel")} (
                {selectedSourceAccount?.currency ?? draft.currency})
                {changedFields.has("amountDecimal") ? (
                  <span className="ml-1 text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]">
                    · {t("tresoAction.fieldModifiedTag")}
                  </span>
                ) : null}
              </label>
              {isPrivacyHidden ? (
                <div
                  data-testid="proposal-masked-amount"
                  className="flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]"
                >
                  {PRIVACY_MASK_TEXT}
                </div>
              ) : (
                <input
                  type="text"
                  inputMode="decimal"
                  data-testid="proposal-input-amount"
                  value={draft.amountDecimal}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      amountDecimal: e.target.value,
                    }))
                  }
                  onBlur={(e) => {
                    const formatted = normalizeAmountDecimalForLocale(
                      e.target.value,
                      selectedSourceAccount?.currency ?? draft.currency ?? baseCurrency,
                      fmtLocale,
                    );
                    if (formatted !== e.target.value) {
                      setDraft((prev) => ({ ...prev, amountDecimal: formatted }));
                    }
                  }}
                  placeholder={
                    masked
                      ? t("tresoPrivacy.amountPlaceholderNeutral")
                      : formatDecimalForInput(
                          t("quickEntry.amountPlaceholder"),
                          fmtLocale,
                        )
                  }
                  aria-label={t("quickEntry.amountLabel")}
                  className={`min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px] ${
                    changedFields.has("amountDecimal")
                      ? "border-[var(--tr-accent)]"
                      : "border-[var(--tr-border)]"
                  }`}
                />
              )}
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.dateLabel")}
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{4}-\d{2}-\d{2}"
                placeholder="YYYY-MM-DD"
                maxLength={10}
                data-testid="proposal-input-date"
                value={draft.bookedOn}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, bookedOn: e.target.value }))
                }
                aria-label={t("quickEntry.dateLabel")}
                className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {draft.txKind === "transfer"
                  ? t("tresoAction.fromAccountLabel")
                  : t("quickEntry.accountLabel")}
              </label>
              <Select
                value={draft.accountId || SELECT_NONE_SENTINEL}
                onValueChange={(val) =>
                  setDraft((prev) => ({
                    ...prev,
                    accountId: val === SELECT_NONE_SENTINEL ? "" : val,
                  }))
                }
              >
                <SelectTrigger
                  data-testid="proposal-select-account"
                  aria-label={t("quickEntry.accountLabel")}
                >
                  <SelectValue placeholder={t("tresoAction.pickAccount")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SELECT_NONE_SENTINEL}>
                    {t("tresoAction.pickAccount")}
                  </SelectItem>
                  {scopedAccounts.map((acc) => (
                    <SelectItem key={acc.id} value={acc.id}>
                      {`${acc.name} (${acc.currency})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {draft.txKind === "transfer" ? (
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("tresoAction.toAccountLabel")}
                </label>
                <Select
                  value={draft.counterAccountId || SELECT_NONE_SENTINEL}
                  onValueChange={(val) =>
                    setDraft((prev) => ({
                      ...prev,
                      counterAccountId: val === SELECT_NONE_SENTINEL ? "" : val,
                    }))
                  }
                >
                  <SelectTrigger
                    data-testid="proposal-select-counter-account"
                    aria-label={t("tresoAction.toAccountLabel")}
                  >
                    <SelectValue placeholder={t("tresoAction.pickAccount")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE_SENTINEL}>
                      {t("tresoAction.pickAccount")}
                    </SelectItem>
                    {scopedAccounts
                      .filter((acc) => acc.id !== draft.accountId)
                      .map((acc) => (
                        <SelectItem key={acc.id} value={acc.id}>
                          {`${acc.name} (${acc.currency})`}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.categoryLabel")}
                </label>
                <Select
                  value={draft.categoryId || SELECT_NONE_SENTINEL}
                  onValueChange={(val) =>
                    setDraft((prev) => ({
                      ...prev,
                      categoryId: val === SELECT_NONE_SENTINEL ? "" : val,
                    }))
                  }
                >
                  <SelectTrigger
                    data-testid="proposal-select-category"
                    aria-label={t("quickEntry.categoryLabel")}
                  >
                    <SelectValue placeholder={t("quickEntry.uncategorized")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE_SENTINEL}>
                      {t("quickEntry.uncategorized")}
                    </SelectItem>
                    {scopedCategories.map((cat) => (
                      <SelectItem key={cat.id} value={cat.id}>
                        {cat.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {isCrossCurrencyTransfer ? (
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("tresoAction.counterAmountLabel")} (
                  {selectedCounterAccount.currency})
                  {changedFields.has("counterAmountDecimal") ? (
                    <span className="ml-1 text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]">
                      · {t("tresoAction.fieldModifiedTag")}
                    </span>
                  ) : null}
                </label>
                {isPrivacyHidden ? (
                  <div
                    data-testid="proposal-masked-counter-amount"
                    className="flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]"
                  >
                    {PRIVACY_MASK_TEXT}
                  </div>
                ) : (
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid="proposal-input-counter-amount"
                    value={draft.counterAmountDecimal}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        counterAmountDecimal: e.target.value,
                      }))
                    }
                    onBlur={(e) => {
                      const formatted = normalizeAmountDecimalForLocale(
                        e.target.value,
                        selectedCounterAccount.currency || baseCurrency,
                        fmtLocale,
                      );
                      if (formatted !== e.target.value) {
                        setDraft((prev) => ({
                          ...prev,
                          counterAmountDecimal: formatted,
                        }));
                      }
                    }}
                    placeholder={
                      masked
                        ? t("tresoPrivacy.amountPlaceholderNeutral")
                        : formatDecimalForInput(
                            t("quickEntry.amountPlaceholder"),
                            fmtLocale,
                          )
                    }
                    aria-label={t("tresoAction.counterAmountLabel")}
                    className={`min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px] ${
                      changedFields.has("counterAmountDecimal")
                        ? "border-[var(--tr-accent)]"
                        : "border-[var(--tr-border)]"
                    }`}
                  />
                )}
              </div>
            ) : null}

            {draft.txKind !== "transfer" ? (
              <div className={`space-y-1 ${fieldFullSpanClass}`}>
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.payeeLabel")}
                </label>
                <input
                  type="text"
                  data-testid="proposal-input-payee"
                  value={draft.payee}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, payee: e.target.value }))
                  }
                  placeholder={t("quickEntry.payeePlaceholder")}
                  aria-label={t("quickEntry.payeeLabel")}
                  className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]"
                />
              </div>
            ) : null}
          </div>

          {scopedTags.length > 0 ? (
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.tagsButton")}
              </span>
              <div className="flex flex-wrap gap-1">
                {scopedTags.map((tg) => {
                  const selected = draft.tagIds.includes(tg.id);
                  return (
                    <button
                      key={tg.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => handleToggleTag(tg.id)}
                      className={`inline-flex min-h-[44px] items-center rounded-full border px-3 py-1 text-xs font-medium transition md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px] ${
                        selected
                          ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
                      }`}
                    >
                      {tg.name}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Inline Controls: propose_transaction_update                           */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_transaction_update" && canDecide ? (
        <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5">
          <div className={fieldGridClass}>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.payeeLabel")}
              </label>
              <input
                type="text"
                data-testid="proposal-input-payee"
                value={draft.payee}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, payee: e.target.value }))
                }
                aria-label={t("quickEntry.payeeLabel")}
                className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.categoryLabel")}
              </label>
              <Select
                value={draft.categoryId || SELECT_NONE_SENTINEL}
                onValueChange={(val) =>
                  setDraft((prev) => ({
                    ...prev,
                    categoryId: val === SELECT_NONE_SENTINEL ? "" : val,
                  }))
                }
              >
                <SelectTrigger
                  data-testid="proposal-select-category"
                  aria-label={t("quickEntry.categoryLabel")}
                >
                  <SelectValue placeholder={t("quickEntry.uncategorized")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SELECT_NONE_SENTINEL}>
                    {t("quickEntry.uncategorized")}
                  </SelectItem>
                  {scopedCategories.map((cat) => (
                    <SelectItem key={cat.id} value={cat.id}>
                      {cat.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.dateLabel")}
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{4}-\d{2}-\d{2}"
                placeholder="YYYY-MM-DD"
                maxLength={10}
                value={draft.bookedOn}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, bookedOn: e.target.value }))
                }
                aria-label={t("quickEntry.dateLabel")}
                className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.noteLabel")}
              </label>
              <input
                type="text"
                value={draft.transactionTitle}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    transactionTitle: e.target.value,
                  }))
                }
                aria-label={t("quickEntry.noteLabel")}
                className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]"
              />
            </div>
          </div>

          {scopedTags.length > 0 ? (
            <div className="space-y-1" data-testid="proposal-update-tags">
              <span className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.tagsButton")}
              </span>
              <div className="flex flex-wrap gap-1">
                {scopedTags.map((tg) => {
                  const selected = draft.tagIds.includes(tg.id);
                  return (
                    <button
                      key={tg.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => handleToggleTag(tg.id)}
                      className={`inline-flex min-h-[44px] items-center rounded-full border px-3 py-1 text-xs font-medium transition md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px] ${
                        selected
                          ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
                      }`}
                    >
                      {tg.name}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Inline Controls: propose_rule                                         */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_rule" && canDecide ? (
        <div className={fieldCardGridClass}>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.pattern")}
            </label>
            <input
              type="text"
              data-testid="proposal-input-pattern"
              value={draft.pattern}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, pattern: e.target.value }))
              }
              aria-label={t("assistant.proposalFields.pattern")}
              className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]"
            />
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoProposal.categoryLabel")}
            </label>
            <Select
              value={draft.categoryId || SELECT_NONE_SENTINEL}
              onValueChange={(val) =>
                setDraft((prev) => ({
                  ...prev,
                  categoryId: val === SELECT_NONE_SENTINEL ? "" : val,
                }))
              }
            >
              <SelectTrigger
                data-testid="proposal-select-category"
                aria-label={t("tresoProposal.categoryLabel")}
              >
                <SelectValue placeholder={t("pickers.selectedCategory")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_NONE_SENTINEL}>
                  {t("pickers.selectedCategory")}
                </SelectItem>
                {scopedCategories.map((cat) => (
                  <SelectItem key={cat.id} value={cat.id}>
                    {cat.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Inline Controls: propose_budget                                       */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_budget" && canDecide ? (
        <div className={fieldCardGridClass}>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.limit")} ({draft.currency})
              {changedFields.has("limitDecimal") ? (
                <span className="ml-1 text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]">
                  · {t("tresoAction.fieldModifiedTag")}
                </span>
              ) : null}
            </label>
            {isPrivacyHidden ? (
              <div
                data-testid="proposal-masked-limit"
                className="flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]"
              >
                {PRIVACY_MASK_TEXT}
              </div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                data-testid="proposal-input-limit"
                value={draft.limitDecimal}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, limitDecimal: e.target.value }))
                }
                onBlur={(e) => {
                  const formatted = normalizeAmountDecimalForLocale(
                    e.target.value,
                    draft.currency || baseCurrency,
                    fmtLocale,
                  );
                  if (formatted !== e.target.value) {
                    setDraft((prev) => ({ ...prev, limitDecimal: formatted }));
                  }
                }}
                placeholder={
                  masked
                    ? t("tresoPrivacy.amountPlaceholderNeutral")
                    : formatDecimalForInput(
                        t("quickEntry.amountPlaceholder"),
                        fmtLocale,
                      )
                }
                aria-label={t("assistant.proposalFields.limit")}
                className={`min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px] ${
                  changedFields.has("limitDecimal")
                    ? "border-[var(--tr-accent)]"
                    : "border-[var(--tr-border)]"
                }`}
              />
            )}
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoProposal.categoryLabel")}
            </label>
            <Select
              value={draft.categoryId || SELECT_NONE_SENTINEL}
              onValueChange={(val) =>
                setDraft((prev) => ({
                  ...prev,
                  categoryId: val === SELECT_NONE_SENTINEL ? "" : val,
                }))
              }
            >
              <SelectTrigger
                data-testid="proposal-select-category"
                aria-label={t("tresoProposal.categoryLabel")}
              >
                <SelectValue placeholder={t("pickers.selectedCategory")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_NONE_SENTINEL}>
                  {t("pickers.selectedCategory")}
                </SelectItem>
                {scopedCategories.map((cat) => (
                  <SelectItem key={cat.id} value={cat.id}>
                    {cat.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Inline Controls: propose_goal                                         */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_goal" && canDecide ? (
        <div className={fieldCardGridClass}>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.goalName")}
            </label>
            <input
              type="text"
              data-testid="proposal-input-goal-name"
              value={draft.goalName}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, goalName: e.target.value }))
              }
              aria-label={t("assistant.proposalFields.goalName")}
              className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]"
            />
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.target")} ({draft.currency})
              {changedFields.has("targetDecimal") ? (
                <span className="ml-1 text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]">
                  · {t("tresoAction.fieldModifiedTag")}
                </span>
              ) : null}
            </label>
            {isPrivacyHidden ? (
              <div
                data-testid="proposal-masked-target"
                className="flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]"
              >
                {PRIVACY_MASK_TEXT}
              </div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                data-testid="proposal-input-target"
                value={draft.targetDecimal}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    targetDecimal: e.target.value,
                  }))
                }
                onBlur={(e) => {
                  const formatted = normalizeAmountDecimalForLocale(
                    e.target.value,
                    draft.currency || baseCurrency,
                    fmtLocale,
                  );
                  if (formatted !== e.target.value) {
                    setDraft((prev) => ({ ...prev, targetDecimal: formatted }));
                  }
                }}
                placeholder={
                  masked
                    ? t("tresoPrivacy.amountPlaceholderNeutral")
                    : formatDecimalForInput(
                        t("quickEntry.amountPlaceholder"),
                        fmtLocale,
                      )
                }
                aria-label={t("assistant.proposalFields.target")}
                className={`min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px] ${
                  changedFields.has("targetDecimal")
                    ? "border-[var(--tr-accent)]"
                    : "border-[var(--tr-border)]"
                }`}
              />
            )}
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.targetDate")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              pattern="\d{4}-\d{2}-\d{2}"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.targetOn}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, targetOn: e.target.value }))
              }
              aria-label={t("assistant.proposalFields.targetDate")}
              className="min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]"
            />
          </div>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* 1-Click Refresh Info: propose_refresh_free_quotes                     */}
      {/* ===================================================================== */}
      {proposal.proposalKind === "propose_refresh_free_quotes" && canDecide ? (
        <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-2 text-[11px] text-[var(--tr-fg-muted)]">
          <RefreshCw className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
          <span>{t("tresoAction.refreshHint")}</span>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Wave 2 & Wave 3 Inline Domain Controls                                */}
      {/* ===================================================================== */}
      {isWave2ProposalKind(proposal.proposalKind) && canDecide ? (
        <Wave2ActionFields
          kind={proposal.proposalKind}
          draft={draft.wave2}
          onChange={(updater) =>
            setDraft((prev) => ({
              ...prev,
              wave2: updater(prev.wave2),
            }))
          }
          isPrivacyHidden={isPrivacyHidden}
          fmtLocale={fmtLocale}
          fieldGridClass={fieldGridClass}
          fieldCardGridClass={fieldCardGridClass}
          fieldFullSpanClass={fieldFullSpanClass}
          scopedAccounts={scopedAccounts}
          scopedCategories={scopedCategories}
          scopedPaymentMethods={scopedPaymentMethods}
          scopedLocalParties={scopedLocalParties}
        />
      ) : null}

      {isWave3ProposalKind(proposal.proposalKind) && canDecide ? (
        <Wave3ActionFields
          kind={proposal.proposalKind}
          draft={draft.wave3}
          onChange={(updater) =>
            setDraft((prev) => ({
              ...prev,
              wave3: updater(prev.wave3),
            }))
          }
          isPrivacyHidden={isPrivacyHidden}
          fieldGridClass={fieldGridClass}
          fieldCardGridClass={fieldCardGridClass}
          fieldFullSpanClass={fieldFullSpanClass}
          scopedAccounts={scopedAccounts}
          scopedCategories={scopedCategories}
          scopedPortfolios={scopedPortfolios}
          scopedAssets={scopedAssets}
        />
      ) : null}

      {/* ===================================================================== */}
      {/* Inline Conflict / Cooldown / Error Banners (Zero Raw Error Codes)     */}
      {/* ===================================================================== */}
      {errorState ? (
        <div
          role="alert"
          data-testid={
            errorState.kind === "conflict"
              ? "proposal-conflict-banner"
              : errorState.kind === "cooldown"
                ? "proposal-cooldown-banner"
                : `proposal-error-${proposal.id}`
          }
          className={`flex items-start gap-1.5 rounded-[var(--tr-radius-sm)] border px-2.5 py-2 text-[11px] ${
            errorState.kind === "conflict" || errorState.kind === "cooldown"
              ? "border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
              : "border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
          }`}
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{errorState.message}</span>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* Morphed Success / Rejected / Action Buttons Footer                    */}
      {/* ===================================================================== */}
      {statusKey === "approved" ? (
        <div className="space-y-1.5">
          <div
            role="status"
            data-testid={`proposal-approved-banner-${proposal.id}`}
            className="flex flex-wrap items-center justify-between gap-2 font-semibold text-[var(--tr-success-fg)]"
          >
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("tresoProposal.approvedTitle")}</span>
            </span>
            {onNavigate ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="proposal-review-link"
                onClick={() => onNavigate(reviewPath)}
                className="min-h-[44px] px-3 text-xs md:h-7 md:min-h-0 md:px-2 md:text-[11px]"
              >
                <span>{t("tresoAction.reviewInApp")}</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
          {refreshSummaryText ? (
            <p className="flex items-center gap-1 text-[11px] text-[var(--tr-fg-muted)]">
              <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{refreshSummaryText}</span>
            </p>
          ) : null}
        </div>
      ) : statusKey === "applying" ? (
        <div
          role="status"
          data-testid={`proposal-applying-banner-${proposal.id}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)]/50 px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
        >
          <span className="inline-flex items-center gap-1.5 font-medium">
            <RefreshCw
              className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>{t("tresoAction.applyingBanner")}</span>
          </span>
          {onRefresh ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={`proposal-applying-refresh-${proposal.id}`}
              onClick={onRefresh}
              className="min-h-[44px] md:h-7 md:min-h-0"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>{t("tresoAction.applyingRefreshAction")}</span>
            </Button>
          ) : null}
        </div>
      ) : statusKey === "rejected" ? (
        <div
          role="status"
          data-testid={`proposal-rejected-banner-${proposal.id}`}
          className="flex items-center gap-1.5 text-[var(--tr-fg-muted)]"
        >
          <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("tresoProposal.rejectedTitle")}</span>
        </div>
      ) : canDecide ? (
        <div className="space-y-1.5 pt-0.5">
          {confirmBlockedByPrivacy ? (
            <p
              data-testid="proposal-privacy-confirm-blocked"
              className="text-[11px] font-medium text-[var(--tr-fg-muted)]"
            >
              {t("tresoPrivacy.confirmBlockedHint")}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={
              busyAction !== null ||
              confirmBlockedByPrivacy ||
              !liveImpact.valid
            }
            onClick={() => void handleConfirm()}
            data-testid="proposal-confirm-btn"
            className="min-h-[44px] px-3 text-xs md:min-h-[34px] md:px-2.5"
          >
            <span
              data-testid={`proposal-approve-${proposal.id}`}
              className="inline-flex items-center gap-1.5"
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {busyAction === "approve"
                  ? t("assistant.approvingButton")
                  : t("tresoAction.confirmAction")}
              </span>
            </span>
          </Button>

          {canOpenLegacyEditor && onEdit ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busyAction !== null}
              onClick={() =>
                onEdit(
                  buildProposalWithDraftEdits(proposal, draft, baseCurrency),
                )
              }
              data-testid={`proposal-edit-${proposal.id}`}
              className="min-h-[44px] px-3 text-xs md:min-h-[34px] md:px-2.5"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("tresoProposal.editAction")}</span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busyAction !== null}
            onClick={() => void handleReject()}
            data-testid="proposal-reject-btn"
            className="min-h-[44px] px-3 text-xs md:min-h-[34px] md:px-2"
          >
            <span
              data-testid={`proposal-reject-${proposal.id}`}
              className="inline-flex items-center gap-1.5"
            >
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {busyAction === "reject"
                  ? t("assistant.rejectingButton")
                  : t("tresoProposal.rejectAction")}
              </span>
            </span>
          </Button>
          </div>
        </div>
      ) : null}
    </article>
  );
}

export { TRESO_ACTION_UI_METADATA, WAVE1_ACTION_UI_METADATA };
