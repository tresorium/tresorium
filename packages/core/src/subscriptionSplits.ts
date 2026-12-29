import { assertNoCardSecretsInText } from "./cardSecrets.js";
import {
  assertIsoDay,
  assertPgBigInt,
  currencyScale,
  formatMinorDecimal,
  normalizeCurrency,
} from "./money.js";
import {
  type PersonalSplitParticipant,
  splitPersonalExpense,
} from "./personalLoans.js";
import { type Currency, type Day, type Id, ValidationError } from "./types.js";

export const SUBSCRIPTION_SPLIT_MODES = ["equal", "exact", "shares"] as const;
export type SubscriptionSplitMode = (typeof SUBSCRIPTION_SPLIT_MODES)[number];

export const SUBSCRIPTION_SPLIT_TRIGGER_SOURCES = [
  "scheduled",
  "manual",
] as const;
export type SubscriptionSplitTriggerSource =
  (typeof SUBSCRIPTION_SPLIT_TRIGGER_SOURCES)[number];

export const MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT = 10_000;
export const MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS = 60;
export const DEFAULT_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS = 7;
export const MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS = 50;

const SUBSCRIPTION_SPLIT_MODE_SET: ReadonlySet<string> = new Set(
  SUBSCRIPTION_SPLIT_MODES,
);

const BLIK_PHONE_STRIP_RE = /[\s\-–—\u2011().]+/g;
const BLIK_PHONE_CANONICAL_RE = /^\+?[0-9]{9,15}$/;
const MS_PER_DAY = 86_400_000;

export function isSubscriptionSplitMode(
  value: unknown,
): value is SubscriptionSplitMode {
  return typeof value === "string" && SUBSCRIPTION_SPLIT_MODE_SET.has(value);
}

export interface SubscriptionSplitParticipantInput {
  readonly partyId: Id;
  /** Optional canonical display alias used for deterministic remainder tie-breaking across preview and server. */
  readonly partyAlias?: string | null;
  /** Exact minor units for `splitMode === "exact"`. */
  readonly exactMinor?: bigint | null;
  /** Integer share weight in `1..10000` for `splitMode === "shares"`. */
  readonly shareWeight?: number | null;
}

export interface ComputeSubscriptionSplitInput {
  readonly totalMinor: bigint;
  readonly splitMode: SubscriptionSplitMode;
  readonly ownerIncluded: boolean;
  /** Integer share weight in `1..10000` required when `splitMode === "shares"` and `ownerIncluded === true`. */
  readonly ownerShareWeight?: number | null;
  readonly participants: readonly SubscriptionSplitParticipantInput[];
}

export interface ComputedSubscriptionSplitShare {
  readonly partyId: Id;
  readonly amountMinor: bigint;
}

export interface ComputedSubscriptionSplitResult {
  readonly totalMinor: bigint;
  readonly ownMinor: bigint;
  readonly receivableMinor: bigint;
  readonly shares: readonly ComputedSubscriptionSplitShare[];
}

function assertShareWeight(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT
  ) {
    throw new ValidationError(
      `${label} must be an integer between 1 and ${MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT}`,
      { code: "INVALID_SPLIT_WEIGHT" },
    );
  }
  return value;
}

/**
 * Deterministic exact-BigInt subscription split calculator backed by
 * `splitPersonalExpense` (largest-remainder allocation).
 *
 * Guarantees:
 * - Zero floating-point arithmetic.
 * - `ownMinor + sum(shares) === totalMinor`.
 * - `ownMinor === 0n` when `ownerIncluded === false`.
 * - Output `shares` preserve input participant order while tie-breaking
 *   remainders deterministically by canonical participant key (`__own__`, then partyId).
 */
