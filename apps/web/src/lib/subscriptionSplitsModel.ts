import {
  assertNoCardSecretsInText,
  buildPersonalLoanReminderMessage,
  buildReminderLinks,
  type ComputedSubscriptionSplitResult,
  computeSubscriptionSplitShares,
  diffCalendarDays,
  MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
  MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS,
  MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT,
  minor,
  normalizeBlikPhone,
  type ReminderCopyOverrides,
  type ReminderLinks,
  type SubscriptionSplitMode,
  ValidationError,
} from "@tresorium/core";

export interface SplitParticipantDraftRow {
  readonly key: string;
  readonly partyId: string | null;
  readonly partyAlias: string;
  readonly exactText: string;
  readonly shareWeightText: string;
}

export type SplitDraftValidationError =
  | "EMPTY_PARTICIPANTS"
  | "TOO_MANY_PARTICIPANTS"
  | "DUPLICATE_PARTICIPANT"
  | "CARD_SECRET_FORBIDDEN"
  | "INVALID_DUE_OFFSET_DAYS"
  | "INVALID_SHARE_WEIGHT"
  | "INVALID_EXACT_AMOUNT"
  | "EXACT_SUM_EXCEEDS_TOTAL"
  | "EXACT_SUM_MISMATCH"
  | "INVALID_TOTAL";

export interface SplitDraftParticipantPayload {
  readonly key: string;
  readonly partyId?: string;
  readonly partyAlias?: string;
  readonly exactMinor?: string;
  readonly shareWeight?: number;
}

export interface EvaluatedSubscriptionSplitDraft {
  readonly canSubmit: boolean;
  readonly errorCode: SplitDraftValidationError | null;
  readonly computed: ComputedSubscriptionSplitResult | null;
  readonly exactSumMinor: bigint;
  readonly remainingForOwnerMinor: bigint;
  readonly dueOffsetDays: number | null;
  readonly ownerShareWeight: number | null;
  readonly shareByRowKey: Readonly<Record<string, bigint>>;
  readonly payloadParticipants: readonly SplitDraftParticipantPayload[];
}

