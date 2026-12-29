import {
  assertIsoDay,
  assertNoCardSecretsInText,
  type Currency,
  type Day,
  DomainError,
  ForbiddenError,
  type Instant,
  normalizeCurrency,
  type Quote,
  type Ratio,
  type SupportedCurrency,
  ValidationError,
} from "@tresorium/core";
import {
  assertAllowedHttpsUrl,
  decimalToRatio,
  reducePositiveRatio,
} from "@tresorium/country-packs/pl/fx";
import { isLosslessNumber, parse as parseLosslessJson } from "lossless-json";
import { type Dispatcher, request as undiciRequest } from "undici";
import { z } from "zod";

export const MARKET_KINDS = ["equity", "crypto", "metal", "goldPL"] as const;
export type MarketKind = (typeof MARKET_KINDS)[number];

export const PRECIOUS_METAL_CODES = ["XAU", "XAG", "XPT", "XPD"] as const;
export type PreciousMetalCode = (typeof PRECIOUS_METAL_CODES)[number];

const PRECIOUS_METAL_SET: ReadonlySet<string> = new Set(PRECIOUS_METAL_CODES);

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_SANITIZED_ERROR_LENGTH = 256;

const SENSITIVE_TEXT_RE =
  /(?:authorization\s*[:=]\s*(?:(?:bearer|basic|digest|apikey|token)\s+)?[^\s,;]+|(?:bearer|apikey)\s+[^\s,;]+|x-cg-demo-api-key\s*[:=]\s*[^\s,;]+|x-api-key\s*[:=]\s*[^\s,;]+|(?:api_key|access_key|apikey|byok_key|token|secret|password)\s*[:=]\s*[^\s,;]+)/gi;
