import { assertIsoDay, normalizeCurrency, type SupportedCurrency } from "./money.js";
import type { BankRow } from "./ports.js";
import type { Day, Id } from "./types.js";

export const INBOX_AUTO_MATCH_WINDOW_DAYS = 3;
export const INBOX_PROPOSAL_WINDOW_DAYS = 6;

export interface InboxCandidate {
  readonly id: Id;
  readonly accountId: Id;
  readonly scopeId: Id;
  readonly row: BankRow;
  readonly reference: string | null;
  readonly uncertain: boolean;
}

export type InboxMatchConflictReason =
  | "AMBIGUOUS_MULTIPLICITY"
  | "DATE_WINDOW_EXCEEDED"
  | "UNCERTAIN_CANDIDATE"
  | "UNCERTAIN_CATEGORY"
  | "TIP_OR_AMOUNT_MISMATCH"
  | "PARTIAL_SETTLEMENT"
  | "FX_CURRENCY_MISMATCH"
  | "REVERSAL_OR_CANCELLATION"
  | "SCOPE_MISMATCH";

export interface InboxMatchReviewDetail {
  readonly candidateIds: readonly Id[];
  readonly reasons: readonly InboxMatchConflictReason[];
}

export interface InboxMatchDetailedResult {
  readonly matches: Map<Id, Id | "review_required">;
  readonly bankMatches: Map<Id, Id | "review_required">;
  readonly eventReviews: Map<Id, InboxMatchReviewDetail>;
  readonly bankReviews: Map<Id, InboxMatchReviewDetail>;
}

const LATIN_SPECIAL_MAP: Readonly<Record<string, string>> = {
  ł: "l",
  Ł: "l",
  đ: "d",
  Đ: "d",
  ø: "o",
  Ø: "o",
  ß: "ss",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
};

const LATIN_SPECIAL_RE = /[łŁđĐøØßæÆœŒ]/g;
const DIACRITIC_RE = /\p{Diacritic}/gu;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;

const UNCERTAIN_MERCHANT_RE =
  /\b(?:hotel|hotels|motel|hostel|aparthotel|resort|pensjonat|nocleg|noclegi|hilton|marriott|sheraton|radisson|novotel|ibis|mercure|hyatt|accor|airbnb|booking\s+com|orlen|pkn\s+orlen|shell|circle\s+k|lotos|moya|amic|bp|stacja\s+paliw|stacja\s+benzynowa|paliwo|paliwa|fuel|petrol|gas\s+station|diesel|benzyna|tankowanie|car\s+rental|rent\s+a\s+car|wypozyczalnia|sixt|hertz|avis|europcar|enterprise|alamo|budget\s+rent|panek|traficar|express\s+rent)\b/i;

const REVERSAL_OR_CANCELLATION_RE =
  /\b(?:anulowanie|anulowano|anulacja|storno|zwrot|odwrocenie|cofniecie|zwolnienie\s+blokady|reversal|reversed|cancel|canceled|cancelled|cancellation|void|voided|refund|refunded|chargeback|released\s+hold|release\s+auth)\b/i;

