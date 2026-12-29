import type { SqlQueryClient } from "../modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  normalizeCurrency,
  type SupportedCurrency,
} from "../money.js";
import type { OpeningState } from "../opening.js";
import type { Quote, QuoteBasis } from "../ports.js";
import {
  type Currency,
  type Day,
  type Id,
  type Instant,
  type Qty,
  type Ratio,
  ValidationError,
} from "../types.js";
import {
  type CryptoManualChain,
  valueCryptoQtyAtQuote,
} from "./crypto.js";
import {
  type MetalDisplayUnit,
  metalValue,
  type PreciousMetalCode,
  quotePricePerGramMinor,
  totalGrossGrams,
} from "./metals.js";
import {
  compareTradeOrder,
  MAX_INSTRUMENT_SCALE,
  type TradeKind,
} from "./trades.js";

const MS_PER_DAY = 86_400_000;
const ISO_DAY_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type WealthGapKind =
  | "fx"
  | "broker_quote"
  | "crypto_quote"
  | "metal_quote"
  | "bond"
  | "opening_balance";

export interface WealthGap {
  readonly kind: WealthGapKind;
  readonly day: Day;
  readonly instrument: string;
  readonly currency: Currency;
  readonly reason: string;
  readonly lastKnownDay: Day | null;
}

export interface MonthChunk {
  readonly yearMonth: string;
  readonly from: Day;
  readonly to: Day;
}

export interface WealthAccountInput {
  readonly id: Id;
  readonly currency: Currency;
  readonly openingBalanceMinor: bigint;
  readonly openingBalanceOn: Day;
  readonly openingState?: OpeningState;
}

export interface WealthTransactionInput {
  readonly id?: Id;
  readonly accountId: Id;
  readonly bookedOn: Day;
  readonly amountMinor: bigint;
  readonly status?: "posted" | "voided";
}

export interface WealthInstrumentInput {
  readonly id: Id;
  readonly symbol: string;
  readonly mic?: string | null;
  readonly isin?: string | null;
  readonly kind: "equity" | "etf" | "fund" | "bond" | "crypto" | "metal" | "other";
  readonly currency: Currency;
  readonly scale: number;
}

export interface WealthBrokerTradeInput {
  readonly id: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly kind: Extract<TradeKind, "buy" | "sell" | "split">;
  readonly occurredAt: Instant;
  readonly occurredDay?: Day;
  readonly sequence?: number;
  readonly status?: "active" | "superseded" | "voided";
  readonly quantity?: Qty | null;
  readonly splitRatio?: Ratio | null;
}

export interface WealthWalletObservationInput {
  readonly observedAt: Instant;
  readonly observedOn?: Day;
  readonly quantity: Qty;
}

export interface WealthObservedWalletInput {
  readonly id: Id;
  readonly chain: string;
  readonly coingeckoId: string;
  readonly observations: readonly WealthWalletObservationInput[];
}

export interface WealthManualCryptoInput {
  readonly id: Id;
  readonly chain: CryptoManualChain | string;
  readonly coingeckoId: string;
  readonly tradeKind: "buy" | "sell" | "deposit" | "withdrawal" | "fee";
  readonly acquiredOn: Day;
  readonly acquiredAt?: Instant;
  readonly quantity: Qty;
}

export interface WealthMetalLotInput {
  readonly id: Id;
  readonly metalCode: PreciousMetalCode;
  readonly units: number;
  readonly grossGramsPerUnit: Ratio;
  readonly purityPerMille: Ratio;
  readonly acquiredOn: Day;
  readonly spreadBps?: bigint;
}

export interface WealthAppraisalInput {
  readonly id?: Id;
  readonly valuedOn: Day;
  readonly valueMinor: bigint;
  readonly currency: Currency;
  readonly createdAt?: Instant;
}

export interface WealthPropertyInput {
  readonly id: Id;
  readonly currency: Currency;
  readonly acquiredOn: Day;
  readonly acquisitionCostMinor: bigint;
  readonly disposedOn?: Day | null;
  readonly appraisals?: readonly WealthAppraisalInput[];
}

export interface WealthInstallmentInput {
  readonly id?: Id;
  readonly paidOn: Day;
  readonly openingBalanceMinor?: bigint;
  readonly outstandingMinor: bigint;
  readonly createdAt?: Instant;
}

export interface WealthLoanInput {
  readonly id: Id;
  readonly currency: Currency;
  readonly principalMinor: bigint;
  /** Deprecated mutable snapshot field; historical reconstruction strictly uses principalMinor + installments <= d. */
  readonly currentBalanceMinor?: bigint;
  readonly startedOn: Day;
  readonly installments?: readonly WealthInstallmentInput[];
}

export interface WealthPersonalSettlementInput {
  readonly id?: Id;
  readonly settledOn: Day;
  readonly settledClaimMinor: bigint;
}

export interface WealthClaimValuationInput {
  readonly id?: Id;
  readonly asOf: Day;
  readonly recoverableMinor: bigint;
  readonly createdAt?: Instant;
}

export interface WealthPersonalClaimInput {
  readonly id: Id;
  readonly kind: "expense" | "lent" | "borrowed";
  readonly currency: Currency;
  readonly principalMinor: bigint;
  readonly occurredOn: Day;
  readonly dueOn?: Day | null;
  readonly settlements?: readonly WealthPersonalSettlementInput[];
  readonly valuations?: readonly WealthClaimValuationInput[];
}

export interface WealthRentalDepositInput {
  readonly id?: Id;
  readonly assetId: Id;
  readonly day: Day;
  readonly kind: "received" | "refunded" | "forfeited";
  readonly minor: bigint;
  readonly currency: Currency;
}

export interface BondDayValuation {
  readonly day: Day;
  /** Principal + accrued redemption value ONLY; paid coupons settled into cash must NOT be double-counted. */
  readonly valueMinor: bigint;
  readonly missing?: readonly WealthGap[];
}

export type BondValuationSeries =
  | ReadonlyMap<Day, bigint | BondDayValuation>
  | ((day: Day) => bigint | BondDayValuation | null | undefined);

export interface WealthMarketQuoteInput {
  readonly instrument: string;
  readonly currency: Currency;
  readonly effectiveDay: Day;
  readonly value: Ratio;
  readonly basis: QuoteBasis;
  readonly mic?: string | null;
  readonly unit?: MetalDisplayUnit;
  readonly quotedAt?: Instant;
  readonly revision?: number;
  readonly source?: string;
}

export interface WealthFxQuoteInput {
  readonly from: Currency;
  readonly to: Currency;
  readonly effectiveDay: Day;
  readonly value: Ratio;
  readonly basis?: QuoteBasis;
  readonly source?: string;
  readonly at?: Instant;
}

export interface NetWorthReconstructionInput {
  readonly from: Day;
  readonly to: Day;
  readonly baseCurrency: Currency;
  readonly accounts?: readonly WealthAccountInput[];
  readonly transactions?: readonly WealthTransactionInput[];
  readonly instruments?: readonly WealthInstrumentInput[];
  readonly brokerTrades?: readonly WealthBrokerTradeInput[];
  readonly observedWallets?: readonly WealthObservedWalletInput[];
  readonly manualCryptoPositions?: readonly WealthManualCryptoInput[];
  readonly metalLots?: readonly WealthMetalLotInput[];
  readonly properties?: readonly WealthPropertyInput[];
  readonly loans?: readonly WealthLoanInput[];
  readonly personalClaims?: readonly WealthPersonalClaimInput[];
  readonly rentalDeposits?: readonly WealthRentalDepositInput[];
  readonly bonds?: BondValuationSeries;
  readonly bondsByDay?: ReadonlyMap<Day, bigint>;
  readonly quotes?: readonly WealthMarketQuoteInput[];
  readonly fxQuotes?: readonly WealthFxQuoteInput[];
  readonly closedDays?: ReadonlySet<Day>;
  readonly closedDaysByInstrument?: ReadonlyMap<string, ReadonlySet<Day>>;
}