const URL_WITH_QUERY_RE = /https?:\/\/[^\s"'<>?#]+\?[^\s"'<>]+/gi;

export interface MarketQuote extends Quote {
  readonly effectiveDay: Day;
  readonly mic?: string;
  readonly delayedSeconds?: number;
  readonly unit?: string;
  readonly quotingDirection?: "direct" | "direct_pair" | "inverted_from_base";
  readonly midnightBoundaryShifted?: boolean;
  readonly splitAdjusted?: boolean;
  readonly tableNumber?: string | null;
}

export interface MarketHttpResponse {
  readonly status: number;
  readonly text: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
}

export type MarketHttpGet = (
  url: string,
  options?: {
    readonly accept?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<MarketHttpResponse>;

export interface MarketExchangeMeta {
  readonly mic: string;
  readonly exchange: string;
  readonly timezone: string;
  readonly openTime: string;
  readonly closeTime: string;
  readonly defaultCurrency: SupportedCurrency;
  readonly alwaysOpen?: boolean;
}

export const MARKET_EXCHANGES: Readonly<Record<string, MarketExchangeMeta>> =
  Object.freeze({
    XWAR: Object.freeze({
      mic: "XWAR",
      exchange: "GPW",
      timezone: "Europe/Warsaw",
      openTime: "09:00",
      closeTime: "17:05",
      defaultCurrency: "PLN",
    }),
    XNAS: Object.freeze({
      mic: "XNAS",
      exchange: "NASDAQ",
      timezone: "America/New_York",
      openTime: "09:30",
      closeTime: "16:00",
      defaultCurrency: "USD",
    }),
    XNYS: Object.freeze({
      mic: "XNYS",
      exchange: "NYSE",
      timezone: "America/New_York",
      openTime: "09:30",
      closeTime: "16:00",
      defaultCurrency: "USD",
    }),
    XETR: Object.freeze({
      mic: "XETR",
      exchange: "XETR",
      timezone: "Europe/Berlin",
      openTime: "09:00",
      closeTime: "17:30",
      defaultCurrency: "EUR",
    }),
    XLON: Object.freeze({
      mic: "XLON",
      exchange: "LSE",
      timezone: "Europe/London",
      openTime: "08:00",
      closeTime: "16:30",
      defaultCurrency: "GBP",
    }),
    XPAR: Object.freeze({
      mic: "XPAR",
      exchange: "EURONEXT",
      timezone: "Europe/Paris",
      openTime: "09:00",
      closeTime: "17:30",
      defaultCurrency: "EUR",
    }),
    CRYPTO: Object.freeze({
      mic: "CRYPTO",
      exchange: "CRYPTO",
      timezone: "UTC",
      openTime: "00:00",
      closeTime: "23:59",
      defaultCurrency: "USD",
      alwaysOpen: true,
    }),
  });

const EXCHANGE_ALIAS_TO_MIC: Readonly<Record<string, string>> = Object.freeze({
  XWAR: "XWAR",
  GPW: "XWAR",
  WSE: "XWAR",
  WARSAW: "XWAR",
  XNAS: "XNAS",
  XNGS: "XNAS",
  NASDAQ: "XNAS",
  XNYS: "XNYS",
  NYSE: "XNYS",
  XETR: "XETR",
  XETRA: "XETR",
  FWB: "XETR",
  XLON: "XLON",
  LSE: "XLON",
  XPAR: "XPAR",
  EPA: "XPAR",
  EURONEXT: "XPAR",
});

export function resolveMarketExchange(
  exchangeOrMic: string,
): MarketExchangeMeta {
  if (typeof exchangeOrMic !== "string" || exchangeOrMic.trim().length === 0) {
    throw new ValidationError("Exchange or MIC code must be non-empty", {
      code: "INVALID_MIC",
    });
  }
  const upper = exchangeOrMic.trim().toUpperCase();
  const mappedMic = EXCHANGE_ALIAS_TO_MIC[upper] ?? upper;
  const known = MARKET_EXCHANGES[mappedMic];
  if (known) {
    return known;
  }
  if (!/^[A-Z0-9]{4}$/.test(mappedMic)) {
    throw new ValidationError(`Unsupported market exchange/MIC "${exchangeOrMic}"`, {
      code: "INVALID_MIC",
    });
  }
  return {
    mic: mappedMic,
    exchange: mappedMic,
    timezone: "UTC",
    openTime: "00:00",
    closeTime: "23:59",
    defaultCurrency: "USD",
  };
}

export type MarketInstrumentSpec =
  | {
      readonly kind: "equity";
      readonly symbol: string;
      readonly mic?: string;
      readonly exchange?: string;
    }
  | {
      readonly kind: "crypto";
      readonly id: string;
    }
  | {
      readonly kind: "metal";
      readonly metal: string;
    }
  | {
      readonly kind: "goldPL";
      readonly metal?: "XAU";
    };

export function normalizeCryptoCoinId(rawId: string): string {
  if (typeof rawId !== "string") {
    throw new ValidationError(
      "Crypto instrument requires a canonical CoinGecko coin id",
      { code: "CRYPTO_CANONICAL_ID_REQUIRED" },
    );
  }
  const trimmed = rawId.trim();
  const withoutPrefix = trimmed.startsWith("crypto:")
    ? trimmed.slice("crypto:".length)
    : trimmed;
  assertNoCardSecretsInText(withoutPrefix, "instrument");

  // Reject uppercase tickers ("BTC", "PEPE") or display names with spaces ("Pepe")
  // so two cryptos sharing a symbol or name can NEVER collide.
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(withoutPrefix)) {
    throw new ValidationError(
      `Crypto instrument "${trimmed}" must use a canonical lowercase CoinGecko coin id (e.g. "crypto:bitcoin" or "pepe-2")`,
      { code: "CRYPTO_CANONICAL_ID_REQUIRED" },
    );
  }
  if (withoutPrefix.length > 56) {
    throw new ValidationError("Crypto coin id exceeds 56 characters", {
      code: "INVALID_INSTRUMENT",
    });
  }
  return withoutPrefix;
}

export function normalizeMetalCode(rawMetal: string): PreciousMetalCode {
  if (typeof rawMetal !== "string" || rawMetal.trim().length === 0) {
    throw new ValidationError("Metal code must be non-empty", {
      code: "INVALID_METAL_CODE",
    });
  }
  let cleaned = rawMetal.trim().toUpperCase();
  if (cleaned.startsWith("METAL:")) {
    cleaned = cleaned.slice("METAL:".length);
  } else if (cleaned.startsWith("GOLDPL:")) {
    cleaned = cleaned.slice("GOLDPL:".length);
  }
  if (cleaned.includes("/")) {
    cleaned = cleaned.split("/")[0]!.trim();
  } else if (/^[A-Z]{3}(XAU|XAG|XPT|XPD)$/.test(cleaned)) {
    cleaned = cleaned.slice(3);
  }
  if (!PRECIOUS_METAL_SET.has(cleaned)) {
    throw new ValidationError(
      `Unsupported precious metal "${rawMetal}"; supported codes: ${PRECIOUS_METAL_CODES.join(", ")}`,
      { code: "UNSUPPORTED_METAL_CODE" },
    );
  }
  return cleaned as PreciousMetalCode;
}

export function normalizeEquitySymbol(rawSymbol: string): string {
  if (typeof rawSymbol !== "string" || rawSymbol.trim().length === 0) {
    throw new ValidationError("Equity ticker symbol must be non-empty", {
      code: "INVALID_INSTRUMENT",
    });
  }
  const cleaned = rawSymbol.trim().toUpperCase();
  assertNoCardSecretsInText(cleaned, "instrument");
  if (!/^[A-Z0-9._-]{1,32}$/.test(cleaned)) {
    throw new ValidationError(`Invalid equity symbol "${rawSymbol}"`, {
      code: "INVALID_INSTRUMENT",
    });
  }
  return cleaned;
}

function resolveEquityExchange(exchangeOrMic: string): MarketExchangeMeta {
  const ex = resolveMarketExchange(exchangeOrMic);
  if (ex.mic === "CRYPTO") {
    throw new ValidationError(
      'Equity instrument cannot use "CRYPTO" MIC; use kind="crypto" instead',
      { code: "INVALID_MIC" },
    );
  }
  return ex;
}

/**
 * Builds deterministic collision-free canonical instrument keys (<= 64 chars)
 * separating equities by MIC, cryptos strictly by CoinGecko coin ID, global metals
 * by ISO metal code, and NBP PL gold fixing by `goldPL:XAU`.
 */
export function canonicalMarketInstrumentKey(spec: MarketInstrumentSpec): string {
  switch (spec.kind) {
    case "equity": {
      const exchangeInput = spec.mic ?? spec.exchange;
      if (!exchangeInput || exchangeInput.trim().length === 0) {
        throw new ValidationError(
          "Equity canonical key requires mic or exchange so cross-market tickers never collide",
          { code: "INVALID_MIC" },
        );
      }
      const ex = resolveEquityExchange(exchangeInput);
      const sym = normalizeEquitySymbol(spec.symbol);
      const key = `equity:${ex.mic}:${sym}`;
      if (key.length > 64) {
        throw new ValidationError("Canonical equity key exceeds 64 characters", {
          code: "INVALID_INSTRUMENT",
        });
      }
      return key;
    }
    case "crypto": {
      const id = normalizeCryptoCoinId(spec.id);
      return `crypto:${id}`;
    }
    case "metal": {
      const code = normalizeMetalCode(spec.metal);
      return `metal:${code}`;
    }
    case "goldPL": {
      const code = spec.metal ? normalizeMetalCode(spec.metal) : "XAU";
      if (code !== "XAU") {
        throw new ValidationError("NBP goldPL only supports XAU", {
          code: "UNSUPPORTED_METAL_CODE",
        });
      }
      return "goldPL:XAU";
    }
    default: {
      throw new ValidationError(`Unsupported market kind "${String((spec as { kind?: unknown }).kind)}"`, {
        code: "INVALID_MARKET_KIND",
      });
    }
  }
}

export function parseCanonicalMarketKey(
  rawInstrument: string,
  fallbackKind?: MarketKind,
  fallbackMic?: string,
): {
  readonly kind: MarketKind;
  readonly canonicalInstrument: string;
  readonly mic: string;
  readonly symbolOrId: string;
} {
  if (typeof rawInstrument !== "string" || rawInstrument.trim().length === 0) {
    throw new ValidationError("Instrument must be a non-empty string", {
      code: "INVALID_INSTRUMENT",
    });
  }
  const trimmed = rawInstrument.trim();
  const lower = trimmed.toLowerCase();
  assertNoCardSecretsInText(trimmed, "instrument");

  if (lower.startsWith("equity:")) {
    const rest = trimmed.slice("equity:".length);
    const parts = rest.split(":");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ValidationError(`Invalid canonical equity key "${trimmed}"`, {
        code: "INVALID_INSTRUMENT",
      });
    }
    const ex = resolveEquityExchange(parts[0]);
    const sym = normalizeEquitySymbol(parts[1]);
    const canonical = `equity:${ex.mic}:${sym}`;
    if (canonical.length > 64) {
      throw new ValidationError("Canonical equity key exceeds 64 characters", {
        code: "INVALID_INSTRUMENT",
      });
    }
    return { kind: "equity", canonicalInstrument: canonical, mic: ex.mic, symbolOrId: sym };
  }

  if (lower.startsWith("crypto:")) {
    const id = normalizeCryptoCoinId(trimmed.slice("crypto:".length));
    return {
      kind: "crypto",
      canonicalInstrument: `crypto:${id}`,
      mic: "CRYPTO",
      symbolOrId: id,
    };
  }

  if (lower.startsWith("metal:")) {
    const metal = normalizeMetalCode(trimmed.slice("metal:".length));
    return {
      kind: "metal",
      canonicalInstrument: `metal:${metal}`,
      mic: "",
      symbolOrId: metal,
    };
  }

  if (lower.startsWith("goldpl:")) {
    const metal = normalizeMetalCode(trimmed.slice("goldpl:".length));
    if (metal !== "XAU") {
      throw new ValidationError("NBP goldPL only supports XAU", {
        code: "UNSUPPORTED_METAL_CODE",
      });
    }
    return {
      kind: "goldPL",
      canonicalInstrument: "goldPL:XAU",
      mic: "",
      symbolOrId: "XAU",
    };
  }

  if (fallbackKind === "equity") {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      const exPart = trimmed.slice(0, colonIdx);
      const symPart = trimmed.slice(colonIdx + 1);
      const ex = resolveEquityExchange(exPart);
      const sym = normalizeEquitySymbol(symPart);
      const canonical = `equity:${ex.mic}:${sym}`;
      if (canonical.length > 64) {
        throw new ValidationError("Canonical equity key exceeds 64 characters", {
          code: "INVALID_INSTRUMENT",
        });
      }
      return {
        kind: "equity",
        canonicalInstrument: canonical,
        mic: ex.mic,
        symbolOrId: sym,
      };
    }
    if (!fallbackMic || fallbackMic.trim().length === 0) {
      throw new ValidationError(
        `Equity instrument "${trimmed}" requires an exchange or MIC code`,
        { code: "INVALID_MIC" },
      );
    }
    const ex = resolveEquityExchange(fallbackMic);
    const sym = normalizeEquitySymbol(trimmed);
    const canonical = `equity:${ex.mic}:${sym}`;
    if (canonical.length > 64) {
      throw new ValidationError("Canonical equity key exceeds 64 characters", {
        code: "INVALID_INSTRUMENT",
      });
    }
    return {
      kind: "equity",
      canonicalInstrument: canonical,
      mic: ex.mic,
      symbolOrId: sym,
    };
  }

  if (fallbackKind === "crypto") {
    const id = normalizeCryptoCoinId(trimmed);
    return {
      kind: "crypto",
      canonicalInstrument: `crypto:${id}`,
      mic: "CRYPTO",
      symbolOrId: id,
    };
  }

  if (fallbackKind === "metal") {
    const metal = normalizeMetalCode(trimmed);
    return {
      kind: "metal",
      canonicalInstrument: `metal:${metal}`,
      mic: "",
      symbolOrId: metal,
    };
  }

  if (fallbackKind === "goldPL") {
    const upper = trimmed.toUpperCase();
    if (upper !== "XAU" && upper !== "GOLD") {
      throw new ValidationError("NBP goldPL only supports XAU", {
        code: "UNSUPPORTED_METAL_CODE",
      });
    }
    return {
      kind: "goldPL",
      canonicalInstrument: "goldPL:XAU",
      mic: "",
      symbolOrId: "XAU",
    };
  }

  throw new ValidationError(`Unable to determine market kind for "${trimmed}"`, {
    code: "INVALID_INSTRUMENT",
  });
}