const GENERIC_MERCHANT_TOKENS = new Set([
  // Payment / terminal / legal / geographic boilerplate
  "pos",
  "terminal",
  "platnosc",
  "karta",
  "card",
  "payment",
  "zakup",
  "zakupy",
  "sklep",
  "sklepy",
  "store",
  "shop",
  "market",
  "supermarket",
  "hipermarket",
  "galeria",
  "centrum",
  "corner",
  "service",
  "services",
  "company",
  "group",
  "online",
  "express",
  "city",
  "central",
  "plaza",
  "polska",
  "poland",
  "warszawa",
  "warsaw",
  "krakow",
  "gdansk",
  "wroclaw",
  "poznan",
  "lodz",
  "katowice",
  "szczecin",
  "bydgoszcz",
  "lublin",
  "bialystok",
  "gdynia",
  "sopot",
  "czestochowa",
  "radom",
  "torun",
  "sosnowiec",
  "rzeszow",
  "kielce",
  "gliwice",
  "olsztyn",
  "zabrze",
  "bielsko",
  "biala",
  "bytom",
  "opole",
  "zielona",
  "gora",
  "gorzow",
  "elblag",
  "plock",
  "kalisz",
  "koszalin",
  "legnica",
  "mokotow",
  "wola",
  "ochota",
  "ursynow",
  "zoliborz",
  "srodmiescie",
  "wilanow",
  "bemowo",
  "bielany",
  "bialoleka",
  "targowek",
  "wawer",
  "ursus",
  "wlochy",
  "praga",
  "kazimierz",
  "podgorze",
  "wrzeszcz",
  "oliwa",
  "krzyki",
  "grunwald",
  "jezyce",
  "piaseczno",
  "pruszkow",
  "berlin",
  "sarl",
  "gmbh",
  "ltd",
  "inc",
  "pkn",
  "zoo",
  // Leading category descriptors (must not match unrelated brands on their own)
  "bank",
  "hotel",
  "hotels",
  "motel",
  "hostel",
  "aparthotel",
  "resort",
  "pensjonat",
  "stacja",
  "paliw",
  "paliwa",
  "paliwo",
  "benzynowa",
  "fuel",
  "petrol",
  "gas",
  "station",
  "wypozyczalnia",
  "car",
  "rental",
  "rent",
  "restauracja",
  "restaurant",
  "bar",
  "cafe",
  "kawiarnia",
  "bistro",
  "pizzeria",
  "trattoria",
  "apteka",
  "salon",
  "studio",
  // Common 2-letter stopwords / country / legal suffixes
  "pl",
  "eu",
  "sp",
  "ul",
  "al",
  "de",
  "uk",
  "us",
  "co",
  "bv",
  "sa",
  "ag",
  "nv",
  "se",
  "as",
  "ab",
  "oy",
  "no",
  "nr",
  "na",
  "do",
  "za",
  "od",
  "po",
  "to",
  "in",
  "of",
  "at",
  "by",
  "on",
  "or",
  "an",
  "st",
  "id",
  "tx",
  "oo",
  "sc",
  "sj",
  "phu",
  "fhu",
  "pphu",
]);

function extractInformativeTokens(normalizedText: string): string[] {
  if (normalizedText.length === 0) {
    return [];
  }
  return normalizedText
    .split(" ")
    .filter(
      (tok) =>
        tok.length >= 2 &&
        !GENERIC_MERCHANT_TOKENS.has(tok) &&
        !/^\d+$/.test(tok) &&
        !/^(?:[a-z]\d{3,}|(?:nr|no|id|pos|pl)\d+)$/.test(tok),
    );
}

interface NativePlainDate {
  until(
    other: NativePlainDate,
    options: { readonly largestUnit: "day" },
  ): { readonly days: number };
}

interface NativeTemporalNamespace {
  readonly PlainDate: {
    from(isoDay: string): NativePlainDate;
  };
}

function getTemporalPlainDate(): NativeTemporalNamespace["PlainDate"] {
  const temporal = (
    globalThis as unknown as { readonly Temporal?: NativeTemporalNamespace }
  ).Temporal;
  if (!temporal?.PlainDate) {
    throw new Error("Node 26 native Temporal.PlainDate is required");
  }
  return temporal.PlainDate;
}

function calendarDayDiff(a: Day, b: Day): number {
  const PlainDate = getTemporalPlainDate();
  const da = PlainDate.from(assertIsoDay(a));
  const db = PlainDate.from(assertIsoDay(b));
  return Math.abs(da.until(db, { largestUnit: "day" }).days);
}

function effectiveDayGap(eventRow: BankRow, bankRow: BankRow): number {
  const bookedDiff = calendarDayDiff(eventRow.booked, bankRow.booked);
  const anchorDiff = eventRow.occurred
    ? calendarDayDiff(eventRow.occurred, bankRow.booked)
    : bookedDiff;
  return Math.min(bookedDiff, anchorDiff);
}

function eqId(a: Id, b: Id): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function signOf(value: bigint): -1 | 0 | 1 {
  if (value < 0n) return -1;
  if (value > 0n) return 1;
  return 0;
}

export function normalizeInboxText(value: string | null | undefined): string {
  if (typeof value !== "string") {
    return "";
  }
  const foldedSpecial = value.replace(
    LATIN_SPECIAL_RE,
    (ch) => LATIN_SPECIAL_MAP[ch] ?? ch,
  );
  return foldedSpecial
    .normalize("NFKD")
    .replace(DIACRITIC_RE, "")
    .toLowerCase()
    .replace(NON_ALNUM_RE, " ")
    .trim();
}

export function normalizeInboxReference(
  ref: string | null | undefined,
): string | null {
  const norm = normalizeInboxText(ref);
  return norm.length > 0 ? norm : null;
}

