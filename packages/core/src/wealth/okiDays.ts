import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  normalizeCurrency,
  roundRatio,
  type SupportedCurrency,
} from "../money.js";
import type { OpeningState } from "../opening.js";
import {
  type BondEngine,
  isAllowedOkiCashKindGroup,
  isOkiCashKind,
  isOkiGroup,
  type Observation,
  OKI_GROUPS,
  type OkiCashEventKind,
  type OkiCashKind,
  type OkiDay,
  type OkiEvidence,
  type OkiGroup,
  type OkiValuationBasis,
  type Quote,
  type QuoteBasis,
} from "../ports.js";
import {
  type Currency,
  type Day,
  DomainError,
  type Id,
  type Instant,
  type Ratio,
  ValidationError,
} from "../types.js";
import { valueCryptoQtyAtQuote } from "./crypto.js";
import {
  addDaysIsoDay,
  buildBrokerInstrumentLookupKeys,
  compareSameDayMarketQuotes,
  enumerateCalendarDays,
  isoWeekday,
  type WealthAccountInput,
  type WealthBrokerTradeInput,
  type WealthFxQuoteInput,
  type WealthInstrumentInput,
  type WealthMarketQuoteInput,
  type WealthTransactionInput,
} from "./netWorth.js";
import { compareTradeOrder } from "./trades.js";

export type { OkiDay } from "../ports.js";

const DEFAULT_TAX_FX_LOOKBACK_DAYS = 14;
const NBP_TABLE_A_SOURCE = "nbp:table_a";
const ART_26_LEGAL_BASIS_RE =
  /(^|[^a-zA-Z0-9])art\.?\s*26([^a-zA-Z0-9]|$)/i;
const STATUTORY_OKI_GROUPS: readonly Exclude<OkiGroup, "unclassified">[] = [
  "savings",
  "investment",
  "non_exempt",
];

export interface OkiDayComponent {
  readonly okiAccountId: Id;
  readonly portfolioId: Id;
  readonly day: Day;
  readonly componentKey: string;
  readonly instrumentId: Id | null;
  readonly bondPositionId: Id | null;
  readonly accountId: Id | null;
  readonly cashEventId: Id | null;
  readonly quantityAtoms: bigint | null;
  readonly quantityScale: number | null;
  readonly minor: bigint | null;
  readonly valuationBasis: OkiValuationBasis;
  readonly sourceDay: Day | null;
  readonly group: OkiGroup;
  readonly fxRateDay: Day | null;
  readonly missing: string[];
}

export interface OkiAccountValuationInput {
  readonly okiAccountId: Id;
  readonly portfolioId: Id;
  readonly taxpayerId: Id;
  readonly opened: Day;
  readonly closed: Day | null;
  readonly fundException: boolean;
  readonly settlementAccountId: Id | null;
  readonly settlementOpeningState?: OpeningState;
}

export interface OkiClassificationInput {
  readonly okiAccountId: Id;
  readonly instrumentId: Id | null;
  readonly bondPositionId: Id | null;
  readonly cashKind: OkiCashKind | null;
  readonly evidence: readonly OkiEvidence[];
}

export interface OkiCashEventInput {
  readonly id: Id;
  readonly okiAccountId: Id;
  readonly portfolioId: Id;
  readonly eventKind: OkiCashEventKind;
  readonly eventDay: Day;
  readonly lastValuationDay: Day | null;
  readonly settledOn: Day | null;
  readonly cashKind: OkiCashKind;
  readonly currency: Currency;
  readonly amountMinor: bigint;
  readonly plnMinor: bigint | null;
  readonly fxRateDay: Day | null;
  readonly confirmed: boolean;
  readonly transactionId?: Id | null;
  readonly transactionAccountId: Id | null;
  readonly transactionBookedOn: Day | null;
}

export interface OkiBondPositionInput {
  readonly id: Id;
  readonly portfolioId: Id;
  readonly series: string;
  readonly units: number;
  readonly boughtOn: Day;
  readonly redeemedOn: Day | null;
}

export type OkiInstrumentValuationSpec =
  | {
      readonly okiAccountId?: Id;
      readonly instrumentId: Id;
      readonly validFrom?: Day;
      readonly validTo?: Day | null;
      readonly basis: "issue_price";
      readonly issuePriceMinor: bigint;
      readonly issueOn: Day;
      readonly currency: Currency;
    }
  | {
      readonly okiAccountId?: Id;
      readonly instrumentId: Id;
      readonly validFrom?: Day;
      readonly validTo?: Day | null;
      readonly basis: "linear_discount";
      readonly issuePriceMinor: bigint;
      readonly nominalMinor: bigint;
      readonly issueOn: Day;
      readonly maturityOn: Day;
      readonly currency: Currency;
    };

export interface OkiDailyReconstructionInput {
  readonly from: Day;
  readonly to: Day;
  readonly accounts: readonly OkiAccountValuationInput[];
  readonly cashAccounts?: readonly WealthAccountInput[];
  readonly transactions?: readonly WealthTransactionInput[];
  readonly instruments?: readonly WealthInstrumentInput[];
  readonly brokerTrades?: readonly WealthBrokerTradeInput[];
  readonly bondPositions?: readonly OkiBondPositionInput[];
  readonly bondEngine?: BondEngine;
  readonly macroObservations?: readonly Observation[];
  readonly bondsByPositionAndDay?: ReadonlyMap<string, bigint>;
  readonly instrumentSpecs?: readonly OkiInstrumentValuationSpec[];
  readonly classifications?: readonly OkiClassificationInput[];
  readonly cashEvents?: readonly OkiCashEventInput[];
  readonly quotes?: readonly WealthMarketQuoteInput[];
  readonly taxFxQuotes?: readonly WealthFxQuoteInput[];
  readonly closedDays?: ReadonlySet<Day>;
  readonly closedDaysByInstrument?: ReadonlyMap<string, ReadonlySet<Day>>;
  readonly closedDaysByMic?: ReadonlyMap<string, ReadonlySet<Day>>;
  readonly taxFxLookbackDays?: number;
  readonly classify?: (day: Day, evidence: readonly OkiEvidence[]) => OkiGroup;
}

export interface OkiDailyReconstructionResult {
  readonly days: OkiDay[];
  readonly components: OkiDayComponent[];
}

function dayToUtcEpochDays(day: Day): number {
  const valid = assertIsoDay(day);
  const [y, m, d] = valid.split("-").map((v) => Number.parseInt(v, 10));
  return Math.floor(Date.UTC(y!, m! - 1, d!) / 86_400_000);
}