export function redactMarketUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.replace(/[?#].*$/, "");
  }
}

export function sanitizeMarketErrorText(
  err: unknown,
  maxLength = MAX_SANITIZED_ERROR_LENGTH,
  extraSecrets: readonly string[] = [],
): string {
  let raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Market data provider request failed";

  for (const secret of extraSecrets) {
    if (secret && secret.length > 0 && raw.includes(secret)) {
      raw = raw.split(secret).join("[redacted]");
    }
  }

  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(URL_WITH_QUERY_RE, (match) => redactMarketUrl(match))
    .replace(SENSITIVE_TEXT_RE, "[redacted]")
    .trim();

  return (cleaned || "Market data provider request failed").slice(0, maxLength);
}

export class MarketEntitlementError extends ForbiddenError {
  readonly instrument: string;
  readonly mic: string;
  readonly source: string;
  readonly httpStatus: number;

  constructor(
    message: string,
    details: {
      readonly instrument: string;
      readonly mic: string;
      readonly source: string;
      readonly httpStatus?: number;
      readonly cause?: unknown;
    },
  ) {
    super(sanitizeMarketErrorText(message), {
      code: "QUOTE_ENTITLEMENT_MISSING",
      cause: details.cause,
    });
    this.instrument = details.instrument;
    this.mic = details.mic;
    this.source = details.source;
    this.httpStatus = details.httpStatus ?? 403;
  }
}

