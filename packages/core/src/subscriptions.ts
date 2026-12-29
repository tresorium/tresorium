import { lastDayOfExpiryMonth } from "./cardSecrets.js";
import type { SqlQueryClient } from "./modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  type MoneyTx,
  normalizeCurrency,
  reducePositiveRatio,
  roundRatio,
  scaleMoney,
  type SupportedCurrency,
} from "./money.js";
import type { Quote } from "./ports.js";
import {
  type Currency,
  type Day,
  DomainError,
  type Id,
  isUuid,
  NotFoundError,
  ValidationError,
  type Visibility,
} from "./types.js";

export const SUBSCRIPTION_CADENCES = [
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
] as const;

export type SubscriptionCadence = (typeof SUBSCRIPTION_CADENCES)[number];

export const SUBSCRIPTION_STATUSES = [
  "active",
  "paused",
  "cancelled",
] as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const SUBSCRIPTION_SOURCES = ["manual", "detected"] as const;

export type SubscriptionSource = (typeof SUBSCRIPTION_SOURCES)[number];

export const SUBSCRIPTION_ALERT_KINDS = [
  "subscription_renewal",
  "card_expiry",
] as const;

export type SubscriptionAlertKind = (typeof SUBSCRIPTION_ALERT_KINDS)[number];

export const SUBSCRIPTION_ALERT_STATUSES = [
  "pending",
  "sent",
  "cancelled",
] as const;

export type SubscriptionAlertStatus =
  (typeof SUBSCRIPTION_ALERT_STATUSES)[number];

export const SUBSCRIPTION_ALERT_WINDOWS = [30, 7, 1] as const;
export type SubscriptionAlertWindow =
  (typeof SUBSCRIPTION_ALERT_WINDOWS)[number];

export const YEARLY_AND_CARD_ALERT_WINDOWS: readonly SubscriptionAlertWindow[] =
  Object.freeze([30, 7, 1]);

export const STANDARD_RENEWAL_ALERT_WINDOWS: readonly SubscriptionAlertWindow[] =
  Object.freeze([1]);

export const RECURRING_MIN_OCCURRENCES = 3 as const;
export const RECURRING_DATE_TOLERANCE_DAYS = 3 as const;
export const RECURRING_AMOUNT_TOLERANCE_PCT = 5n;
export const DEFAULT_IMPACT_FX_LOOKBACK_DAYS = 14 as const;

const CADENCE_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_CADENCES);
const STATUS_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_STATUSES);
const SOURCE_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_SOURCES);
const ALERT_KIND_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_ALERT_KINDS);
const ALERT_STATUS_SET: ReadonlySet<string> = new Set(
  SUBSCRIPTION_ALERT_STATUSES,
);

const MS_PER_DAY = 86_400_000;

export function isSubscriptionCadence(
  value: unknown,
): value is SubscriptionCadence {
  return typeof value === "string" && CADENCE_SET.has(value);
}

export function isSubscriptionStatus(
  value: unknown,
): value is SubscriptionStatus {
  return typeof value === "string" && STATUS_SET.has(value);
}

export function isSubscriptionSource(
  value: unknown,
): value is SubscriptionSource {
  return typeof value === "string" && SOURCE_SET.has(value);
}

export function isSubscriptionAlertKind(
  value: unknown,
): value is SubscriptionAlertKind {
  return typeof value === "string" && ALERT_KIND_SET.has(value);
}

export function isSubscriptionAlertStatus(
  value: unknown,
): value is SubscriptionAlertStatus {
  return typeof value === "string" && ALERT_STATUS_SET.has(value);
}

