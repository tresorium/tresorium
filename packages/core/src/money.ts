import type { SqlQueryClient } from "./modules.js";
import type { Quote } from "./ports.js";
import {
  assertValidRatio,
  type Currency,
  type Day,
  type Id,
  isUuid,
  type Money,
  NotFoundError,
  type Ratio,
  ValidationError,
} from "./types.js";

/** PostgreSQL signed 64-bit `bigint` lower bound (-2^63). */
export const PG_BIGINT_MIN = -9223372036854775808n;

/** PostgreSQL signed 64-bit `bigint` upper bound (2^63 - 1). */
export const PG_BIGINT_MAX = 9223372036854775807n;

export const ACCOUNT_KINDS = [
  "checking",
  "savings",
  "cash",
  "credit",
  "payment",
  "subaccount",
] as const;

export type AccountKind = (typeof ACCOUNT_KINDS)[number];

const ACCOUNT_KIND_SET: ReadonlySet<string> = new Set(ACCOUNT_KINDS);

export function isAccountKind(value: unknown): value is AccountKind {
  return typeof value === "string" && ACCOUNT_KIND_SET.has(value);
}

/**
 * Controlled allowlist of active ISO-4217 currency codes supported by the
 * Tresorium ledger. Minor-unit precision (0, 2, or 3 decimal places) is
 * resolved dynamically from `Intl.NumberFormat` and cached per currency.
 */
export const SUPPORTED_CURRENCIES = [
  "PLN",
  "EUR",
  "USD",
  "GBP",
  "CHF",
  "CZK",
  "SEK",
  "NOK",
  "DKK",
  "HUF",
  "RON",
  "BGN",
  "CAD",
  "AUD",
  "NZD",
  "JPY",
  "KRW",
  "KWD",
  "BHD",
  "OMR",
  "JOD",
  "TND",
  "SGD",
  "HKD",
  "CNY",
  "INR",
  "BRL",
  "MXN",
  "TRY",
  "ZAR",
  "AED",
  "SAR",
  "ILS",
  "ISK",
  "VND",
  "CLP",
  "UAH",
] as const;

export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

const SUPPORTED_CURRENCY_SET: ReadonlySet<string> = new Set(
  SUPPORTED_CURRENCIES,
);

const CURRENCY_SCALE_CACHE = new Map<SupportedCurrency, number>();

const STRICT_DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class MoneyOverflowError extends RangeError {
  readonly code = "MONEY_OVERFLOW" as const;

  constructor(message: string) {
    super(message);
    this.name = "MoneyOverflowError";
  }
}

/**
 * Structural transaction handle keeping `@tresorium/core` free of DB driver
 * runtime dependencies while Drizzle `Tx` and raw `PoolClient` handles remain
 * directly assignable without casts.
 */
export type MoneyTx = SqlQueryClient | { readonly client: SqlQueryClient };

function getQueryClient(tx: MoneyTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

export function isControlledCurrency(value: unknown): value is SupportedCurrency {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toUpperCase();
  return SUPPORTED_CURRENCY_SET.has(normalized);
}

export function normalizeCurrency(currency: Currency): SupportedCurrency {
  if (typeof currency !== "string") {
    throw new ValidationError("Currency must be an ISO-4217 string", {
      code: "UNSUPPORTED_CURRENCY",
    });
  }
  const normalized = currency.trim().toUpperCase();
  if (!SUPPORTED_CURRENCY_SET.has(normalized)) {
    throw new ValidationError(
      `Unsupported currency code: "${currency}"`,
      {
        code: "UNSUPPORTED_CURRENCY",
        details: { currency },
      },
    );
  }
  return normalized as SupportedCurrency;
}

/**
 * Resolves the exact number of fractional decimal digits for a controlled
 * ISO-4217 currency using `Intl.NumberFormat` and caches the result.
 */
export function currencyScale(currency: Currency): number {
  const normalized = normalizeCurrency(currency);
  const cached = CURRENCY_SCALE_CACHE.get(normalized);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: normalized,
  }).resolvedOptions();
  const scale = resolved.maximumFractionDigits;
  if (
    typeof scale !== "number" ||
    !Number.isInteger(scale) ||
    scale < 0 ||
    scale > 6
  ) {
    throw new ValidationError(
      `Unable to resolve fraction digits for currency "${normalized}"`,
      { code: "UNSUPPORTED_CURRENCY" },
    );
  }
  CURRENCY_SCALE_CACHE.set(normalized, scale);
  return scale;
}

/**
 * Ensures a `bigint` monetary quantity fits within PostgreSQL signed 64-bit
 * `bigint` bounds, throwing `MoneyOverflowError` (a `RangeError`) instead of
 * silently truncating.
 */