export interface EvaluateSubscriptionSplitDraftInput {
  readonly totalMinor: bigint;
  readonly currency: string;
  readonly splitMode: SubscriptionSplitMode;
  readonly ownerIncluded: boolean;
  readonly ownerShareWeightText: string;
  readonly dueOffsetDaysText: string;
  readonly participants: readonly SplitParticipantDraftRow[];
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parsePositiveMinor(raw: string, currency: string): bigint | null {
  const cleaned = raw.trim().replace(",", ".");
  if (!cleaned) return null;
  try {
    const val = minor(cleaned, currency);
    return val > 0n ? val : null;
  } catch {
    return null;
  }
}

export function evaluateSubscriptionSplitDraft(
  input: EvaluateSubscriptionSplitDraftInput,
): EvaluatedSubscriptionSplitDraft {
  const empty = (
    errorCode: SplitDraftValidationError,
    extras?: {
      exactSumMinor?: bigint;
      remainingForOwnerMinor?: bigint;
      dueOffsetDays?: number | null;
      ownerShareWeight?: number | null;
    },
  ): EvaluatedSubscriptionSplitDraft => ({
    canSubmit: false,
    errorCode,
    computed: null,
    exactSumMinor: extras?.exactSumMinor ?? 0n,
    remainingForOwnerMinor: extras?.remainingForOwnerMinor ?? 0n,
    dueOffsetDays: extras?.dueOffsetDays ?? null,
    ownerShareWeight: extras?.ownerShareWeight ?? null,
    shareByRowKey: {},
    payloadParticipants: [],
  });

  if (input.totalMinor <= 0n) {
    return empty("INVALID_TOTAL");
  }

  const dueOffsetDays = parseNonNegativeInt(input.dueOffsetDaysText);
  if (
    dueOffsetDays === null ||
    dueOffsetDays < 0 ||
    dueOffsetDays > MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS
  ) {
    return empty("INVALID_DUE_OFFSET_DAYS");
  }

  const nonEmptyRows = input.participants.filter(
    (p) => p.partyAlias.trim().length > 0 || Boolean(p.partyId),
  );
  if (nonEmptyRows.length === 0) {
    return empty("EMPTY_PARTICIPANTS", { dueOffsetDays });
  }
  if (nonEmptyRows.length > MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS) {
    return empty("TOO_MANY_PARTICIPANTS", { dueOffsetDays });
  }

  const seenKeys = new Set<string>();
  for (const row of nonEmptyRows) {
    const trimmedAlias = row.partyAlias.trim();
    if (trimmedAlias.length > 0) {
      try {
        assertNoCardSecretsInText(trimmedAlias, "partyAlias");
      } catch {
        return empty("CARD_SECRET_FORBIDDEN", { dueOffsetDays });
      }
    }
    const rowKeys: string[] = [];
    if (row.partyId) {
      rowKeys.push(`id:${row.partyId.toLowerCase()}`);
    }
    if (trimmedAlias.length > 0) {
      rowKeys.push(`alias:${trimmedAlias.toLowerCase()}`);
    }
    if (rowKeys.some((k) => seenKeys.has(k))) {
      return empty("DUPLICATE_PARTICIPANT", { dueOffsetDays });
    }
    for (const k of rowKeys) {
      seenKeys.add(k);
    }
  }

  let ownerShareWeight: number | null = null;
  if (input.splitMode === "shares" && input.ownerIncluded) {
    const parsed = parsePositiveInt(input.ownerShareWeightText);
    if (
      parsed === null ||
      parsed < 1 ||
      parsed > MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT
    ) {
      return empty("INVALID_SHARE_WEIGHT", { dueOffsetDays });
    }
    ownerShareWeight = parsed;
  }

  let exactSumMinor = 0n;
  const computeParticipants: Array<{
    readonly partyId: string;
    readonly partyAlias?: string | null;
    readonly exactMinor?: bigint | null;
    readonly shareWeight?: number | null;
  }> = [];
  const payloadParticipants: SplitDraftParticipantPayload[] = [];

  for (const row of nonEmptyRows) {
    const trimmedAlias = row.partyAlias.trim();
    const basePayload: SplitDraftParticipantPayload = row.partyId
      ? { key: row.key, partyId: row.partyId }
      : { key: row.key, partyAlias: trimmedAlias };

    if (input.splitMode === "exact") {
      const parsedExact = parsePositiveMinor(row.exactText, input.currency);
      if (parsedExact === null) {
        return empty("INVALID_EXACT_AMOUNT", {
          dueOffsetDays,
          exactSumMinor,
          remainingForOwnerMinor:
            input.totalMinor > exactSumMinor
              ? input.totalMinor - exactSumMinor
              : 0n,
        });
      }
      exactSumMinor += parsedExact;
      computeParticipants.push({
        partyId: row.key,
        partyAlias: trimmedAlias || null,
        exactMinor: parsedExact,
      });
      payloadParticipants.push({
        ...basePayload,
        exactMinor: parsedExact.toString(10),
      });
    } else if (input.splitMode === "shares") {
      const parsedWeight = parsePositiveInt(row.shareWeightText);
      if (
        parsedWeight === null ||
        parsedWeight < 1 ||
        parsedWeight > MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT
      ) {
        return empty("INVALID_SHARE_WEIGHT", {
          dueOffsetDays,
          ownerShareWeight,
        });
      }
      computeParticipants.push({
        partyId: row.key,
        partyAlias: trimmedAlias || null,
        shareWeight: parsedWeight,
      });
      payloadParticipants.push({
        ...basePayload,
        shareWeight: parsedWeight,
      });
    } else {
      computeParticipants.push({
        partyId: row.key,
        partyAlias: trimmedAlias || null,
      });
      payloadParticipants.push(basePayload);
    }
  }

  const remainingForOwnerMinor =
    input.totalMinor > exactSumMinor ? input.totalMinor - exactSumMinor : 0n;

  if (input.splitMode === "exact") {
    if (exactSumMinor > input.totalMinor) {
      return empty("EXACT_SUM_EXCEEDS_TOTAL", {
        dueOffsetDays,
        exactSumMinor,
        remainingForOwnerMinor: 0n,
      });
    }
    if (!input.ownerIncluded && exactSumMinor !== input.totalMinor) {
      return empty("EXACT_SUM_MISMATCH", {
        dueOffsetDays,
        exactSumMinor,
        remainingForOwnerMinor,
      });
    }
  }

  try {
    const computed = computeSubscriptionSplitShares({
      totalMinor: input.totalMinor,
      splitMode: input.splitMode,
      ownerIncluded: input.ownerIncluded,
      ownerShareWeight,
      participants: computeParticipants,
    });
    const shareByRowKey: Record<string, bigint> = {};
    for (const share of computed.shares) {
      shareByRowKey[share.partyId] = share.amountMinor;
    }
    return {
      canSubmit: true,
      errorCode: null,
      computed,
      exactSumMinor,
      remainingForOwnerMinor: computed.ownMinor,
      dueOffsetDays,
      ownerShareWeight,
      shareByRowKey,
      payloadParticipants,
    };
  } catch {
    return empty("EXACT_SUM_MISMATCH", {
      dueOffsetDays,
      exactSumMinor,
      remainingForOwnerMinor,
      ownerShareWeight,
    });
  }
}

export type BlikValidationErrorCode =
  | "CARD_SECRET_FORBIDDEN"
  | "INVALID_BLIK_PHONE";

export function parseBlikPhoneInput(raw: string | null | undefined): {
  readonly normalized: string | null;
  readonly errorCode: BlikValidationErrorCode | null;
} {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return { normalized: null, errorCode: null };
  }
  try {
    return {
      normalized: normalizeBlikPhone(raw),
      errorCode: null,
    };
  } catch (err) {
    if (err instanceof ValidationError && err.code === "CARD_SECRET_FORBIDDEN") {
      return { normalized: null, errorCode: "CARD_SECRET_FORBIDDEN" };
    }
    return { normalized: null, errorCode: "INVALID_BLIK_PHONE" };
  }
}

