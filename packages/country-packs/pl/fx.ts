import {
  assertIsoDay,
  type Currency,
  type Day,
  DomainError,
  type Instant,
  normalizeCurrency,
  type PriceProvider,
  type Quote,
  type QuoteBasis,
  type Ratio,
  type SupportedCurrency,
  ValidationError,
} from "@tresorium/core";
import { isLosslessNumber, parse as parseLosslessJson } from "lossless-json";
import { type Dispatcher, request as undiciRequest } from "undici";

export const NBP_API_ORIGIN = "https://api.nbp.pl" as const;
export const NBP_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "api.nbp.pl",
]);
export const NBP_MAX_RANGE_DAYS = 93 as const;
export const NBP_TABLE_A_SOURCE = "nbp:a" as const;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_PG_NUMERIC_DIGITS = 78;
const MAX_DECIMAL_SIGNIFICAND_DIGITS = 60;
const MAX_DECIMAL_EXPONENT_ABS = 30;
const STRICT_POSITIVE_DECIMAL_RE =
  /^\+?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

export interface FxQuote extends Quote {
  readonly effectiveDay: Day;
  readonly tableNumber: string | null;
}

export interface HttpResponse {
  readonly status: number;
  readonly text: string;
}

export type HttpGet = (
  url: string,
  options?: {
    readonly accept?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<HttpResponse>;

export interface NbpDateChunk {
  readonly from: Day;
  readonly to: Day;
}

export interface NbpTableAProviderOptions {
  readonly baseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly httpGet?: HttpGet;
  readonly now?: () => Instant;
}

interface ParsedNbpTable {
  readonly table: "A";
  readonly no: string;
  readonly effectiveDate: Day;
  readonly rates: ReadonlyMap<string, Ratio>;
}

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
 * Converts a canonical positive decimal string (optionally in bounded scientific
 * notation) directly into an exact reduced `Ratio` without touching IEEE-754 `Number`.
 */
export function decimalToRatio(text: string): Ratio {
  if (typeof text !== "string") {
    throw new ValidationError("FX decimal rate must be a string", {
      code: "INVALID_FX_RATE",
    });
  }
  const trimmed = text.trim();
  const preview = trimmed.length > 64 ? `${trimmed.slice(0, 64)}…` : trimmed;
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new ValidationError(`Invalid FX decimal rate: "${preview}"`, {
      code: "INVALID_FX_RATE",
    });
  }

  const match = STRICT_POSITIVE_DECIMAL_RE.exec(trimmed);
  if (!match) {
    throw new ValidationError(`Invalid FX decimal rate: "${preview}"`, {
      code: "INVALID_FX_RATE",
    });
  }

  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  const expText = match[3];

  let exponent = 0;
  if (expText !== undefined) {
    const parsedExp = Number.parseInt(expText, 10);
    if (
      !Number.isSafeInteger(parsedExp) ||
      Math.abs(parsedExp) > MAX_DECIMAL_EXPONENT_ABS
    ) {
      throw new ValidationError(
        `FX decimal rate exponent out of allowed range: "${preview}"`,
        { code: "INVALID_FX_RATE" },
      );
    }
    exponent = parsedExp;
  }

  const rawDigits = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (rawDigits.length === 0) {
    throw new ValidationError("FX decimal rate must be strictly positive", {
      code: "INVALID_FX_RATE",
    });
  }
  if (rawDigits.length > MAX_DECIMAL_SIGNIFICAND_DIGITS) {
    throw new ValidationError(
      `FX decimal rate exceeds maximum ${MAX_DECIMAL_SIGNIFICAND_DIGITS} significant digits`,
      { code: "INVALID_FX_RATE" },
    );
  }

  const netScale = fracPart.length - exponent;
  if (Math.abs(netScale) > MAX_PG_NUMERIC_DIGITS - 1) {
    throw new ValidationError(
      "FX decimal rate scale exceeds PostgreSQL numeric(78,0) bounds",
      { code: "INVALID_FX_RATE" },
    );
  }

  const digitsBigInt = BigInt(rawDigits);
  if (netScale >= 0) {
    return reducePositiveRatio(digitsBigInt, 10n ** BigInt(netScale));
  }
  return reducePositiveRatio(digitsBigInt * 10n ** BigInt(-netScale), 1n);
}

export function invertRatio(ratio: Ratio): Ratio {
  return reducePositiveRatio(ratio.d, ratio.n);
}

export function divideRatios(numerator: Ratio, denominator: Ratio): Ratio {
  if (
    numerator.n <= 0n ||
    numerator.d <= 0n ||
    denominator.n <= 0n ||
    denominator.d <= 0n
  ) {
    throw new RangeError("FX ratios must be strictly positive");
  }
  return reducePositiveRatio(
    numerator.n * denominator.d,
    numerator.d * denominator.n,
  );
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
 * Validates that an outbound provider URL uses HTTPS and points exclusively
 * to an explicitly allowlisted host without embedded credentials.
 */
export function assertAllowedHttpsUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string>,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new ValidationError(`Invalid provider URL: "${rawUrl}"`, {
      code: "INVALID_PROVIDER_URL",
      cause,
    });
  }
  if (parsed.protocol !== "https:") {
    throw new ValidationError(
      `Provider URL must use HTTPS protocol: "${parsed.origin}"`,
      { code: "DISALLOWED_PROVIDER_PROTOCOL" },
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ValidationError("Provider URL must not include credentials", {
      code: "DISALLOWED_PROVIDER_URL",
    });
  }
  if (parsed.port !== "") {
    throw new ValidationError(
      `Provider URL must use default HTTPS port 443: "${parsed.origin}"`,
      { code: "DISALLOWED_PROVIDER_PORT" },
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new ValidationError(
      `Provider host "${host}" is not in the configured allowlist`,
      { code: "DISALLOWED_PROVIDER_HOST" },
    );
  }
  return parsed;
}

/**
 * Controlled Undici HTTP GET wrapper enforcing strict HTTPS host allowlist,
 * explicit timeouts, no implicit redirects, and bounded response size.
 */
export function createUndiciHttpGet(options: {
  readonly allowedHosts: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
}): HttpGet {
  const allowedHostSet = new Set(
    options.allowedHosts.map((h) => h.trim().toLowerCase()),
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ValidationError("timeoutMs must be a positive safe integer", {
      code: "INVALID_TIMEOUT",
    });
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new ValidationError(
      "maxResponseBytes must be a positive safe integer",
      { code: "INVALID_MAX_RESPONSE_BYTES" },
    );
  }

  return async (url, reqOptions) => {
    const validatedUrl = assertAllowedHttpsUrl(url, allowedHostSet);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = reqOptions?.signal
      ? AbortSignal.any([reqOptions.signal, timeoutSignal])
      : timeoutSignal;

    const response = await undiciRequest(validatedUrl, {
      method: "GET",
      headers: {
        accept: reqOptions?.accept ?? "application/json",
        "user-agent": "Tresorium-FX/1.0",
      },
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal,
      ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const rawChunk of response.body) {
        const buf = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > maxResponseBytes) {
          response.body.destroy();
          throw new DomainError(
            `FX provider response exceeded ${maxResponseBytes} byte limit`,
            {
              statusCode: 502,
              code: "FX_RESPONSE_TOO_LARGE",
            },
          );
        }
        chunks.push(buf);
      }
    } catch (err) {
      response.body.destroy();
      throw err;
    }

    return {
      status: response.statusCode,
      text: Buffer.concat(chunks, totalBytes).toString("utf8"),
    };
  };
}

/**
 * Splits an inclusive ISO date range `[from, to]` into contiguous chunks of
 * at most `maxDays` calendar days (NBP Table A enforces <= 93 days per call)
 * using Node 26 native `Temporal.PlainDate`.
 */
export function splitNbpDateRange(
  from: Day,
  to: Day,
  maxDays: number = NBP_MAX_RANGE_DAYS,
): NbpDateChunk[] {
  const startDay = assertIsoDay(from);
  const endDay = assertIsoDay(to);
  if (
    !Number.isSafeInteger(maxDays) ||
    maxDays < 1 ||
    maxDays > NBP_MAX_RANGE_DAYS
  ) {
    throw new ValidationError(
      `NBP date chunk size must be an integer between 1 and ${NBP_MAX_RANGE_DAYS}`,
      { code: "INVALID_DATE_RANGE" },
    );
  }

  const start = Temporal.PlainDate.from(startDay);
  const end = Temporal.PlainDate.from(endDay);
  if (Temporal.PlainDate.compare(start, end) > 0) {
    throw new ValidationError(
      `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }

  const chunks: NbpDateChunk[] = [];
  let cursor = start;
  while (Temporal.PlainDate.compare(cursor, end) <= 0) {
    const candidateEnd = cursor.add({ days: maxDays - 1 });
    const chunkEnd =
      Temporal.PlainDate.compare(candidateEnd, end) <= 0 ? candidateEnd : end;
    chunks.push({
      from: cursor.toString(),
      to: chunkEnd.toString(),
    });
    cursor = chunkEnd.add({ days: 1 });
  }
  return chunks;
}

function extractLosslessDecimalString(value: unknown, field: string): string {
  if (isLosslessNumber(value)) {
    return value.value;
  }
  if (typeof value === "string") {
    return value;
  }
  throw new DomainError(
    `Expected lossless JSON numeric value for NBP field "${field}"`,
    { statusCode: 502, code: "INVALID_NBP_PAYLOAD" },
  );
}

function parseNbpTablesJson(rawJson: string): ParsedNbpTable[] {
  let parsed: unknown;
  try {
    parsed = parseLosslessJson(rawJson);
  } catch (cause) {
    throw new DomainError("Failed to parse NBP Table A JSON response", {
      statusCode: 502,
      code: "INVALID_NBP_PAYLOAD",
      cause,
    });
  }

  if (!Array.isArray(parsed)) {
    throw new DomainError("NBP Table A response must be a JSON array", {
      statusCode: 502,
      code: "INVALID_NBP_PAYLOAD",
    });
  }

  const tables: ParsedNbpTable[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new DomainError("NBP Table A entry must be an object", {
        statusCode: 502,
        code: "INVALID_NBP_PAYLOAD",
      });
    }
    const obj = item as Record<string, unknown>;
    const tableCode =
      typeof obj.table === "string" ? obj.table.trim().toUpperCase() : "";
    if (tableCode !== "A") {
      throw new DomainError(
        `Unexpected NBP table type "${String(obj.table)}"; expected "A"`,
        { statusCode: 502, code: "INVALID_NBP_PAYLOAD" },
      );
    }
    if (typeof obj.no !== "string" || obj.no.trim().length === 0) {
      throw new DomainError("NBP Table A entry is missing table number 'no'", {
        statusCode: 502,
        code: "INVALID_NBP_PAYLOAD",
      });
    }
    if (typeof obj.effectiveDate !== "string") {
      throw new DomainError(
        "NBP Table A entry is missing string 'effectiveDate'",
        { statusCode: 502, code: "INVALID_NBP_PAYLOAD" },
      );
    }
    let effectiveDate: Day;
    try {
      effectiveDate = assertIsoDay(obj.effectiveDate.trim());
    } catch (cause) {
      throw new DomainError(
        `Invalid NBP Table A effectiveDate "${obj.effectiveDate}" in table ${obj.no}`,
        { statusCode: 502, code: "INVALID_NBP_PAYLOAD", cause },
      );
    }
    if (!Array.isArray(obj.rates)) {
      throw new DomainError("NBP Table A entry is missing 'rates' array", {
        statusCode: 502,
        code: "INVALID_NBP_PAYLOAD",
      });
    }

    const rates = new Map<string, Ratio>();
    for (const rawRate of obj.rates) {
      if (!rawRate || typeof rawRate !== "object" || Array.isArray(rawRate)) {
        throw new DomainError("NBP Table A rate entry must be an object", {
          statusCode: 502,
          code: "INVALID_NBP_PAYLOAD",
        });
      }
      const rateObj = rawRate as Record<string, unknown>;
      if (typeof rateObj.code !== "string") {
        throw new DomainError("NBP Table A rate entry is missing 'code'", {
          statusCode: 502,
          code: "INVALID_NBP_PAYLOAD",
        });
      }
      const code = rateObj.code.trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(code)) {
        throw new DomainError(
          `Invalid NBP currency code "${rateObj.code}" in table ${obj.no}`,
          { statusCode: 502, code: "INVALID_NBP_PAYLOAD" },
        );
      }
      let midRatio: Ratio;
      try {
        const midText = extractLosslessDecimalString(rateObj.mid, "mid");
        midRatio = decimalToRatio(midText);
      } catch (cause) {
        if (cause instanceof DomainError && cause.statusCode === 502) {
          throw cause;
        }
        throw new DomainError(
          `Invalid NBP Table A mid rate for "${code}" in table ${obj.no}`,
          { statusCode: 502, code: "INVALID_NBP_PAYLOAD", cause },
        );
      }
      rates.set(code, midRatio);
    }

    tables.push({
      table: "A",
      no: obj.no.trim(),
      effectiveDate,
      rates,
    });
  }

  return tables;
}

function buildQuoteFromTable(
  table: ParsedNbpTable,
  from: SupportedCurrency,
  to: SupportedCurrency,
  at: Instant,
  basis: QuoteBasis,
): FxQuote | null {
  let value: Ratio;

  if (from === to) {
    value = { n: 1n, d: 1n };
  } else if (to === "PLN") {
    const midFrom = table.rates.get(from);
    if (!midFrom) return null;
    value = midFrom;
  } else if (from === "PLN") {
    const midTo = table.rates.get(to);
    if (!midTo) return null;
    value = invertRatio(midTo);
  } else {
    // Cross-rate computed strictly from the same effectiveDate Table A publication
    const midFrom = table.rates.get(from);
    const midTo = table.rates.get(to);
    if (!midFrom || !midTo) return null;
    value = divideRatios(midFrom, midTo);
  }

  return {
    instrument: `${from}/${to}`,
    currency: to,
    value,
    at,
    source: NBP_TABLE_A_SOURCE,
    basis,
    effectiveDay: table.effectiveDate,
    tableNumber: table.no,
  };
}

/**
 * National Bank of Poland (NBP) Table A average exchange rate provider.
 *
 * - Batches historical range queries in <=93-day chunks using Temporal.PlainDate.
 * - Parses JSON through `lossless-json` so decimal digits convert directly to exact `Ratio`.
 * - Computes cross-rates strictly from the same `effectiveDate` Table A publication.
 * - Handles NBP HTTP 404 ("Brak danych") cleanly as an empty result set.
 */
export class NbpTableAProvider implements PriceProvider {
  readonly id = "nbp-table-a" as const;
  readonly version = "1.0.0" as const;
  readonly source = NBP_TABLE_A_SOURCE;

  private readonly baseUrl: string;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly httpGet: HttpGet;
  private readonly now: () => Instant;

  constructor(options: NbpTableAProviderOptions = {}) {
    const allowedList = options.allowedHosts ?? NBP_ALLOWED_HOSTS;
    this.allowedHosts = new Set(allowedList.map((h) => h.trim().toLowerCase()));
    const validatedOrigin = assertAllowedHttpsUrl(
      options.baseUrl ?? NBP_API_ORIGIN,
      this.allowedHosts,
    );
    this.baseUrl = validatedOrigin.origin;
    this.now = options.now ?? (() => new Date().toISOString());
    this.httpGet =
      options.httpGet ??
      createUndiciHttpGet({
        allowedHosts: [...this.allowedHosts],
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  private async fetchTables(url: string): Promise<ParsedNbpTable[]> {
    assertAllowedHttpsUrl(url, this.allowedHosts);
    const res = await this.httpGet(url, { accept: "application/json" });
    if (res.status === 404) {
      return [];
    }
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError(
        `NBP Table A request failed with HTTP ${res.status}`,
        {
          statusCode: 502,
          code: "NBP_HTTP_ERROR",
          details: { status: res.status, url },
        },
      );
    }
    return parseNbpTablesJson(res.text);
  }

  async spot(instrument: string, currency: Currency): Promise<FxQuote> {
    const { from, to } = parseFxInstrument(instrument, currency);
    const currentInstant = this.now();
    if (from === to) {
      return {
        instrument: `${from}/${to}`,
        currency: to,
        value: { n: 1n, d: 1n },
        at: currentInstant,
        source: "identity",
        basis: "fixing",
        effectiveDay: assertIsoDay(currentInstant.slice(0, 10)),
        tableNumber: null,
      };
    }

    const url = `${this.baseUrl}/api/exchangerates/tables/a/?format=json`;
    const tables = await this.fetchTables(url);
    const sortedDesc = [...tables].sort((a, b) =>
      b.effectiveDate.localeCompare(a.effectiveDate),
    );
    for (const table of sortedDesc) {
      const quote = buildQuoteFromTable(
        table,
        from,
        to,
        currentInstant,
        "fixing",
      );
      if (quote) {
        return quote;
      }
    }

    throw new DomainError(
      `MISSING_FIX: NBP Table A latest publication does not contain ${from}/${to}`,
      {
        statusCode: 422,
        code: "MISSING_FIX",
        details: { source: this.source, from, to },
      },
    );
  }

  async history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<FxQuote[]> {
    const { from: fromCcy, to: toCcy } = parseFxInstrument(
      instrument,
      currency,
    );
    const startDay = assertIsoDay(from);
    const endDay = assertIsoDay(to);
    const chunks = splitNbpDateRange(startDay, endDay);

    const byDay = new Map<Day, FxQuote>();
    for (const chunk of chunks) {
      const url = `${this.baseUrl}/api/exchangerates/tables/a/${chunk.from}/${chunk.to}/?format=json`;
      const tables = await this.fetchTables(url);
      for (const table of tables) {
        if (table.effectiveDate < startDay || table.effectiveDate > endDay) {
          continue;
        }
        const quote = buildQuoteFromTable(
          table,
          fromCcy,
          toCcy,
          `${table.effectiveDate}T12:00:00.000Z`,
          "fixing",
        );
        if (quote) {
          byDay.set(quote.effectiveDay, quote);
        }
      }
    }

    return [...byDay.values()].sort((a, b) =>
      a.effectiveDay.localeCompare(b.effectiveDay),
    );
  }
}