export function isUncertainInboxMerchant(row: BankRow): boolean {
  const combined = `${normalizeInboxText(row.payee)} ${normalizeInboxText(row.title)}`.trim();
  if (combined.length === 0) {
    return false;
  }
  return UNCERTAIN_MERCHANT_RE.test(combined);
}

export function isReversalOrCancellationRow(row: BankRow): boolean {
  const combined = `${normalizeInboxText(row.payee)} ${normalizeInboxText(row.title)}`.trim();
  if (combined.length === 0) {
    return false;
  }
  return REVERSAL_OR_CANCELLATION_RE.test(combined);
}

function tokenSequencesMatchForInbox(
  eventTokens: readonly string[],
  bankTokens: readonly string[],
): boolean {
  if (eventTokens.length === 0 || bankTokens.length === 0) {
    return false;
  }

  const eventPrimary = eventTokens[0]!;
  const bankPrimary = bankTokens[0]!;

  // Anchor matching strictly on informative brand tokens in order:
  // - Never match unbounded partial-word substrings ("tesco" inside "montesco")
  // - Never match solely on secondary/trailing location tokens ("mokotow") when
  //   primary brands disagree ("lidl" vs "carrefour")
  // - Never match distinct multi-word brands that merely share a first token
  //   ("Media Markt" vs "Media Expert", "Euro RTV" vs "Euro Net")
  // - Supports single-word brands paired with branch/store suffixes ("BP" <-> "BP Mokotow",
  //   "Biedronka Warszawa" <-> "BIEDRONKA 4123").
  if (eventPrimary === bankPrimary) {
    const minLen = Math.min(eventTokens.length, bankTokens.length);
    for (let i = 1; i < minLen; i += 1) {
      if (eventTokens[i] !== bankTokens[i]) {
        return false;
      }
    }
    return true;
  }

  // Handle compound-word spacing variations of the primary brand only
  // (e.g. "Media Markt" <-> "MediaMarkt"), still enforcing agreement on any shared trailing tokens.
  if (
    eventTokens.length >= 2 &&
    eventPrimary.length + eventTokens[1]!.length >= 5 &&
    `${eventPrimary}${eventTokens[1]!}` === bankPrimary
  ) {
    const tailLen = Math.min(eventTokens.length - 2, bankTokens.length - 1);
    for (let i = 0; i < tailLen; i += 1) {
      if (eventTokens[i + 2] !== bankTokens[i + 1]) {
        return false;
      }
    }
    return true;
  }
  if (
    bankTokens.length >= 2 &&
    bankPrimary.length + bankTokens[1]!.length >= 5 &&
    `${bankPrimary}${bankTokens[1]!}` === eventPrimary
  ) {
    const tailLen = Math.min(bankTokens.length - 2, eventTokens.length - 1);
    for (let i = 0; i < tailLen; i += 1) {
      if (bankTokens[i + 2] !== eventTokens[i + 1]) {
        return false;
      }
    }
    return true;
  }

  return false;
}

export function merchantsMatchForInboxCore(
  eventRow: BankRow,
  bankRow: BankRow,
): boolean {
  const eventPayee = normalizeInboxText(eventRow.payee);
  if (eventPayee.length === 0) {
    return false;
  }
  const bankPayee = normalizeInboxText(bankRow.payee);
  const bankTitle = normalizeInboxText(bankRow.title);

  if (eventPayee === bankPayee || eventPayee === bankTitle) {
    return true;
  }

  // Strip generic/category/numeric tokens BEFORE primary-brand alignment so
  // generic words ("Sklep", "POS", "Hotel") never trigger false-positive matches
  // while leading category words ("Hotel Hilton" -> "hilton") and short brands
  // ("BP" / "BP Mokotow" -> "bp") match accurately.
  const eventTokens = extractInformativeTokens(eventPayee);
  if (eventTokens.length === 0) {
    return false;
  }
  const bankPayeeTokens = extractInformativeTokens(bankPayee);
  const bankTitleTokens = extractInformativeTokens(bankTitle);
  if (bankPayeeTokens.length === 0 && bankTitleTokens.length === 0) {
    return false;
  }

  return (
    tokenSequencesMatchForInbox(eventTokens, bankPayeeTokens) ||
    tokenSequencesMatchForInbox(eventTokens, bankTitleTokens)
  );
}

interface NormalizedCandidate {
  readonly candidate: InboxCandidate;
  readonly currency: SupportedCurrency;
  readonly ref: string | null;
  readonly uncertainMerchant: boolean;
  readonly reversalMarker: boolean;
}