export interface BuildReminderComposerStateInput {
  readonly partyAlias: string;
  readonly openMinor: bigint;
  readonly currency: string;
  readonly dueOn?: string | null;
  readonly today?: string | null;
  readonly label?: string | null;
  readonly blikPhone?: string | null;
  readonly locale?: string | null;
  readonly copy?: ReminderCopyOverrides;
}

export interface ReminderComposerState {
  readonly isOverdue: boolean;
  readonly normalizedBlikPhone: string | null;
  readonly blikErrorCode: BlikValidationErrorCode | null;
  readonly subject: string;
  readonly body: string;
  readonly links: ReminderLinks;
}

export function buildReminderComposerState(
  input: BuildReminderComposerStateInput,
): ReminderComposerState {
  const parsedBlik = parseBlikPhoneInput(input.blikPhone);
  const isOverdue = Boolean(
    input.dueOn && input.today && input.dueOn < input.today,
  );

  const message = buildPersonalLoanReminderMessage({
    partyAlias: input.partyAlias,
    amountMinor: input.openMinor,
    currency: input.currency,
    dueOn: input.dueOn ?? null,
    today: input.today ?? null,
    label: input.label ?? null,
    blikPhone: parsedBlik.normalized,
    locale: input.locale ?? "en",
    ...(input.copy ? { copy: input.copy } : {}),
  });

  const links = buildReminderLinks(message);

  return {
    isOverdue,
    normalizedBlikPhone: parsedBlik.normalized,
    blikErrorCode: parsedBlik.errorCode,
    subject: message.subject,
    body: message.body,
    links,
  };
}

export function recomputeReminderLinks(
  subject: string,
  body: string,
): ReminderLinks {
  return buildReminderLinks({ subject, body });
}

export type ReminderBadgeState =
  | { readonly kind: "overdue"; readonly overdueDays: number }
  | { readonly kind: "upcoming" }
  | { readonly kind: "none" };

export function resolveReminderBadgeState(input: {
  readonly dueOn: string | null;
  readonly today: string;
  readonly overdueDays?: number;
}): ReminderBadgeState {
  const { dueOn, today, overdueDays = 0 } = input;
  if (overdueDays > 0) {
    return { kind: "overdue", overdueDays };
  }
  if (dueOn && today && dueOn < today) {
    try {
      const computedDays = diffCalendarDays(dueOn, today);
      return { kind: "overdue", overdueDays: Math.max(1, computedDays) };
    } catch {
      return { kind: "overdue", overdueDays: 1 };
    }
  }
  if (dueOn) {
    return { kind: "upcoming" };
  }
  return { kind: "none" };
}

export function shouldInitializeReminderComposer(input: {
  readonly open: boolean;
  readonly targetClaimId: string | null;
  readonly initializedClaimId: string | null;
}): boolean {
  if (!input.open || !input.targetClaimId) {
    return false;
  }
  return input.initializedClaimId !== input.targetClaimId;
}