function getQueryClient(tx: MoneyTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

// =============================================================================
// 1. Pure Anchored Calendar Date Stepping (UTC-only, zero DST drift)
// =============================================================================

interface CalendarParts {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number; // 1..31
}

function parseIsoDayParts(day: Day): CalendarParts {
  const valid = assertIsoDay(day);
  return {
    year: Number.parseInt(valid.slice(0, 4), 10),
    month: Number.parseInt(valid.slice(5, 7), 10),
    day: Number.parseInt(valid.slice(8, 10), 10),
  };
}

function formatIsoDayParts(year: number, month: number, day: number): Day {
  return assertIsoDay(
    `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  );
}

export function daysInCalendarMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new ValidationError(`Invalid calendar year: ${String(year)}`, {
      code: "INVALID_DAY",
    });
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new ValidationError(`Invalid calendar month: ${String(month)}`, {
      code: "INVALID_DAY",
    });
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addCalendarDays(day: Day, deltaDays: number): Day {
  if (!Number.isInteger(deltaDays)) {
    throw new ValidationError("deltaDays must be an integer", {
      code: "INVALID_DAY",
    });
  }
  const parts = parseIsoDayParts(day);
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return formatIsoDayParts(
    dt.getUTCFullYear(),
    dt.getUTCMonth() + 1,
    dt.getUTCDate(),
  );
}

export function diffCalendarDays(fromDay: Day, toDay: Day): number {
  const a = parseIsoDayParts(fromDay);
  const b = parseIsoDayParts(toDay);
  const utcA = Date.UTC(a.year, a.month - 1, a.day);
  const utcB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((utcB - utcA) / MS_PER_DAY);
}

function assertAnchorDay(anchorDay: number): number {
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
    throw new ValidationError("anchorDay must be an integer between 1 and 31", {
      code: "INVALID_ANCHOR_DAY",
    });
  }
  return anchorDay;
}

function assertOptionalAnchorMonth(
  anchorMonth: number | null | undefined,
): number | null {
  if (anchorMonth === null || anchorMonth === undefined) {
    return null;
  }
  if (!Number.isInteger(anchorMonth) || anchorMonth < 1 || anchorMonth > 12) {
    throw new ValidationError(
      "anchorMonth must be an integer between 1 and 12 or null",
      { code: "INVALID_ANCHOR_MONTH" },
    );
  }
  return anchorMonth;
}

function resolveAnchoredMonthDay(
  year: number,
  month: number,
  anchorDay: number,
): Day {
  const maxDay = daysInCalendarMonth(year, month);
  const clampedDay = Math.min(anchorDay, maxDay);
  return formatIsoDayParts(year, month, clampedDay);
}

function addMonthsAnchored(
  year: number,
  month: number,
  deltaMonths: number,
  anchorDay: number,
): Day {
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = ((totalMonths % 12) + 12) % 12 + 1;
  return resolveAnchoredMonthDay(nextYear, nextMonth, anchorDay);
}

/**
 * Advances a subscription due date by one cadence cycle while strictly
 * preserving `anchorDay` (1..31) across short months and leap years:
 * e.g. `2026-01-31` (monthly, anchor 31) -> `2026-02-28` -> `2026-03-31` ->
 * `2026-04-30` -> `2026-05-31`, and `2028-01-31` -> `2028-02-29` -> `2028-03-31`.
 */
export function advanceAnchoredDate(
  from: Day,
  cadence: SubscriptionCadence,
  anchorDay: number,
  anchorMonth?: number | null,
): Day {
  if (!isSubscriptionCadence(cadence)) {
    throw new ValidationError(`Invalid subscription cadence: "${String(cadence)}"`, {
      code: "INVALID_CADENCE",
    });
  }
  const safeAnchorDay = assertAnchorDay(anchorDay);
  const safeAnchorMonth = assertOptionalAnchorMonth(anchorMonth);
  const parts = parseIsoDayParts(from);

  switch (cadence) {
    case "weekly":
      return addCalendarDays(from, 7);
    case "monthly":
      return addMonthsAnchored(parts.year, parts.month, 1, safeAnchorDay);
    case "quarterly":
      return addMonthsAnchored(parts.year, parts.month, 3, safeAnchorDay);
    case "yearly": {
      const targetMonth = safeAnchorMonth ?? parts.month;
      return resolveAnchoredMonthDay(parts.year + 1, targetMonth, safeAnchorDay);
    }
  }
}

/**
 * Computes the earliest anchored due date on or after `asOf`, starting from
 * `startDueOn`, in O(1) calendar steps without drift across short months.
 */
export function nextDueOnOrAfter(
  startDueOn: Day,
  asOf: Day,
  cadence: SubscriptionCadence,
  anchorDay: number,
  anchorMonth?: number | null,
): Day {
  const safeStart = assertIsoDay(startDueOn);
  const safeAsOf = assertIsoDay(asOf);
  if (!isSubscriptionCadence(cadence)) {
    throw new ValidationError(`Invalid subscription cadence: "${String(cadence)}"`, {
      code: "INVALID_CADENCE",
    });
  }
  const safeAnchorDay = assertAnchorDay(anchorDay);
  const safeAnchorMonth = assertOptionalAnchorMonth(anchorMonth);

  if (safeStart >= safeAsOf) {
    return safeStart;
  }

  const startParts = parseIsoDayParts(safeStart);
  const asOfParts = parseIsoDayParts(safeAsOf);

  switch (cadence) {
    case "weekly": {
      const deltaDays = diffCalendarDays(safeStart, safeAsOf);
      const weeks = Math.ceil(deltaDays / 7);
      return addCalendarDays(safeStart, weeks * 7);
    }
    case "monthly": {
      let candidate = resolveAnchoredMonthDay(
        asOfParts.year,
        asOfParts.month,
        safeAnchorDay,
      );
      if (candidate < safeAsOf) {
        candidate = addMonthsAnchored(
          asOfParts.year,
          asOfParts.month,
          1,
          safeAnchorDay,
        );
      }
      return candidate;
    }
    case "quarterly": {
      const monthDelta =
        (asOfParts.year - startParts.year) * 12 +
        (asOfParts.month - startParts.month);
      let steps = Math.max(0, Math.floor(monthDelta / 3));
      let candidate = addMonthsAnchored(
        startParts.year,
        startParts.month,
        steps * 3,
        safeAnchorDay,
      );
      while (candidate < safeAsOf) {
        steps += 1;
        candidate = addMonthsAnchored(
          startParts.year,
          startParts.month,
          steps * 3,
          safeAnchorDay,
        );
      }
      return candidate;
    }
    case "yearly": {
      const targetMonth = safeAnchorMonth ?? startParts.month;
      let year = Math.max(startParts.year, asOfParts.year);
      let candidate = resolveAnchoredMonthDay(year, targetMonth, safeAnchorDay);
      while (candidate < safeAsOf) {
        year += 1;
        candidate = resolveAnchoredMonthDay(year, targetMonth, safeAnchorDay);
      }
      return candidate;
    }
  }
}

// =============================================================================
// 2. Pure BigInt Cadence Normalization (Zero IEEE-754 floats)
// =============================================================================

export interface NormalizedCadenceAmounts {
  readonly monthlyMinor: bigint;
  readonly annualMinor: bigint;
}

/**
 * Normalizes a positive subscription charge (`amountMinor > 0n`) into exact
 * monthly and annual `bigint` equivalents using half-up rational rounding:
 * - `monthly`:   monthly = amount, annual = amount * 12n
 * - `yearly`:    annual = amount,  monthly = roundRatio(amount, 12n)
 * - `quarterly`: annual = amount * 4n, monthly = roundRatio(amount, 3n)
 * - `weekly`:    annual = amount * 52n, monthly = roundRatio(amount * 52n, 12n)
 */
export function normalizeSubscriptionCadence(
  amountMinor: bigint,
  cadence: SubscriptionCadence,
): NormalizedCadenceAmounts {
  if (typeof amountMinor !== "bigint") {
    throw new TypeError("Subscription amountMinor must be bigint");
  }
  assertPgBigInt(amountMinor, "subscription amountMinor");
  if (amountMinor <= 0n) {
    throw new ValidationError("Subscription amountMinor must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }
  if (!isSubscriptionCadence(cadence)) {
    throw new ValidationError(`Invalid subscription cadence: "${String(cadence)}"`, {
      code: "INVALID_CADENCE",
    });
  }

  switch (cadence) {
    case "monthly":
      return {
        monthlyMinor: amountMinor,
        annualMinor: assertPgBigInt(amountMinor * 12n, "subscription annualMinor"),
      };
    case "yearly":
      return {
        monthlyMinor: scaleMoney(amountMinor, { n: 1n, d: 12n }),
        annualMinor: amountMinor,
      };
    case "quarterly":
      return {
        monthlyMinor: scaleMoney(amountMinor, { n: 1n, d: 3n }),
        annualMinor: assertPgBigInt(amountMinor * 4n, "subscription annualMinor"),
      };
    case "weekly":
      return {
        monthlyMinor: scaleMoney(amountMinor, { n: 52n, d: 12n }),
        annualMinor: assertPgBigInt(amountMinor * 52n, "subscription annualMinor"),
      };
  }
}

// =============================================================================
// 3. Card-Loss Impact (`impact(tx, methodId, asOf, options?)`)
// =============================================================================

export interface ImpactSubscriptionItem {
  readonly id: Id;
  readonly payee: string;
  readonly label: string;
  readonly cadence: SubscriptionCadence;
  readonly anchorDay: number;
  readonly anchorMonth: number | null;
  readonly nextDueOn: Day;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly monthlyMinor: bigint;
  readonly annualMinor: bigint;
  readonly baseAmountMinor: bigint;
  readonly baseMonthlyMinor: bigint;
  readonly baseAnnualMinor: bigint;
  readonly baseCurrency: SupportedCurrency;
  readonly fxEffectiveDay: Day;
  readonly fxSource: string;
}

export interface CardImpactResult {
  readonly monthly: bigint;
  readonly annual: bigint;
  readonly active: Id[];
  readonly baseCurrency: SupportedCurrency;
  readonly valuationDate: Day;
  readonly fxEffectiveDay: Day;
  readonly items: ImpactSubscriptionItem[];
}

export interface ImpactOptions {
  /**
   * Optional pre-resolved FX quotes keyed by source currency (e.g. `"EUR"` ->
   * `Quote` targeting the workspace base currency). Used by HTTP routes after
   * resolving quotes strictly outside DB transactions via `fix(...)`.
   */
  readonly quotes?:
    | ReadonlyMap<Currency, Quote>
    | Readonly<Record<string, Quote>>;
  readonly baseCurrency?: Currency;
  /**
   * Maximum lookback window in calendar days when resolving cached DB fixing
   * quotes from `public.market_quotes` / `public.fx_snapshots`. Defaults to 14
   * days (matching `fix()` ledger mode).
   */
  readonly lookbackDays?: number;
}

interface RawMethodRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly base_currency: string;
}

interface RawActiveSubscriptionRow {
  readonly id: string;
  readonly payee: string;
  readonly label: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly cadence: string;
  readonly anchor_day: number;
  readonly anchor_month: number | null;
  readonly next_due_on: string;
}

interface ResolvedQuoteEntry {
  readonly quote: Quote;
  readonly effectiveDay: Day;
}

function readProvidedQuote(
  quotes: ImpactOptions["quotes"],
  fromCurrency: SupportedCurrency,
): ResolvedQuoteEntry | null {
  if (!quotes) return null;
  let quote: Quote | undefined;
  if (quotes instanceof Map) {
    quote = quotes.get(fromCurrency);
  } else {
    quote = (quotes as Readonly<Record<string, Quote>>)[fromCurrency];
  }
  if (!quote) return null;
  const maybeEffectiveDay = (quote as { readonly effectiveDay?: unknown })
    .effectiveDay;
  const effectiveDay =
    typeof maybeEffectiveDay === "string"
      ? assertIsoDay(maybeEffectiveDay.slice(0, 10))
      : assertIsoDay(String(quote.at).slice(0, 10));
  return { quote, effectiveDay };
}

function convertCadenceToBase(
  amountMinor: bigint,
  currency: SupportedCurrency,
  cadence: SubscriptionCadence,
  quote: Quote,
): {
  readonly baseAmountMinor: bigint;
  readonly baseMonthlyMinor: bigint;
  readonly baseAnnualMinor: bigint;
} {
  const baseAmountMinor = convertMoney({ minor: amountMinor, currency }, quote).minor;

  switch (cadence) {
    case "monthly": {
      const baseAnnualMinor = convertMoney(
        {
          minor: assertPgBigInt(amountMinor * 12n, "subscription annualMinor"),
          currency,
        },
        quote,
      ).minor;
      return {
        baseAmountMinor,
        baseMonthlyMinor: baseAmountMinor,
        baseAnnualMinor,
      };
    }
    case "yearly": {
      const monthlyRate = reducePositiveRatio(quote.value.n, quote.value.d * 12n);
      const baseMonthlyMinor = convertMoney(
        { minor: amountMinor, currency },
        { ...quote, value: monthlyRate },
      ).minor;
      return {
        baseAmountMinor,
        baseMonthlyMinor,
        baseAnnualMinor: baseAmountMinor,
      };
    }
    case "quarterly": {
      const baseAnnualMinor = convertMoney(
        {
          minor: assertPgBigInt(amountMinor * 4n, "subscription annualMinor"),
          currency,
        },
        quote,
      ).minor;
      const monthlyRate = reducePositiveRatio(quote.value.n, quote.value.d * 3n);
      const baseMonthlyMinor = convertMoney(
        { minor: amountMinor, currency },
        { ...quote, value: monthlyRate },
      ).minor;
      return {
        baseAmountMinor,
        baseMonthlyMinor,
        baseAnnualMinor,
      };
    }
    case "weekly": {
      const baseAnnualMinor = convertMoney(
        {
          minor: assertPgBigInt(amountMinor * 52n, "subscription annualMinor"),
          currency,
        },
        quote,
      ).minor;
      const monthlyRate = reducePositiveRatio(
        quote.value.n * 52n,
        quote.value.d * 12n,
      );
      const baseMonthlyMinor = convertMoney(
        { minor: amountMinor, currency },
        { ...quote, value: monthlyRate },
      ).minor;
      return {
        baseAmountMinor,
        baseMonthlyMinor,
        baseAnnualMinor,
      };
    }
  }
}

function isFresherQuote(
  candidate: ResolvedQuoteEntry,
  existing: ResolvedQuoteEntry | undefined,
): boolean {
  if (!existing) return true;
  if (candidate.effectiveDay !== existing.effectiveDay) {
    return candidate.effectiveDay > existing.effectiveDay;
  }
  return candidate.quote.at > existing.quote.at;
}

/**
 * M2-08 contract: computes card-loss impact for `methodId` as of `asOf`.
 *
 * - Includes ONLY `status = 'active'` subscriptions bound to `methodId`
 *   (ignores `paused` and `cancelled`).
 * - Converts foreign-currency charges into the workspace base currency via
 *   M1-10 exact rational `convertMoney` using quotes as of `asOf` (from
 *   `options.quotes`, or `basis = 'fixing'` quotes within the lookback window
 *   preferring the freshest `effective_day` across `public.market_quotes` and
 *   scope-visible `public.fx_snapshots`).
 * - Fails closed with `422 MISSING_FIX` if any active foreign-currency charge
 *   lacks a fresh FX quote (never silently falls back to 1:1).
 */
export async function impact(
  tx: MoneyTx,
  methodId: Id,
  asOf: Day,
  options: ImpactOptions = {},
): Promise<CardImpactResult> {
  if (!isUuid(methodId)) {
    throw new ValidationError("Invalid payment method id: expected UUID", {
      code: "INVALID_METHOD_ID",
    });
  }
  const valuationDate = assertIsoDay(asOf);
  const lookbackDays = options.lookbackDays ?? DEFAULT_IMPACT_FX_LOOKBACK_DAYS;
  if (!Number.isSafeInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 93) {
    throw new ValidationError(
      "lookbackDays must be an integer between 1 and 93",
      { code: "INVALID_LOOKBACK_DAYS" },
    );
  }
  const windowStart = addCalendarDays(valuationDate, -lookbackDays);
  const client = getQueryClient(tx);

  const methodRes = await client.query(
    `SELECT
       pm.id,
       pm.workspace_id,
       pm.scope_id,
       w.base_currency
     FROM public.payment_methods AS pm
     JOIN public.workspaces AS w
       ON w.id = pm.workspace_id
     WHERE pm.id = $1::uuid
     LIMIT 1`,
    [methodId],
  );

  const methodRow = methodRes.rows[0] as unknown as RawMethodRow | undefined;
  if (!methodRow || typeof methodRow.id !== "string") {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const baseCurrency = normalizeCurrency(
    options.baseCurrency ?? methodRow.base_currency,
  );

  const subsRes = await client.query(
    `SELECT
       id,
       payee,
       label,
       amount_minor::text AS amount_minor,
       currency,
       cadence,
       anchor_day,
       anchor_month,
       next_due_on::text AS next_due_on
     FROM public.subscriptions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND payment_method_id = $3::uuid
       AND status = 'active'
     ORDER BY next_due_on ASC, id ASC`,
    [methodRow.workspace_id, methodRow.scope_id, methodRow.id],
  );

  const subRows = subsRes.rows as unknown as RawActiveSubscriptionRow[];
  if (subRows.length === 0) {
    return {
      monthly: 0n,
      annual: 0n,
      active: [],
      baseCurrency,
      valuationDate,
      fxEffectiveDay: valuationDate,
      items: [],
    };
  }

  // Collect distinct foreign currencies and resolve quotes
  const quoteByCurrency = new Map<SupportedCurrency, ResolvedQuoteEntry>();
  const neededFromDb = new Set<SupportedCurrency>();

  for (const row of subRows) {
    const subCurrency = normalizeCurrency(row.currency);
    if (subCurrency === baseCurrency) continue;
    if (quoteByCurrency.has(subCurrency)) continue;
    const provided = readProvidedQuote(options.quotes, subCurrency);
    if (provided) {
      quoteByCurrency.set(subCurrency, provided);
    } else {
      neededFromDb.add(subCurrency);
    }
  }

  if (neededFromDb.size > 0) {
    const foreignList = [...neededFromDb];
    const instruments = [
      ...foreignList,
      ...foreignList.map((ccy) => `${ccy}/${baseCurrency}`),
    ];

    const mqRes = await client.query(
      `SELECT DISTINCT ON (from_currency)
         from_currency,
         source,
         basis,
         effective_day::text AS effective_day,
         quoted_at,
         value_n::text AS rate_n,
         value_d::text AS rate_d
       FROM (
         SELECT
           CASE
             WHEN position('/' in instrument) > 0
             THEN split_part(upper(instrument), '/', 1)
             ELSE upper(instrument)
           END AS from_currency,
           source,
           basis,
           effective_day,
           quoted_at,
           value_n,
           value_d
         FROM public.market_quotes
         WHERE currency = $1::text
           AND instrument = ANY($2::text[])
           AND basis = 'fixing'
           AND is_current = true
           AND interval = '1day'
           AND effective_day >= $3::date
           AND effective_day <= $4::date
       ) AS q
       WHERE from_currency = ANY($5::text[])
       ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
      [baseCurrency, instruments, windowStart, valuationDate, foreignList],
    );

    for (const qRow of mqRes.rows as ReadonlyArray<Record<string, unknown>>) {
      const fromCcy = normalizeCurrency(String(qRow.from_currency ?? ""));
      const effectiveDay = assertIsoDay(String(qRow.effective_day).slice(0, 10));
      const quotedAtRaw = qRow.quoted_at;
      const at =
        quotedAtRaw instanceof Date
          ? quotedAtRaw.toISOString()
          : `${effectiveDay}T00:00:00.000Z`;
      const candidate: ResolvedQuoteEntry = {
        effectiveDay,
        quote: {
          instrument: `${fromCcy}/${baseCurrency}`,
          currency: baseCurrency,
          value: reducePositiveRatio(
            BigInt(String(qRow.rate_n)),
            BigInt(String(qRow.rate_d)),
          ),
          at,
          source: String(qRow.source ?? "market_quotes"),
          basis: "fixing",
        },
      };
      if (isFresherQuote(candidate, quoteByCurrency.get(fromCcy))) {
        quoteByCurrency.set(fromCcy, candidate);
      }
    }

    // Always check scope-visible fx_snapshots as well and prefer the fresher effective_day
    const snapRes = await client.query(
      `SELECT DISTINCT ON (from_currency)
         from_currency,
         source,
         basis,
         effective_day::text AS effective_day,
         quoted_at,
         rate_n::text AS rate_n,
         rate_d::text AS rate_d
       FROM public.fx_snapshots
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND to_currency = $3::text
         AND from_currency = ANY($4::text[])
         AND basis = 'fixing'
         AND effective_day >= $5::date
         AND effective_day <= $6::date
       ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
      [
        methodRow.workspace_id,
        methodRow.scope_id,
        baseCurrency,
        foreignList,
        windowStart,
        valuationDate,
      ],
    );

    for (const sRow of snapRes.rows as ReadonlyArray<Record<string, unknown>>) {
      const fromCcy = normalizeCurrency(String(sRow.from_currency ?? ""));
      const effectiveDay = assertIsoDay(String(sRow.effective_day).slice(0, 10));
      const quotedAtRaw = sRow.quoted_at;
      const at =
        quotedAtRaw instanceof Date
          ? quotedAtRaw.toISOString()
          : `${effectiveDay}T00:00:00.000Z`;
      const candidate: ResolvedQuoteEntry = {
        effectiveDay,
        quote: {
          instrument: `${fromCcy}/${baseCurrency}`,
          currency: baseCurrency,
          value: reducePositiveRatio(
            BigInt(String(sRow.rate_n)),
            BigInt(String(sRow.rate_d)),
          ),
          at,
          source: String(sRow.source ?? "fx_snapshots"),
          basis: "fixing",
        },
      };
      if (isFresherQuote(candidate, quoteByCurrency.get(fromCcy))) {
        quoteByCurrency.set(fromCcy, candidate);
      }
    }
  }

  let totalMonthly = 0n;
  let totalAnnual = 0n;
  const active: Id[] = [];
  const items: ImpactSubscriptionItem[] = [];
  let earliestForeignFxDay: Day | null = null;

  for (const row of subRows) {
    if (!isSubscriptionCadence(row.cadence)) {
      throw new ValidationError(`Invalid subscription cadence in database: ${row.cadence}`, {
        code: "INVALID_CADENCE",
      });
    }
    const currency = normalizeCurrency(row.currency);
    const amountMinor = assertPgBigInt(
      BigInt(row.amount_minor),
      "subscriptions.amount_minor",
    );
    const nativeNormalized = normalizeSubscriptionCadence(
      amountMinor,
      row.cadence,
    );

    let baseAmountMinor: bigint;
    let baseMonthlyMinor: bigint;
    let baseAnnualMinor: bigint;
    let fxEffectiveDay: Day;
    let fxSource: string;

    if (currency === baseCurrency) {
      baseAmountMinor = amountMinor;
      baseMonthlyMinor = nativeNormalized.monthlyMinor;
      baseAnnualMinor = nativeNormalized.annualMinor;
      fxEffectiveDay = valuationDate;
      fxSource = "identity";
    } else {
      const resolved = quoteByCurrency.get(currency);
      if (!resolved) {
        throw new DomainError(
          `MISSING_FIX: No FX rate available for ${currency}/${baseCurrency} on or before ${valuationDate}`,
          {
            statusCode: 422,
            code: "MISSING_FIX",
            details: {
              from: currency,
              to: baseCurrency,
              asOf: valuationDate,
              subscriptionId: row.id,
            },
          },
        );
      }
      if (normalizeCurrency(resolved.quote.currency) !== baseCurrency) {
        throw new ValidationError(
          `FX quote target currency "${resolved.quote.currency}" does not match workspace base currency "${baseCurrency}"`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      const convertedCadence = convertCadenceToBase(
        amountMinor,
        currency,
        row.cadence,
        resolved.quote,
      );
      baseAmountMinor = convertedCadence.baseAmountMinor;
      baseMonthlyMinor = convertedCadence.baseMonthlyMinor;
      baseAnnualMinor = convertedCadence.baseAnnualMinor;
      fxEffectiveDay = resolved.effectiveDay;
      fxSource = resolved.quote.source;
      if (
        earliestForeignFxDay === null ||
        fxEffectiveDay < earliestForeignFxDay
      ) {
        earliestForeignFxDay = fxEffectiveDay;
      }
    }

    totalMonthly = assertPgBigInt(
      totalMonthly + baseMonthlyMinor,
      "impact monthly total",
    );
    totalAnnual = assertPgBigInt(
      totalAnnual + baseAnnualMinor,
      "impact annual total",
    );
    active.push(row.id);

    items.push({
      id: row.id,
      payee: row.payee,
      label: row.label,
      cadence: row.cadence,
      anchorDay: Number(row.anchor_day),
      anchorMonth:
        row.anchor_month !== null && row.anchor_month !== undefined
          ? Number(row.anchor_month)
          : null,
      nextDueOn: assertIsoDay(String(row.next_due_on).slice(0, 10)),
      amountMinor,
      currency,
      monthlyMinor: nativeNormalized.monthlyMinor,
      annualMinor: nativeNormalized.annualMinor,
      baseAmountMinor,
      baseMonthlyMinor,
      baseAnnualMinor,
      baseCurrency,
      fxEffectiveDay,
      fxSource,
    });
  }

  return {
    monthly: totalMonthly,
    annual: totalAnnual,
    active,
    baseCurrency,
    valuationDate,
    fxEffectiveDay: earliestForeignFxDay ?? valuationDate,
    items,
  };
}

// =============================================================================
// 4. Pure Recurring Expense Proposal Detection (NEVER auto-creates rows)
// =============================================================================

export interface RecurringCandidateTransaction {
  readonly id: Id;
  readonly scopeId: Id;
  readonly visibility: Visibility;
  readonly paymentMethodId: Id | null;
  readonly bookedOn: Day;
  readonly occurredOn?: Day | null;
  /** Signed minor units from `public.transactions` (expenses are strictly `< 0n`). */
  readonly amountMinor: bigint;
  readonly currency: Currency;
  readonly payee: string;
}

export interface ExistingSubscriptionKey {
  readonly scopeId: Id;
  readonly payee: string;
  readonly currency: Currency;
  readonly status: SubscriptionStatus;
}

export interface DetectRecurringOptions {
  readonly existingSubscriptions?: readonly ExistingSubscriptionKey[];
  readonly minOccurrences?: number;
  readonly dateToleranceDays?: number;
  readonly amountTolerancePct?: bigint;
}

export interface RecurringProposal {
  readonly key: string;
  readonly scopeId: Id;
  readonly visibility: Visibility;
  readonly payee: string;
  readonly normalizedPayee: string;
  readonly currency: SupportedCurrency;
  readonly amountMinor: bigint;
  readonly cadence: SubscriptionCadence;
  readonly anchorDay: number;
  readonly anchorMonth: number | null;
  readonly lastOccurredOn: Day;
  readonly nextDueOn: Day;
  readonly occurrenceCount: number;
  readonly transactionIds: Id[];
  readonly suggestedPaymentMethodId: Id | null;
}

export function normalizeRecurringPayee(payee: string): string {
  return payee.trim().replace(/\s+/g, " ").toLowerCase();
}

function isWithinAmountTolerance(
  amount: bigint,
  reference: bigint,
  tolerancePct: bigint,
): boolean {
  if (reference <= 0n || amount <= 0n) return false;
  const diff = amount >= reference ? amount - reference : reference - amount;
  return diff * 100n <= reference * tolerancePct;
}

function medianBigInt(values: readonly bigint[]): bigint {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return roundRatio(sorted[mid - 1]! + sorted[mid]!, 2n);
}

interface NormalizedCandidate {
  readonly id: Id;
  readonly scopeId: Id;
  readonly visibility: Visibility;
  readonly paymentMethodId: Id | null;
  readonly effectiveDay: Day;
  readonly magnitude: bigint;
  readonly currency: SupportedCurrency;
  readonly payee: string;
  readonly normalizedPayee: string;
}

interface MatchedChain {
  readonly cadence: SubscriptionCadence;
  readonly anchorDay: number;
  readonly anchorMonth: number | null;
  readonly items: NormalizedCandidate[];
  readonly lastExpectedDay: Day;
  readonly totalDateDrift: number;
  readonly medianAmount: bigint;
}

const CADENCE_DETECTION_ORDER: readonly SubscriptionCadence[] = [
  "monthly",
  "quarterly",
  "yearly",
  "weekly",
];

function isPairCompatibleForMedianTolerance(
  a: bigint,
  b: bigint,
  tolerancePct: bigint,
): boolean {
  if (a <= 0n || b <= 0n || tolerancePct < 0n || tolerancePct >= 100n) {
    return false;
  }
  const lowFactor = 100n - tolerancePct;
  const highFactor = 100n + tolerancePct;
  return b * lowFactor <= a * highFactor && a * lowFactor <= b * highFactor;
}

function isChainWithinMedianTolerance(
  magnitudes: readonly bigint[],
  tolerancePct: bigint,
): boolean {
  const med = medianBigInt(magnitudes);
  for (const m of magnitudes) {
    if (!isWithinAmountTolerance(m, med, tolerancePct)) {
      return false;
    }
  }
  return true;
}

function buildCandidateChainForStart(
  group: readonly NormalizedCandidate[],
  startIdx: number,
  cadence: SubscriptionCadence,
  anchorDay: number,
  anchorMonth: number | null,
  dateToleranceDays: number,
  amountTolerancePct: bigint,
): MatchedChain | null {
  const first = group[startIdx]!;
  const items: NormalizedCandidate[] = [first];
  const magnitudes: bigint[] = [first.magnitude];
  const used = new Set<number>([startIdx]);
  let expectedDay = first.effectiveDay;
  let totalDateDrift = 0;

  while (true) {
    const nextExpected = advanceAnchoredDate(
      expectedDay,
      cadence,
      anchorDay,
      anchorMonth,
    );
    let bestIdx = -1;
    let bestAbsDrift = Number.POSITIVE_INFINITY;

    for (let j = startIdx + 1; j < group.length; j += 1) {
      if (used.has(j)) continue;
      const cand = group[j]!;
      const drift = diffCalendarDays(nextExpected, cand.effectiveDay);
      if (drift < -dateToleranceDays) {
        continue;
      }
      if (drift > dateToleranceDays) {
        break;
      }
      // Exact two-sided necessary condition (handles e.g. [950n, 1000n, 1050n] starting at 950n)
      if (
        !isPairCompatibleForMedianTolerance(
          first.magnitude,
          cand.magnitude,
          amountTolerancePct,
        )
      ) {
        continue;
      }
      // Verify the extended chain stays strictly within ±tolerancePct of its median BEFORE
      // appending, so a trailing price hike (e.g. +7% after 3 valid months) stops cleanly
      // instead of invalidating the valid prefix.
      if (
        !isChainWithinMedianTolerance(
          [...magnitudes, cand.magnitude],
          amountTolerancePct,
        )
      ) {
        continue;
      }
      const absDrift = Math.abs(drift);
      if (absDrift < bestAbsDrift) {
        bestAbsDrift = absDrift;
        bestIdx = j;
      }
    }

    if (bestIdx === -1) {
      break;
    }

    used.add(bestIdx);
    const chosen = group[bestIdx]!;
    items.push(chosen);
    magnitudes.push(chosen.magnitude);
    expectedDay = nextExpected;
    totalDateDrift += bestAbsDrift;
  }

  if (items.length < 2) {
    return null;
  }

  const medianAmount = medianBigInt(magnitudes);
  for (const mag of magnitudes) {
    if (!isWithinAmountTolerance(mag, medianAmount, amountTolerancePct)) {
      return null;
    }
  }

  return {
    cadence,
    anchorDay,
    anchorMonth,
    items,
    lastExpectedDay: expectedDay,
    totalDateDrift,
    medianAmount,
  };
}

function resolveCandidateAnchorDays(
  group: readonly NormalizedCandidate[],
  startIdx: number,
  cadence: SubscriptionCadence,
): number[] {
  const firstParts = parseIsoDayParts(group[startIdx]!.effectiveDay);
  const anchors = [firstParts.day];

  // If the first observed charge landed on the last day of a <31-day month
  // (e.g. Feb 28 or Apr 30), also check whether the next observed charge is
  // the last day of a longer month (e.g. Mar 31) so end-of-month anchoring is inferred.
  if (
    (cadence === "monthly" || cadence === "quarterly" || cadence === "yearly") &&
    firstParts.day < 31 &&
    firstParts.day === daysInCalendarMonth(firstParts.year, firstParts.month)
  ) {
    for (let j = startIdx + 1; j < group.length; j += 1) {
      const p = parseIsoDayParts(group[j]!.effectiveDay);
      if (
        p.day > firstParts.day &&
        p.day === daysInCalendarMonth(p.year, p.month) &&
        !anchors.includes(p.day)
      ) {
        anchors.push(p.day);
      }
    }
  }

  return anchors;
}

/**
 * Pure recurring expense detector.
 *
 * Groups expenses (`amountMinor < 0n`) strictly within the same `(scopeId, normalizedPayee, currency)`
 * and proposes recurring subscriptions ONLY when >= 3 occurrences match an anchored
 * cadence within `±3 days` and `±5%` of the median amount (pure bigint arithmetic).
 *
 * Excludes payees/currencies already tracked by an active subscription in the same scope.
 * Strictly read-only proposal output — NEVER inserts into `public.subscriptions`.
 */
export function detectRecurringProposals(
  transactions: readonly RecurringCandidateTransaction[],
  options: DetectRecurringOptions = {},
): RecurringProposal[] {
  const minOccurrences = Math.max(
    RECURRING_MIN_OCCURRENCES,
    Math.trunc(options.minOccurrences ?? RECURRING_MIN_OCCURRENCES),
  );
  const dateToleranceDays = Math.max(
    0,
    Math.trunc(options.dateToleranceDays ?? RECURRING_DATE_TOLERANCE_DAYS),
  );
  const amountTolerancePct =
    options.amountTolerancePct ?? RECURRING_AMOUNT_TOLERANCE_PCT;

  const activeTrackedKeys = new Set<string>();
  for (const sub of options.existingSubscriptions ?? []) {
    if (sub.status !== "active") continue;
    const normPayee = normalizeRecurringPayee(sub.payee);
    if (!normPayee) continue;
    const ccy = normalizeCurrency(sub.currency);
    activeTrackedKeys.add(`${sub.scopeId}|${normPayee}|${ccy}`);
  }

  const grouped = new Map<string, NormalizedCandidate[]>();
  for (const tx of transactions) {
    if (typeof tx.amountMinor !== "bigint" || tx.amountMinor >= 0n) {
      continue;
    }
    const normalizedPayee = normalizeRecurringPayee(tx.payee);
    if (normalizedPayee.length === 0) continue;

    const currency = normalizeCurrency(tx.currency);
    const groupKey = `${tx.scopeId}|${normalizedPayee}|${currency}`;
    if (activeTrackedKeys.has(groupKey)) {
      continue;
    }

    const effectiveDay = assertIsoDay(tx.occurredOn ?? tx.bookedOn);
    const magnitude = assertPgBigInt(-tx.amountMinor, "recurring expense amount");
    let bucket = grouped.get(groupKey);
    if (!bucket) {
      bucket = [];
      grouped.set(groupKey, bucket);
    }
    bucket.push({
      id: tx.id,
      scopeId: tx.scopeId,
      visibility: tx.visibility,
      paymentMethodId: tx.paymentMethodId,
      effectiveDay,
      magnitude,
      currency,
      payee: tx.payee.trim(),
      normalizedPayee,
    });
  }

  const proposals: RecurringProposal[] = [];

  for (const bucket of grouped.values()) {
    if (bucket.length < minOccurrences) continue;

    bucket.sort(
      (a, b) =>
        a.effectiveDay.localeCompare(b.effectiveDay) || a.id.localeCompare(b.id),
    );

    let bestChain: MatchedChain | null = null;
    let bestCadenceRank = Number.POSITIVE_INFINITY;

    for (let cIdx = 0; cIdx < CADENCE_DETECTION_ORDER.length; cIdx += 1) {
      const cadence = CADENCE_DETECTION_ORDER[cIdx]!;
      for (let startIdx = 0; startIdx <= bucket.length - minOccurrences; startIdx += 1) {
        const firstParts = parseIsoDayParts(bucket[startIdx]!.effectiveDay);
        const anchorMonth = cadence === "yearly" ? firstParts.month : null;
        const anchorCandidates = resolveCandidateAnchorDays(
          bucket,
          startIdx,
          cadence,
        );

        for (const anchorDay of anchorCandidates) {
          const chain = buildCandidateChainForStart(
            bucket,
            startIdx,
            cadence,
            anchorDay,
            anchorMonth,
            dateToleranceDays,
            amountTolerancePct,
          );
          if (!chain || chain.items.length < minOccurrences) continue;

          const isBetter =
            bestChain === null ||
            chain.items.length > bestChain.items.length ||
            (chain.items.length === bestChain.items.length &&
              (chain.totalDateDrift < bestChain.totalDateDrift ||
                (chain.totalDateDrift === bestChain.totalDateDrift &&
                  (cIdx < bestCadenceRank ||
                    (cIdx === bestCadenceRank &&
                      chain.items[chain.items.length - 1]!.effectiveDay >
                        bestChain.items[bestChain.items.length - 1]!.effectiveDay)))));

          if (isBetter) {
            bestChain = chain;
            bestCadenceRank = cIdx;
          }
        }
      }
    }

    if (!bestChain) continue;

    const latestItem = bestChain.items[bestChain.items.length - 1]!;
    let suggestedPaymentMethodId: Id | null = null;
    for (let i = bestChain.items.length - 1; i >= 0; i -= 1) {
      const pmId = bestChain.items[i]!.paymentMethodId;
      if (pmId !== null) {
        suggestedPaymentMethodId = pmId;
        break;
      }
    }

    const nextDueOn = advanceAnchoredDate(
      bestChain.lastExpectedDay,
      bestChain.cadence,
      bestChain.anchorDay,
      bestChain.anchorMonth,
    );

    proposals.push({
      key: `${latestItem.scopeId}:${latestItem.normalizedPayee}:${latestItem.currency}:${bestChain.cadence}`,
      scopeId: latestItem.scopeId,
      visibility: latestItem.visibility,
      payee: latestItem.payee,
      normalizedPayee: latestItem.normalizedPayee,
      currency: latestItem.currency,
      amountMinor: bestChain.medianAmount,
      cadence: bestChain.cadence,
      anchorDay: bestChain.anchorDay,
      anchorMonth: bestChain.anchorMonth,
      lastOccurredOn: latestItem.effectiveDay,
      nextDueOn,
      occurrenceCount: bestChain.items.length,
      transactionIds: bestChain.items.map((item) => item.id),
      suggestedPaymentMethodId,
    });
  }

  proposals.sort(
    (a, b) =>
      a.nextDueOn.localeCompare(b.nextDueOn) ||
      a.normalizedPayee.localeCompare(b.normalizedPayee) ||
      a.currency.localeCompare(b.currency) ||
      a.scopeId.localeCompare(b.scopeId),
  );

  return proposals;
}

// =============================================================================
// 5. Pure Alert Window Math
// =============================================================================

export function getAlertWindowsForCadence(
  cadence: SubscriptionCadence,
): readonly SubscriptionAlertWindow[] {
  if (!isSubscriptionCadence(cadence)) {
    throw new ValidationError(`Invalid subscription cadence: "${String(cadence)}"`, {
      code: "INVALID_CADENCE",
    });
  }
  return cadence === "yearly"
    ? YEARLY_AND_CARD_ALERT_WINDOWS
    : STANDARD_RENEWAL_ALERT_WINDOWS;
}

export function getCardExpiryAlertWindows(): readonly SubscriptionAlertWindow[] {
  return YEARLY_AND_CARD_ALERT_WINDOWS;
}

function computeDueWindowsForTarget(
  targetDate: Day,
  asOf: Day,
  windows: readonly SubscriptionAlertWindow[],
  alreadyEmitted: readonly number[] = [],
): SubscriptionAlertWindow[] {
  const safeTarget = assertIsoDay(targetDate);
  const safeAsOf = assertIsoDay(asOf);
  const daysUntil = diffCalendarDays(safeAsOf, safeTarget);
  if (daysUntil < 0) {
    return [];
  }
  const emittedSet = new Set<number>(alreadyEmitted.map((w) => Number(w)));
  const due: SubscriptionAlertWindow[] = [];
  for (const w of windows) {
    if (daysUntil <= w && !emittedSet.has(w)) {
      due.push(w);
    }
  }
  return due;
}

/**
 * Computes due subscription renewal alert windows as of `asOf`:
 * - `yearly`: `[30, 7, 1]` days before `nextDueOn`
 * - `monthly`, `quarterly`, `weekly`: `[1]` day before `nextDueOn`
 */
export function computeSubscriptionAlertWindows(
  cadence: SubscriptionCadence,
  nextDueOn: Day,
  asOf: Day,
  alreadyEmitted: readonly number[] = [],
): SubscriptionAlertWindow[] {
  const windows = getAlertWindowsForCadence(cadence);
  return computeDueWindowsForTarget(nextDueOn, asOf, windows, alreadyEmitted);
}

/**
 * Computes due card expiry alert windows (`[30, 7, 1]` days before
 * `lastDayOfExpiryMonth(expiryMonth)`) as of `asOf`.
 */
export function computeCardExpiryAlertWindows(
  expiryMonth: string,
  asOf: Day,
  alreadyEmitted: readonly number[] = [],
): SubscriptionAlertWindow[] {
  const targetDate = lastDayOfExpiryMonth(expiryMonth);
  return computeDueWindowsForTarget(
    targetDate,
    asOf,
    YEARLY_AND_CARD_ALERT_WINDOWS,
    alreadyEmitted,
  );
}