export function computeSubscriptionSplitShares(
  input: ComputeSubscriptionSplitInput,
): ComputedSubscriptionSplitResult {
  const totalMinor = assertPgBigInt(
    input.totalMinor,
    "subscription split totalMinor",
  );
  if (totalMinor <= 0n) {
    throw new ValidationError("Split totalMinor must be strictly positive", {
      code: "INVALID_SPLIT_TOTAL",
    });
  }
  if (!isSubscriptionSplitMode(input.splitMode)) {
    throw new ValidationError(
      `Invalid subscription split mode "${String(input.splitMode)}"`,
      { code: "INVALID_SPLIT_MODE" },
    );
  }
  if (!Array.isArray(input.participants) || input.participants.length === 0) {
    throw new ValidationError(
      "At least one participant is required for a subscription split",
      { code: "EMPTY_SPLIT_PARTICIPANTS" },
    );
  }
  if (input.participants.length > MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS) {
    throw new ValidationError(
      `Subscription split supports at most ${MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS} participants`,
      { code: "TOO_MANY_SPLIT_PARTICIPANTS" },
    );
  }

  const seenPartyIds = new Set<string>();
  const normalizedParticipants = input.participants.map((p, idx) => {
    const partyId = typeof p.partyId === "string" ? p.partyId.trim() : "";
    if (partyId.length === 0) {
      throw new ValidationError(
        `Participant[${idx}].partyId must be a non-empty string`,
        { code: "INVALID_PARTICIPANT" },
      );
    }
    const dedupKey = partyId.toLowerCase();
    if (seenPartyIds.has(dedupKey)) {
      throw new ValidationError(
        `Duplicate participant "${partyId}" in subscription split`,
        { code: "DUPLICATE_SPLIT_PARTICIPANT" },
      );
    }
    seenPartyIds.add(dedupKey);
    const sortKey =
      typeof p.partyAlias === "string" && p.partyAlias.trim().length > 0
        ? p.partyAlias.trim().toLowerCase()
        : dedupKey;
    return {
      partyId,
      sortKey,
      exactMinor: p.exactMinor,
      shareWeight: p.shareWeight,
    };
  });

  const ownerIncluded = Boolean(input.ownerIncluded);

  if (input.splitMode === "equal") {
    const participants: PersonalSplitParticipant[] = [];
    if (ownerIncluded) {
      participants.push({ id: "__self__", isOwn: true });
    }
    for (const p of normalizedParticipants) {
      participants.push({ id: p.partyId, sortKey: p.sortKey, isOwn: false });
    }
    const split = splitPersonalExpense({
      totalMinor,
      mode: "equal",
      participants,
    });
    return {
      totalMinor: split.totalMinor,
      ownMinor: split.ownMinor,
      receivableMinor: split.receivableMinor,
      shares: split.shares
        .filter((s) => !s.isOwn)
        .map((s) => ({ partyId: s.id, amountMinor: s.minor })),
    };
  }

  if (input.splitMode === "shares") {
    const participants: PersonalSplitParticipant[] = [];
    if (ownerIncluded) {
      const ownerWeight = assertShareWeight(
        input.ownerShareWeight,
        "ownerShareWeight",
      );
      participants.push({
        id: "__self__",
        isOwn: true,
        weight: BigInt(ownerWeight),
      });
    }
    for (let i = 0; i < normalizedParticipants.length; i += 1) {
      const p = normalizedParticipants[i]!;
      const weight = assertShareWeight(
        p.shareWeight,
        `participants[${i}].shareWeight`,
      );
      participants.push({
        id: p.partyId,
        sortKey: p.sortKey,
        isOwn: false,
        weight: BigInt(weight),
      });
    }
    const split = splitPersonalExpense({
      totalMinor,
      mode: "weight",
      participants,
    });
    return {
      totalMinor: split.totalMinor,
      ownMinor: split.ownMinor,
      receivableMinor: split.receivableMinor,
      shares: split.shares
        .filter((s) => !s.isOwn)
        .map((s) => ({ partyId: s.id, amountMinor: s.minor })),
    };
  }

  // exact mode
  let participantsSum = 0n;
  const participantExactList: Array<{ partyId: Id; exactMinor: bigint }> = [];
  for (let i = 0; i < normalizedParticipants.length; i += 1) {
    const p = normalizedParticipants[i]!;
    if (p.exactMinor === undefined || p.exactMinor === null) {
      throw new ValidationError(
        `participants[${i}].exactMinor is required for "exact" split mode`,
        { code: "INVALID_EXACT_SHARE" },
      );
    }
    const exactMinor = assertPgBigInt(
      p.exactMinor,
      `participants[${i}].exactMinor`,
    );
    if (exactMinor <= 0n) {
      throw new ValidationError(
        `participants[${i}].exactMinor must be strictly positive`,
        { code: "INVALID_EXACT_SHARE" },
      );
    }
    participantsSum = assertPgBigInt(
      participantsSum + exactMinor,
      "exact participants sum",
    );
    participantExactList.push({ partyId: p.partyId, exactMinor });
  }

  if (participantsSum > totalMinor) {
    throw new ValidationError(
      `Participant exact shares sum (${participantsSum.toString(10)}) exceeds totalMinor (${totalMinor.toString(10)})`,
      {
        code: "SPLIT_SUM_MISMATCH",
        details: {
          expectedMinor: totalMinor.toString(10),
          actualMinor: participantsSum.toString(10),
        },
      },
    );
  }

  const ownMinor = assertPgBigInt(
    totalMinor - participantsSum,
    "exact ownMinor",
  );
  if (!ownerIncluded && ownMinor !== 0n) {
    throw new ValidationError(
      `When ownerIncluded is false, exact shares sum (${participantsSum.toString(10)}) must equal totalMinor (${totalMinor.toString(10)})`,
      {
        code: "SPLIT_SUM_MISMATCH",
        details: {
          expectedMinor: totalMinor.toString(10),
          actualMinor: participantsSum.toString(10),
        },
      },
    );
  }

  const participants: PersonalSplitParticipant[] = [];
  if (ownerIncluded) {
    participants.push({
      id: "__self__",
      isOwn: true,
      exactMinor: ownMinor,
    });
  }
  for (const p of participantExactList) {
    participants.push({
      id: p.partyId,
      isOwn: false,
      exactMinor: p.exactMinor,
    });
  }

  const split = splitPersonalExpense({
    totalMinor,
    mode: "exact",
    participants,
  });
  return {
    totalMinor: split.totalMinor,
    ownMinor: split.ownMinor,
    receivableMinor: split.receivableMinor,
    shares: split.shares
      .filter((s) => !s.isOwn)
      .map((s) => ({ partyId: s.id, amountMinor: s.minor })),
  };
}