export interface DailyWealthPoint {
  readonly day: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly cash: bigint;
  readonly broker: bigint;
  readonly wallet: bigint | null;
  readonly manualCrypto: bigint;
  readonly metals: bigint;
  readonly property: bigint;
  readonly bonds: bigint;
  readonly receivables?: bigint;
  readonly loans: bigint;
  readonly payables?: bigint;
  readonly assets: bigint;
  readonly liabilities: bigint;
  readonly total: bigint;
  readonly isComplete: boolean;
  readonly missing: readonly WealthGap[];
  readonly pricedAsOf: Readonly<Record<string, Day>>;
}

export type NetWorthTx = SqlQueryClient | { readonly client: SqlQueryClient };

function parseDayParts(day: Day): {
  readonly year: number;
  readonly month: number;
  readonly dom: number;
} {
  const valid = assertIsoDay(day);
  const m = ISO_DAY_PARTS_RE.exec(valid)!;
  return {
    year: Number.parseInt(m[1]!, 10),
    month: Number.parseInt(m[2]!, 10),
    dom: Number.parseInt(m[3]!, 10),
  };
}

function formatUtcDate(date: Date): Day {
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}` as Day;
}

function dayToUtcEpochMs(day: Day): number {
  const p = parseDayParts(day);
  return Date.UTC(p.year, p.month - 1, p.dom);
}

/** Adds `deltaDays` calendar days in UTC without local timezone or DST drift. */
export function addDaysIsoDay(day: Day, deltaDays: number): Day {
  if (!Number.isSafeInteger(deltaDays)) {
    throw new ValidationError("deltaDays must be a safe integer", {
      code: "INVALID_DAY_OFFSET",
    });
  }
  const ms = dayToUtcEpochMs(day) + deltaDays * MS_PER_DAY;
  return formatUtcDate(new Date(ms));
}

/** Returns exact inclusive calendar day count in `[from..to]`. */
export function countCalendarDays(from: Day, to: Day): number {
  const fromMs = dayToUtcEpochMs(from);
  const toMs = dayToUtcEpochMs(to);
  if (fromMs > toMs) {
    throw new ValidationError(
      `Invalid date range: from (${from}) must be <= to (${to})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  return Math.round((toMs - fromMs) / MS_PER_DAY) + 1;
}

/** Enumerates every ISO calendar day `YYYY-MM-DD` in `[from..to]` inclusive. */
export function enumerateCalendarDays(from: Day, to: Day): Day[] {
  const total = countCalendarDays(from, to);
  const startMs = dayToUtcEpochMs(from);
  const days = new Array<Day>(total);
  for (let i = 0; i < total; i += 1) {
    days[i] = formatUtcDate(new Date(startMs + i * MS_PER_DAY));
  }
  return days;
}

/** Splits `[from..to]` into consecutive calendar-month chunks `YYYY-MM`. */
export function splitIntoMonthChunks(from: Day, to: Day): MonthChunk[] {
  countCalendarDays(from, to);
  const start = parseDayParts(from);
  const end = parseDayParts(to);

  const chunks: MonthChunk[] = [];
  let y = start.year;
  let m = start.month;

  while (y < end.year || (y === end.year && m <= end.month)) {
    const ym = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
    const monthStart = `${ym}-01` as Day;
    const lastDom = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const monthEnd = `${ym}-${String(lastDom).padStart(2, "0")}` as Day;

    const chunkFrom = monthStart < from ? from : monthStart;
    const chunkTo = monthEnd > to ? to : monthEnd;
    chunks.push({ yearMonth: ym, from: chunkFrom, to: chunkTo });

    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }

  return chunks;
}

/** Returns ISO weekday `1` (Mon) .. `7` (Sun) using pure UTC calendar math. */
export function isoWeekday(day: Day): number {
  const utcDay = new Date(dayToUtcEpochMs(day)).getUTCDay();
  return utcDay === 0 ? 7 : utcDay;
}

function toUtcDay(instant: Instant): Day {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) {
    throw new ValidationError(`Invalid timestamp "${instant}"`, {
      code: "INVALID_INSTANT",
    });
  }
  return formatUtcDate(new Date(ms));
}

function scaleAtoms(atoms: bigint, fromScale: number, toScale: number): bigint {
  if (fromScale === toScale) return atoms;
  if (fromScale < toScale) {
    return atoms * 10n ** BigInt(toScale - fromScale);
  }
  return atoms / 10n ** BigInt(fromScale - toScale);
}

export function buildBrokerInstrumentLookupKeys(
  inst: WealthInstrumentInput,
): string[] {
  const keys: string[] = [];
  const sym = inst.symbol.trim().toUpperCase();
  const mic = inst.mic?.trim().toUpperCase() ?? "";
  if (inst.kind === "crypto") {
    keys.push(`crypto:${inst.symbol.trim().toLowerCase()}`);
  } else if (inst.kind === "metal") {
    keys.push(`metal:${sym}`);
  } else if (mic) {
    keys.push(`equity:${mic}:${sym}`);
  }
  keys.push(sym);
  return [...new Set(keys)];
}

interface SortedMarketQuote {
  readonly instrument: string;
  readonly currency: SupportedCurrency;
  readonly effectiveDay: Day;
  readonly value: Ratio;
  readonly basis: QuoteBasis;
  readonly mic: string;
  readonly unit?: MetalDisplayUnit;
  readonly quotedAt: string;
  readonly revision: number;
  readonly source: string;
}

interface SortedFxQuote {
  readonly from: SupportedCurrency;
  readonly to: SupportedCurrency;
  readonly effectiveDay: Day;
  readonly value: Ratio;
  readonly basis: QuoteBasis;
  readonly source: string;
  readonly at: string;
}

function isEligibleWealthQuoteBasis(q: WealthMarketQuoteInput): boolean {
  if (q.basis === "raw") return true;
  if (q.basis === "fixing") {
    const inst = q.instrument.trim();
    const src = q.source?.trim().toLowerCase() ?? "";
    return inst.startsWith("goldPL:") || src === "nbp:gold" || src === "nbp_gold";
  }
  return false;
}

export interface SameDayMarketQuoteComparable {
  readonly source?: string;
  readonly revision?: number;
  readonly quotedAt?: string;
}

function normalizeMarketQuoteSource(source: string | undefined): string {
  return (source ?? "market_quotes").trim().toLowerCase();
}

function marketQuoteSourcePrecedence(normalizedSource: string): number {
  if (normalizedSource === "manual:entry") return 3;
  if (
    normalizedSource === "manual" ||
    normalizedSource.startsWith("manual:")
  ) {
    return 2;
  }
  if (
    normalizedSource === "manual_csv" ||
    normalizedSource === "user_csv" ||
    normalizedSource === "csv" ||
    normalizedSource.startsWith("csv:")
  ) {
    return 1;
  }
  return 0;
}

function compareQuoteTimestamps(a: string, b: string): number {
  if (a === b) return 0;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    if (msA !== msB) return msA > msB ? 1 : -1;
    return 0;
  }
  return a > b ? 1 : -1;
}

/**
 * Deterministic same-day quote precedence comparator.
 * Returns `> 0` when `candidate` supersedes `current`, `< 0` when `current` wins, `0` on tie:
 * - Same source: higher `revision`, then newer `quotedAt`.
 * - Different source: manual overrides (`manual:entry` > other `manual*` > `manual_csv`/`csv*`)
 *   supersede automated providers for that `effectiveDay`; automated-vs-automated (or equal-tier)
 *   picks newer `quotedAt`, then higher `revision`.
 */
export function compareSameDayMarketQuotes(
  candidate: SameDayMarketQuoteComparable,
  current: SameDayMarketQuoteComparable,
): number {
  const candSrc = normalizeMarketQuoteSource(candidate.source);
  const currSrc = normalizeMarketQuoteSource(current.source);
  const candRev = candidate.revision ?? 1;
  const currRev = current.revision ?? 1;
  const tsCmp = compareQuoteTimestamps(
    candidate.quotedAt ?? "",
    current.quotedAt ?? "",
  );

  if (candSrc === currSrc) {
    if (candRev !== currRev) return candRev > currRev ? 1 : -1;
    return tsCmp;
  }

  const candRank = marketQuoteSourcePrecedence(candSrc);
  const currRank = marketQuoteSourcePrecedence(currSrc);
  if (candRank !== currRank) return candRank > currRank ? 1 : -1;
  if (tsCmp !== 0) return tsCmp;
  if (candRev !== currRev) return candRev > currRev ? 1 : -1;
  return 0;
}