function normalizeCandidate(candidate: InboxCandidate): NormalizedCandidate {
  return {
    candidate,
    currency: normalizeCurrency(candidate.row.amount.currency),
    ref: normalizeInboxReference(candidate.reference),
    uncertainMerchant: isUncertainInboxMerchant(candidate.row),
    reversalMarker: isReversalOrCancellationRow(candidate.row),
  };
}

interface MutableReviewAcc {
  readonly candidateIds: Set<Id>;
  readonly reasons: Set<InboxMatchConflictReason>;
}

function addReviewEntry(
  map: Map<Id, MutableReviewAcc>,
  ownerId: Id,
  candidateId: Id,
  reasons: readonly InboxMatchConflictReason[],
): void {
  let acc = map.get(ownerId);
  if (!acc) {
    acc = { candidateIds: new Set<Id>(), reasons: new Set<InboxMatchConflictReason>() };
    map.set(ownerId, acc);
  }
  acc.candidateIds.add(candidateId);
  for (const r of reasons) {
    acc.reasons.add(r);
  }
}

export function matchInboxDetailed(
  events: readonly InboxCandidate[],
  bank: readonly InboxCandidate[],
): InboxMatchDetailedResult {
  const matches = new Map<Id, Id | "review_required">();
  const bankMatches = new Map<Id, Id | "review_required">();
  const eventReviewAcc = new Map<Id, MutableReviewAcc>();
  const bankReviewAcc = new Map<Id, MutableReviewAcc>();

  if (events.length === 0 || bank.length === 0) {
    return {
      matches,
      bankMatches,
      eventReviews: new Map(),
      bankReviews: new Map(),
    };
  }

  const normEvents = events.map(normalizeCandidate);
  const normBanks = bank.map(normalizeCandidate);

  // Layer 1: Exact auto-match bipartite graph G_exact and pre-match blocking conflicts
  const exactEventAdj = new Map<Id, Id[]>();
  const exactBankAdj = new Map<Id, Id[]>();
  const blockingEventConflicts = new Map<Id, Array<{ bankId: Id; reasons: InboxMatchConflictReason[] }>>();
  const blockingBankConflicts = new Map<Id, Array<{ eventId: Id; reasons: InboxMatchConflictReason[] }>>();

  for (const ne of normEvents) {
    const e = ne.candidate;
    for (const nb of normBanks) {
      const b = nb.candidate;
      const refMatches = ne.ref !== null && nb.ref !== null && ne.ref === nb.ref;
      const refConflicts = ne.ref !== null && nb.ref !== null && ne.ref !== nb.ref;
      if (refConflicts) {
        continue;
      }

      const identityMatches = refMatches || merchantsMatchForInboxCore(e.row, b.row);
      if (!identityMatches) {
        continue;
      }

      const gap = effectiveDayGap(e.row, b.row);
      if (gap > INBOX_PROPOSAL_WINDOW_DAYS) {
        continue;
      }

      const sameScope = eqId(e.scopeId, b.scopeId);
      const sameAccount = eqId(e.accountId, b.accountId);
      const sameCurrency = ne.currency === nb.currency;
      const eMinor = e.row.amount.minor;
      const bMinor = b.row.amount.minor;
      const exactAmount = eMinor === bMinor && eMinor !== 0n;
      const oppositeSignSameAbs =
        signOf(eMinor) !== 0 &&
        signOf(bMinor) !== 0 &&
        signOf(eMinor) === -signOf(bMinor) &&
        absBigInt(eMinor) === absBigInt(bMinor);

      // Cross-scope conflict blocks auto-match even across different accounts
      if (!sameScope && sameCurrency && exactAmount) {
        const listE = blockingEventConflicts.get(e.id) ?? [];
        listE.push({ bankId: b.id, reasons: ["SCOPE_MISMATCH"] });
        blockingEventConflicts.set(e.id, listE);

        const listB = blockingBankConflicts.get(b.id) ?? [];
        listB.push({ eventId: e.id, reasons: ["SCOPE_MISMATCH"] });
        blockingBankConflicts.set(b.id, listB);
        continue;
      }

      if (!sameScope || !sameAccount) {
        continue;
      }

      // Reversal / cancellation blocks auto-match
      if (
        (sameCurrency && oppositeSignSameAbs) ||
        ne.reversalMarker ||
        nb.reversalMarker
      ) {
        const listE = blockingEventConflicts.get(e.id) ?? [];
        listE.push({ bankId: b.id, reasons: ["REVERSAL_OR_CANCELLATION"] });
        blockingEventConflicts.set(e.id, listE);

        const listB = blockingBankConflicts.get(b.id) ?? [];
        listB.push({ eventId: e.id, reasons: ["REVERSAL_OR_CANCELLATION"] });
        blockingBankConflicts.set(b.id, listB);
        continue;
      }

      // Exact window same-amount candidates: if either side is uncertain or an uncertain
      // category, register a blocking conflict so no sibling candidate can falsely auto-match
      // to the same bank row or booking under multiplicity.
      if (sameCurrency && exactAmount && gap <= INBOX_AUTO_MATCH_WINDOW_DAYS) {
        if (
          e.uncertain ||
          b.uncertain ||
          ne.uncertainMerchant ||
          nb.uncertainMerchant
        ) {
          const uncertainReasons: InboxMatchConflictReason[] = [];
          if (e.uncertain || b.uncertain) {
            uncertainReasons.push("UNCERTAIN_CANDIDATE");
          }
          if (ne.uncertainMerchant || nb.uncertainMerchant) {
            uncertainReasons.push("UNCERTAIN_CATEGORY");
          }
          const listE = blockingEventConflicts.get(e.id) ?? [];
          listE.push({ bankId: b.id, reasons: uncertainReasons });
          blockingEventConflicts.set(e.id, listE);

          const listB = blockingBankConflicts.get(b.id) ?? [];
          listB.push({ eventId: e.id, reasons: uncertainReasons });
          blockingBankConflicts.set(b.id, listB);
        } else {
          const eNeighbors = exactEventAdj.get(e.id) ?? [];
          eNeighbors.push(b.id);
          exactEventAdj.set(e.id, eNeighbors);

          const bNeighbors = exactBankAdj.get(b.id) ?? [];
          bNeighbors.push(e.id);
          exactBankAdj.set(b.id, bNeighbors);
        }
      }
    }
  }

  const matchedEvents = new Set<Id>();
  const matchedBanks = new Set<Id>();

  // Resolve Layer 1 exact graph: strictly degree 1 on both sides AND no blocking conflicts
  for (const ne of normEvents) {
    const eId = ne.candidate.id;
    const eNeighbors = exactEventAdj.get(eId);
    if (!eNeighbors || eNeighbors.length === 0) {
      continue;
    }

    const eBlockers = blockingEventConflicts.get(eId);
    if (eNeighbors.length === 1) {
      const bId = eNeighbors[0]!;
      const bNeighbors = exactBankAdj.get(bId) ?? [];
      const bBlockers = blockingBankConflicts.get(bId);
      if (
        bNeighbors.length === 1 &&
        (!eBlockers || eBlockers.length === 0) &&
        (!bBlockers || bBlockers.length === 0)
      ) {
        matchedEvents.add(eId);
        matchedBanks.add(bId);
        matches.set(eId, bId);
        bankMatches.set(bId, eId);
      } else {
        const reasons: InboxMatchConflictReason[] = [];
        if (bNeighbors.length > 1) {
          reasons.push("AMBIGUOUS_MULTIPLICITY");
        }
        if (eBlockers) {
          for (const blk of eBlockers) {
            reasons.push(...blk.reasons);
          }
        }
        if (bBlockers) {
          for (const blk of bBlockers) {
            reasons.push(...blk.reasons);
          }
        }
        const effectiveReasons: readonly InboxMatchConflictReason[] =
          reasons.length > 0 ? reasons : ["AMBIGUOUS_MULTIPLICITY"];
        matches.set(eId, "review_required");
        bankMatches.set(bId, "review_required");
        addReviewEntry(eventReviewAcc, eId, bId, effectiveReasons);
        addReviewEntry(bankReviewAcc, bId, eId, effectiveReasons);
      }
    } else {
      matches.set(eId, "review_required");
      for (const bId of eNeighbors) {
        bankMatches.set(bId, "review_required");
        addReviewEntry(eventReviewAcc, eId, bId, ["AMBIGUOUS_MULTIPLICITY"]);
        addReviewEntry(bankReviewAcc, bId, eId, ["AMBIGUOUS_MULTIPLICITY"]);
      }
    }
  }

  // Ensure any bank node with exact degree > 1 also flags all its event neighbors
  for (const [bId, eNeighbors] of exactBankAdj.entries()) {
    if (eNeighbors.length > 1) {
      bankMatches.set(bId, "review_required");
      for (const eId of eNeighbors) {
        matches.set(eId, "review_required");
        addReviewEntry(eventReviewAcc, eId, bId, ["AMBIGUOUS_MULTIPLICITY"]);
        addReviewEntry(bankReviewAcc, bId, eId, ["AMBIGUOUS_MULTIPLICITY"]);
      }
    }
  }

  // Layer 2: Unmatched events vs unmatched bank rows -> proposal / conflict detection
  for (const ne of normEvents) {
    const e = ne.candidate;
    if (matchedEvents.has(e.id)) {
      continue;
    }
    for (const nb of normBanks) {
      const b = nb.candidate;
      if (matchedBanks.has(b.id)) {
        continue;
      }

      const refMatches = ne.ref !== null && nb.ref !== null && ne.ref === nb.ref;
      const refConflicts = ne.ref !== null && nb.ref !== null && ne.ref !== nb.ref;
      if (refConflicts) {
        continue;
      }

      const identityMatches = refMatches || merchantsMatchForInboxCore(e.row, b.row);
      if (!identityMatches) {
        continue;
      }

      const gap = effectiveDayGap(e.row, b.row);
      if (gap > INBOX_PROPOSAL_WINDOW_DAYS) {
        continue;
      }

      const sameScope = eqId(e.scopeId, b.scopeId);
      const sameAccount = eqId(e.accountId, b.accountId);
      const sameCurrency = ne.currency === nb.currency;
      const eMinor = e.row.amount.minor;
      const bMinor = b.row.amount.minor;
      const exactAmount = eMinor === bMinor && eMinor !== 0n;
      const sameSign = signOf(eMinor) !== 0 && signOf(eMinor) === signOf(bMinor);
      const oppositeSignSameAbs =
        signOf(eMinor) !== 0 &&
        signOf(bMinor) !== 0 &&
        signOf(eMinor) === -signOf(bMinor) &&
        absBigInt(eMinor) === absBigInt(bMinor);

      const reasons: InboxMatchConflictReason[] = [];

      if (!sameScope) {
        if (sameCurrency && exactAmount) {
          reasons.push("SCOPE_MISMATCH");
        }
      } else if (sameAccount) {
        if (
          (sameCurrency && oppositeSignSameAbs) ||
          ne.reversalMarker ||
          nb.reversalMarker
        ) {
          reasons.push("REVERSAL_OR_CANCELLATION");
        }

        if (sameCurrency && sameSign) {
          if (e.uncertain || b.uncertain) {
            reasons.push("UNCERTAIN_CANDIDATE");
          }
          if (ne.uncertainMerchant || nb.uncertainMerchant) {
            reasons.push("UNCERTAIN_CATEGORY");
          }
          if (gap > INBOX_AUTO_MATCH_WINDOW_DAYS) {
            reasons.push("DATE_WINDOW_EXCEEDED");
          }
          if (!exactAmount) {
            if (absBigInt(bMinor) < absBigInt(eMinor)) {
              reasons.push("PARTIAL_SETTLEMENT");
            } else if (absBigInt(bMinor) > absBigInt(eMinor)) {
              reasons.push("TIP_OR_AMOUNT_MISMATCH");
            }
          }
        } else if (!sameCurrency && sameSign) {
          reasons.push("FX_CURRENCY_MISMATCH");
        }
      }

      if (reasons.length > 0) {
        matches.set(e.id, "review_required");
        bankMatches.set(b.id, "review_required");
        addReviewEntry(eventReviewAcc, e.id, b.id, reasons);
        addReviewEntry(bankReviewAcc, b.id, e.id, reasons);
      }
    }
  }

  const eventReviews = new Map<Id, InboxMatchReviewDetail>();
  for (const [id, acc] of eventReviewAcc.entries()) {
    eventReviews.set(id, {
      candidateIds: [...acc.candidateIds],
      reasons: [...acc.reasons],
    });
  }

  const bankReviews = new Map<Id, InboxMatchReviewDetail>();
  for (const [id, acc] of bankReviewAcc.entries()) {
    bankReviews.set(id, {
      candidateIds: [...acc.candidateIds],
      reasons: [...acc.reasons],
    });
  }

  return {
    matches,
    bankMatches,
    eventReviews,
    bankReviews,
  };
}

export function matchInbox(
  events: readonly InboxCandidate[],
  bank: readonly InboxCandidate[],
): Map<Id, Id | "review_required"> {
  return matchInboxDetailed(events, bank).matches;
}