/**
 * Canonical subscription billing period key anchored to `next_due_on` (`YYYY-MM-DD`).
 */
export function computeSubscriptionPeriodKey(nextDueOn: Day): string {
  return assertIsoDay(nextDueOn);
}

/**
 * Pure UTC ISO calendar day addition (`YYYY-MM-DD` + `dueOffsetDays` in `0..60`).
 */
export function computeSubscriptionSplitDueOn(
  occurredOn: Day,
  dueOffsetDays: number,
): Day {
  const validDay = assertIsoDay(occurredOn);
  if (
    typeof dueOffsetDays !== "number" ||
    !Number.isInteger(dueOffsetDays) ||
    dueOffsetDays < 0 ||
    dueOffsetDays > MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS
  ) {
    throw new ValidationError(
      `dueOffsetDays must be an integer between 0 and ${MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS}`,
      { code: "INVALID_DUE_OFFSET_DAYS" },
    );
  }
  const year = Number.parseInt(validDay.slice(0, 4), 10);
  const month = Number.parseInt(validDay.slice(5, 7), 10);
  const dom = Number.parseInt(validDay.slice(8, 10), 10);
  const dt = new Date(Date.UTC(year, month - 1, dom) + dueOffsetDays * MS_PER_DAY);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Normalizes a user's optional BLIK phone number (stored strictly on
 * `public.user_ui_preferences`, never on counterparties) into `^\+?[0-9]{9,15}$`.
 *
 * Strictly enforces `assertNoCardSecretsInText` before and after stripping
 * formatting separators so payment card PANs are always rejected.
 */
