import {
  ACCOUNT_KINDS,
  assertNoCardSecretsInText,
  CATEGORY_KINDS,
  computeSubscriptionSplitShares,
  CONTRACT_DECISIONS,
  CONTRACT_KINDS,
  CONTRACT_NOTICE_UNITS,
  isSubscriptionSplitMode,
  PERSONAL_LOAN_KINDS,
  resolvePersonalLoanBatchDisplayTotalMinor,
  SUBSCRIPTION_CADENCES,
  type SubscriptionSplitMode,
  SUBSCRIPTION_STATUSES,
  SUPPORTED_CURRENCIES,
  type Visibility,
  type Wave2ProposalKind,
} from "@tresorium/core";
import {
  Badge,
  formatMinorForInput,
  formatMoney,
  parseLocaleDecimalToMinor,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@tresorium/ui";
import * as React from "react";
import { useTranslation } from "react-i18next";
import type {
  BuildOverridesResult,
  TresoReferenceAccount,
  TresoReferenceCategory,
  TresoReferenceData,
  TresoReferenceLocalParty,
  TresoReferencePaymentMethod,
} from "../ActionPreviewCard.js";
import type { AiProposalViewDto } from "../tresoChatStore.js";

const SELECT_NONE = "__none__";
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface Wave2SubscriptionSplitParticipantSnapshot {
  readonly partyId?: string;
  readonly partyAlias: string;
  readonly exactMinor?: string;
  readonly shareWeight?: number;
  readonly computedShareMinor?: string;
}

export interface Wave2SubscriptionSplitSnapshot {
  readonly splitMode: SubscriptionSplitMode;
  readonly ownerIncluded: boolean;
  readonly ownerShareWeight: number | null;
  readonly dueOffsetDays: number;
  readonly autoAccrue: boolean;
  readonly enabled: boolean;
  readonly participants: readonly Wave2SubscriptionSplitParticipantSnapshot[];
}

export interface Wave2DraftState {
  // propose_account
  readonly accountName: string;
  readonly accountKind: string;
  readonly openingState: "known" | "unknown";
  readonly openingBalanceDecimal: string;
  readonly openingBalanceOn: string;
  readonly parentAccountId: string;
  // propose_account_archive
  readonly archived: boolean;
  // propose_category
  readonly categoryName: string;
  readonly categoryKind: string;
  readonly parentCategoryId: string;
  // propose_tag
  readonly tagName: string;
  readonly tagColor: string;
  // propose_subscription & propose_subscription_update
  readonly paymentMethodId: string;
  readonly subPayee: string;
  readonly subLabel: string;
  readonly subAmountDecimal: string;
  readonly subCadence: string;
  readonly subNextDueOn: string;
  readonly subStatus: string;
  readonly subNotes: string;
  readonly subSplit: Wave2SubscriptionSplitSnapshot | null;
  // propose_contract & propose_contract_update
  readonly contractName: string;
  readonly contractProvider: string;
  readonly contractPolicyNumber: string;
  readonly contractKind: string;
  readonly contractStartsOn: string;
  readonly contractEndsOn: string;
  readonly contractAutoRenew: boolean;
  readonly contractRenewalDecimal: string;
  readonly contractRenewalCurrency: string;
  readonly contractNoticeCount: string;
  readonly contractNoticeUnit: string;
  readonly contractDecision: string;
  readonly contractArchived: boolean;
  readonly contractNotes: string;
  // propose_project
  readonly projectName: string;
  readonly projectBudgetDecimal: string;
  readonly projectStatus: "planned" | "active" | "completed";
  readonly projectStartsOn: string;
  readonly projectEndsOn: string;
  readonly projectExcludeTypical: boolean;
  // propose_personal_loan
  readonly loanKind: string;
  readonly loanPartyId: string;
  readonly loanPartyAlias: string;
  readonly loanPrincipalDecimal: string;
  readonly loanInitialPrincipalDecimal: string;
  readonly loanDueOn: string;
  readonly loanNote: string;
  readonly loanIsBatch: boolean;
  // propose_household_settlement
  readonly settlementLabel: string;
  readonly settlementAmountDecimal: string;
  readonly settlementSign: 1 | -1;
  readonly settlementIncludeReceipt: boolean;
  readonly settlementDocumentId: string;
  // propose_inbox_book
  readonly inboxAction: "book" | "dismiss";
  readonly inboxMerchant: string;
  readonly inboxAmountDecimal: string;
  readonly inboxSign: 1 | -1;
  readonly inboxBookedOn: string;
  readonly inboxTitle: string;
  readonly inboxAccountId: string;
  readonly inboxCategoryId: string;
  readonly inboxShareToHousehold: boolean;
  readonly inboxShareLabel: string;
  readonly inboxForcePostNew: boolean;
  readonly inboxLinkExistingTransactionId: string;
  // Shared currency for Wave 2 kinds
  readonly currency: string;
  readonly accountId: string;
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

function formatAbsMinor(
  raw: unknown,
  currency: string,
  fmtLocale: string,
): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) return "";
  try {
    const big = BigInt(trimmed);
    return formatMinorForInput(big < 0n ? -big : big, currency, fmtLocale);
  } catch {
    return "";
  }
}

function formatSignedMinor(
  raw: unknown,
  currency: string,
  fmtLocale: string,
): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) return "";
  try {
    const big = BigInt(trimmed);
    const formatted = formatMinorForInput(
      big < 0n ? -big : big,
      currency,
      fmtLocale,
    );
    return big < 0n ? `-${formatted}` : formatted;
  } catch {
    return "";
  }
}

function signOfMinor(raw: unknown): 1 | -1 {
  if (typeof raw === "string" && raw.trim().startsWith("-")) return -1;
  if (typeof raw === "number" && raw < 0) return -1;
  return 1;
}