function easterSundayUtcEpochDays(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function utcEpochDaysToIsoDay(epochDays: number): Day {
  const dt = new Date(epochDays * 86_400_000);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}` as Day;
}

/**
 * Returns Polish statutory public holidays when NBP does NOT publish Table A
 * exchange rate fixings (weekends are checked separately via `isoWeekday > 5`).
 *
 * Includes: Jan 1, Jan 6 (from 2011), Easter Sunday, Easter Monday, May 1, May 3,
 * Pentecost (`easter + 49`), Corpus Christi (`easter + 60`), Aug 15, Nov 1, Nov 11,
 * Dec 24 (Wigilia — statutory holiday from 2025 onward), Dec 25, Dec 26.
 * Note: Good Friday (`easter - 2`) and weekday Dec 31 ARE regular NBP working days.
 */
export function polishNbpNonWorkingDays(year: number): ReadonlySet<Day> {
  if (!Number.isInteger(year) || year < 1991 || year > 2100) {
    throw new ValidationError(
      `Unsupported Polish NBP calendar year: ${String(year)}`,
      { code: "INVALID_YEAR" },
    );
  }
  const yyyy = String(year).padStart(4, "0");
  const easter = easterSundayUtcEpochDays(year);
  const nonWorking = new Set<Day>([
    `${yyyy}-01-01`,
    ...(year >= 2011 ? [`${yyyy}-01-06` as Day] : []),
    utcEpochDaysToIsoDay(easter), // Easter Sunday
    utcEpochDaysToIsoDay(easter + 1), // Easter Monday
    `${yyyy}-05-01`,
    `${yyyy}-05-03`,
    utcEpochDaysToIsoDay(easter + 49), // Pentecost
    utcEpochDaysToIsoDay(easter + 60), // Corpus Christi
    `${yyyy}-08-15`,
    `${yyyy}-11-01`,
    `${yyyy}-11-11`,
    ...(year >= 2025 ? [`${yyyy}-12-24` as Day] : []), // Wigilia (statutory from 2025)
    `${yyyy}-12-25`,
    `${yyyy}-12-26`,
  ]);
  return nonWorking;
}

/**
 * Returns the exact preceding NBP Table A working day strictly before `day`
 * (Polish OKI Act art. 24 D-1 tax FX fixing day).
 */
export function expectedNbpFixingDay(day: Day): Day {
  const validDay = assertIsoDay(day);
  let cursor = addDaysIsoDay(validDay, -1);
  const holidayCache = new Map<number, ReadonlySet<Day>>();
  for (let steps = 0; steps < 31; steps += 1) {
    if (isoWeekday(cursor) <= 5) {
      const year = Number.parseInt(cursor.slice(0, 4), 10);
      let holidays = holidayCache.get(year);
      if (!holidays) {
        holidays = polishNbpNonWorkingDays(year);
        holidayCache.set(year, holidays);
      }
      if (!holidays.has(cursor)) {
        return cursor;
      }
    }
    cursor = addDaysIsoDay(cursor, -1);
  }
  throw new ValidationError(
    `Unable to resolve preceding NBP working day for ${validDay}`,
    { code: "INVALID_DAY" },
  );
}

/**
 * Pure exact BigInt linear discount valuation per Polish OKI Act art. 24
 * (zero floating point, half-away-from-zero rational rounding via `roundRatio`).
 */
export function valueLinearDiscountMinor(params: {
  readonly issuePriceMinor: bigint;
  readonly nominalMinor: bigint;
  readonly issueOn: Day;
  readonly maturityOn: Day;
  readonly asOf: Day;
  readonly units?: bigint;
}): bigint {
  const issueOn = assertIsoDay(params.issueOn);
  const maturityOn = assertIsoDay(params.maturityOn);
  const asOf = assertIsoDay(params.asOf);
  const issuePrice = assertPgBigInt(
    params.issuePriceMinor,
    "linearDiscount.issuePriceMinor",
  );
  const nominal = assertPgBigInt(
    params.nominalMinor,
    "linearDiscount.nominalMinor",
  );
  const units = params.units ?? 1n;
  if (units < 0n) {
    throw new ValidationError("units must be non-negative", {
      code: "INVALID_UNITS",
    });
  }
  if (maturityOn < issueOn) {
    throw new ValidationError("maturityOn cannot precede issueOn", {
      code: "INVALID_DATE_RANGE",
    });
  }
  if (units === 0n) return 0n;

  const totalDays = dayToUtcEpochDays(maturityOn) - dayToUtcEpochDays(issueOn);
  if (totalDays <= 0 || asOf >= maturityOn) {
    return assertPgBigInt(nominal * units, "linearDiscount.value");
  }
  if (asOf <= issueOn) {
    return assertPgBigInt(issuePrice * units, "linearDiscount.value");
  }

  const elapsedDays = dayToUtcEpochDays(asOf) - dayToUtcEpochDays(issueOn);
  const perUnit =
    issuePrice +
    roundRatio(
      (nominal - issuePrice) * BigInt(elapsedDays),
      BigInt(totalDays),
    );
  return assertPgBigInt(perUnit * units, "linearDiscount.value");
}

function defaultClassifyOkiEvidence(
  day: Day,
  evidence: readonly OkiEvidence[],
): OkiGroup {
  const targetDay = assertIsoDay(day);
  const distinctGroups = new Set<OkiGroup>();

  for (const item of evidence) {
    const from = assertIsoDay(item.valid.from);
    const to = assertIsoDay(item.valid.to);
    if (from >= to) {
      throw new ValidationError(
        `Invalid OKI evidence period: valid.from (${from}) must precede valid.to (${to})`,
        { code: "INVALID_PERIOD" },
      );
    }
    if (targetDay < from || targetDay >= to) continue;
    if (!item.confirmed) continue;
    if (
      typeof item.article !== "string" ||
      typeof item.source !== "string" ||
      item.source.trim().length === 0 ||
      !isOkiGroup(item.group)
    ) {
      continue;
    }
    if (
      item.group !== "unclassified" &&
      !ART_26_LEGAL_BASIS_RE.test(item.article.trim())
    ) {
      continue;
    }
    distinctGroups.add(item.group);
  }

  if (distinctGroups.size !== 1) {
    return "unclassified";
  }
  return [...distinctGroups][0]!;
}

function toUtcDay(instant: Instant): Day {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) {
    throw new ValidationError(`Invalid timestamp "${instant}"`, {
      code: "INVALID_INSTANT",
    });
  }
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dom = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${dom}` as Day;
}

function scaleAtoms(atoms: bigint, fromScale: number, toScale: number): bigint {
  if (fromScale === toScale) return atoms;
  if (fromScale < toScale) {
    return atoms * 10n ** BigInt(toScale - fromScale);
  }
  return atoms / 10n ** BigInt(fromScale - toScale);
}

interface SortedOkiQuote {
  readonly instrument: string;
  readonly currency: SupportedCurrency;
  readonly effectiveDay: Day;
  readonly value: Ratio;
  readonly basis: QuoteBasis;
  readonly mic: string;
  readonly quotedAt: string;
  readonly revision: number;
  readonly source: string;
}

interface SortedTaxFxQuote {
  readonly from: SupportedCurrency;
  readonly effectiveDay: Day;
  readonly value: Ratio;
  readonly source: string;
  readonly at: string;
}

function buildOkiQuoteSeriesIndex(
  rawQuotes: readonly WealthMarketQuoteInput[],
): Map<string, Map<SupportedCurrency, SortedOkiQuote[]>> {
  const grouped = new Map<
    string,
    Map<SupportedCurrency, Map<Day, SortedOkiQuote>>
  >();

  for (const q of rawQuotes) {
    if (q.basis !== "raw") continue;
    const day = assertIsoDay(q.effectiveDay);
    const currency = normalizeCurrency(q.currency);
    const explicitMic = q.mic?.trim().toUpperCase() ?? "";
    const key = q.instrument.trim();
    const upperKey = key.toUpperCase();
    const keyParts = key.split(":");
    const embeddedMic =
      keyParts.length === 3 && keyParts[0]!.toLowerCase() === "equity"
        ? keyParts[1]!.trim().toUpperCase()
        : keyParts.length === 2 &&
            keyParts[0]!.toLowerCase() !== "crypto" &&
            keyParts[0]!.toLowerCase() !== "metal" &&
            /^[A-Z0-9]{4}$/.test(keyParts[0]!.trim().toUpperCase())
          ? keyParts[0]!.trim().toUpperCase()
          : "";
    if (explicitMic && embeddedMic && explicitMic !== embeddedMic) {
      // Never index a quote whose explicit MIC conflicts with its venue-qualified key
      continue;
    }
    const mic = explicitMic || embeddedMic;
    const norm: SortedOkiQuote = {
      instrument: key,
      currency,
      effectiveDay: day,
      value: q.value,
      basis: q.basis,
      mic,
      quotedAt: q.quotedAt ?? `${day}T23:59:59.000Z`,
      revision: q.revision ?? 1,
      source: q.source ?? "market_quotes",
    };

    const bucketKeySet = new Set<string>();
    if (key.includes(":")) {
      bucketKeySet.add(key);
      if (
        mic.length > 0 &&
        keyParts.length === 3 &&
        keyParts[0]!.toLowerCase() === "equity"
      ) {
        const symPart = keyParts[2]!.trim().toUpperCase();
        bucketKeySet.add(`equity:${mic}:${symPart}`);
        bucketKeySet.add(`${mic}:${symPart}`);
        bucketKeySet.add(`${symPart}|${mic}`);
      } else if (mic.length > 0 && keyParts.length === 2 && embeddedMic) {
        const symPart = keyParts[1]!.trim().toUpperCase();
        bucketKeySet.add(`${mic}:${symPart}`);
        bucketKeySet.add(`equity:${mic}:${symPart}`);
        bucketKeySet.add(`${symPart}|${mic}`);
      }
    } else if (mic.length > 0) {
      // Venue-qualified quotes MUST NEVER pollute bare symbol buckets (prevents cross-MIC leakage!)
      bucketKeySet.add(`${mic}:${upperKey}`);
      bucketKeySet.add(`equity:${mic}:${upperKey}`);
      bucketKeySet.add(`${key}|${mic}`);
      bucketKeySet.add(`${upperKey}|${mic}`);
    } else {
      bucketKeySet.add(key);
      bucketKeySet.add(upperKey);
    }

    for (const bk of bucketKeySet) {
      let byCcy = grouped.get(bk);
      if (!byCcy) {
        byCcy = new Map();
        grouped.set(bk, byCcy);
      }
      let byDay = byCcy.get(currency);
      if (!byDay) {
        byDay = new Map();
        byCcy.set(currency, byDay);
      }
      const prev = byDay.get(day);
      if (!prev || compareSameDayMarketQuotes(norm, prev) >= 0) {
        byDay.set(day, norm);
      }
    }
  }

  const out = new Map<string, Map<SupportedCurrency, SortedOkiQuote[]>>();
  for (const [k, byCcy] of grouped.entries()) {
    const ccyOut = new Map<SupportedCurrency, SortedOkiQuote[]>();
    for (const [ccy, byDay] of byCcy.entries()) {
      ccyOut.set(
        ccy,
        [...byDay.values()].sort((a, b) =>
          a.effectiveDay.localeCompare(b.effectiveDay),
        ),
      );
    }
    out.set(k, ccyOut);
  }
  return out;
}