export function normalizeBlikPhone(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new ValidationError("BLIK phone must be a string", {
      code: "INVALID_BLIK_PHONE",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  assertNoCardSecretsInText(trimmed, "blikPhone");
  const compact = trimmed.replace(BLIK_PHONE_STRIP_RE, "");
  assertNoCardSecretsInText(compact, "blikPhone");

  if (!BLIK_PHONE_CANONICAL_RE.test(compact)) {
    throw new ValidationError(
      "BLIK phone must contain 9 to 15 digits with an optional leading '+'",
      { code: "INVALID_BLIK_PHONE" },
    );
  }
  return compact;
}

export interface ReminderCopyOverrides {
  readonly subject?: string;
  readonly greeting?: string;
  readonly mainLine?: string;
  readonly blikLine?: string;
  readonly closingLine?: string;
}

export interface BuildReminderMessageInput {
  readonly partyAlias: string;
  readonly amountMinor: bigint;
  readonly currency: Currency;
  readonly dueOn?: Day | null;
  readonly today?: Day | null;
  readonly label?: string | null;
  readonly blikPhone?: string | null;
  readonly locale?: string | null;
  /** Optional localized copy overrides (e.g. from i18n JSON in `apps/web`). */
  readonly copy?: ReminderCopyOverrides;
}

export interface ReminderMessage {
  readonly subject: string;
  readonly body: string;
}

function formatReminderAmount(
  amountMinor: bigint,
  currency: Currency,
  locale: string,
): string {
  const normalizedCurrency = normalizeCurrency(currency);
  const scale = currencyScale(normalizedCurrency);
  const isNegative = amountMinor < 0n;
  const absMinor = isNegative ? -amountMinor : amountMinor;
  const factor = 10n ** BigInt(scale);
  const intPart = absMinor / factor;
  const fracPart = absMinor % factor;
  const fracDigits =
    scale > 0 ? fracPart.toString(10).padStart(scale, "0") : "";

  try {
    const intFormatted = new Intl.NumberFormat(locale, {
      useGrouping: true,
      maximumFractionDigits: 0,
    }).format(intPart);
    const currencyParts = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: normalizedCurrency,
      minimumFractionDigits: scale,
      maximumFractionDigits: scale,
    }).formatToParts(isNegative ? -1 : 1);

    let out = "";
    let insertedFraction = false;
    for (const part of currencyParts) {
      if (part.type === "integer") {
        out += intFormatted;
      } else if (part.type === "group") {
        // Grouping separators are already formatted into `intFormatted`.
      } else if (part.type === "fraction") {
        out += fracDigits;
        insertedFraction = true;
      } else if (part.type === "decimal") {
        if (scale > 0) {
          out += part.value;
        }
      } else {
        out += part.value;
      }
    }
    if (out.length > 0 && (scale === 0 || insertedFraction)) {
      return out;
    }
  } catch {
    // Fallback below
  }
  return `${formatMinorDecimal(amountMinor, normalizedCurrency)} ${normalizedCurrency}`;
}

/**
 * Builds a clean, user-editable settlement reminder subject + body for
 * manual sharing via Copy / WhatsApp / SMS / Email. Never sends messages
 * automatically and never includes counterparty contact PII.
 */