function checkNoCardSecrets(values: ReadonlyArray<string>): boolean {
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

function parseSubscriptionSplitSnapshot(
  raw: unknown,
): Wave2SubscriptionSplitSnapshot | null {
  const obj = asRecord(raw);
  if (
    !isSubscriptionSplitMode(obj.splitMode) ||
    !Array.isArray(obj.participants) ||
    obj.participants.length === 0
  ) {
    return null;
  }
  const participants: Wave2SubscriptionSplitParticipantSnapshot[] = [];
  for (let i = 0; i < obj.participants.length; i += 1) {
    const p = asRecord(obj.participants[i]);
    const partyId = typeof p.partyId === "string" && p.partyId.trim().length > 0
      ? p.partyId.trim()
      : undefined;
    const partyAlias =
      typeof p.partyAlias === "string" && p.partyAlias.trim().length > 0
        ? p.partyAlias.trim()
        : `Person ${i + 1}`;
    participants.push({
      ...(partyId ? { partyId } : {}),
      partyAlias,
      ...(typeof p.exactMinor === "string" && p.exactMinor.trim().length > 0
        ? { exactMinor: p.exactMinor.trim() }
        : {}),
      ...(typeof p.shareWeight === "number" ? { shareWeight: p.shareWeight } : {}),
      ...(typeof p.computedShareMinor === "string" &&
      p.computedShareMinor.trim().length > 0
        ? { computedShareMinor: p.computedShareMinor.trim() }
        : {}),
    });
  }
  return {
    splitMode: obj.splitMode,
    ownerIncluded: obj.ownerIncluded !== false,
    ownerShareWeight:
      typeof obj.ownerShareWeight === "number" ? obj.ownerShareWeight : null,
    dueOffsetDays:
      typeof obj.dueOffsetDays === "number" ? obj.dueOffsetDays : 7,
    autoAccrue: obj.autoAccrue === true,
    enabled: obj.enabled !== false,
    participants,
  };
}

export function evaluateSubscriptionSplitLive(
  split: Wave2SubscriptionSplitSnapshot,
  totalMinor: bigint,
  partyNameById?: ReadonlyMap<string, string>,
): {
  readonly valid: boolean;
  readonly ownMinor: bigint | null;
  readonly shares: ReadonlyArray<{
    readonly alias: string;
    readonly amountMinor: bigint | null;
  }>;
} {
  const aliases = split.participants.map((p) => {
    const fromId = p.partyId ? partyNameById?.get(p.partyId) : undefined;
    return fromId && fromId.trim().length > 0 ? fromId.trim() : p.partyAlias;
  });
  if (totalMinor <= 0n) {
    return {
      valid: false,
      ownMinor: null,
      shares: aliases.map((alias) => ({ alias, amountMinor: null })),
    };
  }
  try {
    const computed = computeSubscriptionSplitShares({
      totalMinor,
      splitMode: split.splitMode,
      ownerIncluded: split.ownerIncluded,
      ownerShareWeight: split.ownerShareWeight,
      participants: split.participants.map((p, idx) => ({
        partyId: p.partyId ?? `draft-participant-${idx}`,
        partyAlias: aliases[idx]!,
        exactMinor:
          p.exactMinor !== undefined && /^\d+$/.test(p.exactMinor)
            ? BigInt(p.exactMinor)
            : null,
        shareWeight: p.shareWeight ?? null,
      })),
    });
    if (computed.shares.some((s) => s.amountMinor <= 0n)) {
      return {
        valid: false,
        ownMinor: null,
        shares: aliases.map((alias) => ({ alias, amountMinor: null })),
      };
    }
    return {
      valid: true,
      ownMinor: computed.ownMinor,
      shares: computed.shares.map((s, idx) => ({
        alias: aliases[idx]!,
        amountMinor: s.amountMinor,
      })),
    };
  } catch {
    return {
      valid: false,
      ownMinor: null,
      shares: aliases.map((alias) => ({ alias, amountMinor: null })),
    };
  }
}

export function createInitialWave2Draft(
  proposal: AiProposalViewDto,
  baseCurrency: string,
  fmtLocale: string,
): Wave2DraftState {
  const payload = asRecord(proposal.actionPayload);
  const before = asRecord(payload.before);
  const kind = proposal.proposalKind;

  const currency =
    asStr(payload.currency) ||
    asStr(before.currency) ||
    asStr(payload.renewalCurrency) ||
    baseCurrency;

  const isSubUpdate = kind === "propose_subscription_update";
  const isContractUpdate = kind === "propose_contract_update";

  const subPayee = isSubUpdate
    ? asStr(payload.payee !== undefined ? payload.payee : before.payee)
    : asStr(payload.payee);
  const subLabel = isSubUpdate
    ? asStr(payload.label !== undefined ? payload.label : before.label)
    : asStr(payload.label);
  const subAmtRaw = isSubUpdate
    ? (payload.amountMinor ?? before.amountMinor)
    : payload.amountMinor;
  const subCadence = isSubUpdate
    ? asStr(payload.cadence ?? before.cadence, "monthly")
    : asStr(payload.cadence, "monthly");
  const subNextDueOn = isSubUpdate
    ? asStr(payload.nextDueOn ?? before.nextDueOn)
    : asStr(payload.nextDueOn);
  const subStatus = isSubUpdate
    ? asStr(payload.status ?? before.status, "active")
    : asStr(payload.status, "active");
  const subNotes = isSubUpdate
    ? asStr(payload.notes !== undefined ? payload.notes : before.notes)
    : asStr(payload.notes);

  const contractName = isContractUpdate
    ? asStr(payload.name ?? before.name)
    : asStr(payload.name);
  const contractProvider = isContractUpdate
    ? asStr(payload.provider !== undefined ? payload.provider : before.provider)
    : asStr(payload.provider);
  const contractPolicyNumber = isContractUpdate
    ? asStr(
        payload.policyNumber !== undefined
          ? payload.policyNumber
          : before.policyNumber,
      )
    : asStr(payload.policyNumber);
  const contractKind = isContractUpdate
    ? asStr(payload.kind ?? before.kind, "other")
    : asStr(payload.kind, "other");
  const contractStartsOn = isContractUpdate
    ? asStr(payload.startsOn ?? before.startsOn)
    : asStr(payload.startsOn);
  const contractEndsOn = isContractUpdate
    ? asStr(payload.endsOn !== undefined ? payload.endsOn : before.endsOn)
    : asStr(payload.endsOn);
  const contractAutoRenew = isContractUpdate
    ? Boolean(
        payload.autoRenew !== undefined ? payload.autoRenew : before.autoRenew,
      )
    : payload.autoRenew === true;
  const contractRenewalCurrency =
    asStr(payload.renewalCurrency ?? before.renewalCurrency) || baseCurrency;
  const contractRenewalMinor = isContractUpdate
    ? (payload.renewalMinor !== undefined
        ? payload.renewalMinor
        : before.renewalMinor)
    : payload.renewalMinor;
  const contractDecision = isContractUpdate
    ? asStr(payload.decision ?? before.decision, "undecided")
    : asStr(payload.decision, "undecided");
  const contractArchived =
    payload.archived !== undefined
      ? payload.archived === true
      : before.archived === true;

  const projectStatusRaw = asStr(payload.status, "planned");
  const projectStatus: "planned" | "active" | "completed" =
    projectStatusRaw === "active" || projectStatusRaw === "completed"
      ? projectStatusRaw
      : "planned";

  const settlementRawMinor = payload.amountMinor ?? payload.sourceAmountMinor;
  const inboxRawMinor = payload.amountMinor ?? payload.eventAmountMinor;
  const loanPrincipalDecimal = formatAbsMinor(
    Array.isArray(payload.participants)
      ? resolvePersonalLoanBatchDisplayTotalMinor(payload)
      : payload.principalMinor,
    currency,
    fmtLocale,
  );
  const subSplit =
    kind === "propose_subscription"
      ? parseSubscriptionSplitSnapshot(payload.split)
      : null;

  return {
    accountName: asStr(payload.name),
    accountKind: asStr(payload.kind, "checking"),
    openingState: payload.openingState === "unknown" ? "unknown" : "known",
    openingBalanceDecimal: formatSignedMinor(
      payload.openingBalanceMinor,
      currency,
      fmtLocale,
    ),
    openingBalanceOn: asStr(payload.openingBalanceOn),
    parentAccountId: asStr(payload.parentAccountId),
    archived: payload.archived !== false,
    categoryName: asStr(payload.name),
    categoryKind: asStr(payload.kind, "expense"),
    parentCategoryId: asStr(payload.parentCategoryId),
    tagName: asStr(payload.name),
    tagColor: asStr(payload.color),
    paymentMethodId: asStr(
      isSubUpdate
        ? (payload.paymentMethodId ?? before.paymentMethodId)
        : payload.paymentMethodId,
    ),
    subPayee,
    subLabel,
    subAmountDecimal: formatAbsMinor(subAmtRaw, currency, fmtLocale),
    subCadence,
    subNextDueOn,
    subStatus,
    subNotes,
    subSplit,
    contractName,
    contractProvider,
    contractPolicyNumber,
    contractKind,
    contractStartsOn,
    contractEndsOn,
    contractAutoRenew,
    contractRenewalDecimal: formatAbsMinor(
      contractRenewalMinor,
      contractRenewalCurrency,
      fmtLocale,
    ),
    contractRenewalCurrency,
    contractNoticeCount:
      typeof payload.noticeCount === "number"
        ? String(payload.noticeCount)
        : typeof before.noticeCount === "number"
          ? String(before.noticeCount)
          : "",
    contractNoticeUnit: asStr(
      payload.noticeUnit ?? before.noticeUnit,
      "days",
    ),
    contractDecision,
    contractArchived,
    contractNotes: asStr(
      isContractUpdate
        ? (payload.notes !== undefined ? payload.notes : before.notes)
        : payload.notes,
    ),
    projectName: asStr(payload.name),
    projectBudgetDecimal: formatAbsMinor(
      payload.budgetMinor,
      currency,
      fmtLocale,
    ),
    projectStatus,
    projectStartsOn: asStr(payload.startsOn),
    projectEndsOn: asStr(payload.endsOn),
    projectExcludeTypical: payload.excludeTypical === true,
    loanKind: asStr(payload.kind, "lent"),
    loanPartyId: asStr(payload.partyId),
    loanPartyAlias: asStr(payload.partyAlias),
    loanPrincipalDecimal,
    loanInitialPrincipalDecimal: loanPrincipalDecimal,
    loanDueOn: asStr(payload.dueOn),
    loanNote: asStr(payload.note),
    loanIsBatch: Array.isArray(payload.participants),
    settlementLabel: asStr(payload.label ?? payload.sourcePayee),
    settlementAmountDecimal: formatAbsMinor(
      settlementRawMinor,
      currency,
      fmtLocale,
    ),
    settlementSign: signOfMinor(settlementRawMinor),
    settlementIncludeReceipt: payload.includeReceipt === true,
    settlementDocumentId: asStr(payload.sourceDocumentId),
    inboxAction: payload.action === "dismiss" ? "dismiss" : "book",
    inboxMerchant: asStr(payload.merchant),
    inboxAmountDecimal: formatAbsMinor(inboxRawMinor, currency, fmtLocale),
    inboxSign: signOfMinor(inboxRawMinor),
    inboxBookedOn: asStr(payload.bookedOn),
    inboxTitle: asStr(payload.transactionTitle),
    inboxAccountId: asStr(payload.accountId),
    inboxCategoryId: asStr(payload.categoryId),
    inboxShareToHousehold: payload.shareToHousehold === true,
    inboxShareLabel: asStr(payload.shareLabel),
    inboxForcePostNew: payload.forcePostNew === true,
    inboxLinkExistingTransactionId: asStr(payload.linkExistingTransactionId),
    currency,
    accountId: asStr(payload.accountId),
  };
}

export function applyWave2ScopeToggle(
  w2: Wave2DraftState,
  nextVisibility: Visibility,
  referenceData: TresoReferenceData,
): Wave2DraftState {
  const validAccIds = new Set(
    referenceData.accounts
      .filter((a) => !a.archivedAt && a.visibility === nextVisibility)
      .map((a) => a.id),
  );
  const validCatIds = new Set(
    referenceData.categories
      .filter((c) => !c.archivedAt && c.visibility === nextVisibility)
      .map((c) => c.id),
  );
  const validPmIds = new Set(
    (referenceData.paymentMethods ?? [])
      .filter((pm) => !pm.archivedAt && pm.visibility === nextVisibility)
      .map((pm) => pm.id),
  );
  const validPartyIds = new Set(
    (referenceData.localParties ?? [])
      .filter((p) => p.visibility === nextVisibility)
      .map((p) => p.id),
  );
  return {
    ...w2,
    accountId: validAccIds.has(w2.accountId) ? w2.accountId : "",
    parentAccountId: validAccIds.has(w2.parentAccountId)
      ? w2.parentAccountId
      : "",
    parentCategoryId: validCatIds.has(w2.parentCategoryId)
      ? w2.parentCategoryId
      : "",
    paymentMethodId: validPmIds.has(w2.paymentMethodId)
      ? w2.paymentMethodId
      : "",
    loanPartyId: validPartyIds.has(w2.loanPartyId) ? w2.loanPartyId : "",
    inboxAccountId: validAccIds.has(w2.inboxAccountId) ? w2.inboxAccountId : "",
    inboxCategoryId: validCatIds.has(w2.inboxCategoryId)
      ? w2.inboxCategoryId
      : "",
  };
}

function parseSignedDecimalToMinor(
  raw: string,
  currency: string,
): bigint | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const neg = trimmed.startsWith("-");
  const unsigned = neg ? trimmed.slice(1).trim() : trimmed;
  const parsed = parseLocaleDecimalToMinor(unsigned, currency);
  if (parsed === null) return null;
  return neg ? -parsed : parsed;
}