export class MarketRateLimitError extends DomainError {
  readonly retryAfterSeconds?: number;
  readonly source: string;

  constructor(
    message: string,
    details: {
      readonly source: string;
      readonly retryAfterSeconds?: number;
      readonly url?: string;
    },
  ) {
    super(sanitizeMarketErrorText(message), {
      statusCode: 429,
      code: "MARKET_RATE_LIMITED",
      details: {
        source: details.source,
        ...(details.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: details.retryAfterSeconds }
          : {}),
        ...(details.url ? { url: redactMarketUrl(details.url) } : {}),
      },
    });
    this.source = details.source;
    if (details.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = details.retryAfterSeconds;
    }
  }
}

export class MarketTimeoutError extends DomainError {
  readonly source: string;

  constructor(
    message: string,
    details: {
      readonly source: string;
      readonly url?: string;
    },
  ) {
    super(sanitizeMarketErrorText(message), {
      statusCode: 504,
      code: "MARKET_PROVIDER_TIMEOUT",
      details: {
        source: details.source,
        ...(details.url ? { url: redactMarketUrl(details.url) } : {}),
      },
    });
    this.source = details.source;
  }
}

export class RawPriceGapError extends DomainError {
  readonly instrument: string;
  readonly mic: string;
  readonly gapDays: readonly Day[];
  readonly splitAdjustmentDetected: boolean;