export function assertPgBigInt(value: bigint, context = "money"): bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`Expected bigint for ${context}`);
  }
  if (value < PG_BIGINT_MIN || value > PG_BIGINT_MAX) {
    throw new MoneyOverflowError(
      `MONEY_OVERFLOW: ${context} value ${value.toString()} exceeds PostgreSQL signed 64-bit bigint range`,
    );
  }
  return value;
}

/**
 * Validates that `day` is a real ISO-8601 calendar date (`YYYY-MM-DD`).
 */
export function assertIsoDay(day: Day): Day {
  if (typeof day !== "string") {
    throw new ValidationError("Day must be an ISO YYYY-MM-DD string", {
      code: "INVALID_DAY",
    });
  }
  const match = ISO_DAY_RE.exec(day);
  if (!match) {
    throw new ValidationError(`Invalid ISO day: "${day}"`, {
      code: "INVALID_DAY",
      details: { day },
    });
  }
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const dom = Number.parseInt(match[3]!, 10);
  const probe = new Date(Date.UTC(year, month - 1, dom));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== dom
  ) {
    throw new ValidationError(`Invalid calendar date: "${day}"`, {
      code: "INVALID_DAY",
      details: { day },
    });
  }
  return day;
}

/**
 * Parses a canonical decimal string into exact minor units (`bigint`) for a
 * controlled ISO-4217 currency without converting through IEEE-754 `number`.
 *
 * Rejects empty/malformed text, scientific notation, excess fractional digits
 * (e.g. `minor("1.1", "JPY")`), unsupported currencies, and PG `bigint` overflow.
 */
export function minor(text: string, currency: Currency): bigint {
  if (typeof text !== "string") {
    throw new ValidationError("Monetary amount text must be a string", {
      code: "INVALID_MONEY_FORMAT",
    });
  }
  const scale = currencyScale(currency);
  const trimmed = text.trim();
  const match = STRICT_DECIMAL_RE.exec(trimmed);
  if (!match) {
    const preview = trimmed.length > 64 ? `${trimmed.slice(0, 64)}…` : trimmed;
    throw new ValidationError(`Invalid decimal monetary amount: "${preview}"`, {
      code: "INVALID_MONEY_FORMAT",
      details: { text: preview },
    });
  }

  const sign = match[1] ?? "";
  const intPart = match[2]!;
  const fracPart = match[3];

  if (fracPart !== undefined && fracPart.length > scale) {
    const preview = trimmed.length > 64 ? `${trimmed.slice(0, 64)}…` : trimmed;
    throw new ValidationError(
      `Amount "${preview}" has ${fracPart.length} fractional digit(s), exceeding scale ${scale} for ${normalizeCurrency(currency)}`,
      {
        code: "EXCESS_FRACTION_DIGITS",
        details: {
          text: preview,
          currency: normalizeCurrency(currency),
          scale,
          providedDigits: fracPart.length,
        },
      },
    );
  }

  const significantInt = intPart.replace(/^0+/, "");
  const paddedFrac = scale === 0 ? "" : (fracPart ?? "").padEnd(scale, "0");
  const significantDigits = `${significantInt}${paddedFrac}`.replace(/^0+/, "");
  // PostgreSQL signed 64-bit bigint has at most 19 decimal digits (9223372036854775807 / -9223372036854775808).
  // Reject wider inputs in O(n) before invoking BigInt() to prevent CPU DoS on giant strings.
  if (significantDigits.length > 19) {
    throw new MoneyOverflowError(
      `MONEY_OVERFLOW: minor() value exceeds PostgreSQL signed 64-bit bigint range (${significantDigits.length} significant digits)`,
    );
  }

  const magnitude =
    significantDigits.length === 0 ? 0n : BigInt(significantDigits);
  const signed = sign === "-" && magnitude !== 0n ? -magnitude : magnitude;
  return assertPgBigInt(signed, `minor(..., "${currency}")`);
}

/**
 * Formats an exact minor-unit `bigint` as a canonical dot-decimal string
 * without currency symbols or IEEE-754 floating-point conversions.
 */