function buildMarketQuoteSeriesIndex(
  rawQuotes: readonly WealthMarketQuoteInput[],
): Map<string, Map<SupportedCurrency, SortedMarketQuote[]>> {
  const grouped = new Map<string, Map<SupportedCurrency, Map<Day, SortedMarketQuote>>>();
  for (const q of rawQuotes) {
    if (!isEligibleWealthQuoteBasis(q)) {
      // Raw EOD basis strictly required for securities/crypto; official NBP gold fixing allowed for goldPL
      continue;
    }
    const day = assertIsoDay(q.effectiveDay);
    const currency = normalizeCurrency(q.currency);
    const mic = q.mic?.trim().toUpperCase() ?? "";
    const key = q.instrument.trim();
    const norm: SortedMarketQuote = {
      instrument: key,
      currency,
      effectiveDay: day,
      value: q.value,
      basis: q.basis,
      mic,
      ...(q.unit ? { unit: q.unit } : {}),
      quotedAt: q.quotedAt ?? `${day}T23:59:59.000Z`,
      revision: q.revision ?? 1,
      source: q.source ?? "market_quotes",
    };

    const bucketKeys = [key];
    if (mic && !key.includes(":")) {
      bucketKeys.push(`${key}|${mic}`);
    }
    for (const bk of bucketKeys) {
      let byCurrency = grouped.get(bk);
      if (!byCurrency) {
        byCurrency = new Map();
        grouped.set(bk, byCurrency);
      }
      let byDay = byCurrency.get(currency);
      if (!byDay) {
        byDay = new Map();
        byCurrency.set(currency, byDay);
      }
      const prev = byDay.get(day);
      if (!prev || compareSameDayMarketQuotes(norm, prev) >= 0) {
        byDay.set(day, norm);
      }
    }
  }

  const out = new Map<string, Map<SupportedCurrency, SortedMarketQuote[]>>();
  for (const [k, byCurrency] of grouped.entries()) {
    const ccyOut = new Map<SupportedCurrency, SortedMarketQuote[]>();
    for (const [ccy, byDay] of byCurrency.entries()) {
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

function buildFxQuoteSeriesIndex(
  rawFx: readonly WealthFxQuoteInput[],
): Map<string, SortedFxQuote[]> {
  const grouped = new Map<string, Map<Day, SortedFxQuote>>();
  for (const q of rawFx) {
    const from = normalizeCurrency(q.from);
    const to = normalizeCurrency(q.to);
    const day = assertIsoDay(q.effectiveDay);
    const pairKey = `${from}/${to}`;
    let byDay = grouped.get(pairKey);
    if (!byDay) {
      byDay = new Map();
      grouped.set(pairKey, byDay);
    }
    const prev = byDay.get(day);
    const norm: SortedFxQuote = {
      from,
      to,
      effectiveDay: day,
      value: q.value,
      basis: q.basis ?? "fixing",
      source: q.source ?? "fx_fixing",
      at: q.at ?? `${day}T15:00:00.000Z`,
    };
    if (!prev || norm.at >= prev.at) {
      byDay.set(day, norm);
    }
  }

  const out = new Map<string, SortedFxQuote[]>();
  for (const [k, byDay] of grouped.entries()) {
    out.set(
      k,
      [...byDay.values()].sort((a, b) =>
        a.effectiveDay.localeCompare(b.effectiveDay),
      ),
    );
  }
  return out;
}

function resolveFxQuoteOnOrBefore(
  fxIndex: ReadonlyMap<string, readonly SortedFxQuote[]>,
  fxCursors: Map<string, number>,
  from: SupportedCurrency,
  to: SupportedCurrency,
  day: Day,
): Quote | null {
  if (from === to) {
    return {
      instrument: `${from}/${to}`,
      currency: to,
      value: { n: 1n, d: 1n },
      at: `${day}T00:00:00.000Z`,
      source: "identity",
      basis: "fixing",
    };
  }
  const pairKey = `${from}/${to}`;
  const series = fxIndex.get(pairKey);
  if (!series || series.length === 0) {
    return null;
  }
  let cursor = fxCursors.get(pairKey) ?? -1;
  while (cursor + 1 < series.length && series[cursor + 1]!.effectiveDay <= day) {
    cursor += 1;
  }
  fxCursors.set(pairKey, cursor);
  if (cursor < 0) {
    return null;
  }
  const chosen = series[cursor]!;
  return {
    instrument: pairKey,
    currency: to,
    value: chosen.value,
    at: chosen.at,
    source: chosen.source,
    basis: chosen.basis,
  };
}

function resolveMarketQuoteForDay(params: {
  readonly seriesIndex: ReadonlyMap<string, ReadonlyMap<SupportedCurrency, readonly SortedMarketQuote[]>>;
  readonly cursors: Map<string, number>;
  readonly candidateKeys: readonly string[];
  readonly preferredCurrency: SupportedCurrency;
  readonly baseCurrency: SupportedCurrency;
  readonly day: Day;
  readonly isCrypto: boolean;
  readonly closedDays?: ReadonlySet<Day>;
  readonly closedDaysByInstrument?: ReadonlyMap<string, ReadonlySet<Day>>;
}):
  | { readonly status: "ok"; readonly quote: SortedMarketQuote; readonly pricedAsOf: Day }
  | { readonly status: "missing"; readonly reason: string; readonly lastKnownDay: Day | null } {
  const isClosed =
    params.closedDays?.has(params.day) === true ||
    params.candidateKeys.some(
      (k) => params.closedDaysByInstrument?.get(k)?.has(params.day) === true,
    ) ||
    (!params.isCrypto && isoWeekday(params.day) > 5);

  const candidates: Array<{
    readonly quote: SortedMarketQuote;
    readonly keyIndex: number;
    readonly ccyRank: number;
  }> = [];

  for (let keyIndex = 0; keyIndex < params.candidateKeys.length; keyIndex += 1) {
    const key = params.candidateKeys[keyIndex]!;
    const byCcy = params.seriesIndex.get(key);
    if (!byCcy || byCcy.size === 0) continue;

    const orderedCcys = [...byCcy.keys()].sort((a, b) => {
      const rankA = a === params.preferredCurrency ? 0 : a === params.baseCurrency ? 1 : 2;
      const rankB = b === params.preferredCurrency ? 0 : b === params.baseCurrency ? 1 : 2;
      return rankA !== rankB ? rankA - rankB : a.localeCompare(b);
    });

    for (const ccy of orderedCcys) {
      const series = byCcy.get(ccy)!;
      if (series.length === 0) continue;
      const cursorKey = `${key}@@${ccy}`;
      let cursor = params.cursors.get(cursorKey) ?? -1;
      while (
        cursor + 1 < series.length &&
        series[cursor + 1]!.effectiveDay <= params.day
      ) {
        cursor += 1;
      }
      params.cursors.set(cursorKey, cursor);
      if (cursor >= 0) {
        const ccyRank =
          ccy === params.preferredCurrency ? 0 : ccy === params.baseCurrency ? 1 : 2;
        candidates.push({
          quote: series[cursor]!,
          keyIndex,
          ccyRank,
        });
      }
    }
  }

  if (candidates.length === 0) {
    return {
      status: "missing",
      reason: isClosed
        ? "NO_PRIOR_QUOTE"
        : "MISSING_TRADING_SESSION_QUOTE",
      lastKnownDay: null,
    };
  }

  if (isClosed) {
    candidates.sort((a, b) =>
      a.ccyRank !== b.ccyRank
        ? a.ccyRank - b.ccyRank
        : a.quote.effectiveDay !== b.quote.effectiveDay
          ? b.quote.effectiveDay.localeCompare(a.quote.effectiveDay)
          : a.keyIndex - b.keyIndex,
    );
    const winner = candidates[0]!.quote;
    return { status: "ok", quote: winner, pricedAsOf: winner.effectiveDay };
  }

  const exactMatches = candidates.filter((c) => c.quote.effectiveDay === params.day);
  if (exactMatches.length > 0) {
    exactMatches.sort((a, b) =>
      a.ccyRank !== b.ccyRank ? a.ccyRank - b.ccyRank : a.keyIndex - b.keyIndex,
    );
    const winner = exactMatches[0]!.quote;
    return { status: "ok", quote: winner, pricedAsOf: winner.effectiveDay };
  }

  let latestKnown: Day | null = null;
  for (const c of candidates) {
    if (latestKnown === null || c.quote.effectiveDay > latestKnown) {
      latestKnown = c.quote.effectiveDay;
    }
  }
  return {
    status: "missing",
    reason: "MISSING_TRADING_SESSION_QUOTE",
    lastKnownDay: latestKnown,
  };
}

function resolveBondForDay(
  day: Day,
  bonds?: BondValuationSeries,
  bondsByDay?: ReadonlyMap<Day, bigint>,
): { readonly minor: bigint; readonly missing: readonly WealthGap[] } {
  if (bonds) {
    const entry = typeof bonds === "function" ? bonds(day) : bonds.get(day);
    if (entry !== undefined && entry !== null) {
      if (typeof entry === "bigint") {
        return {
          minor: assertPgBigInt(entry, "bonds.valueMinor"),
          missing: [],
        };
      }
      return {
        minor: assertPgBigInt(entry.valueMinor, "bonds.valueMinor"),
        missing: entry.missing ?? [],
      };
    }
  }
  if (bondsByDay) {
    const val = bondsByDay.get(day);
    if (val !== undefined) {
      return { minor: assertPgBigInt(val, "bondsByDay"), missing: [] };
    }
  }
  return { minor: 0n, missing: [] };
}

/**
 * Reconstructs deterministic daily net worth across every calendar day in
 * `[from..to]` (inclusive, including leap day `YYYY-02-29`) with STRICT ZERO
 * LOOKAHEAD: day `d` uses ONLY events, observations, appraisals, installments,
 * FX fixings, and raw EOD quotes with date `<= d`.
 *
 * Critical guarantees:
 * - Observed crypto wallets (`wallet`) are strictly `null` prior to the first
 *   observation date in scope (never backdated!).
 * - Real estate / vehicles (`property`) drop to `0n` starting on `disposedOn`.
 * - Closed market days (weekends / holidays) carry forward last prior raw EOD
 *   price with `pricedAsOf`; open trading sessions missing quotes flag
 *   `isComplete = false` and emit a structured gap in `missing` (never `0`).
 * - `assets = cash + broker + (wallet ?? 0n) + manualCrypto + metals + property + bonds`,
 *   `liabilities = loans`, `total = assets - liabilities`.
 */
export function reconstructDailyNetWorth(
  input: NetWorthReconstructionInput,
): DailyWealthPoint[] {
  const baseCurrency = normalizeCurrency(input.baseCurrency);
  const days = enumerateCalendarDays(input.from, input.to);

  const marketIndex = buildMarketQuoteSeriesIndex(input.quotes ?? []);
  const fxIndex = buildFxQuoteSeriesIndex(input.fxQuotes ?? []);
  const marketCursors = new Map<string, number>();
  const fxCursors = new Map<string, number>();

  // 1. Cash accounts preparation
  interface PreparedAccount {
    readonly id: Id;
    readonly currency: SupportedCurrency;
    readonly openingBalanceMinor: bigint;
    readonly openingBalanceOn: Day;
    readonly openingState: OpeningState;
    readonly earliestTxDay: Day | null;
    readonly txs: ReadonlyArray<{ readonly bookedOn: Day; readonly amountMinor: bigint }>;
    txCursor: number;
    runningBalance: bigint;
    openedApplied: boolean;
  }

  const txsByAccount = new Map<Id, Array<{ readonly bookedOn: Day; readonly amountMinor: bigint }>>();
  for (const tx of input.transactions ?? []) {
    if (tx.status && tx.status !== "posted") continue;
    const bookedOn = assertIsoDay(tx.bookedOn);
    if (bookedOn > input.to) continue;
    let list = txsByAccount.get(tx.accountId);
    if (!list) {
      list = [];
      txsByAccount.set(tx.accountId, list);
    }
    list.push({
      bookedOn,
      amountMinor: assertPgBigInt(tx.amountMinor, "tx.amountMinor"),
    });
  }

  const preparedAccounts: PreparedAccount[] = (input.accounts ?? []).map((acc) => {
    const openingBalanceOn = assertIsoDay(acc.openingBalanceOn);
    const openingState: OpeningState = acc.openingState ?? "known";
    const openingBalanceMinor = assertPgBigInt(
      acc.openingBalanceMinor,
      "acc.openingBalanceMinor",
    );
    const rawList = txsByAccount.get(acc.id) ?? [];
    let earliestTxDay: Day | null = null;
    for (const t of rawList) {
      if (earliestTxDay === null || t.bookedOn < earliestTxDay) {
        earliestTxDay = t.bookedOn;
      }
    }

    if (openingState === "unknown") {
      return {
        id: acc.id,
        currency: normalizeCurrency(acc.currency),
        openingBalanceMinor: 0n,
        openingBalanceOn,
        openingState,
        earliestTxDay,
        txs: [],
        txCursor: 0,
        runningBalance: 0n,
        openedApplied: false,
      };
    }

    const eligible = rawList
      .filter((t) => t.bookedOn >= openingBalanceOn)
      .sort((a, b) => a.bookedOn.localeCompare(b.bookedOn));

    let runningBalance = 0n;
    let openedApplied = false;
    let txCursor = 0;
    if (openingBalanceOn < input.from) {
      runningBalance = openingBalanceMinor;
      openedApplied = true;
      while (txCursor < eligible.length && eligible[txCursor]!.bookedOn < input.from) {
        runningBalance = assertPgBigInt(
          runningBalance + eligible[txCursor]!.amountMinor,
          "account running balance",
        );
        txCursor += 1;
      }
    }

    return {
      id: acc.id,
      currency: normalizeCurrency(acc.currency),
      openingBalanceMinor,
      openingBalanceOn,
      openingState,
      earliestTxDay,
      txs: eligible,
      txCursor,
      runningBalance,
      openedApplied,
    };
  });

  // 2. Broker trades preparation
  const instrumentById = new Map<Id, WealthInstrumentInput>();
  for (const inst of input.instruments ?? []) {
    instrumentById.set(inst.id, {
      ...inst,
      currency: normalizeCurrency(inst.currency),
    });
  }

  const preparedTrades = [...(input.brokerTrades ?? [])]
    .filter((t) => t.status === undefined || t.status === "active")
    .map((t) => ({
      ...t,
      occurredDay: t.occurredDay ? assertIsoDay(t.occurredDay) : toUtcDay(t.occurredAt),
    }))
    .filter((t) => t.occurredDay <= input.to)
    .sort((a, b) =>
      a.occurredDay !== b.occurredDay
        ? a.occurredDay.localeCompare(b.occurredDay)
        : compareTradeOrder(
            { occurredAt: a.occurredAt, sequence: a.sequence, id: a.id },
            { occurredAt: b.occurredAt, sequence: b.sequence, id: b.id },
          ),
    );

  const brokerPositions = new Map<
    string,
    {
      readonly portfolioId: Id;
      readonly instrumentId: Id;
      atoms: bigint;
    }
  >();
  let tradeCursor = 0;

  const applyBrokerTrade = (t: (typeof preparedTrades)[number]) => {
    const inst = instrumentById.get(t.instrumentId);
    if (!inst) {
      throw new ValidationError(
        `Missing instrument metadata for broker trade ${t.id} (${t.instrumentId})`,
        { code: "MISSING_INSTRUMENT" },
      );
    }
    const posKey = `${t.portfolioId}::${t.instrumentId}`;
    let pos = brokerPositions.get(posKey);
    if (!pos) {
      pos = {
        portfolioId: t.portfolioId,
        instrumentId: t.instrumentId,
        atoms: 0n,
      };
      brokerPositions.set(posKey, pos);
    }
    if (t.kind === "buy" && t.quantity) {
      pos.atoms += scaleAtoms(t.quantity.atoms, t.quantity.scale, inst.scale);
    } else if (t.kind === "sell" && t.quantity) {
      pos.atoms -= scaleAtoms(t.quantity.atoms, t.quantity.scale, inst.scale);
    } else if (t.kind === "split" && t.splitRatio) {
      pos.atoms = (pos.atoms * t.splitRatio.n) / t.splitRatio.d;
    }
  };

  while (
    tradeCursor < preparedTrades.length &&
    preparedTrades[tradeCursor]!.occurredDay < input.from
  ) {
    applyBrokerTrade(preparedTrades[tradeCursor]!);
    tradeCursor += 1;
  }

  // 3. Observed crypto wallets preparation (NEVER backdated before first observedOn!)
  interface PreparedWallet {
    readonly id: Id;
    readonly coingeckoId: string;
    readonly observations: ReadonlyArray<{
      readonly observedOn: Day;
      readonly observedAt: Instant;
      readonly quantity: Qty;
    }>;
    cursor: number;
  }

  const preparedWallets: PreparedWallet[] = (input.observedWallets ?? []).map((w) => {
    const obs = w.observations
      .map((o) => ({
        observedAt: o.observedAt,
        observedOn: o.observedOn ? assertIsoDay(o.observedOn) : toUtcDay(o.observedAt),
        quantity: o.quantity,
      }))
      .filter((o) => o.observedOn <= input.to)
      .sort((a, b) =>
        a.observedOn !== b.observedOn
          ? a.observedOn.localeCompare(b.observedOn)
          : a.observedAt.localeCompare(b.observedAt),
      );
    let cursor = -1;
    while (cursor + 1 < obs.length && obs[cursor + 1]!.observedOn < input.from) {
      cursor += 1;
    }
    return {
      id: w.id,
      coingeckoId: w.coingeckoId.trim().toLowerCase(),
      observations: obs,
      cursor,
    };
  });

  // 4. Manual crypto positions preparation (kept strictly separate from observed wallets)
  const preparedManualCrypto = [...(input.manualCryptoPositions ?? [])]
    .map((m) => ({
      ...m,
      acquiredOn: assertIsoDay(m.acquiredOn),
      coingeckoId: m.coingeckoId.trim().toLowerCase(),
    }))
    .filter((m) => m.acquiredOn <= input.to)
    .sort((a, b) =>
      a.acquiredOn !== b.acquiredOn
        ? a.acquiredOn.localeCompare(b.acquiredOn)
        : (a.acquiredAt ?? "").localeCompare(b.acquiredAt ?? "") ||
          a.id.localeCompare(b.id),
    );

  const manualCryptoBuckets = new Map<
    string,
    { readonly coingeckoId: string; atoms: bigint; scale: number }
  >();
  let manualCryptoCursor = 0;

  const applyManualCrypto = (m: (typeof preparedManualCrypto)[number]) => {
    const key = `${m.chain}::${m.coingeckoId}`;
    let bucket = manualCryptoBuckets.get(key);
    if (!bucket) {
      bucket = {
        coingeckoId: m.coingeckoId,
        atoms: 0n,
        scale: Math.min(MAX_INSTRUMENT_SCALE, Math.max(8, m.quantity.scale)),
      };
      manualCryptoBuckets.set(key, bucket);
    }
    if (m.quantity.scale > bucket.scale) {
      bucket.atoms = scaleAtoms(bucket.atoms, bucket.scale, m.quantity.scale);
      bucket.scale = m.quantity.scale;
    }
    const delta = scaleAtoms(m.quantity.atoms, m.quantity.scale, bucket.scale);
    if (m.tradeKind === "buy" || m.tradeKind === "deposit") {
      bucket.atoms += delta;
    } else if (m.tradeKind === "sell" || m.tradeKind === "withdrawal") {
      bucket.atoms -= delta;
    }
  };

  while (
    manualCryptoCursor < preparedManualCrypto.length &&
    preparedManualCrypto[manualCryptoCursor]!.acquiredOn < input.from
  ) {
    applyManualCrypto(preparedManualCrypto[manualCryptoCursor]!);
    manualCryptoCursor += 1;
  }

  // 5. Metal lots preparation
  const preparedMetals = [...(input.metalLots ?? [])]
    .map((lot) => ({
      ...lot,
      acquiredOn: assertIsoDay(lot.acquiredOn),
      spreadBps: lot.spreadBps ?? 0n,
    }))
    .filter((lot) => lot.acquiredOn <= input.to)
    .sort((a, b) => a.acquiredOn.localeCompare(b.acquiredOn));

  // 6. Properties preparation (active strictly on acquiredOn <= d < disposedOn)
  const preparedProperties = (input.properties ?? []).map((prop) => {
    const appraisals = [...(prop.appraisals ?? [])]
      .map((a) => ({
        id: a.id ?? "",
        valuedOn: assertIsoDay(a.valuedOn),
        valueMinor: assertPgBigInt(a.valueMinor, "appraisal.valueMinor"),
        currency: normalizeCurrency(a.currency),
        createdAt: a.createdAt ?? "",
      }))
      .filter((a) => a.valuedOn <= input.to)
      .sort((a, b) =>
        a.valuedOn !== b.valuedOn
          ? a.valuedOn.localeCompare(b.valuedOn)
          : a.createdAt !== b.createdAt
            ? a.createdAt.localeCompare(b.createdAt)
            : a.id.localeCompare(b.id),
      );
    let appraisalCursor = -1;
    while (
      appraisalCursor + 1 < appraisals.length &&
      appraisals[appraisalCursor + 1]!.valuedOn < input.from
    ) {
      appraisalCursor += 1;
    }
    return {
      id: prop.id,
      currency: normalizeCurrency(prop.currency),
      acquiredOn: assertIsoDay(prop.acquiredOn),
      acquisitionCostMinor: assertPgBigInt(
        prop.acquisitionCostMinor,
        "property.acquisitionCostMinor",
      ),
      disposedOn: prop.disposedOn ? assertIsoDay(prop.disposedOn) : null,
      appraisals,
      appraisalCursor,
    };
  });

  // 7. Loans preparation (active on startedOn <= d using actual installments with paidOn <= d)
  const preparedLoans = (input.loans ?? []).map((loan) => {
    const installments = [...(loan.installments ?? [])]
      .map((inst) => ({
        id: inst.id ?? "",
        paidOn: assertIsoDay(inst.paidOn),
        openingBalanceMinor:
          inst.openingBalanceMinor !== undefined
            ? assertPgBigInt(inst.openingBalanceMinor, "inst.openingBalanceMinor")
            : undefined,
        outstandingMinor: assertPgBigInt(
          inst.outstandingMinor,
          "inst.outstandingMinor",
        ),
        createdAt: inst.createdAt ?? "",
      }))
      .filter((inst) => inst.paidOn <= input.to)
      .sort((a, b) =>
        a.paidOn !== b.paidOn
          ? a.paidOn.localeCompare(b.paidOn)
          : a.createdAt !== b.createdAt
            ? a.createdAt.localeCompare(b.createdAt)
            : a.id.localeCompare(b.id),
      );
    let cursor = -1;
    while (
      cursor + 1 < installments.length &&
      installments[cursor + 1]!.paidOn < input.from
    ) {
      cursor += 1;
    }
    return {
      id: loan.id,
      currency: normalizeCurrency(loan.currency),
      principalMinor: assertPgBigInt(loan.principalMinor, "loan.principalMinor"),
      startedOn: assertIsoDay(loan.startedOn),
      installments,
      cursor,
    };
  });

  // 7b. Personal claims (receivables & payables with settlements <= d and overdue valuations <= d)
  const preparedPersonalClaims = (input.personalClaims ?? []).map((claim) => {
    const settlements = [...(claim.settlements ?? [])]
      .map((s) => ({
        id: s.id ?? "",
        settledOn: assertIsoDay(s.settledOn),
        settledClaimMinor: assertPgBigInt(
          s.settledClaimMinor,
          "personalClaim.settlement.settledClaimMinor",
        ),
      }))
      .filter((s) => s.settledOn <= input.to)
      .sort((a, b) =>
        a.settledOn !== b.settledOn
          ? a.settledOn.localeCompare(b.settledOn)
          : a.id.localeCompare(b.id),
      );
    let settlementCursor = 0;
    let cumulativeSettled = 0n;
    while (
      settlementCursor < settlements.length &&
      settlements[settlementCursor]!.settledOn < input.from
    ) {
      cumulativeSettled = assertPgBigInt(
        cumulativeSettled + settlements[settlementCursor]!.settledClaimMinor,
        "personalClaim cumulativeSettled",
      );
      settlementCursor += 1;
    }

    const valuations = [...(claim.valuations ?? [])]
      .map((v) => ({
        id: v.id ?? "",
        asOf: assertIsoDay(v.asOf),
        recoverableMinor: assertPgBigInt(
          v.recoverableMinor,
          "personalClaim.valuation.recoverableMinor",
        ),
        createdAt: v.createdAt ?? "",
      }))
      .filter((v) => v.asOf <= input.to)
      .sort((a, b) =>
        a.asOf !== b.asOf
          ? a.asOf.localeCompare(b.asOf)
          : a.createdAt !== b.createdAt
            ? a.createdAt.localeCompare(b.createdAt)
            : a.id.localeCompare(b.id),
      );
    let valuationCursor = -1;
    while (
      valuationCursor + 1 < valuations.length &&
      valuations[valuationCursor + 1]!.asOf < input.from
    ) {
      valuationCursor += 1;
    }

    return {
      id: claim.id,
      kind: claim.kind,
      currency: normalizeCurrency(claim.currency),
      principalMinor: assertPgBigInt(
        claim.principalMinor,
        "personalClaim.principalMinor",
      ),
      occurredOn: assertIsoDay(claim.occurredOn),
      dueOn: claim.dueOn ? assertIsoDay(claim.dueOn) : null,
      settlements,
      settlementCursor,
      cumulativeSettled,
      valuations,
      valuationCursor,
    };
  });

  // 7c. Refundable rental deposits (held tenant deposit liability per asset & currency, zero lookahead)
  const depositGroups = new Map<
    string,
    {
      readonly assetId: Id;
      readonly currency: SupportedCurrency;
      readonly events: Array<{
        readonly id: string;
        readonly day: Day;
        readonly kind: "received" | "refunded" | "forfeited";
        readonly minor: bigint;
      }>;
    }
  >();
  for (const dep of input.rentalDeposits ?? []) {
    const depDay = assertIsoDay(dep.day);
    if (depDay > input.to) continue;
    const depCcy = normalizeCurrency(dep.currency);
    const key = `${dep.assetId}\0${depCcy}`;
    let group = depositGroups.get(key);
    if (!group) {
      group = { assetId: dep.assetId, currency: depCcy, events: [] };
      depositGroups.set(key, group);
    }
    group.events.push({
      id: dep.id ?? "",
      day: depDay,
      kind: dep.kind,
      minor: assertPgBigInt(dep.minor, "rentalDeposit.minor"),
    });
  }
  const preparedRentalDeposits = [...depositGroups.values()]
    .sort((a, b) =>
      a.assetId !== b.assetId
        ? a.assetId.localeCompare(b.assetId)
        : a.currency.localeCompare(b.currency),
    )
    .map((group) => {
      group.events.sort((a, b) =>
        a.day !== b.day
          ? a.day.localeCompare(b.day)
          : a.id.localeCompare(b.id),
      );
      let cursor = 0;
      let heldMinor = 0n;
      while (cursor < group.events.length && group.events[cursor]!.day < input.from) {
        const ev = group.events[cursor]!;
        heldMinor = assertPgBigInt(
          ev.kind === "received" ? heldMinor + ev.minor : heldMinor - ev.minor,
          "rentalDeposit heldMinor",
        );
        cursor += 1;
      }
      return {
        assetId: group.assetId,
        currency: group.currency,
        events: group.events,
        cursor,
        heldMinor,
      };
    });

  // 8. Reconstruct every calendar day sequentially
  const result: DailyWealthPoint[] = new Array(days.length);

  for (let i = 0; i < days.length; i += 1) {
    const day = days[i]!;
    const missing: WealthGap[] = [];
    const pricedAsOf: Record<string, Day> = {};
    let isComplete = true;

    const recordMissing = (gap: WealthGap) => {
      isComplete = false;
      missing.push(gap);
    };

    const convertToBase = (
      minorAmount: bigint,
      fromCcy: SupportedCurrency,
      contextKey: string,
    ): bigint | null => {
      if (fromCcy === baseCurrency || minorAmount === 0n) {
        return minorAmount;
      }
      const fx = resolveFxQuoteOnOrBefore(
        fxIndex,
        fxCursors,
        fromCcy,
        baseCurrency,
        day,
      );
      if (!fx) {
        recordMissing({
          kind: "fx",
          day,
          instrument: `${fromCcy}/${baseCurrency}`,
          currency: baseCurrency,
          reason: `MISSING_FX_FOR_${contextKey}`,
          lastKnownDay: null,
        });
        return null;
      }
      const fxDay = assertIsoDay(fx.at.slice(0, 10));
      pricedAsOf[`fx:${fromCcy}/${baseCurrency}`] = fxDay;
      return convertMoney({ minor: minorAmount, currency: fromCcy }, fx).minor;
    };

    // 8a. Cash accounts
    let cash = 0n;
    for (const acc of preparedAccounts) {
      if (acc.openingState === "unknown") {
        const activeOnDay =
          day >= acc.openingBalanceOn ||
          (acc.earliestTxDay !== null && day >= acc.earliestTxDay);
        if (activeOnDay) {
          recordMissing({
            kind: "opening_balance",
            day,
            instrument: `account:${acc.id}`,
            currency: acc.currency,
            reason: "UNKNOWN_OPENING_BALANCE",
            lastKnownDay: null,
          });
        }
        continue;
      }
      if (!acc.openedApplied && day >= acc.openingBalanceOn) {
        acc.runningBalance = assertPgBigInt(
          acc.runningBalance + acc.openingBalanceMinor,
          "account opening balance",
        );
        acc.openedApplied = true;
      }
      while (acc.txCursor < acc.txs.length && acc.txs[acc.txCursor]!.bookedOn <= day) {
        acc.runningBalance = assertPgBigInt(
          acc.runningBalance + acc.txs[acc.txCursor]!.amountMinor,
          "account running balance",
        );
        acc.txCursor += 1;
      }
      if (day < acc.openingBalanceOn || acc.runningBalance === 0n) {
        continue;
      }
      const converted = convertToBase(
        acc.runningBalance,
        acc.currency,
        `CASH:${acc.id}`,
      );
      if (converted !== null) {
        cash = assertPgBigInt(cash + converted, "daily cash total");
      }
    }

    // 8b. Broker positions
    while (
      tradeCursor < preparedTrades.length &&
      preparedTrades[tradeCursor]!.occurredDay <= day
    ) {
      applyBrokerTrade(preparedTrades[tradeCursor]!);
      tradeCursor += 1;
    }

    let broker = 0n;
    for (const pos of brokerPositions.values()) {
      if (pos.atoms === 0n) continue;
      const inst = instrumentById.get(pos.instrumentId)!;
      const candidateKeys = buildBrokerInstrumentLookupKeys(inst);
      const quoteOutcome = resolveMarketQuoteForDay({
        seriesIndex: marketIndex,
        cursors: marketCursors,
        candidateKeys,
        preferredCurrency: normalizeCurrency(inst.currency),
        baseCurrency,
        day,
        isCrypto: inst.kind === "crypto",
        closedDays: input.closedDays,
        closedDaysByInstrument: input.closedDaysByInstrument,
      });
      if (quoteOutcome.status === "missing") {
        recordMissing({
          kind: "broker_quote",
          day,
          instrument: candidateKeys[0]!,
          currency: inst.currency,
          reason: quoteOutcome.reason,
          lastKnownDay: quoteOutcome.lastKnownDay,
        });
        continue;
      }
      pricedAsOf[candidateKeys[0]!] = quoteOutcome.pricedAsOf;
      const valuedInQuoteCcy = valueCryptoQtyAtQuote(
        { atoms: pos.atoms, scale: inst.scale },
        quoteOutcome.quote.value,
        quoteOutcome.quote.currency,
      );
      const converted = convertToBase(
        valuedInQuoteCcy.minor,
        quoteOutcome.quote.currency,
        `BROKER:${candidateKeys[0]!}`,
      );
      if (converted !== null) {
        broker = assertPgBigInt(broker + converted, "daily broker total");
      }
    }

    // 8c. Observed Crypto Wallets (STRICTLY null before first observation!)
    let hasAnyObservedWallet = false;
    let walletSum = 0n;
    for (const w of preparedWallets) {
      while (
        w.cursor + 1 < w.observations.length &&
        w.observations[w.cursor + 1]!.observedOn <= day
      ) {
        w.cursor += 1;
      }
      if (w.cursor < 0) {
        continue;
      }
      hasAnyObservedWallet = true;
      const obs = w.observations[w.cursor]!;
      if (obs.quantity.atoms === 0n) {
        continue;
      }
      const instKey = `crypto:${w.coingeckoId}`;
      const quoteOutcome = resolveMarketQuoteForDay({
        seriesIndex: marketIndex,
        cursors: marketCursors,
        candidateKeys: [instKey, w.coingeckoId],
        preferredCurrency: baseCurrency,
        baseCurrency,
        day,
        isCrypto: true,
        closedDays: input.closedDays,
        closedDaysByInstrument: input.closedDaysByInstrument,
      });
      if (quoteOutcome.status === "missing") {
        recordMissing({
          kind: "crypto_quote",
          day,
          instrument: instKey,
          currency: baseCurrency,
          reason: quoteOutcome.reason,
          lastKnownDay: quoteOutcome.lastKnownDay,
        });
        continue;
      }
      pricedAsOf[instKey] = quoteOutcome.pricedAsOf;
      const valued = valueCryptoQtyAtQuote(
        obs.quantity,
        quoteOutcome.quote.value,
        quoteOutcome.quote.currency,
      );
      const converted = convertToBase(
        valued.minor,
        quoteOutcome.quote.currency,
        `WALLET:${instKey}`,
      );
      if (converted !== null) {
        walletSum = assertPgBigInt(walletSum + converted, "daily wallet total");
      }
    }
    const wallet: bigint | null = hasAnyObservedWallet ? walletSum : null;

    // 8d. Manual Crypto Positions (kept strictly separate from observed wallets)
    while (
      manualCryptoCursor < preparedManualCrypto.length &&
      preparedManualCrypto[manualCryptoCursor]!.acquiredOn <= day
    ) {
      applyManualCrypto(preparedManualCrypto[manualCryptoCursor]!);
      manualCryptoCursor += 1;
    }

    let manualCrypto = 0n;
    for (const bucket of manualCryptoBuckets.values()) {
      if (bucket.atoms <= 0n) continue;
      const instKey = `crypto:${bucket.coingeckoId}`;
      const quoteOutcome = resolveMarketQuoteForDay({
        seriesIndex: marketIndex,
        cursors: marketCursors,
        candidateKeys: [instKey, bucket.coingeckoId],
        preferredCurrency: baseCurrency,
        baseCurrency,
        day,
        isCrypto: true,
        closedDays: input.closedDays,
        closedDaysByInstrument: input.closedDaysByInstrument,
      });
      if (quoteOutcome.status === "missing") {
        recordMissing({
          kind: "crypto_quote",
          day,
          instrument: instKey,
          currency: baseCurrency,
          reason: quoteOutcome.reason,
          lastKnownDay: quoteOutcome.lastKnownDay,
        });
        continue;
      }
      pricedAsOf[instKey] = quoteOutcome.pricedAsOf;
      const valued = valueCryptoQtyAtQuote(
        { atoms: bucket.atoms, scale: bucket.scale },
        quoteOutcome.quote.value,
        quoteOutcome.quote.currency,
      );
      const converted = convertToBase(
        valued.minor,
        quoteOutcome.quote.currency,
        `MANUAL_CRYPTO:${instKey}`,
      );
      if (converted !== null) {
        manualCrypto = assertPgBigInt(
          manualCrypto + converted,
          "daily manual crypto total",
        );
      }
    }

    // 8e. Physical Metals (active lots acquiredOn <= day via M3-09 metalValue)
    let metals = 0n;
    for (const lot of preparedMetals) {
      if (lot.acquiredOn > day) break;
      const instKey = `metal:${lot.metalCode}`;
      const metalCandidates =
        lot.metalCode === "XAU"
          ? [instKey, lot.metalCode, "goldPL:XAU"]
          : [instKey, lot.metalCode];
      const quoteOutcome = resolveMarketQuoteForDay({
        seriesIndex: marketIndex,
        cursors: marketCursors,
        candidateKeys: metalCandidates,
        preferredCurrency: baseCurrency,
        baseCurrency,
        day,
        isCrypto: false,
        closedDays: input.closedDays,
        closedDaysByInstrument: input.closedDaysByInstrument,
      });
      if (quoteOutcome.status === "missing") {
        recordMissing({
          kind: "metal_quote",
          day,
          instrument: instKey,
          currency: baseCurrency,
          reason: quoteOutcome.reason,
          lastKnownDay: quoteOutcome.lastKnownDay,
        });
        continue;
      }
      const q = quoteOutcome.quote;
      let fxQuote: Quote | null = null;
      if (q.currency !== baseCurrency) {
        fxQuote = resolveFxQuoteOnOrBefore(
          fxIndex,
          fxCursors,
          q.currency,
          baseCurrency,
          day,
        );
        if (!fxQuote) {
          recordMissing({
            kind: "fx",
            day,
            instrument: `${q.currency}/${baseCurrency}`,
            currency: baseCurrency,
            reason: `MISSING_FX_FOR_METAL:${instKey}`,
            lastKnownDay: null,
          });
          continue;
        }
        pricedAsOf[`fx:${q.currency}/${baseCurrency}`] = assertIsoDay(
          fxQuote.at.slice(0, 10),
        );
      }
      pricedAsOf[instKey] = quoteOutcome.pricedAsOf;
      const minorPerGram = quotePricePerGramMinor({
        quoteValue: q.value,
        quoteCurrency: q.currency,
        quoteUnit: q.unit ?? "oz",
        targetCurrency: baseCurrency,
        fxQuote,
      });
      const grossGrams = totalGrossGrams(lot.grossGramsPerUnit, lot.units);
      const val = metalValue(grossGrams, lot.purityPerMille, minorPerGram, lot.spreadBps);
      metals = assertPgBigInt(metals + val, "daily metals total");
    }

    // 8f. Properties & Vehicles (acquiredOn <= day && (disposedOn === null || day < disposedOn))
    let property = 0n;
    for (const prop of preparedProperties) {
      while (
        prop.appraisalCursor + 1 < prop.appraisals.length &&
        prop.appraisals[prop.appraisalCursor + 1]!.valuedOn <= day
      ) {
        prop.appraisalCursor += 1;
      }
      if (day < prop.acquiredOn) continue;
      if (prop.disposedOn !== null && day >= prop.disposedOn) continue;

      const latestAppraisal =
        prop.appraisalCursor >= 0 ? prop.appraisals[prop.appraisalCursor]! : null;
      const rawValue = latestAppraisal
        ? latestAppraisal.valueMinor
        : prop.acquisitionCostMinor;
      const rawCurrency = latestAppraisal ? latestAppraisal.currency : prop.currency;
      const converted = convertToBase(rawValue, rawCurrency, `PROPERTY:${prop.id}`);
      if (converted !== null) {
        property = assertPgBigInt(property + converted, "daily property total");
      }
    }

    // 8g. Bonds (pluggable M3-14 hook, defaulting to 0n without coupon double-counting)
    const bondResolved = resolveBondForDay(day, input.bonds, input.bondsByDay);
    const bonds = bondResolved.minor;
    for (const gap of bondResolved.missing) {
      recordMissing(gap);
    }

    // 8h. Loans (startedOn <= day using actual recorded installments paidOn <= day)
    let loans = 0n;
    for (const loan of preparedLoans) {
      while (
        loan.cursor + 1 < loan.installments.length &&
        loan.installments[loan.cursor + 1]!.paidOn <= day
      ) {
        loan.cursor += 1;
      }
      if (day < loan.startedOn) continue;

      let outstanding: bigint;
      if (loan.cursor >= 0) {
        outstanding = loan.installments[loan.cursor]!.outstandingMinor;
      } else if (loan.installments.length > 0) {
        outstanding =
          loan.installments[0]!.openingBalanceMinor ?? loan.principalMinor;
      } else {
        outstanding = loan.principalMinor;
      }

      if (outstanding === 0n) continue;
      const converted = convertToBase(outstanding, loan.currency, `LOAN:${loan.id}`);
      if (converted !== null) {
        loans = assertPgBigInt(loans + converted, "daily loans total");
      }
    }

    // 8i. Personal receivables & payables (zero lookahead: occurredOn <= day, settledOn <= day, asOf <= day)
    let receivables = 0n;
    let payables = 0n;
    for (const claim of preparedPersonalClaims) {
      while (
        claim.settlementCursor < claim.settlements.length &&
        claim.settlements[claim.settlementCursor]!.settledOn <= day
      ) {
        claim.cumulativeSettled = assertPgBigInt(
          claim.cumulativeSettled +
            claim.settlements[claim.settlementCursor]!.settledClaimMinor,
          "personalClaim cumulativeSettled",
        );
        claim.settlementCursor += 1;
      }
      while (
        claim.valuationCursor + 1 < claim.valuations.length &&
        claim.valuations[claim.valuationCursor + 1]!.asOf <= day
      ) {
        claim.valuationCursor += 1;
      }
      if (day < claim.occurredOn) continue;

      const open =
        claim.principalMinor > claim.cumulativeSettled
          ? claim.principalMinor - claim.cumulativeSettled
          : 0n;
      if (open === 0n) continue;

      if (claim.kind === "borrowed") {
        const converted = convertToBase(
          open,
          claim.currency,
          `PAYABLE:${claim.id}`,
        );
        if (converted !== null) {
          payables = assertPgBigInt(payables + converted, "daily payables total");
        }
      } else {
        let valued = open;
        if (
          claim.dueOn !== null &&
          day > claim.dueOn &&
          claim.valuationCursor >= 0
        ) {
          const latestRecov =
            claim.valuations[claim.valuationCursor]!.recoverableMinor;
          valued = latestRecov < open ? latestRecov : open;
        }
        if (valued > 0n) {
          const converted = convertToBase(
            valued,
            claim.currency,
            `RECEIVABLE:${claim.id}`,
          );
          if (converted !== null) {
            receivables = assertPgBigInt(
              receivables + converted,
              "daily receivables total",
            );
          }
        }
      }
    }

    // 8j. Refundable rental deposit liabilities (zero lookahead: events with day <= d)
    for (const depBucket of preparedRentalDeposits) {
      while (
        depBucket.cursor < depBucket.events.length &&
        depBucket.events[depBucket.cursor]!.day <= day
      ) {
        const ev = depBucket.events[depBucket.cursor]!;
        depBucket.heldMinor = assertPgBigInt(
          ev.kind === "received"
            ? depBucket.heldMinor + ev.minor
            : depBucket.heldMinor - ev.minor,
          "rentalDeposit heldMinor",
        );
        depBucket.cursor += 1;
      }
      const held = depBucket.heldMinor > 0n ? depBucket.heldMinor : 0n;
      if (held === 0n) continue;
      const converted = convertToBase(
        held,
        depBucket.currency,
        `DEPOSIT:${depBucket.assetId}:${depBucket.currency}`,
      );
      if (converted !== null) {
        payables = assertPgBigInt(
          payables + converted,
          "daily payables total (rental deposit)",
        );
      }
    }

    const assets = assertPgBigInt(
      cash +
        broker +
        (wallet ?? 0n) +
        manualCrypto +
        metals +
        property +
        bonds +
        receivables,
      "daily netWorth assets",
    );
    const liabilities = assertPgBigInt(
      loans + payables,
      "daily netWorth liabilities",
    );
    const total = assertPgBigInt(assets - liabilities, "daily netWorth total");

    result[i] = {
      day,
      baseCurrency,
      cash,
      broker,
      wallet,
      manualCrypto,
      metals,
      property,
      bonds,
      receivables,
      loans,
      payables,
      assets,
      liabilities,
      total,
      isComplete,
      missing,
      pricedAsOf,
    };
  }

  return result;
}

/**
 * Aggregates daily wealth rows across multiple RLS-visible scopes strictly AFTER
 * PostgreSQL RLS has filtered out invisible scopes.
 *
 * Preserves `wallet: null` on day `d` when EVERY visible scope row on day `d`
 * has `wallet === null`.
 */
export function aggregateWealthDaysAcrossScopes(
  scopeSeries: ReadonlyArray<readonly DailyWealthPoint[]>,
): DailyWealthPoint[] {
  if (scopeSeries.length === 0) {
    return [];
  }

  const byDay = new Map<Day, DailyWealthPoint[]>();
  for (const series of scopeSeries) {
    for (const pt of series) {
      const day = assertIsoDay(pt.day);
      let list = byDay.get(day);
      if (!list) {
        list = [];
        byDay.set(day, list);
      }
      list.push(pt);
    }
  }

  const sortedDays = [...byDay.keys()].sort((a, b) => a.localeCompare(b));
  const out: DailyWealthPoint[] = [];

  for (const day of sortedDays) {
    const entries = byDay.get(day)!;
    const baseCurrency = entries[0]!.baseCurrency;
    let cash = 0n;
    let broker = 0n;
    let hasWallet = false;
    let walletSum = 0n;
    let manualCrypto = 0n;
    let metals = 0n;
    let property = 0n;
    let bonds = 0n;
    let receivables = 0n;
    let loans = 0n;
    let payables = 0n;
    let isComplete = true;
    const missing: WealthGap[] = [];
    const pricedAsOf: Record<string, Day> = {};

    for (const pt of entries) {
      if (pt.baseCurrency !== baseCurrency) {
        throw new ValidationError(
          `Cannot aggregate wealth across mismatched currencies (${baseCurrency} vs ${pt.baseCurrency}) on ${day}`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      cash = assertPgBigInt(cash + pt.cash, "aggregated cash");
      broker = assertPgBigInt(broker + pt.broker, "aggregated broker");
      if (pt.wallet !== null) {
        hasWallet = true;
        walletSum = assertPgBigInt(walletSum + pt.wallet, "aggregated wallet");
      }
      manualCrypto = assertPgBigInt(
        manualCrypto + pt.manualCrypto,
        "aggregated manualCrypto",
      );
      metals = assertPgBigInt(metals + pt.metals, "aggregated metals");
      property = assertPgBigInt(property + pt.property, "aggregated property");
      bonds = assertPgBigInt(bonds + pt.bonds, "aggregated bonds");
      receivables = assertPgBigInt(
        receivables + (pt.receivables ?? 0n),
        "aggregated receivables",
      );
      loans = assertPgBigInt(loans + pt.loans, "aggregated loans");
      payables = assertPgBigInt(
        payables + (pt.payables ?? 0n),
        "aggregated payables",
      );
      if (!pt.isComplete) {
        isComplete = false;
      }
      if (pt.missing.length > 0) {
        missing.push(...pt.missing);
      }
      for (const [k, v] of Object.entries(pt.pricedAsOf)) {
        pricedAsOf[k] = v;
      }
    }

    const wallet = hasWallet ? walletSum : null;
    const assets = assertPgBigInt(
      cash +
        broker +
        (wallet ?? 0n) +
        manualCrypto +
        metals +
        property +
        bonds +
        receivables,
      "aggregated assets",
    );
    const liabilities = assertPgBigInt(
      loans + payables,
      "aggregated liabilities",
    );
    const total = assertPgBigInt(assets - liabilities, "aggregated total");

    out.push({
      day,
      baseCurrency,
      cash,
      broker,
      wallet,
      manualCrypto,
      metals,
      property,
      bonds,
      receivables,
      loans,
      payables,
      assets,
      liabilities,
      total,
      isComplete,
      missing,
      pricedAsOf,
    });
  }

  return out;
}