  constructor(
    message: string,
    details: {
      readonly instrument: string;
      readonly mic: string;
      readonly gapDays: readonly Day[];
      readonly splitAdjustmentDetected: boolean;
    },
  ) {
    super(sanitizeMarketErrorText(message), {
      statusCode: 422,
      code: "RAW_PRICE_GAP",
      details: {
        instrument: details.instrument,
        mic: details.mic,
        gapDays: [...details.gapDays],
        splitAdjustmentDetected: details.splitAdjustmentDetected,
      },
    });
    this.instrument = details.instrument;
    this.mic = details.mic;
    this.gapDays = [...details.gapDays];
    this.splitAdjustmentDetected = details.splitAdjustmentDetected;
  }
}

export function parseRetryAfterSeconds(
  headers?: Readonly<Record<string, string | string[] | undefined>>,
  nowMs = Date.now(),
): number | undefined {
  if (!headers) return undefined;
  let rawValue: string | undefined;
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === "retry-after") {
      rawValue = Array.isArray(val) ? val[0] : val;
      break;
    }
  }
  if (!rawValue) return undefined;
  const trimmed = rawValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(secs) && secs >= 0 ? secs : undefined;
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, Math.ceil((parsedDateMs - nowMs) / 1000));
  }
  return undefined;
}