export function buildWave2ApprovalOverrides(params: {
  readonly proposal: AiProposalViewDto;
  readonly w2: Wave2DraftState;
  readonly scopeVisibility: Visibility;
  readonly allowVis: boolean;
  readonly baseCurrency: string;
}): BuildOverridesResult {
  const { proposal, w2, scopeVisibility, allowVis, baseCurrency } = params;
  const kind = proposal.proposalKind as Wave2ProposalKind;
  const payload = asRecord(proposal.actionPayload);
  const currency = w2.currency || baseCurrency;

  switch (kind) {
    case "propose_account": {
      if (!checkNoCardSecrets([w2.accountName])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.accountName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: w2.accountName.trim(),
        kind: w2.accountKind,
        currency,
        openingState: w2.openingState,
      };
      if (w2.openingState === "known") {
        if (w2.openingBalanceDecimal.trim().length > 0) {
          const parsed = parseSignedDecimalToMinor(
            w2.openingBalanceDecimal,
            currency,
          );
          if (parsed === null) {
            return {
              ok: false,
              errorKey: "tresoAction.validation.amountRequired",
            };
          }
          overrides.openingBalanceMinor = parsed.toString(10);
        }
        if (ISO_DAY_RE.test(w2.openingBalanceOn.trim())) {
          overrides.openingBalanceOn = w2.openingBalanceOn.trim();
        }
      } else {
        overrides.openingBalanceMinor = null;
      }
      if (w2.parentAccountId) {
        overrides.parentAccountId = w2.parentAccountId;
      }
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_account_archive": {
      return {
        ok: true,
        overrides: {
          archived: w2.archived,
        },
      };
    }

    case "propose_category": {
      if (!checkNoCardSecrets([w2.categoryName])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.categoryName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: w2.categoryName.trim(),
        kind: w2.categoryKind,
        parentCategoryId: w2.parentCategoryId || null,
      };
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_tag": {
      if (!checkNoCardSecrets([w2.tagName, w2.tagColor])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.tagName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: w2.tagName.trim(),
        color: w2.tagColor.trim() || null,
      };
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_subscription": {
      if (!checkNoCardSecrets([w2.subPayee, w2.subLabel, w2.subNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.subPayee.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const amt = parseLocaleDecimalToMinor(w2.subAmountDecimal, currency);
      if (amt === null || amt <= 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      if (!ISO_DAY_RE.test(w2.subNextDueOn.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }
      if (!w2.paymentMethodId && !w2.accountId) {
        return {
          ok: false,
          errorKey: "tresoAction.validation.accountRequired",
        };
      }
      if (w2.subSplit !== null) {
        const splitCheck = evaluateSubscriptionSplitLive(w2.subSplit, amt);
        if (!splitCheck.valid) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.splitAmountInvalid",
          };
        }
      }
      const overrides: Record<string, unknown> = {
        payee: w2.subPayee.trim(),
        ...(w2.subLabel.trim() ? { label: w2.subLabel.trim() } : {}),
        amountMinor: amt.toString(10),
        currency,
        cadence: w2.subCadence,
        nextDueOn: w2.subNextDueOn.trim(),
        status: w2.subStatus === "paused" ? "paused" : "active",
        notes: w2.subNotes.trim() || null,
      };
      if (w2.paymentMethodId) {
        overrides.paymentMethodId = w2.paymentMethodId;
      } else if (w2.accountId) {
        overrides.paymentMethodId = null;
        overrides.accountId = w2.accountId;
      }
      return { ok: true, overrides };
    }

    case "propose_subscription_update": {
      if (!checkNoCardSecrets([w2.subPayee, w2.subLabel, w2.subNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {};
      if (w2.subPayee.trim()) overrides.payee = w2.subPayee.trim();
      if (w2.subLabel.trim()) overrides.label = w2.subLabel.trim();
      if (w2.subAmountDecimal.trim()) {
        const amt = parseLocaleDecimalToMinor(w2.subAmountDecimal, currency);
        if (amt === null || amt <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.amountMinor = amt.toString(10);
        overrides.currency = currency;
      }
      if (w2.subCadence) overrides.cadence = w2.subCadence;
      if (ISO_DAY_RE.test(w2.subNextDueOn.trim())) {
        overrides.nextDueOn = w2.subNextDueOn.trim();
      }
      if (w2.subStatus) overrides.status = w2.subStatus;
      if (w2.paymentMethodId) overrides.paymentMethodId = w2.paymentMethodId;
      if (payload.notes !== undefined || w2.subNotes.trim().length > 0) {
        overrides.notes = w2.subNotes.trim() || null;
      }
      return { ok: true, overrides };
    }

    case "propose_contract": {
      if (
        !checkNoCardSecrets([
          w2.contractName,
          w2.contractProvider,
          w2.contractPolicyNumber,
          w2.contractNotes,
        ])
      ) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.contractName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      if (!ISO_DAY_RE.test(w2.contractStartsOn.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: w2.contractName.trim(),
        provider: w2.contractProvider.trim() || null,
        policyNumber: w2.contractPolicyNumber.trim() || null,
        kind: w2.contractKind,
        startsOn: w2.contractStartsOn.trim(),
        endsOn: ISO_DAY_RE.test(w2.contractEndsOn.trim())
          ? w2.contractEndsOn.trim()
          : null,
        autoRenew: w2.contractAutoRenew,
        decision: w2.contractDecision,
        notes: w2.contractNotes.trim() || null,
      };
      if (w2.contractRenewalDecimal.trim().length > 0) {
        const renewalMinor = parseLocaleDecimalToMinor(
          w2.contractRenewalDecimal,
          w2.contractRenewalCurrency || baseCurrency,
        );
        if (renewalMinor === null || renewalMinor <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.renewalMinor = renewalMinor.toString(10);
        overrides.renewalCurrency = w2.contractRenewalCurrency || baseCurrency;
      } else {
        overrides.renewalMinor = null;
        overrides.renewalCurrency = null;
      }
      if (w2.contractNoticeCount.trim().length > 0) {
        const count = Number.parseInt(w2.contractNoticeCount.trim(), 10);
        if (Number.isInteger(count) && count >= 1 && count <= 3650) {
          overrides.noticeCount = count;
          overrides.noticeUnit = w2.contractNoticeUnit;
        }
      }
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_contract_update": {
      if (
        !checkNoCardSecrets([
          w2.contractName,
          w2.contractProvider,
          w2.contractPolicyNumber,
          w2.contractNotes,
        ])
      ) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {
        decision: w2.contractDecision,
        autoRenew: w2.contractAutoRenew,
        archived: w2.contractArchived,
      };
      if (w2.contractName.trim()) overrides.name = w2.contractName.trim();
      if (
        payload.provider !== undefined ||
        w2.contractProvider.trim().length > 0
      ) {
        overrides.provider = w2.contractProvider.trim() || null;
      }
      if (ISO_DAY_RE.test(w2.contractEndsOn.trim())) {
        overrides.endsOn = w2.contractEndsOn.trim();
      }
      if (w2.contractRenewalDecimal.trim().length > 0) {
        const renewalMinor = parseLocaleDecimalToMinor(
          w2.contractRenewalDecimal,
          w2.contractRenewalCurrency || baseCurrency,
        );
        if (renewalMinor === null || renewalMinor <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.renewalMinor = renewalMinor.toString(10);
        overrides.renewalCurrency = w2.contractRenewalCurrency || baseCurrency;
      }
      if (payload.notes !== undefined || w2.contractNotes.trim().length > 0) {
        overrides.notes = w2.contractNotes.trim() || null;
      }
      return { ok: true, overrides };
    }

    case "propose_project": {
      if (!checkNoCardSecrets([w2.projectName])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.projectName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const budgetMinor = parseLocaleDecimalToMinor(
        w2.projectBudgetDecimal,
        currency,
      );
      if (budgetMinor === null || budgetMinor < 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: w2.projectName.trim(),
        currency,
        budgetMinor: budgetMinor.toString(10),
        status: w2.projectStatus,
        startsOn: ISO_DAY_RE.test(w2.projectStartsOn.trim())
          ? w2.projectStartsOn.trim()
          : null,
        endsOn: ISO_DAY_RE.test(w2.projectEndsOn.trim())
          ? w2.projectEndsOn.trim()
          : null,
        excludeTypical: w2.projectExcludeTypical,
      };
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_personal_loan": {
      if (!checkNoCardSecrets([w2.loanPartyAlias, w2.loanNote])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {
        kind: w2.loanKind,
        currency,
        dueOn: ISO_DAY_RE.test(w2.loanDueOn.trim()) ? w2.loanDueOn.trim() : null,
        note: w2.loanNote.trim() || null,
      };
      if (w2.loanIsBatch) {
        const batchMode =
          typeof payload.splitMode === "string" ? payload.splitMode : "equal";
        const batchParticipants = Array.isArray(payload.participants)
          ? (payload.participants as Array<Record<string, unknown>>)
          : [];
        if (batchMode === "exact") {
          let exactSum =
            payload.kind === "expense" &&
            payload.includeOwnShare === true &&
            typeof payload.ownExactMinor === "string" &&
            /^\d+$/.test(payload.ownExactMinor.trim())
              ? BigInt(payload.ownExactMinor.trim())
              : 0n;
          for (const p of batchParticipants) {
            if (
              typeof p?.exactMinor !== "string" ||
              !/^[1-9]\d*$/.test(p.exactMinor.trim())
            ) {
              return {
                ok: false,
                errorKey: "tresoAction.validation.amountRequired",
              };
            }
            exactSum += BigInt(p.exactMinor.trim());
          }
          if (
            w2.loanPrincipalDecimal.trim() !==
              w2.loanInitialPrincipalDecimal.trim() &&
            w2.loanPrincipalDecimal.trim().length > 0
          ) {
            const editedTotal = parseLocaleDecimalToMinor(
              w2.loanPrincipalDecimal,
              currency,
            );
            if (
              editedTotal === null ||
              editedTotal <= 0n ||
              editedTotal !== exactSum
            ) {
              return {
                ok: false,
                errorKey: "tresoAction.validation.splitAmountInvalid",
              };
            }
            overrides.totalMinor = editedTotal.toString(10);
          }
        } else if (w2.loanPrincipalDecimal.trim().length > 0) {
          const totalMinor = parseLocaleDecimalToMinor(
            w2.loanPrincipalDecimal,
            currency,
          );
          if (totalMinor === null || totalMinor <= 0n) {
            return {
              ok: false,
              errorKey: "tresoAction.validation.amountRequired",
            };
          }
          if (
            w2.loanPrincipalDecimal.trim() !==
              w2.loanInitialPrincipalDecimal.trim() ||
            payload.totalMinor !== undefined
          ) {
            overrides.totalMinor = totalMinor.toString(10);
          }
        }
      } else {
        const principal = parseLocaleDecimalToMinor(
          w2.loanPrincipalDecimal,
          currency,
        );
        if (principal === null || principal <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.principalMinor = principal.toString(10);
        if (w2.loanPartyId) {
          overrides.partyId = w2.loanPartyId;
        } else if (w2.loanPartyAlias.trim().length > 0) {
          overrides.partyId = null;
          overrides.partyAlias = w2.loanPartyAlias.trim();
        } else {
          return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
        }
      }
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_household_settlement": {
      if (!checkNoCardSecrets([w2.settlementLabel])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {};
      if (w2.settlementLabel.trim().length > 0) {
        overrides.label = w2.settlementLabel.trim();
      }
      if (w2.settlementAmountDecimal.trim().length > 0) {
        const parsed = parseLocaleDecimalToMinor(
          w2.settlementAmountDecimal,
          currency,
        );
        if (parsed === null || parsed <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        const signed = w2.settlementSign < 0 ? -parsed : parsed;
        overrides.amountMinor = signed.toString(10);
      }
      if (w2.settlementDocumentId) {
        overrides.includeReceipt = w2.settlementIncludeReceipt;
        overrides.sourceDocumentId = w2.settlementIncludeReceipt
          ? w2.settlementDocumentId
          : null;
      }
      return { ok: true, overrides };
    }

    case "propose_inbox_book": {
      if (
        !checkNoCardSecrets([
          w2.inboxMerchant,
          w2.inboxTitle,
          w2.inboxShareLabel,
        ])
      ) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w2.inboxAction === "dismiss") {
        return {
          ok: true,
          overrides: {
            action: "dismiss",
          },
        };
      }
      const overrides: Record<string, unknown> = {
        action: "book",
        accountId: w2.inboxAccountId || null,
        categoryId: w2.inboxCategoryId || null,
        shareToHousehold: w2.inboxShareToHousehold,
        forcePostNew: w2.inboxForcePostNew,
      };
      if (
        w2.inboxLinkExistingTransactionId.trim().length > 0 ||
        payload.linkExistingTransactionId !== undefined
      ) {
        overrides.linkExistingTransactionId =
          w2.inboxLinkExistingTransactionId.trim() || null;
      }
      if (w2.inboxMerchant.trim()) {
        overrides.merchant = w2.inboxMerchant.trim();
      }
      if (w2.inboxTitle.trim() || payload.transactionTitle !== undefined) {
        overrides.transactionTitle = w2.inboxTitle.trim();
      }
      if (ISO_DAY_RE.test(w2.inboxBookedOn.trim())) {
        overrides.bookedOn = w2.inboxBookedOn.trim();
      }
      if (w2.inboxAmountDecimal.trim().length > 0) {
        const parsed = parseLocaleDecimalToMinor(
          w2.inboxAmountDecimal,
          currency,
        );
        if (parsed === null || parsed <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        const signed = w2.inboxSign < 0 ? -parsed : parsed;
        overrides.amountMinor = signed.toString(10);
      }
      if (w2.inboxShareToHousehold && w2.inboxShareLabel.trim().length > 0) {
        overrides.shareLabel = w2.inboxShareLabel.trim();
      }
      return { ok: true, overrides };
    }
  }
}

export interface Wave2ActionFieldsProps {
  readonly kind: Wave2ProposalKind;
  readonly draft: Wave2DraftState;
  readonly onChange: (updater: (prev: Wave2DraftState) => Wave2DraftState) => void;
  readonly isPrivacyHidden: boolean;
  readonly fmtLocale?: string;
  readonly fieldGridClass: string;
  readonly fieldCardGridClass: string;
  readonly fieldFullSpanClass: string;
  readonly scopedAccounts: readonly TresoReferenceAccount[];
  readonly scopedCategories: readonly TresoReferenceCategory[];
  readonly scopedPaymentMethods: readonly TresoReferencePaymentMethod[];
  readonly scopedLocalParties: readonly TresoReferenceLocalParty[];
}

const INPUT_CLASS =
  "min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]";
const MONO_INPUT_CLASS =
  "min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]";
const MASKED_BOX_CLASS =
  "flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]";

export function Wave2ActionFields({
  kind,
  draft,
  onChange,
  isPrivacyHidden,
  fmtLocale = "en-US",
  fieldGridClass,
  fieldCardGridClass,
  fieldFullSpanClass,
  scopedAccounts,
  scopedCategories,
  scopedPaymentMethods,
  scopedLocalParties,
}: Wave2ActionFieldsProps): React.JSX.Element | null {
  const { t } = useTranslation();

  const partyNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const p of scopedLocalParties) {
      map.set(p.id, p.alias);
    }
    return map;
  }, [scopedLocalParties]);

  switch (kind) {
    case "propose_account":
      return (
        <div className={fieldCardGridClass} data-testid="wave2-fields-account">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.accountName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, accountName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.kind")}
            </label>
            <Select
              value={draft.accountKind}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, accountKind: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCOUNT_KINDS.map((ak) => (
                  <SelectItem key={ak} value={ak}>
                    {t(`tresoAction.accountKinds.${ak}`, { defaultValue: ak })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.currency")}
            </label>
            <Select
              value={draft.currency}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, currency: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.currency")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SUPPORTED_CURRENCIES.map((ccy) => (
                  <SelectItem key={ccy} value={ccy}>
                    {ccy}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.openingBalance")} ({draft.currency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.openingBalanceDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    openingState: "known",
                    openingBalanceDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.openingBalance")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
        </div>
      );

    case "propose_account_archive":
      return (
        <div
          className="flex flex-wrap items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5"
          data-testid="wave2-fields-account-archive"
        >
          <button
            type="button"
            aria-pressed={draft.archived}
            onClick={() => onChange((prev) => ({ ...prev, archived: true }))}
            className={`min-h-[44px] flex-1 rounded-[var(--tr-radius-xs)] border px-2.5 py-1 text-xs font-semibold md:min-h-[32px] ${
              draft.archived
                ? "border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
                : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
            }`}
          >
            {t("tresoAction.archiveActions.archive")}
          </button>
          <button
            type="button"
            aria-pressed={!draft.archived}
            onClick={() => onChange((prev) => ({ ...prev, archived: false }))}
            className={`min-h-[44px] flex-1 rounded-[var(--tr-radius-xs)] border px-2.5 py-1 text-xs font-semibold md:min-h-[32px] ${
              !draft.archived
                ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
            }`}
          >
            {t("tresoAction.archiveActions.restore")}
          </button>
        </div>
      );

    case "propose_category":
      return (
        <div className={fieldCardGridClass} data-testid="wave2-fields-category">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.categoryName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, categoryName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.kind")}
            </label>
            <Select
              value={draft.categoryKind}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, categoryKind: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CATEGORY_KINDS.map((ck) => (
                  <SelectItem key={ck} value={ck}>
                    {t(`tresoAction.txKinds.${ck}`, { defaultValue: ck })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      );

    case "propose_tag":
      return (
        <div className={fieldCardGridClass} data-testid="wave2-fields-tag">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.tagName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, tagName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.color")}
            </label>
            <input
              type="text"
              value={draft.tagColor}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, tagColor: e.target.value }))
              }
              aria-label={t("tresoAction.fields.color")}
              className={INPUT_CLASS}
            />
          </div>
        </div>
      );

    case "propose_subscription":
    case "propose_subscription_update":
      return (
        <div className={fieldCardGridClass} data-testid={`wave2-fields-${kind}`}>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.payeeLabel")}
            </label>
            <input
              type="text"
              value={draft.subPayee}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, subPayee: e.target.value }))
              }
              aria-label={t("quickEntry.payeeLabel")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.amountLabel")} ({draft.currency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.subAmountDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    subAmountDecimal: e.target.value,
                  }))
                }
                aria-label={t("quickEntry.amountLabel")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.cadence")}
            </label>
            <Select
              value={draft.subCadence}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, subCadence: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.cadence")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SUBSCRIPTION_CADENCES.map((cad) => (
                  <SelectItem key={cad} value={cad}>
                    {t(`tresoAction.cadences.${cad}`, { defaultValue: cad })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.nextDueOn")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.subNextDueOn}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, subNextDueOn: e.target.value }))
              }
              aria-label={t("tresoAction.fields.nextDueOn")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.status")}
            </label>
            <Select
              value={draft.subStatus}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, subStatus: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.status")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(kind === "propose_subscription_update"
                  ? SUBSCRIPTION_STATUSES
                  : (["active", "paused"] as const)
                ).map((st) => (
                  <SelectItem key={st} value={st}>
                    {t(`tresoAction.subscriptionStatuses.${st}`, {
                      defaultValue: st,
                    })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {scopedPaymentMethods.length > 0 ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.paymentMethod")}
              </label>
              <Select
                value={draft.paymentMethodId || SELECT_NONE}
                onValueChange={(val) =>
                  onChange((prev) => ({
                    ...prev,
                    paymentMethodId: val === SELECT_NONE ? "" : val,
                  }))
                }
              >
                <SelectTrigger aria-label={t("tresoAction.fields.paymentMethod")}>
                  <SelectValue placeholder={t("tresoAction.pickAccount")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SELECT_NONE}>
                    {t("tresoAction.fields.noneSelected")}
                  </SelectItem>
                  {scopedPaymentMethods.map((pm) => (
                    <SelectItem key={pm.id} value={pm.id}>
                      {pm.last4 ? `${pm.label} · ${pm.last4}` : pm.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {kind === "propose_subscription" && !draft.paymentMethodId ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.accountLabel")}
              </label>
              <Select
                value={draft.accountId || SELECT_NONE}
                onValueChange={(val) =>
                  onChange((prev) => ({
                    ...prev,
                    accountId: val === SELECT_NONE ? "" : val,
                  }))
                }
              >
                <SelectTrigger aria-label={t("quickEntry.accountLabel")}>
                  <SelectValue placeholder={t("tresoAction.pickAccount")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SELECT_NONE}>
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
          {kind === "propose_subscription" && draft.subSplit ? (() => {
            const parsedAmt =
              parseLocaleDecimalToMinor(draft.subAmountDecimal, draft.currency) ??
              0n;
            const liveSplit = evaluateSubscriptionSplitLive(
              draft.subSplit,
              parsedAmt,
              partyNameById,
            );
            return (
              <div
                data-testid="wave2-subscription-split-preview"
                className={`space-y-1.5 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2 text-[11px] ${fieldFullSpanClass}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1 font-semibold text-[var(--tr-fg)]">
                  <span>{t("tresoAction.fields.subscriptionSplitTitle")}</span>
                  <div className="flex flex-wrap gap-1">
                    <Badge variant="outline" className="text-[10px]">
                      {t("tresoAction.fields.dueOffsetBadge", {
                        days: draft.subSplit.dueOffsetDays,
                      })}
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      {!draft.subSplit.enabled
                        ? t("tresoAction.fields.splitDisabled")
                        : draft.subSplit.autoAccrue
                          ? t("tresoAction.fields.autoAccrueOn")
                          : t("tresoAction.fields.autoAccrueOff")}
                    </Badge>
                  </div>
                </div>
                {liveSplit.valid ? (
                  <div className="flex flex-wrap gap-1.5 tabular-nums">
                    {draft.subSplit.ownerIncluded &&
                    liveSplit.ownMinor !== null ? (
                      <Badge variant="accent" className="text-[10px]">
                        {t("tresoAction.fields.ownShareBadge", {
                          amount: isPrivacyHidden
                            ? PRIVACY_MASK_TEXT
                            : formatMoney(
                                {
                                  minor: liveSplit.ownMinor,
                                  currency: draft.currency,
                                },
                                fmtLocale,
                              ),
                        })}
                      </Badge>
                    ) : null}
                    {liveSplit.shares.map((share, idx) => (
                      <Badge
                        key={`${share.alias}-${idx}`}
                        variant="outline"
                        className="text-[10px]"
                      >
                        {`${share.alias}: ${
                          isPrivacyHidden || share.amountMinor === null
                            ? PRIVACY_MASK_TEXT
                            : formatMoney(
                                {
                                  minor: share.amountMinor,
                                  currency: draft.currency,
                                },
                                fmtLocale,
                              )
                        }`}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <div
                    role="alert"
                    data-testid="wave2-subscription-split-error"
                    className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-2 py-1 text-[11px] font-medium text-[var(--tr-danger-fg)]"
                  >
                    {t("tresoAction.validation.splitAmountInvalid")}
                  </div>
                )}
              </div>
            );
          })() : null}
        </div>
      );

    case "propose_contract":
    case "propose_contract_update":
      return (
        <div className={fieldCardGridClass} data-testid={`wave2-fields-${kind}`}>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.contractName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, contractName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.provider")}
            </label>
            <input
              type="text"
              value={draft.contractProvider}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  contractProvider: e.target.value,
                }))
              }
              aria-label={t("tresoAction.fields.provider")}
              className={INPUT_CLASS}
            />
          </div>
          {kind === "propose_contract" ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.kind")}
              </label>
              <Select
                value={draft.contractKind}
                onValueChange={(val) =>
                  onChange((prev) => ({ ...prev, contractKind: val }))
                }
              >
                <SelectTrigger aria-label={t("tresoAction.fields.kind")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CONTRACT_KINDS.map((ck) => (
                    <SelectItem key={ck} value={ck}>
                      {t(`tresoAction.contractKinds.${ck}`, {
                        defaultValue: ck,
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.decision")}
            </label>
            <Select
              value={draft.contractDecision}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, contractDecision: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.decision")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CONTRACT_DECISIONS.map((dec) => (
                  <SelectItem key={dec} value={dec}>
                    {t(`tresoAction.contractDecisions.${dec}`, {
                      defaultValue: dec,
                    })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.endsOn")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.contractEndsOn}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, contractEndsOn: e.target.value }))
              }
              aria-label={t("tresoAction.fields.endsOn")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.renewalAmount")} (
              {draft.contractRenewalCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.contractRenewalDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    contractRenewalDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.renewalAmount")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          {kind === "propose_contract" ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.noticePeriod")}
              </label>
              <div className="flex gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={draft.contractNoticeCount}
                  onChange={(e) =>
                    onChange((prev) => ({
                      ...prev,
                      contractNoticeCount: e.target.value,
                    }))
                  }
                  aria-label={t("tresoAction.fields.noticePeriod")}
                  className={MONO_INPUT_CLASS}
                />
                <Select
                  value={draft.contractNoticeUnit}
                  onValueChange={(val) =>
                    onChange((prev) => ({ ...prev, contractNoticeUnit: val }))
                  }
                >
                  <SelectTrigger aria-label={t("tresoAction.fields.noticeUnit")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CONTRACT_NOTICE_UNITS.map((unit) => (
                      <SelectItem key={unit} value={unit}>
                        {t(`tresoAction.noticeUnits.${unit}`, {
                          defaultValue: unit,
                        })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          ) : null}
          <label
            className={`flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)] ${fieldFullSpanClass}`}
          >
            <input
              type="checkbox"
              checked={draft.contractAutoRenew}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  contractAutoRenew: e.target.checked,
                }))
              }
            />
            <span>{t("tresoAction.fields.autoRenew")}</span>
          </label>
        </div>
      );

    case "propose_project":
      return (
        <div className={fieldCardGridClass} data-testid="wave2-fields-project">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.projectName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, projectName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.budget")} ({draft.currency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.projectBudgetDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    projectBudgetDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.budget")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.status")}
            </label>
            <Select
              value={draft.projectStatus}
              onValueChange={(val) =>
                onChange((prev) => ({
                  ...prev,
                  projectStatus:
                    val === "active" || val === "completed" ? val : "planned",
                }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.status")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(["planned", "active", "completed"] as const).map((st) => (
                  <SelectItem key={st} value={st}>
                    {t(`tresoAction.projectStatuses.${st}`, {
                      defaultValue: st,
                    })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.endsOn")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.projectEndsOn}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, projectEndsOn: e.target.value }))
              }
              aria-label={t("tresoAction.fields.endsOn")}
              className={MONO_INPUT_CLASS}
            />
          </div>
        </div>
      );

    case "propose_personal_loan":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave2-fields-personal-loan"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.kind")}
            </label>
            <Select
              value={draft.loanKind}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, loanKind: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PERSONAL_LOAN_KINDS.map((lk) => (
                  <SelectItem key={lk} value={lk}>
                    {t(`tresoAction.loanKinds.${lk}`, { defaultValue: lk })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {!draft.loanIsBatch ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.party")}
              </label>
              {scopedLocalParties.length > 0 ? (
                <Select
                  value={draft.loanPartyId || SELECT_NONE}
                  onValueChange={(val) => {
                    const nextId = val === SELECT_NONE ? "" : val;
                    const matched = scopedLocalParties.find(
                      (p) => p.id === nextId,
                    );
                    onChange((prev) => ({
                      ...prev,
                      loanPartyId: nextId,
                      loanPartyAlias: matched ? matched.alias : "",
                    }));
                  }}
                >
                  <SelectTrigger aria-label={t("tresoAction.fields.party")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE}>
                      {t("tresoAction.fields.noneSelected")}
                    </SelectItem>
                    {scopedLocalParties.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.alias}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              {!draft.loanPartyId ? (
                <input
                  type="text"
                  value={draft.loanPartyAlias}
                  onChange={(e) =>
                    onChange((prev) => ({
                      ...prev,
                      loanPartyId: "",
                      loanPartyAlias: e.target.value,
                    }))
                  }
                  aria-label={t("tresoAction.fields.party")}
                  className={INPUT_CLASS}
                />
              ) : null}
            </div>
          ) : null}
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.amountLabel")} ({draft.currency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.loanPrincipalDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    loanPrincipalDecimal: e.target.value,
                  }))
                }
                aria-label={t("quickEntry.amountLabel")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.dueOn")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.loanDueOn}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, loanDueOn: e.target.value }))
              }
              aria-label={t("tresoAction.fields.dueOn")}
              className={MONO_INPUT_CLASS}
            />
          </div>
        </div>
      );

    case "propose_household_settlement":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave2-fields-household-settlement"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.label")}
            </label>
            <input
              type="text"
              value={draft.settlementLabel}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  settlementLabel: e.target.value,
                }))
              }
              aria-label={t("tresoAction.fields.label")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.amountLabel")} ({draft.currency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.settlementAmountDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    settlementAmountDecimal: e.target.value,
                  }))
                }
                aria-label={t("quickEntry.amountLabel")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          {draft.settlementDocumentId ? (
            <label
              className={`flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)] ${fieldFullSpanClass}`}
            >
              <input
                type="checkbox"
                checked={draft.settlementIncludeReceipt}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    settlementIncludeReceipt: e.target.checked,
                  }))
                }
              />
              <span>{t("tresoAction.fields.includeReceipt")}</span>
            </label>
          ) : null}
        </div>
      );

    case "propose_inbox_book":
      return (
        <div
          className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5"
          data-testid="wave2-fields-inbox-book"
        >
          <div className="flex gap-1.5">
            {(["book", "dismiss"] as const).map((act) => (
              <button
                key={act}
                type="button"
                aria-pressed={draft.inboxAction === act}
                onClick={() =>
                  onChange((prev) => ({ ...prev, inboxAction: act }))
                }
                className={`min-h-[44px] flex-1 rounded-[var(--tr-radius-xs)] border px-2 py-1 text-xs font-semibold md:min-h-[30px] ${
                  draft.inboxAction === act
                    ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                    : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
                }`}
              >
                {t(`tresoAction.inboxActions.${act}`)}
              </button>
            ))}
          </div>
          {draft.inboxAction === "book" ? (
            <div className={fieldGridClass}>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.payeeLabel")}
                </label>
                <input
                  type="text"
                  value={draft.inboxMerchant}
                  onChange={(e) =>
                    onChange((prev) => ({
                      ...prev,
                      inboxMerchant: e.target.value,
                    }))
                  }
                  aria-label={t("quickEntry.payeeLabel")}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.amountLabel")} ({draft.currency})
                </label>
                {isPrivacyHidden ? (
                  <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
                ) : (
                  <input
                    type="text"
                    inputMode="decimal"
                    value={draft.inboxAmountDecimal}
                    onChange={(e) =>
                      onChange((prev) => ({
                        ...prev,
                        inboxAmountDecimal: e.target.value,
                      }))
                    }
                    aria-label={t("quickEntry.amountLabel")}
                    className={MONO_INPUT_CLASS}
                  />
                )}
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.accountLabel")}
                </label>
                <Select
                  value={draft.inboxAccountId || SELECT_NONE}
                  onValueChange={(val) =>
                    onChange((prev) => ({
                      ...prev,
                      inboxAccountId: val === SELECT_NONE ? "" : val,
                    }))
                  }
                >
                  <SelectTrigger aria-label={t("quickEntry.accountLabel")}>
                    <SelectValue placeholder={t("tresoAction.pickAccount")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE}>
                      {t("tresoAction.pickAccount")}
                    </SelectItem>
                    {scopedAccounts.map((acc) => (
                      <SelectItem key={acc.id} value={acc.id}>
                        {`${acc.name} (${acc.currency} · ${t(
                          acc.visibility === "shared"
                            ? "tresoAction.visibility.shared"
                            : "tresoAction.visibility.private",
                        )})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.categoryLabel")}
                </label>
                <Select
                  value={draft.inboxCategoryId || SELECT_NONE}
                  onValueChange={(val) =>
                    onChange((prev) => ({
                      ...prev,
                      inboxCategoryId: val === SELECT_NONE ? "" : val,
                    }))
                  }
                >
                  <SelectTrigger aria-label={t("quickEntry.categoryLabel")}>
                    <SelectValue placeholder={t("quickEntry.uncategorized")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE}>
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
              <div className={`space-y-2 pt-1 ${fieldFullSpanClass}`}>
                <label className="flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)]">
                  <input
                    type="checkbox"
                    data-testid="inbox-share-to-household-checkbox"
                    checked={draft.inboxShareToHousehold}
                    onChange={(e) =>
                      onChange((prev) => ({
                        ...prev,
                        inboxShareToHousehold: e.target.checked,
                      }))
                    }
                  />
                  <span>{t("tresoAction.fields.shareToHousehold")}</span>
                </label>
                {draft.inboxShareToHousehold ? (
                  <div className="space-y-1.5">
                    <div
                      role="status"
                      data-testid="inbox-share-to-household-warning"
                      className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--tr-warn-fg)]"
                    >
                      {t("tresoAction.fields.shareToHouseholdWarning")}
                    </div>
                    <input
                      type="text"
                      value={draft.inboxShareLabel}
                      onChange={(e) =>
                        onChange((prev) => ({
                          ...prev,
                          inboxShareLabel: e.target.value,
                        }))
                      }
                      placeholder={t("tresoAction.fields.shareLabelPlaceholder")}
                      aria-label={t("tresoAction.fields.shareLabelPlaceholder")}
                      data-testid="inbox-share-label-input"
                      className={INPUT_CLASS}
                    />
                  </div>
                ) : null}
                <label className="flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)]">
                  <input
                    type="checkbox"
                    data-testid="inbox-force-post-new-checkbox"
                    checked={draft.inboxForcePostNew}
                    onChange={(e) =>
                      onChange((prev) => ({
                        ...prev,
                        inboxForcePostNew: e.target.checked,
                        ...(e.target.checked
                          ? { inboxLinkExistingTransactionId: "" }
                          : {}),
                      }))
                    }
                  />
                  <span>{t("tresoAction.fields.forcePostNew")}</span>
                </label>
                {draft.inboxLinkExistingTransactionId ? (
                  <div
                    data-testid="inbox-link-existing-disclosure"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-[11px]"
                  >
                    <span className="font-medium text-[var(--tr-fg)]">
                      {t("tresoAction.fields.matchTransactionDisclosure")}
                    </span>
                    <button
                      type="button"
                      data-testid="inbox-unlink-existing-btn"
                      onClick={() =>
                        onChange((prev) => ({
                          ...prev,
                          inboxLinkExistingTransactionId: "",
                        }))
                      }
                      className="text-[11px] font-semibold text-[var(--tr-accent)] underline"
                    >
                      {t("tresoAction.fields.unlinkTransaction")}
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <Badge variant="outline" className="text-[10px]">
              {t("tresoAction.inboxDismissNote")}
            </Badge>
          )}
        </div>
      );
  }
}