export function buildPersonalLoanReminderMessage(
  input: BuildReminderMessageInput,
): ReminderMessage {
  const alias = input.partyAlias.trim();
  if (alias.length === 0) {
    throw new ValidationError("partyAlias must be a non-empty string", {
      code: "INVALID_PARTY_ALIAS",
    });
  }
  const amountMinor = assertPgBigInt(input.amountMinor, "reminder amountMinor");
  if (amountMinor <= 0n) {
    throw new ValidationError("Reminder amountMinor must be strictly positive", {
      code: "INVALID_REMINDER_AMOUNT",
    });
  }
  const normalizedCurrency = normalizeCurrency(input.currency);
  const dueOn = input.dueOn ? assertIsoDay(input.dueOn) : null;
  const today = input.today ? assertIsoDay(input.today) : null;
  const isOverdue = Boolean(dueOn && today && dueOn < today);
  const blikPhone = normalizeBlikPhone(input.blikPhone);
  const label = input.label?.trim() || null;

  const rawLocale = input.locale?.trim() || "en";
  const isPolish = rawLocale.toLowerCase().startsWith("pl");
  const formattedAmount = formatReminderAmount(
    amountMinor,
    normalizedCurrency,
    rawLocale,
  );

  let subject: string;
  let greeting: string;
  let mainLine: string;
  let blikLine: string | null = null;
  let closingLine: string;

  if (isPolish) {
    const labelPart = label ? ` (${label})` : "";
    subject = label
      ? isOverdue
        ? `Przypomnienie (po terminie): ${label} — ${formattedAmount}`
        : `Przypomnienie o rozliczeniu: ${label} — ${formattedAmount}`
      : isOverdue
        ? `Przypomnienie (po terminie): rozliczenie — ${formattedAmount}`
        : `Przypomnienie o rozliczeniu — ${formattedAmount}`;
    greeting = `Cześć ${alias},`;
    mainLine = isOverdue
      ? `przypominam o zaległym rozliczeniu${labelPart}: ${formattedAmount} (termin minął ${dueOn}).`
      : dueOn
        ? `przypominam o rozliczeniu${labelPart}: ${formattedAmount} (termin: ${dueOn}).`
        : `przypominam o rozliczeniu${labelPart}: ${formattedAmount}.`;
    if (blikPhone) {
      blikLine = `Możesz przelać BLIK-iem na numer: ${blikPhone}.`;
    }
    closingLine = "Dzięki!";
  } else {
    const labelPart = label ? ` (${label})` : "";
    subject = label
      ? isOverdue
        ? `Overdue reminder: ${label} — ${formattedAmount}`
        : `Settlement reminder: ${label} — ${formattedAmount}`
      : isOverdue
        ? `Overdue settlement reminder — ${formattedAmount}`
        : `Settlement reminder — ${formattedAmount}`;
    greeting = `Hi ${alias},`;
    mainLine = isOverdue
      ? `Quick reminder about an overdue balance${labelPart}: ${formattedAmount} (was due ${dueOn}).`
      : dueOn
        ? `Quick reminder about our balance${labelPart}: ${formattedAmount} (due ${dueOn}).`
        : `Quick reminder about our balance${labelPart}: ${formattedAmount}.`;
    if (blikPhone) {
      blikLine = `You can send it via BLIK to: ${blikPhone}.`;
    }
    closingLine = "Thanks!";
  }

  const finalSubject = input.copy?.subject?.trim() || subject;
  const finalGreeting = input.copy?.greeting?.trim() || greeting;
  const finalMainLine = input.copy?.mainLine?.trim() || mainLine;
  const finalBlikLine =
    input.copy?.blikLine !== undefined
      ? input.copy.blikLine.trim() || null
      : blikLine;
  const finalClosingLine = input.copy?.closingLine?.trim() || closingLine;

  const lines = [finalGreeting, finalMainLine];
  if (finalBlikLine) {
    lines.push(finalBlikLine);
  }
  lines.push(finalClosingLine);
  const finalBody = lines.join("\n");

  assertNoCardSecretsInText(finalSubject, "reminderSubject");
  assertNoCardSecretsInText(finalBody, "reminderBody");

  return {
    subject: finalSubject,
    body: finalBody,
  };
}

export interface ReminderLinks {
  readonly whatsappUrl: string;
  readonly smsUrl: string;
  readonly mailtoUrl: string;
}

/**
 * Builds strictly URL-encoded, recipient-free share deep links for WhatsApp,
 * SMS, and Email (`mailto:`). Never embeds recipient phone/email PII and
 * always encodes `&`, `?`, `#`, newlines, and scheme strings safely.
 */
export function buildReminderLinks(input: {
  readonly subject: string;
  readonly body: string;
}): ReminderLinks {
  assertNoCardSecretsInText(input.subject, "reminderSubject");
  assertNoCardSecretsInText(input.body, "reminderBody");
  const encodedSubject = encodeURIComponent(input.subject);
  const encodedBody = encodeURIComponent(input.body);
  return {
    whatsappUrl: `https://wa.me/?text=${encodedBody}`,
    smsUrl: `sms:?body=${encodedBody}`,
    mailtoUrl: `mailto:?subject=${encodedSubject}&body=${encodedBody}`,
  };
}