function isTimeoutErrorLike(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown; message?: unknown };
  if (
    rec.name === "TimeoutError" ||
    rec.name === "AbortError" ||
    rec.code === "UND_ERR_HEADERS_TIMEOUT" ||
    rec.code === "UND_ERR_BODY_TIMEOUT" ||
    rec.code === "ABORT_ERR"
  ) {
    return true;
  }
  return false;
}

export function createMarketHttpGet(options: {
  readonly source: string;
  readonly allowedHosts: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly userAgent?: string;
}): MarketHttpGet {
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

    try {
      const response = await undiciRequest(validatedUrl, {
        method: "GET",
        headers: {
          accept: reqOptions?.accept ?? "application/json",
          "user-agent": options.userAgent ?? "Tresorium-Market/1.0",
          ...(reqOptions?.headers ?? {}),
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
              `Market provider response exceeded ${maxResponseBytes} byte limit`,
              {
                statusCode: 502,
                code: "MARKET_RESPONSE_TOO_LARGE",
                details: {
                  source: options.source,
                  url: redactMarketUrl(url),
                },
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
        headers: response.headers,
      };
    } catch (err) {
      if (err instanceof DomainError) {
        throw err;
      }
      if (isTimeoutErrorLike(err)) {
        throw new MarketTimeoutError(
          `${options.source} request timed out after ${timeoutMs}ms`,
          { source: options.source, url },
        );
      }
      throw new DomainError(
        `${options.source} network request failed: ${sanitizeMarketErrorText(err)}`,
        {
          statusCode: 502,
          code: "MARKET_HTTP_ERROR",
          details: { source: options.source, url: redactMarketUrl(url) },
        },
      );
    }
  };
}

export const LosslessPositiveDecimalTextSchema = z.preprocess(
  (val) => {
    if (isLosslessNumber(val)) return val.value;
    if (typeof val === "string") return val.trim();
    return val;
  },
  z
    .string()
    .min(1)
    .max(128)
    .refine((text) => {
      try {
        decimalToRatio(text);
        return true;
      } catch {
        return false;
      }
    }, "Expected strictly positive decimal value"),
);

export const LosslessPositiveRatioSchema =
  LosslessPositiveDecimalTextSchema.transform((text) => decimalToRatio(text));

export const LosslessIntegerSchema = z.preprocess(
  (val) => {
    if (isLosslessNumber(val)) return val.value;
    if (typeof val === "number" && Number.isSafeInteger(val)) {
      return String(val);
    }
    if (typeof val === "string") return val.trim();
    return val;
  },
  z
    .string()
    .regex(/^-?\d+$/, "Expected base-10 integer")
    .transform((text) => {
      const parsed = Number.parseInt(text, 10);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error("Integer outside safe range");
      }
      return parsed;
    }),
);

export const LosslessOptionalPositiveDecimalSchema = z.preprocess(
  (val) => {
    if (val === undefined || val === null || val === "") return undefined;
    if (isLosslessNumber(val)) return val.value;
    if (typeof val === "string") return val.trim();
    return val;
  },
  z
    .string()
    .min(1)
    .max(128)
    .refine((text) => {
      try {
        decimalToRatio(text);
        return true;
      } catch {
        return false;
      }
    }, "Expected strictly positive decimal value")
    .optional(),
);

export function parseLosslessJsonText(
  rawText: string,
  source: string,
  errorCode: string,
  extraSecrets: readonly string[] = [],
): unknown {
  try {
    return parseLosslessJson(rawText);
  } catch (err) {
    throw new DomainError(
      `Invalid JSON payload from ${source}: ${sanitizeMarketErrorText(err, 128, extraSecrets)}`,
      {
        statusCode: 502,
        code: errorCode,
      },
    );
  }
}

export function validateLosslessDto<T>(
  parsed: unknown,
  schema: z.ZodType<T>,
  source: string,
  errorCode: string,
  extraSecrets: readonly string[] = [],
): T {
  const res = schema.safeParse(parsed);
  if (!res.success) {
    const firstIssue = res.error.issues[0];
    const msg = firstIssue
      ? `${firstIssue.path.join(".") || "root"}: ${firstIssue.message}`
      : "Schema mismatch";
    throw new DomainError(
      `Invalid DTO payload from ${source}: ${sanitizeMarketErrorText(msg, 160, extraSecrets)}`,
      {
        statusCode: 502,
        code: errorCode,
      },
    );
  }
  return res.data;
}

export function localDayCloseToInstant(
  day: Day,
  closeTime: string,
  timeZone: string,
): Instant {
  const validDay = assertIsoDay(day);
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(closeTime.trim());
  if (!timeMatch) {
    throw new ValidationError(`Invalid close time "${closeTime}"`, {
      code: "INVALID_MARKET_TIME",
    });
  }
  const hh = timeMatch[1]!;
  const mm = timeMatch[2]!;
  const ss = timeMatch[3] ?? "00";
  const zdt = Temporal.PlainDateTime.from(
    `${validDay}T${hh}:${mm}:${ss}`,
  ).toZonedDateTime(timeZone);
  return new Date(zdt.toInstant().epochMilliseconds).toISOString();
}

export function unixSecondsToInstant(seconds: number): Instant {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new ValidationError(`Invalid Unix timestamp "${seconds}"`, {
      code: "INVALID_QUOTE_TIMESTAMP",
    });
  }
  return new Date(seconds * 1000).toISOString();
}