function buildTaxFxIndex(
  rawFx: readonly WealthFxQuoteInput[],
): Map<SupportedCurrency, SortedTaxFxQuote[]> {
  const grouped = new Map<SupportedCurrency, Map<Day, SortedTaxFxQuote>>();
  for (const q of rawFx) {
    const from = normalizeCurrency(q.from);
    const to = normalizeCurrency(q.to);
    if (to !== "PLN" || from === "PLN") continue;
    // Polish tax FX strictly requires NBP Table A fixing (never ECB fallback!)
    if ((q.basis ?? "fixing") !== "fixing") continue;
    if (q.source !== NBP_TABLE_A_SOURCE) continue;
    if (q.value.n <= 0n || q.value.d <= 0n) continue;

    const day = assertIsoDay(q.effectiveDay);
    let byDay = grouped.get(from);
    if (!byDay) {
      byDay = new Map();
      grouped.set(from, byDay);
    }
    const norm: SortedTaxFxQuote = {
      from,
      effectiveDay: day,
      value: q.value,
      source: NBP_TABLE_A_SOURCE,
      at: q.at ?? `${day}T12:00:00.000Z`,
    };
    const prev = byDay.get(day);
    if (!prev || norm.at >= prev.at) {
      byDay.set(day, norm);
    }
  }

  const out = new Map<SupportedCurrency, SortedTaxFxQuote[]>();
  for (const [ccy, byDay] of grouped.entries()) {
    out.set(
      ccy,
      [...byDay.values()].sort((a, b) =>
        a.effectiveDay.localeCompare(b.effectiveDay),
      ),
    );
  }
  return out;
}

function resolveStrictTaxFxForDay(
  taxFxIndex: ReadonlyMap<SupportedCurrency, readonly SortedTaxFxQuote[]>,
  fromCcy: SupportedCurrency,
  day: Day,
): { readonly quote: Quote; readonly fxRateDay: Day } | null {
  // Strictly require the exact preceding NBP working day fixing (never fall back across a missing NBP working day!)
  const expectedDay = expectedNbpFixingDay(day);
  const series = taxFxIndex.get(fromCcy) ?? [];
  let match: SortedTaxFxQuote | null = null;

  for (const q of series) {
    if (q.effectiveDay > expectedDay) break;
    if (q.effectiveDay === expectedDay) {
      match = q;
      break;
    }
  }

  if (!match) return null;

  return {
    fxRateDay: match.effectiveDay,
    quote: {
      instrument: `${fromCcy}/PLN`,
      currency: "PLN",
      value: match.value,
      at: match.at,
      source: NBP_TABLE_A_SOURCE,
      basis: "fixing",
    },
  };
}

function isCalendarClosedDay(params: {
  readonly day: Day;
  readonly instrumentId?: Id;
  readonly mic: string;
  readonly isCrypto: boolean;
  readonly candidateKeys: readonly string[];
  readonly closedDays?: ReadonlySet<Day>;
  readonly closedDaysByInstrument?: ReadonlyMap<string, ReadonlySet<Day>>;
  readonly closedDaysByMic?: ReadonlyMap<string, ReadonlySet<Day>>;
}): boolean {
  if (params.closedDays?.has(params.day)) return true;
  if (
    params.instrumentId &&
    params.closedDaysByInstrument?.get(params.instrumentId)?.has(params.day) ===
      true
  ) {
    return true;
  }
  if (params.mic.length > 0) {
    if (params.closedDaysByMic?.get(params.mic)?.has(params.day) === true) {
      return true;
    }
    // For MIC-qualified instruments, only match qualified (namespaced) keys in
    // closedDaysByInstrument so an empty-MIC bare symbol can never shadow a foreign MIC.
    if (
      params.candidateKeys.some(
        (k) =>
          k.includes(":") &&
          params.closedDaysByInstrument?.get(k)?.has(params.day) === true,
      )
    ) {
      return true;
    }
  } else {
    if (
      params.candidateKeys.some(
        (k) => params.closedDaysByInstrument?.get(k)?.has(params.day) === true,
      )
    ) {
      return true;
    }
    if (params.closedDaysByMic?.get("")?.has(params.day) === true) {
      return true;
    }
  }
  if (params.isCrypto || params.mic === "CRYPTO") {
    return false;
  }
  return isoWeekday(params.day) > 5;
}

function resolveOkiMarketQuoteForDay(params: {
  readonly seriesIndex: ReadonlyMap<
    string,
    ReadonlyMap<SupportedCurrency, readonly SortedOkiQuote[]>
  >;
  readonly instrumentId?: Id;
  readonly primaryDisplayKey?: string;
  readonly candidateKeys: readonly string[];
  readonly preferredCurrency: SupportedCurrency;
  readonly day: Day;
  readonly mic: string;
  readonly isCrypto: boolean;
  readonly closedDays?: ReadonlySet<Day>;
  readonly closedDaysByInstrument?: ReadonlyMap<string, ReadonlySet<Day>>;
  readonly closedDaysByMic?: ReadonlyMap<string, ReadonlySet<Day>>;
}):
  | {
      readonly status: "ok";
      readonly quote: SortedOkiQuote;
      readonly sourceDay: Day;
    }
  | {
      readonly status: "missing";
      readonly code: string;
    } {
  const isClosed = isCalendarClosedDay(params);
  const primaryKey = params.primaryDisplayKey ?? params.candidateKeys[0] ?? "unknown";

  const priorCandidates: Array<{
    readonly quote: SortedOkiQuote;
    readonly keyIndex: number;
    readonly ccyRank: number;
  }> = [];

  for (let keyIndex = 0; keyIndex < params.candidateKeys.length; keyIndex += 1) {
    const key = params.candidateKeys[keyIndex]!;
    const byCcy = params.seriesIndex.get(key);
    if (!byCcy || byCcy.size === 0) continue;

    for (const [ccy, series] of byCcy.entries()) {
      // Linear scan for latest quote strictly <= day (ZERO lookahead) with strict MIC compatibility
      let latest: SortedOkiQuote | null = null;
      for (const q of series) {
        if (q.effectiveDay > params.day) break;
        if (params.mic.length > 0 && q.mic.length > 0 && q.mic !== params.mic) {
          continue;
        }
        latest = q;
      }
      if (latest) {
        const ccyRank =
          ccy === params.preferredCurrency ? 0 : ccy === "PLN" ? 1 : 2;
        priorCandidates.push({ quote: latest, keyIndex, ccyRank });
      }
    }
  }

  // Never backfill backwards before the first historical quote!
  if (priorCandidates.length === 0) {
    return {
      status: "missing",
      code: `MISSING_FIRST_QUOTE:${primaryKey}`,
    };
  }

  // Exact quote on day d takes precedence
  const exactMatches = priorCandidates.filter(
    (c) => c.quote.effectiveDay === params.day,
  );
  if (exactMatches.length > 0) {
    exactMatches.sort((a, b) =>
      a.ccyRank !== b.ccyRank ? a.ccyRank - b.ccyRank : a.keyIndex - b.keyIndex,
    );
    const winner = exactMatches[0]!.quote;
    return { status: "ok", quote: winner, sourceDay: winner.effectiveDay };
  }

  // Closed day according to market calendar -> carry forward latest prior price
  if (isClosed) {
    priorCandidates.sort((a, b) =>
      a.ccyRank !== b.ccyRank
        ? a.ccyRank - b.ccyRank
        : a.quote.effectiveDay !== b.quote.effectiveDay
          ? b.quote.effectiveDay.localeCompare(a.quote.effectiveDay)
          : a.keyIndex - b.keyIndex,
    );
    const winner = priorCandidates[0]!.quote;
    return { status: "ok", quote: winner, sourceDay: winner.effectiveDay };
  }

  // Open trading session with missing quote -> explicit outage (NEVER carry Friday's price!)
  return {
    status: "missing",
    code: `MISSING_MARKET_QUOTE:${primaryKey}`,
  };
}

function dedupeSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

/**
 * Pure deterministic Polish OKI Act art. 24 daily valuation engine.
 *
 * Key guarantees:
 * - Strictly separates market-calendar closed days (carry last prior close with
 *   `sourceDay = Friday`, `missing = []`) from open trading-session outages
 *   (`minor = null`, `sourceDay = null`, explicit `missing` code).
 * - Never backfills backwards before the first historical quote (`MISSING_FIRST_QUOTE`).
 * - Counts transfers across institutions once (old institution through `D`,
 *   new institution from `D+1`) and post-sale receivables once without
 *   double-counting disposed securities.
 * - Values Polish retail savings bonds at nominal + capitalized + accrued
 *   WITHOUT deducting early-redemption fees.
 * - Converts foreign-currency assets and cash using strictly D-1 NBP Table A
 *   tax fixings (`effectiveDay < day`, never same-day or ECB).
 * - Emits zero outages outside each OKI account's `[opened, closed]` period.
 * - Preserves zero-value statutory group rows (`0n`) ONLY when confirmed zero
 *   assets AND complete sources on that day.
 */