export function formatMinorDecimal(
  minorUnits: bigint,
  currency: Currency,
): string {
  assertPgBigInt(minorUnits, "formatMinorDecimal");
  const scale = currencyScale(currency);
  const isNegative = minorUnits < 0n;
  const absMinor = isNegative ? -minorUnits : minorUnits;
  const digits = absMinor.toString(10);

  let decimal: string;
  if (scale === 0) {
    decimal = digits;
  } else if (digits.length <= scale) {
    decimal = `0.${digits.padStart(scale, "0")}`;
  } else {
    const splitAt = digits.length - scale;
    decimal = `${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }

  return isNegative && absMinor !== 0n ? `-${decimal}` : decimal;
}

/**
 * Divides `n` by `d` (`d > 0`) using exact `bigint` arithmetic, rounding halves
 * away from zero (`roundRatio(5n, 2n) === 3n`, `roundRatio(-5n, 2n) === -3n`),
 * and validates that the rounded result fits within PG signed 64-bit `bigint`.
 */
export function roundRatio(n: bigint, d: bigint): bigint {
  if (typeof n !== "bigint" || typeof d !== "bigint") {
    throw new TypeError("roundRatio arguments n and d must be bigint");
  }
  if (d <= 0n) {
    throw new RangeError("Ratio denominator d must be strictly positive (d > 0)");
  }

  const negative = n < 0n;
  const absN = negative ? -n : n;
  const quotient = absN / d;
  const remainder = absN % d;
  const roundedAbs = remainder * 2n >= d ? quotient + 1n : quotient;
  const result = negative && roundedAbs !== 0n ? -roundedAbs : roundedAbs;

  return assertPgBigInt(result, "roundRatio");
}

const MAX_PG_NUMERIC_DIGITS = 78;

/**
 * Greatest common divisor for non-negative bigints (iterative Euclidean algorithm).
 */
export function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/**
 * Validates that a rational FX rate is strictly positive (`n > 0n`, `d > 0n`),
 * reduces it by `gcd(n, d)`, and confirms both components fit PostgreSQL `numeric(78,0)`.
 */
export function reducePositiveRatio(n: bigint, d: bigint): Ratio {
  if (typeof n !== "bigint" || typeof d !== "bigint") {
    throw new TypeError("Ratio numerator and denominator must be bigint");
  }
  if (n <= 0n || d <= 0n) {
    throw new RangeError(
      "FX ratio numerator and denominator must be strictly positive",
    );
  }
  const divisor = gcdBigInt(n, d);
  const reducedN = n / divisor;
  const reducedD = d / divisor;
  if (
    reducedN.toString(10).length > MAX_PG_NUMERIC_DIGITS ||
    reducedD.toString(10).length > MAX_PG_NUMERIC_DIGITS
  ) {
    throw new ValidationError(
      "FX ratio exceeds PostgreSQL numeric(78,0) precision limit",
      { code: "FX_RATIO_PRECISION_OVERFLOW" },
    );
  }
  return { n: reducedN, d: reducedD };
}

/**
 * Parses FX instrument strings (`"USD"`, `"USD/PLN"`, `"FX:USD/PLN"`) together
 * with the quote currency and enforces currency consistency.
 */
export function parseFxInstrument(
  instrument: string,
  targetCurrency: Currency,
): { readonly from: SupportedCurrency; readonly to: SupportedCurrency } {
  if (typeof instrument !== "string" || instrument.trim().length === 0) {
    throw new ValidationError("FX instrument must be a non-empty string", {
      code: "INVALID_FX_INSTRUMENT",
    });
  }
  const to = normalizeCurrency(targetCurrency);
  const cleaned = instrument.trim().toUpperCase().replace(/^FX:/, "");

  if (cleaned.includes("/")) {
    const parts = cleaned.split("/");
    if (parts.length !== 2) {
      throw new ValidationError(`Invalid FX instrument pair: "${instrument}"`, {
        code: "INVALID_FX_INSTRUMENT",
      });
    }
    const from = normalizeCurrency(parts[0]!);
    const rhs = normalizeCurrency(parts[1]!);
    if (rhs !== to) {
      throw new ValidationError(
        `FX instrument "${instrument}" quote currency "${rhs}" does not match target currency "${to}"`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    return { from, to };
  }

  const from = normalizeCurrency(cleaned);
  return { from, to };
}

/**
 * Converts an exact minor-unit `Money` amount into the target currency of `q`
 * using exact rational arithmetic (`bigint`), adjusting for minor-unit scale
 * differences (`currencyScale`) BEFORE rounding halves away from zero via `roundRatio`.
 */
export function convertMoney(m: Money, q: Quote): Money {
  if (!m || typeof m !== "object") {
    throw new ValidationError("Source money must be an object", {
      code: "INVALID_MONEY",
    });
  }
  if (!q || typeof q !== "object") {
    throw new ValidationError("Quote must be an object", {
      code: "INVALID_QUOTE",
    });
  }

  assertPgBigInt(m.minor, "convert source money");
  const fromCurrency = normalizeCurrency(m.currency);
  const toCurrency = normalizeCurrency(q.currency);

  if (
    !q.value ||
    typeof q.value.n !== "bigint" ||
    typeof q.value.d !== "bigint"
  ) {
    throw new TypeError("Quote value must be a Ratio with bigint n and d");
  }
  if (q.value.n <= 0n || q.value.d <= 0n) {
    throw new RangeError(
      "Quote ratio numerator and denominator must be strictly positive (n > 0, d > 0)",
    );
  }

  const parsedInstrument = parseFxInstrument(q.instrument, toCurrency);
  if (parsedInstrument.from !== fromCurrency) {
    throw new ValidationError(
      `Currency mismatch: cannot convert ${fromCurrency} using quote for ${q.instrument}`,
      {
        code: "CURRENCY_MISMATCH",
        details: {
          moneyCurrency: fromCurrency,
          quoteInstrument: q.instrument,
          quoteCurrency: toCurrency,
        },
      },
    );
  }

  if (fromCurrency === toCurrency && q.value.n !== q.value.d) {
    throw new ValidationError(
      `Identity currency conversion ${fromCurrency}/${toCurrency} requires a 1:1 ratio`,
      { code: "INVALID_IDENTITY_RATIO" },
    );
  }

  const fromScale = currencyScale(fromCurrency);
  const toScale = currencyScale(toCurrency);
  const scaleDelta = toScale - fromScale;

  let numerator = m.minor * q.value.n;
  let denominator = q.value.d;
  if (scaleDelta > 0) {
    numerator *= 10n ** BigInt(scaleDelta);
  } else if (scaleDelta < 0) {
    denominator *= 10n ** BigInt(-scaleDelta);
  }

  const convertedMinor = roundRatio(numerator, denominator);
  return {
    minor: convertedMinor,
    currency: toCurrency,
  };
}

/**
 * Scales an exact minor-unit amount by a rational `Ratio`, always multiplying
 * before dividing (`roundRatio(amount * ratio.n, ratio.d)`) so intermediate
 * precision is never lost and halves round away from zero.
 */
export function scaleMoney(amount: bigint, ratio: Ratio): bigint {
  if (typeof amount !== "bigint") {
    throw new TypeError("scaleMoney amount must be bigint");
  }
  assertValidRatio(ratio);
  return roundRatio(amount * ratio.n, ratio.d);
}

/**
 * Computes the exact account balance as of `day` inside an active RLS-scoped
 * transaction.
 *
 * Opening balance semantics:
 * - `opening_balance_minor` represents the account's starting balance at the
 *   start of `opening_balance_on`.
 * - For `day < opening_balance_on`, the balance is `0n` in the account currency.
 * - For `day >= opening_balance_on`, the balance equals
 *   `opening_balance_minor + SUM(amount_minor)` across `status = 'posted'`
 *   transactions booked on `opening_balance_on <= booked_on <= day`.
 */
export interface BalanceOptions {
  /** Optional transaction IDs to exclude (used strictly by AI/MCP isolation views, never normal ledger views). */
  readonly excludeTransactionIds?: readonly Id[];
}

export async function balance(
  tx: MoneyTx,
  account: Id,
  day: Day,
  options: BalanceOptions = {},
): Promise<Money> {
  if (!isUuid(account)) {
    throw new ValidationError("Invalid account id: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const normalizedDay = assertIsoDay(day);
  const client = getQueryClient(tx);

  const accountRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       currency,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1`,
    [account],
  );

  const accountRow = accountRes.rows[0];
  if (
    !accountRow ||
    typeof accountRow.id !== "string" ||
    typeof accountRow.workspace_id !== "string" ||
    typeof accountRow.scope_id !== "string"
  ) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const currency = normalizeCurrency(String(accountRow.currency ?? ""));
  const openingBalanceMinor = assertPgBigInt(
    BigInt(String(accountRow.opening_balance_minor ?? "0")),
    "opening_balance_minor",
  );
  const openingBalanceOn = assertIsoDay(
    String(accountRow.opening_balance_on ?? "").slice(0, 10),
  );

  if (normalizedDay < openingBalanceOn) {
    return { minor: 0n, currency };
  }

  const excludedTxIds = [
    ...new Set((options.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];
  const sumRes = await client.query(
    `SELECT COALESCE(SUM(amount_minor), 0)::text AS posted_sum
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND account_id = $3::uuid
       AND status = 'posted'
       AND booked_on >= $4::date
       AND booked_on <= $5::date
       AND NOT (id = ANY($6::uuid[]))`,
    [
      accountRow.workspace_id,
      accountRow.scope_id,
      account,
      openingBalanceOn,
      normalizedDay,
      excludedTxIds,
    ],
  );

  const postedSum = BigInt(String(sumRes.rows[0]?.posted_sum ?? "0"));
  const totalMinor = assertPgBigInt(openingBalanceMinor + postedSum, "balance");

  return {
    minor: totalMinor,
    currency,
  };
}