export function addIsoDays(day: Day, deltaDays: number): Day {
  return Temporal.PlainDate.from(assertIsoDay(day))
    .add({ days: deltaDays })
    .toString();
}

/**
 * Formats a strictly positive rational `Ratio` as an exact decimal string
 * using pure `bigint` long division (never touching IEEE-754 `number`).
 */
export function formatRatioDecimal(ratio: Ratio, maxDecimals = 24): string {
  const reduced = reducePositiveRatio(ratio.n, ratio.d);
  const intPart = reduced.n / reduced.d;
  let rem = reduced.n % reduced.d;
  if (rem === 0n) {
    return intPart.toString(10);
  }
  const digits: string[] = [];
  for (let i = 0; i < maxDecimals && rem !== 0n; i += 1) {
    rem *= 10n;
    const digit = rem / reduced.d;
    digits.push(digit.toString(10));
    rem %= reduced.d;
  }
  while (digits.length > 0 && digits[digits.length - 1] === "0") {
    digits.pop();
  }
  return digits.length > 0
    ? `${intPart.toString(10)}.${digits.join("")}`
    : intPart.toString(10);
}

export function assertValidCurrencyMatch(
  actual: string | undefined,
  expected: Currency,
  source: string,
): SupportedCurrency {
  const normalizedExpected = normalizeCurrency(expected);
  if (actual === undefined) {
    return normalizedExpected;
  }
  const normalizedActual = normalizeCurrency(actual);
  if (normalizedActual !== normalizedExpected) {
    throw new ValidationError(
      `${source} currency "${normalizedActual}" does not match requested currency "${normalizedExpected}"`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  return normalizedExpected;
}