export function reconstructOkiDays(
  input: OkiDailyReconstructionInput,
): OkiDailyReconstructionResult {
  const fromDay = assertIsoDay(input.from);
  const toDay = assertIsoDay(input.to);
  const allDays = enumerateCalendarDays(fromDay, toDay);
  if (input.accounts.length === 0) {
    return { days: [], components: [] };
  }

  const classify = input.classify ?? defaultClassifyOkiEvidence;
  void (input.taxFxLookbackDays ?? DEFAULT_TAX_FX_LOOKBACK_DAYS);

  const quoteIndex = buildOkiQuoteSeriesIndex(input.quotes ?? []);
  const taxFxIndex = buildTaxFxIndex(input.taxFxQuotes ?? []);

  const instrumentById = new Map<Id, WealthInstrumentInput>();
  for (const inst of input.instruments ?? []) {
    instrumentById.set(inst.id, {
      ...inst,
      currency: normalizeCurrency(inst.currency),
    });
  }

  const specsByInstrumentId = new Map<Id, OkiInstrumentValuationSpec[]>();
  for (const spec of input.instrumentSpecs ?? []) {
    const list = specsByInstrumentId.get(spec.instrumentId) ?? [];
    list.push(spec);
    specsByInstrumentId.set(spec.instrumentId, list);
  }

  type ResolvedValuationSpecResult =
    | { readonly status: "none" }
    | { readonly status: "ok"; readonly spec: OkiInstrumentValuationSpec }
    | { readonly status: "conflict"; readonly basis: OkiValuationBasis };

  const specTermsFingerprint = (s: OkiInstrumentValuationSpec): string => {
    const ccy = normalizeCurrency(s.currency);
    if (s.basis === "issue_price") {
      return `issue_price|${ccy}|${s.issuePriceMinor.toString(10)}|${assertIsoDay(s.issueOn)}`;
    }
    return `linear_discount|${ccy}|${s.issuePriceMinor.toString(10)}|${s.nominalMinor.toString(10)}|${assertIsoDay(s.issueOn)}|${assertIsoDay(s.maturityOn)}`;
  };

  const resolveSpecPool = (
    matches: readonly OkiInstrumentValuationSpec[],
  ): ResolvedValuationSpecResult => {
    if (matches.length === 0) return { status: "none" };
    const uniqueByTerms = new Map<string, OkiInstrumentValuationSpec>();
    for (const m of matches) {
      uniqueByTerms.set(specTermsFingerprint(m), m);
    }
    if (uniqueByTerms.size === 1) {
      return { status: "ok", spec: [...uniqueByTerms.values()][0]! };
    }
    const bases = new Set([...uniqueByTerms.values()].map((s) => s.basis));
    const conflictBasis: OkiValuationBasis =
      bases.size === 1 ? [...bases][0]! : "issue_price";
    return { status: "conflict", basis: conflictBasis };
  };

  const resolveInstrumentValuationSpec = (
    okiAccountId: Id,
    instrumentId: Id,
    day: Day,
  ): ResolvedValuationSpecResult => {
    const candidates = specsByInstrumentId.get(instrumentId);
    if (!candidates || candidates.length === 0) return { status: "none" };
    const isSpecActive = (s: OkiInstrumentValuationSpec): boolean => {
      if (s.validFrom !== undefined && day < assertIsoDay(s.validFrom)) {
        return false;
      }
      if (
        s.validTo !== undefined &&
        s.validTo !== null &&
        day > assertIsoDay(s.validTo)
      ) {
        return false;
      }
      return true;
    };
    const accountMatches = candidates.filter(
      (s) => s.okiAccountId === okiAccountId && isSpecActive(s),
    );
    if (accountMatches.length > 0) {
      return resolveSpecPool(accountMatches);
    }
    const globalMatches = candidates.filter(
      (s) => s.okiAccountId === undefined && isSpecActive(s),
    );
    if (globalMatches.length > 0) {
      return resolveSpecPool(globalMatches);
    }
    return { status: "none" };
  };

  // Index classifications by (okiAccountId, targetKey)
  const evidenceByAccountAndTarget = new Map<string, OkiEvidence[]>();
  const confirmedClassificationPeriodsByAccount = new Map<
    Id,
    Array<{ readonly from: Day; readonly to: Day }>
  >();
  for (const cls of input.classifications ?? []) {
    const targetKey =
      cls.instrumentId !== null
        ? `instrument:${cls.instrumentId}`
        : cls.bondPositionId !== null
          ? `bond:${cls.bondPositionId}`
          : cls.cashKind !== null
            ? `cash:${cls.cashKind}`
            : null;
    if (!targetKey) continue;
    const fullKey = `${cls.okiAccountId}|${targetKey}`;
    const list = evidenceByAccountAndTarget.get(fullKey) ?? [];
    list.push(...cls.evidence);
    evidenceByAccountAndTarget.set(fullKey, list);

    for (const item of cls.evidence) {
      if (item.confirmed !== true) continue;
      const evFrom = assertIsoDay(item.valid.from);
      const evTo = assertIsoDay(item.valid.to);
      if (evFrom >= evTo) continue;
      const periods =
        confirmedClassificationPeriodsByAccount.get(cls.okiAccountId) ?? [];
      periods.push({ from: evFrom, to: evTo });
      confirmedClassificationPeriodsByAccount.set(cls.okiAccountId, periods);
    }
  }

  const classifyTarget = (
    okiAccountId: Id,
    targetKey: string,
    day: Day,
  ): OkiGroup => {
    const ev = evidenceByAccountAndTarget.get(`${okiAccountId}|${targetKey}`);
    if (!ev || ev.length === 0) return "unclassified";
    const resolved = classify(day, ev);
    if (targetKey.startsWith("cash:")) {
      const ck = targetKey.slice("cash:".length);
      if (isOkiCashKind(ck) && !isAllowedOkiCashKindGroup(ck, resolved)) {
        return "unclassified";
      }
    }
    return resolved;
  };

  // Index settlement cash accounts & posted transactions
  const cashAccountById = new Map<Id, WealthAccountInput>();
  for (const acc of input.cashAccounts ?? []) {
    cashAccountById.set(acc.id, {
      ...acc,
      currency: normalizeCurrency(acc.currency),
      openingBalanceOn: assertIsoDay(acc.openingBalanceOn),
    });
  }

  const txsByAccountId = new Map<
    Id,
    Array<{ readonly bookedOn: Day; readonly amountMinor: bigint }>
  >();
  for (const tx of input.transactions ?? []) {
    if (tx.status && tx.status !== "posted") continue;
    const bookedOn = assertIsoDay(tx.bookedOn);
    if (bookedOn > toDay) continue;
    const list = txsByAccountId.get(tx.accountId) ?? [];
    list.push({
      bookedOn,
      amountMinor: assertPgBigInt(tx.amountMinor, "tx.amountMinor"),
    });
    txsByAccountId.set(tx.accountId, list);
  }
  for (const list of txsByAccountId.values()) {
    list.sort((a, b) => a.bookedOn.localeCompare(b.bookedOn));
  }

  // Group trades, bonds, and cash events by portfolioId
  const tradesByPortfolio = new Map<
    Id,
    Array<WealthBrokerTradeInput & { readonly occurredDay: Day }>
  >();
  for (const t of input.brokerTrades ?? []) {
    if (t.status !== undefined && t.status !== "active") continue;
    const occurredDay = t.occurredDay
      ? assertIsoDay(t.occurredDay)
      : toUtcDay(t.occurredAt);
    if (occurredDay > toDay) continue;
    const list = tradesByPortfolio.get(t.portfolioId) ?? [];
    list.push({ ...t, occurredDay });
    tradesByPortfolio.set(t.portfolioId, list);
  }
  for (const list of tradesByPortfolio.values()) {
    list.sort((a, b) =>
      a.occurredDay !== b.occurredDay
        ? a.occurredDay.localeCompare(b.occurredDay)
        : compareTradeOrder(
            { occurredAt: a.occurredAt, sequence: a.sequence, id: a.id },
            { occurredAt: b.occurredAt, sequence: b.sequence, id: b.id },
          ),
    );
  }

  const bondsByPortfolio = new Map<Id, OkiBondPositionInput[]>();
  for (const bp of input.bondPositions ?? []) {
    const list = bondsByPortfolio.get(bp.portfolioId) ?? [];
    list.push({
      ...bp,
      boughtOn: assertIsoDay(bp.boughtOn),
      redeemedOn: bp.redeemedOn ? assertIsoDay(bp.redeemedOn) : null,
    });
    bondsByPortfolio.set(bp.portfolioId, list);
  }

  const eventsByPortfolio = new Map<Id, OkiCashEventInput[]>();
  for (const ev of input.cashEvents ?? []) {
    if (!ev.confirmed) continue;
    const list = eventsByPortfolio.get(ev.portfolioId) ?? [];
    list.push({
      ...ev,
      eventDay: assertIsoDay(ev.eventDay),
      lastValuationDay: ev.lastValuationDay
        ? assertIsoDay(ev.lastValuationDay)
        : null,
      settledOn: ev.settledOn ? assertIsoDay(ev.settledOn) : null,
      currency: normalizeCurrency(ev.currency),
      amountMinor: assertPgBigInt(ev.amountMinor, "okiCashEvent.amountMinor"),
      plnMinor:
        ev.plnMinor !== null
          ? assertPgBigInt(ev.plnMinor, "okiCashEvent.plnMinor")
          : null,
      fxRateDay: ev.fxRateDay ? assertIsoDay(ev.fxRateDay) : null,
      transactionBookedOn: ev.transactionBookedOn
        ? assertIsoDay(ev.transactionBookedOn)
        : null,
    });
    eventsByPortfolio.set(ev.portfolioId, list);
  }

  const outDays: OkiDay[] = [];
  const outComponents: OkiDayComponent[] = [];

  const sortedAccounts = [...input.accounts].sort((a, b) =>
    a.portfolioId.localeCompare(b.portfolioId),
  );

  for (const acc of sortedAccounts) {
    const opened = assertIsoDay(acc.opened);
    const closed = acc.closed ? assertIsoDay(acc.closed) : null;
    const portfolioTrades = tradesByPortfolio.get(acc.portfolioId) ?? [];
    const portfolioBonds = bondsByPortfolio.get(acc.portfolioId) ?? [];
    const portfolioEvents = eventsByPortfolio.get(acc.portfolioId) ?? [];

    // Detect opening transfer-in cutover day D (new institution starts valuing transferred holdings from D+1).
    // Compare against `lastValuationDay` (D) so transferred positions dated on D are NOT treated as pre-existing trades!
    let openingTransferCutoverDay: Day | null = null;
    for (const ev of portfolioEvents) {
      if (ev.eventKind === "transfer_in" && ev.lastValuationDay !== null) {
        const hasEarlierNonTransfer =
          portfolioTrades.some((t) => t.occurredDay < ev.lastValuationDay!) ||
          portfolioEvents.some(
            (other) =>
              other.id !== ev.id &&
              other.eventKind !== "transfer_in" &&
              other.eventDay < ev.lastValuationDay!,
          );
        if (!hasEarlierNonTransfer) {
          if (
            openingTransferCutoverDay === null ||
            ev.lastValuationDay > openingTransferCutoverDay
          ) {
            openingTransferCutoverDay = ev.lastValuationDay;
          }
        }
      }
    }

    // Prepare running settlement account state
    const settlementAcc = acc.settlementAccountId
      ? (cashAccountById.get(acc.settlementAccountId) ?? null)
      : null;
    const settlementOpeningState: OpeningState =
      acc.settlementAccountId !== null
        ? settlementAcc === null ||
          acc.settlementOpeningState === "unknown" ||
          settlementAcc.openingState === "unknown"
          ? "unknown"
          : "known"
        : "known";
    const accountConfirmedClassificationPeriods =
      confirmedClassificationPeriodsByAccount.get(acc.okiAccountId) ?? [];
    const settlementTxs =
      settlementAcc && settlementOpeningState !== "unknown"
        ? (txsByAccountId.get(settlementAcc.id) ?? []).filter(
            (t) => t.bookedOn >= settlementAcc.openingBalanceOn,
          )
        : [];

    let settlementRunning = 0n;
    let settlementOpenedApplied = false;
    let settlementTxCursor = 0;
    if (
      settlementAcc &&
      settlementOpeningState !== "unknown" &&
      settlementAcc.openingBalanceOn < fromDay
    ) {
      settlementRunning = assertPgBigInt(
        settlementAcc.openingBalanceMinor,
        "settlement.openingBalanceMinor",
      );
      settlementOpenedApplied = true;
      while (
        settlementTxCursor < settlementTxs.length &&
        settlementTxs[settlementTxCursor]!.bookedOn < fromDay
      ) {
        settlementRunning = assertPgBigInt(
          settlementRunning + settlementTxs[settlementTxCursor]!.amountMinor,
          "settlement.runningBalance",
        );
        settlementTxCursor += 1;
      }
    }

    // Prepare running broker positions for this portfolio
    const positionsByInst = new Map<Id, bigint>();
    let tradeCursor = 0;
    const applyTrade = (
      t: WealthBrokerTradeInput & { readonly occurredDay: Day },
    ) => {
      const inst = instrumentById.get(t.instrumentId);
      if (!inst) {
        throw new ValidationError(
          `Missing instrument metadata for OKI trade ${t.id} (${t.instrumentId})`,
          { code: "MISSING_INSTRUMENT" },
        );
      }
      const cur = positionsByInst.get(t.instrumentId) ?? 0n;
      if (t.kind === "buy" && t.quantity) {
        positionsByInst.set(
          t.instrumentId,
          cur + scaleAtoms(t.quantity.atoms, t.quantity.scale, inst.scale),
        );
      } else if (t.kind === "sell" && t.quantity) {
        positionsByInst.set(
          t.instrumentId,
          cur - scaleAtoms(t.quantity.atoms, t.quantity.scale, inst.scale),
        );
      } else if (t.kind === "split" && t.splitRatio) {
        positionsByInst.set(
          t.instrumentId,
          (cur * t.splitRatio.n) / t.splitRatio.d,
        );
      }
    };

    while (
      tradeCursor < portfolioTrades.length &&
      portfolioTrades[tradeCursor]!.occurredDay < fromDay
    ) {
      applyTrade(portfolioTrades[tradeCursor]!);
      tradeCursor += 1;
    }

    // Prepare unlinked / external-account cash event schedule
    interface ScheduledCashDelta {
      readonly effectiveDay: Day;
      readonly cashKind: OkiCashKind;
      readonly currency: SupportedCurrency;
      readonly deltaMinor: bigint;
      readonly eventId: Id;
      readonly eventDay: Day;
      readonly plnMinor: bigint | null;
      readonly fxRateDay: Day | null;
    }

    const scheduledCashDeltas: ScheduledCashDelta[] = [];
    for (const ev of portfolioEvents) {
      if (ev.eventKind === "receivable") continue;
      const isLinkedLedgerTx =
        (ev.transactionId !== undefined && ev.transactionId !== null) ||
        ev.transactionAccountId !== null;
      const onSettlementAccount =
        acc.settlementAccountId !== null &&
        ev.transactionAccountId !== null &&
        ev.transactionAccountId === acc.settlementAccountId;
      if (onSettlementAccount || isLinkedLedgerTx) {
        // Already inside settlement account running balance (or linked to a ledger tx);
        // linked cash events are NEVER treated as unlinked external cash even if account metadata drifted!
        continue;
      }
      const ccy = normalizeCurrency(ev.currency);
      let effectiveDay: Day;
      let deltaMinor: bigint;
      if (ev.eventKind === "deposit") {
        effectiveDay = ev.eventDay;
        deltaMinor = ev.amountMinor;
      } else if (ev.eventKind === "withdrawal") {
        effectiveDay = ev.eventDay;
        deltaMinor = -ev.amountMinor;
      } else if (ev.eventKind === "transfer_in") {
        effectiveDay = ev.lastValuationDay
          ? addDaysIsoDay(ev.lastValuationDay, 1)
          : ev.eventDay;
        deltaMinor = ev.amountMinor;
      } else {
        // transfer_out: still valued on lastValuationDay D, removed starting D+1
        effectiveDay = ev.lastValuationDay
          ? addDaysIsoDay(ev.lastValuationDay, 1)
          : ev.eventDay;
        deltaMinor = -ev.amountMinor;
      }
      scheduledCashDeltas.push({
        effectiveDay,
        cashKind: ev.cashKind,
        currency: ccy,
        deltaMinor,
        eventId: ev.id,
        eventDay: ev.eventDay,
        plnMinor: ev.plnMinor,
        fxRateDay: ev.fxRateDay,
      });
    }
    scheduledCashDeltas.sort((a, b) =>
      a.effectiveDay !== b.effectiveDay
        ? a.effectiveDay.localeCompare(b.effectiveDay)
        : a.eventId.localeCompare(b.eventId),
    );

    const cashBucketBalances = new Map<
      string,
      {
        readonly cashKind: OkiCashKind;
        readonly currency: SupportedCurrency;
        minor: bigint;
        lastEventId: Id;
        singleDayExactPln?: {
          readonly day: Day;
          readonly plnMinor: bigint;
          readonly fxRateDay: Day | null;
        };
      }
    >();
    let cashDeltaCursor = 0;

    const applyCashDelta = (d: ScheduledCashDelta) => {
      const key = `${d.cashKind}|${d.currency}`;
      let bucket = cashBucketBalances.get(key);
      if (!bucket) {
        bucket = {
          cashKind: d.cashKind,
          currency: d.currency,
          minor: 0n,
          lastEventId: d.eventId,
        };
        cashBucketBalances.set(key, bucket);
      }
      const prevMinor = bucket.minor;
      bucket.minor = assertPgBigInt(
        bucket.minor + d.deltaMinor,
        "oki cash event running balance",
      );
      bucket.lastEventId = d.eventId;
      if (
        prevMinor === 0n &&
        d.deltaMinor > 0n &&
        d.plnMinor !== null &&
        d.effectiveDay === d.eventDay
      ) {
        bucket.singleDayExactPln = {
          day: d.eventDay,
          plnMinor: d.plnMinor,
          fxRateDay: d.fxRateDay,
        };
      } else {
        delete bucket.singleDayExactPln;
      }
    };

    while (
      cashDeltaCursor < scheduledCashDeltas.length &&
      scheduledCashDeltas[cashDeltaCursor]!.effectiveDay < fromDay
    ) {
      applyCashDelta(scheduledCashDeltas[cashDeltaCursor]!);
      cashDeltaCursor += 1;
    }

    const receivables = portfolioEvents.filter(
      (ev) => ev.eventKind === "receivable",
    );

    // Evaluate each calendar day in [fromDay..toDay]
    for (const day of allDays) {
      // Advance running states regardless of active window so balances/positions remain exact
      if (settlementAcc && settlementOpeningState !== "unknown") {
        if (!settlementOpenedApplied && day >= settlementAcc.openingBalanceOn) {
          settlementRunning = assertPgBigInt(
            settlementRunning +
              assertPgBigInt(
                settlementAcc.openingBalanceMinor,
                "settlement.openingBalanceMinor",
              ),
            "settlement.openingBalance",
          );
          settlementOpenedApplied = true;
        }
        while (
          settlementTxCursor < settlementTxs.length &&
          settlementTxs[settlementTxCursor]!.bookedOn <= day
        ) {
          settlementRunning = assertPgBigInt(
            settlementRunning + settlementTxs[settlementTxCursor]!.amountMinor,
            "settlement.runningBalance",
          );
          settlementTxCursor += 1;
        }
      }

      while (
        tradeCursor < portfolioTrades.length &&
        portfolioTrades[tradeCursor]!.occurredDay <= day
      ) {
        applyTrade(portfolioTrades[tradeCursor]!);
        tradeCursor += 1;
      }

      while (
        cashDeltaCursor < scheduledCashDeltas.length &&
        scheduledCashDeltas[cashDeltaCursor]!.effectiveDay <= day
      ) {
        applyCashDelta(scheduledCashDeltas[cashDeltaCursor]!);
        cashDeltaCursor += 1;
      }

      // Outside [opened, closed]: NEVER emit rows or report outages!
      if (day < opened) continue;
      if (closed !== null && day > closed) continue;

      const dayComponents: OkiDayComponent[] = [];
      const suppressTransferredPositions =
        openingTransferCutoverDay !== null && day <= openingTransferCutoverDay;

      // Helper to convert native minor amount to PLN using strictly D-1 NBP Table A
      const convertNativeToPln = (
        amountMinor: bigint,
        currency: SupportedCurrency,
        exactEventHint?: {
          readonly day: Day;
          readonly plnMinor: bigint;
          readonly fxRateDay: Day | null;
        },
      ):
        | { readonly ok: true; readonly plnMinor: bigint; readonly fxRateDay: Day | null }
        | { readonly ok: false; readonly missingCode: string } => {
        if (currency === "PLN") {
          return { ok: true, plnMinor: amountMinor, fxRateDay: null };
        }
        if (amountMinor === 0n) {
          return { ok: true, plnMinor: 0n, fxRateDay: null };
        }
        const expectedFxDay = expectedNbpFixingDay(day);
        if (
          exactEventHint &&
          exactEventHint.day === day &&
          exactEventHint.fxRateDay !== null &&
          exactEventHint.fxRateDay === expectedFxDay
        ) {
          return {
            ok: true,
            plnMinor: exactEventHint.plnMinor,
            fxRateDay: exactEventHint.fxRateDay,
          };
        }

        const resolved = resolveStrictTaxFxForDay(taxFxIndex, currency, day);
        if (!resolved) {
          return { ok: false, missingCode: `MISSING_TAX_FX:${currency}/PLN` };
        }
        const conv = convertMoney(
          { minor: amountMinor, currency },
          resolved.quote,
        );
        return {
          ok: true,
          plnMinor: conv.minor,
          fxRateDay: resolved.fxRateDay,
        };
      };

      // A. Settlement account EOD cash (if linked) or affirmative source coverage guard
      if (acc.settlementAccountId !== null) {
        if (!settlementAcc || settlementOpeningState === "unknown") {
          const fallbackGroup: OkiGroup = settlementAcc
            ? classifyTarget(
                acc.okiAccountId,
                `cash:${normalizeCurrency(settlementAcc.currency) === "PLN" ? "pln_cash" : "foreign_cash"}`,
                day,
              )
            : "unclassified";
          dayComponents.push({
            okiAccountId: acc.okiAccountId,
            portfolioId: acc.portfolioId,
            day,
            componentKey: `cash:account:${acc.settlementAccountId}`,
            instrumentId: null,
            bondPositionId: null,
            accountId: acc.settlementAccountId,
            cashEventId: null,
            quantityAtoms: null,
            quantityScale: null,
            minor: null,
            valuationBasis: "eod_cash",
            sourceDay: null,
            group: fallbackGroup,
            fxRateDay: null,
            missing: [
              "UNKNOWN_SETTLEMENT_OPENING",
              `UNKNOWN_OPENING_BALANCE:${acc.settlementAccountId}`,
            ],
          });
        } else {
          const ccy = normalizeCurrency(settlementAcc.currency);
          const cashKind: OkiCashKind = ccy === "PLN" ? "pln_cash" : "foreign_cash";
          const group = classifyTarget(acc.okiAccountId, `cash:${cashKind}`, day);

          if (day < settlementAcc.openingBalanceOn) {
            dayComponents.push({
              okiAccountId: acc.okiAccountId,
              portfolioId: acc.portfolioId,
              day,
              componentKey: `cash:account:${settlementAcc.id}`,
              instrumentId: null,
              bondPositionId: null,
              accountId: settlementAcc.id,
              cashEventId: null,
              quantityAtoms: null,
              quantityScale: null,
              minor: null,
              valuationBasis: "eod_cash",
              sourceDay: null,
              group,
              fxRateDay: null,
              missing: [
                "UNKNOWN_SETTLEMENT_OPENING",
                `BEFORE_OPENING_BALANCE:${settlementAcc.id}`,
              ],
            });
          } else {
            // Bidirectional D/D+1 transfer adjustment for BOTH early (bookedOn <= D)
            // and late (bookedOn > D+1) settlement booking!
            let adjustedBalance = settlementRunning;
            for (const ev of portfolioEvents) {
              if (
                ev.transactionAccountId !== settlementAcc.id ||
                ev.lastValuationDay === null ||
                ev.transactionBookedOn === null
              ) {
                continue;
              }
              if (ev.eventKind === "transfer_out") {
                if (
                  day >= ev.transactionBookedOn &&
                  day <= ev.lastValuationDay
                ) {
                  // Early debit (bookedOn <= D): carry balance through D inclusive
                  adjustedBalance = assertPgBigInt(
                    adjustedBalance + ev.amountMinor,
                    "oki transfer_out D carry",
                  );
                } else if (
                  day > ev.lastValuationDay &&
                  day < ev.transactionBookedOn
                ) {
                  // Late debit (bookedOn > D+1): remove balance from D+1..bookedOn-1
                  adjustedBalance = assertPgBigInt(
                    adjustedBalance - ev.amountMinor,
                    "oki transfer_out late D+1 suppress",
                  );
                }
              } else if (ev.eventKind === "transfer_in") {
                if (
                  day >= ev.transactionBookedOn &&
                  day <= ev.lastValuationDay
                ) {
                  // Early credit (bookedOn <= D): suppress until D+1
                  adjustedBalance = assertPgBigInt(
                    adjustedBalance - ev.amountMinor,
                    "oki transfer_in D suppress",
                  );
                } else if (
                  day > ev.lastValuationDay &&
                  day < ev.transactionBookedOn
                ) {
                  // Late credit (bookedOn > D+1): add balance from D+1..bookedOn-1
                  adjustedBalance = assertPgBigInt(
                    adjustedBalance + ev.amountMinor,
                    "oki transfer_in late D+1 carry",
                  );
                }
              }
            }

            if (adjustedBalance !== 0n) {
              const conv = convertNativeToPln(adjustedBalance, ccy);
              dayComponents.push({
                okiAccountId: acc.okiAccountId,
                portfolioId: acc.portfolioId,
                day,
                componentKey: `cash:account:${settlementAcc.id}`,
                instrumentId: null,
                bondPositionId: null,
                accountId: settlementAcc.id,
                cashEventId: null,
                quantityAtoms: null,
                quantityScale: null,
                minor: conv.ok ? conv.plnMinor : null,
                valuationBasis: "eod_cash",
                sourceDay: conv.ok ? day : null,
                group,
                fxRateDay: conv.ok ? conv.fxRateDay : null,
                missing: conv.ok ? [] : [conv.missingCode],
              });
            }
          }
        }
      } else {
        const hasTradeOnOrBeforeDay =
          portfolioTrades.length > 0 && portfolioTrades[0]!.occurredDay <= day;
        const hasBondOnOrBeforeDay = portfolioBonds.some(
          (b) => b.boughtOn <= day,
        );
        const hasConfirmedEventOnOrBeforeDay = portfolioEvents.some((e) => {
          const earliestEvDay =
            e.lastValuationDay !== null && e.lastValuationDay < e.eventDay
              ? e.lastValuationDay
              : e.eventDay;
          return earliestEvDay <= day;
        });
        const hasConfirmedClassificationOnDay =
          accountConfirmedClassificationPeriods.some(
            (p) => day >= p.from && day < p.to,
          );
        const dayHasAffirmativeCoverage =
          hasTradeOnOrBeforeDay ||
          hasBondOnOrBeforeDay ||
          hasConfirmedEventOnOrBeforeDay ||
          hasConfirmedClassificationOnDay;
        if (!dayHasAffirmativeCoverage) {
          dayComponents.push({
            okiAccountId: acc.okiAccountId,
            portfolioId: acc.portfolioId,
            day,
            componentKey: `coverage:account:${acc.okiAccountId}`,
            instrumentId: null,
            bondPositionId: null,
            accountId: null,
            cashEventId: null,
            quantityAtoms: null,
            quantityScale: null,
            minor: null,
            valuationBasis: "eod_cash",
            sourceDay: null,
            group: "unclassified",
            fxRateDay: null,
            missing: ["MISSING_OKI_SOURCE_COVERAGE"],
          });
        }
      }

      // B. Unlinked / external confirmed OKI cash event buckets
      for (const bucket of cashBucketBalances.values()) {
        if (bucket.minor === 0n) continue;
        let group = classifyTarget(
          acc.okiAccountId,
          `cash:${bucket.cashKind}`,
          day,
        );
        if (bucket.currency !== "PLN" && group === "savings") {
          group = "non_exempt";
        }
        const conv = convertNativeToPln(
          bucket.minor,
          bucket.currency,
          bucket.singleDayExactPln,
        );
        dayComponents.push({
          okiAccountId: acc.okiAccountId,
          portfolioId: acc.portfolioId,
          day,
          componentKey: `cash:${bucket.cashKind}:${bucket.currency}`,
          instrumentId: null,
          bondPositionId: null,
          accountId: null,
          cashEventId: bucket.lastEventId,
          quantityAtoms: null,
          quantityScale: null,
          minor: conv.ok ? conv.plnMinor : null,
          valuationBasis: "eod_cash",
          sourceDay: conv.ok ? day : null,
          group,
          fxRateDay: conv.ok ? conv.fxRateDay : null,
          missing: conv.ok ? [] : [conv.missingCode],
        });
      }

      // C. Active post-sale receivables ([eventDay, effectiveSettledOn) -> never double-counted with sold security or settled cash!)
      for (const rec of receivables) {
        const isLinkedOnSettlement =
          acc.settlementAccountId !== null &&
          rec.transactionAccountId !== null &&
          rec.transactionAccountId === acc.settlementAccountId &&
          rec.transactionBookedOn !== null;
        const linkedSettledOn: Day | null = isLinkedOnSettlement
          ? rec.transactionBookedOn! < rec.eventDay
            ? rec.eventDay
            : rec.transactionBookedOn!
          : null;
        let effectiveSettledOn: Day | null = rec.settledOn;
        if (
          linkedSettledOn !== null &&
          (effectiveSettledOn === null || linkedSettledOn < effectiveSettledOn)
        ) {
          effectiveSettledOn = linkedSettledOn;
        }

        if (day < rec.eventDay) continue;
        if (effectiveSettledOn !== null && day >= effectiveSettledOn) continue;

        const ccy = normalizeCurrency(rec.currency);
        let group = classifyTarget(
          acc.okiAccountId,
          `cash:${rec.cashKind}`,
          day,
        );
        // Art. 26: non-PLN settlement receivables cannot receive the PLN savings exemption
        if (ccy !== "PLN" && group === "savings") {
          group = "non_exempt";
        }
        const conv = convertNativeToPln(
          rec.amountMinor,
          ccy,
          rec.plnMinor !== null && rec.fxRateDay !== null
            ? {
                day: rec.eventDay,
                plnMinor: rec.plnMinor,
                fxRateDay: rec.fxRateDay,
              }
            : undefined,
        );
        dayComponents.push({
          okiAccountId: acc.okiAccountId,
          portfolioId: acc.portfolioId,
          day,
          componentKey: `receivable:${rec.id}`,
          instrumentId: null,
          bondPositionId: null,
          accountId: null,
          cashEventId: rec.id,
          quantityAtoms: null,
          quantityScale: null,
          minor: conv.ok ? conv.plnMinor : null,
          valuationBasis: "receivable",
          sourceDay: conv.ok ? day : null,
          group,
          fxRateDay: conv.ok ? conv.fxRateDay : null,
          missing: conv.ok ? [] : [conv.missingCode],
        });
      }

      // D. Broker / fund / issue-price / linear-discount positions
      if (!suppressTransferredPositions) {
        const sortedInstIds = [...positionsByInst.keys()].sort((a, b) =>
          a.localeCompare(b),
        );
        for (const instId of sortedInstIds) {
          const atoms = positionsByInst.get(instId) ?? 0n;
          if (atoms <= 0n) continue;
          const inst = instrumentById.get(instId)!;
          const group = classifyTarget(
            acc.okiAccountId,
            `instrument:${inst.id}`,
            day,
          );
          const specOutcome = resolveInstrumentValuationSpec(
            acc.okiAccountId,
            inst.id,
            day,
          );

          if (specOutcome.status === "conflict") {
            dayComponents.push({
              okiAccountId: acc.okiAccountId,
              portfolioId: acc.portfolioId,
              day,
              componentKey: `instrument:${inst.id}`,
              instrumentId: inst.id,
              bondPositionId: null,
              accountId: null,
              cashEventId: null,
              quantityAtoms: atoms,
              quantityScale: inst.scale,
              minor: null,
              valuationBasis: specOutcome.basis,
              sourceDay: null,
              group,
              fxRateDay: null,
              missing: ["CONFLICTING_OKI_VALUATION_SPEC"],
            });
            continue;
          }

          const spec =
            specOutcome.status === "ok" ? specOutcome.spec : undefined;

          if (spec && spec.basis === "issue_price") {
            const specCcy = normalizeCurrency(spec.currency);
            const nativeMinor = assertPgBigInt(
              roundRatio(
                atoms * spec.issuePriceMinor,
                10n ** BigInt(inst.scale),
              ),
              "oki issue_price valuation",
            );
            const conv = convertNativeToPln(nativeMinor, specCcy);
            const issueDay = assertIsoDay(spec.issueOn);
            dayComponents.push({
              okiAccountId: acc.okiAccountId,
              portfolioId: acc.portfolioId,
              day,
              componentKey: `instrument:${inst.id}`,
              instrumentId: inst.id,
              bondPositionId: null,
              accountId: null,
              cashEventId: null,
              quantityAtoms: atoms,
              quantityScale: inst.scale,
              minor: conv.ok ? conv.plnMinor : null,
              valuationBasis: "issue_price",
              sourceDay: conv.ok ? (issueDay <= day ? issueDay : day) : null,
              group,
              fxRateDay: conv.ok ? conv.fxRateDay : null,
              missing: conv.ok ? [] : [conv.missingCode],
            });
            continue;
          }

          if (spec && spec.basis === "linear_discount") {
            const specCcy = normalizeCurrency(spec.currency);
            const perUnitMinor = valueLinearDiscountMinor({
              issuePriceMinor: spec.issuePriceMinor,
              nominalMinor: spec.nominalMinor,
              issueOn: spec.issueOn,
              maturityOn: spec.maturityOn,
              asOf: day,
              units: 1n,
            });
            const nativeMinor = assertPgBigInt(
              roundRatio(atoms * perUnitMinor, 10n ** BigInt(inst.scale)),
              "oki linear_discount valuation",
            );
            const conv = convertNativeToPln(nativeMinor, specCcy);
            dayComponents.push({
              okiAccountId: acc.okiAccountId,
              portfolioId: acc.portfolioId,
              day,
              componentKey: `instrument:${inst.id}`,
              instrumentId: inst.id,
              bondPositionId: null,
              accountId: null,
              cashEventId: null,
              quantityAtoms: atoms,
              quantityScale: inst.scale,
              minor: conv.ok ? conv.plnMinor : null,
              valuationBasis: "linear_discount",
              sourceDay: conv.ok ? day : null,
              group,
              fxRateDay: conv.ok ? conv.fxRateDay : null,
              missing: conv.ok ? [] : [conv.missingCode],
            });
            continue;
          }

          const defaultDisplayKeys = buildBrokerInstrumentLookupKeys(inst);
          const mic = inst.mic?.trim().toUpperCase() ?? "";
          const sym = inst.symbol.trim().toUpperCase();
          const rawCandidateKeys: string[] = [inst.id];
          if (inst.kind === "crypto") {
            rawCandidateKeys.push(
              `crypto:${inst.symbol.trim().toLowerCase()}`,
              sym,
            );
          } else if (inst.kind === "metal") {
            rawCandidateKeys.push(`metal:${sym}`, sym);
          } else if (mic.length > 0) {
            rawCandidateKeys.push(
              `equity:${mic}:${sym}`,
              `${mic}:${sym}`,
              `${sym}|${mic}`,
            );
            if (inst.isin && inst.isin.trim().length > 0) {
              const isinUpper = inst.isin.trim().toUpperCase();
              rawCandidateKeys.push(`${mic}:${isinUpper}`, isinUpper);
            }
            // Bare symbol only matches un-qualified quotes (empty mic), never another venue's MIC
            rawCandidateKeys.push(sym);
          } else {
            if (inst.isin && inst.isin.trim().length > 0) {
              rawCandidateKeys.push(inst.isin.trim().toUpperCase());
            }
            rawCandidateKeys.push(sym);
          }
          const candidateKeys = [...new Set(rawCandidateKeys)];
          const valuationBasis: OkiValuationBasis =
            inst.kind === "fund" ? "fund_unit" : "market_close";
          const quoteOutcome = resolveOkiMarketQuoteForDay({
            seriesIndex: quoteIndex,
            instrumentId: inst.id,
            primaryDisplayKey: defaultDisplayKeys[0] ?? sym,
            candidateKeys,
            preferredCurrency: normalizeCurrency(inst.currency),
            day,
            mic,
            isCrypto: inst.kind === "crypto",
            closedDays: input.closedDays,
            closedDaysByInstrument: input.closedDaysByInstrument,
            closedDaysByMic: input.closedDaysByMic,
          });

          if (quoteOutcome.status === "missing") {
            dayComponents.push({
              okiAccountId: acc.okiAccountId,
              portfolioId: acc.portfolioId,
              day,
              componentKey: `instrument:${inst.id}`,
              instrumentId: inst.id,
              bondPositionId: null,
              accountId: null,
              cashEventId: null,
              quantityAtoms: atoms,
              quantityScale: inst.scale,
              minor: null,
              valuationBasis,
              sourceDay: null,
              group,
              fxRateDay: null,
              missing: [quoteOutcome.code],
            });
            continue;
          }

          const valuedNative = valueCryptoQtyAtQuote(
            { atoms, scale: inst.scale },
            quoteOutcome.quote.value,
            quoteOutcome.quote.currency,
          );
          const conv = convertNativeToPln(
            valuedNative.minor,
            quoteOutcome.quote.currency,
          );
          dayComponents.push({
            okiAccountId: acc.okiAccountId,
            portfolioId: acc.portfolioId,
            day,
            componentKey: `instrument:${inst.id}`,
            instrumentId: inst.id,
            bondPositionId: null,
            accountId: null,
            cashEventId: null,
            quantityAtoms: atoms,
            quantityScale: inst.scale,
            minor: conv.ok ? conv.plnMinor : null,
            valuationBasis,
            sourceDay: conv.ok ? quoteOutcome.sourceDay : null,
            group,
            fxRateDay: conv.ok ? conv.fxRateDay : null,
            missing: conv.ok ? [] : [conv.missingCode],
          });
        }

        // E. Polish retail savings bonds (art. 24: nominal + capitalized + accrued WITHOUT deducting early-redemption fee!)
        const sortedBonds = [...portfolioBonds].sort((a, b) =>
          a.id.localeCompare(b.id),
        );
        for (const bp of sortedBonds) {
          if (day < bp.boughtOn) continue;
          if (bp.redeemedOn !== null && day >= bp.redeemedOn) continue;

          const group = classifyTarget(
            acc.okiAccountId,
            `bond:${bp.id}`,
            day,
          );
          const lookupKey = `${bp.id}|${day}`;
          const precomputed = input.bondsByPositionAndDay?.get(lookupKey);

          let minorVal: bigint | null = null;
          let missingCodes: string[] = [];

          if (precomputed !== undefined) {
            minorVal = assertPgBigInt(precomputed, "oki bond valuation");
          } else if (input.bondEngine) {
            try {
              const valued = input.bondEngine.run({
                series: bp.series,
                units: bp.units,
                boughtOn: bp.boughtOn,
                asOf: day,
                macroObservations: input.macroObservations,
              });
              // Art. 24: principal + capitalized + accrued ONLY (NEVER deduct early-redemption fee; NEVER add paid coupons!)
              minorVal = assertPgBigInt(
                valued.principal + valued.capitalized + valued.accrued,
                "oki bond art24 valuation",
              );
            } catch (err) {
              const code =
                err instanceof DomainError
                  ? err.code
                  : "BOND_VALUATION_FAILED";
              missingCodes = [`MISSING_BOND_VALUATION:${bp.series}:${code}`];
            }
          } else {
            missingCodes = [`MISSING_BOND_ENGINE:${bp.series}`];
          }

          dayComponents.push({
            okiAccountId: acc.okiAccountId,
            portfolioId: acc.portfolioId,
            day,
            componentKey: `bond:${bp.id}`,
            instrumentId: null,
            bondPositionId: bp.id,
            accountId: null,
            cashEventId: null,
            quantityAtoms: BigInt(bp.units),
            quantityScale: 0,
            minor: minorVal,
            valuationBasis: "savings_bond_art24",
            sourceDay: minorVal !== null ? day : null,
            group,
            fxRateDay: null,
            missing: missingCodes,
          });
        }
      }

      outComponents.push(...dayComponents);

      // Aggregate components into OkiDay rows per group
      const compsByGroup = new Map<OkiGroup, OkiDayComponent[]>();
      for (const comp of dayComponents) {
        const list = compsByGroup.get(comp.group) ?? [];
        list.push(comp);
        compsByGroup.set(comp.group, list);
      }

      const dayHasIncompleteSources = dayComponents.some(
        (c) =>
          c.minor === null ||
          c.missing.length > 0 ||
          c.group === "unclassified",
      );

      for (const group of OKI_GROUPS) {
        const groupComps = compsByGroup.get(group) ?? [];
        if (groupComps.length > 0) {
          const allMissing = dedupeSorted(
            groupComps.flatMap((c) => c.missing),
          );
          const hasOutage =
            allMissing.length > 0 || groupComps.some((c) => c.minor === null);
          if (hasOutage) {
            outDays.push({
              portfolioId: acc.portfolioId,
              day,
              group,
              minor: null,
              sourceDay: null,
              missing: allMissing,
            });
          } else {
            let sum = 0n;
            let earliestSource: Day | null = null;
            for (const c of groupComps) {
              sum = assertPgBigInt(sum + c.minor!, "oki daily group sum");
              if (
                c.sourceDay !== null &&
                (earliestSource === null || c.sourceDay < earliestSource)
              ) {
                earliestSource = c.sourceDay;
              }
            }
            outDays.push({
              portfolioId: acc.portfolioId,
              day,
              group,
              minor: sum,
              sourceDay: earliestSource ?? day,
              missing: [],
            });
          }
        } else if (
          (STATUTORY_OKI_GROUPS as readonly string[]).includes(group) &&
          !dayHasIncompleteSources
        ) {
          // Preserve confirmed zero-value statutory group rows ONLY when zero assets AND complete sources
          outDays.push({
            portfolioId: acc.portfolioId,
            day,
            group,
            minor: 0n,
            sourceDay: day,
            missing: [],
          });
        }
      }
    }
  }

  return { days: outDays, components: outComponents };
}
