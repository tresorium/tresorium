import {
  assertIsoDay,
  type Currency,
  type Day,
  DomainError,
  ForbiddenError,
  type Instant,
  normalizeCurrency,
  type PriceProvider,
  type QuoteBasis,
  ValidationError,
} from "@tresorium/core";
import { decimalToRatio } from "@tresorium/country-packs/pl/fx";
import { isLosslessNumber } from "lossless-json";
import { type Dispatcher } from "undici";
import { z } from "zod";
import {
  addIsoDays,
  createMarketHttpGet,
  LosslessIntegerSchema,
  LosslessPositiveDecimalTextSchema,
  MarketEntitlementError,
  type MarketHttpGet,
  type MarketQuote,
  MarketRateLimitError,
  parseCanonicalMarketKey,
  parseLosslessJsonText,
  parseRetryAfterSeconds,
  redactMarketUrl,
  sanitizeMarketErrorText,
  unixSecondsToInstant,
  validateLosslessDto,
} from "./marketShared.js";

export const COINGECKO_API_ORIGIN = "https://api.coingecko.com" as const;
export const COINGECKO_PRO_API_ORIGIN = "https://pro-api.coingecko.com" as const;
export const COINGECKO_DEMO_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "api.coingecko.com",
]);
export const COINGECKO_PRO_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "pro-api.coingecko.com",
]);
export const COINGECKO_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "api.coingecko.com",
  "pro-api.coingecko.com",
]);
export const COINGECKO_SOURCE = "coingecko" as const;
export const COINGECKO_DEMO_MAX_LOOKBACK_DAYS = 365 as const;

export type CoinGeckoTier = "demo" | "pro";

export interface CoinGeckoProviderOptions {
  readonly apiKey?: string;
  readonly tier?: CoinGeckoTier;
  readonly maxLookbackDays?: number | null;
  readonly baseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly httpGet?: MarketHttpGet;
  readonly now?: () => Instant;
  readonly licenseTier?: string;
  readonly delayedSeconds?: number;
  readonly requireApiKey?: boolean;
}

export class CryptoHistoryRangeError extends ForbiddenError {
  readonly maxLookbackDays: number;
  readonly requestedFrom: Day;
  readonly source: string;

  constructor(
    message: string,
    details: {
      readonly maxLookbackDays: number;
      readonly requestedFrom: Day;
      readonly source: string;
    },
  ) {
    super(sanitizeMarketErrorText(message), {
      code: "HISTORY_RANGE_EXCEEDED",
    });
    this.maxLookbackDays = details.maxLookbackDays;
    this.requestedFrom = details.requestedFrom;
    this.source = details.source;
  }
}

const CoinGeckoStatusErrorSchema = z.object({
  status: z.object({
    error_code: LosslessIntegerSchema,
    error_message: z.string().max(1024).optional(),
  }),
});

const CoinGeckoDirectErrorSchema = z.object({
  error_code: LosslessIntegerSchema.optional(),
  error: z.string().min(1).max(1024),
});

const LosslessTimestampMsSchema = z.preprocess(
  (val) => {
    if (isLosslessNumber(val)) return val.value;
    if (typeof val === "number" && Number.isFinite(val)) return String(Math.trunc(val));
    if (typeof val === "string") return val.trim();
    return val;
  },
  z
    .string()
    .regex(/^\d+(?:\.0+)?$/, "Expected non-negative Unix millisecond timestamp")
    .transform((text) => {
      const intText = text.split(".")[0]!;
      const ms = Number.parseInt(intText, 10);
      if (!Number.isSafeInteger(ms) || ms < 0) {
        throw new Error("Timestamp ms outside safe integer range");
      }
      return ms;
    }),
);

const CoinGeckoMarketChartRangeSchema = z.object({
  prices: z.array(z.tuple([LosslessTimestampMsSchema, LosslessPositiveDecimalTextSchema])),
  market_caps: z.array(z.unknown()).optional(),
  total_volumes: z.array(z.unknown()).optional(),
});

/**
 * Assigns an unambiguous EOD `effectiveDay` from a sample timestamp while
 * preserving the exact raw `Instant`. Any sample landing at exact
 * `00:00:00.000Z` UTC belongs to the end of the previous UTC calendar day.
 */
export function assignCryptoSampleEffectiveDay(sampleMs: number): {
  readonly at: Instant;
  readonly effectiveDay: Day;
  readonly midnightBoundaryShifted: boolean;
} {
  if (!Number.isSafeInteger(sampleMs) || sampleMs < 0) {
    throw new ValidationError(`Invalid crypto sample timestamp ${sampleMs}`, {
      code: "INVALID_QUOTE_TIMESTAMP",
    });
  }
  const date = new Date(sampleMs);
  const at = date.toISOString();
  const utcDay = assertIsoDay(at.slice(0, 10));
  const isExactMidnightUtc =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  if (isExactMidnightUtc) {
    return {
      at,
      effectiveDay: addIsoDays(utcDay, -1),
      midnightBoundaryShifted: true,
    };
  }
  return {
    at,
    effectiveDay: utcDay,
    midnightBoundaryShifted: false,
  };
}

/**
 * CoinGecko Demo v3 crypto market adapter:
 * - Keys strictly by canonical CoinGecko `id` (never ticker symbol or display name).
 * - Sends `x-cg-demo-api-key` exclusively via HTTP header (never query string).
 * - Parses JSON losslessly so ultra-small token prices retain exact precision.
 * - Enforces Demo 365-day lookback window explicitly (`HISTORY_RANGE_EXCEEDED`).
 * - Assigns exact `00:00:00.000Z` daily samples to `prevDay` while keeping raw `at`.
 */
export class CoinGeckoProvider implements PriceProvider {
  readonly id = "coingecko" as const;
  readonly version = "1.0.0" as const;
  readonly source = COINGECKO_SOURCE;
  readonly basis: QuoteBasis = "raw";
  readonly mic = "CRYPTO" as const;
  readonly licenseTier: string;
  readonly delayedSeconds: number;
  readonly tier: CoinGeckoTier;
  readonly maxLookbackDays: number | null;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly httpGet: MarketHttpGet;
  private readonly now: () => Instant;
  private readonly requireApiKey: boolean;

  constructor(options: CoinGeckoProviderOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.tier = options.tier ?? "demo";
    this.maxLookbackDays =
      options.maxLookbackDays !== undefined
        ? options.maxLookbackDays
        : this.tier === "demo"
          ? COINGECKO_DEMO_MAX_LOOKBACK_DAYS
          : null;
    const defaultOrigin =
      this.tier === "pro" ? COINGECKO_PRO_API_ORIGIN : COINGECKO_API_ORIGIN;
    const defaultAllowedHosts =
      this.tier === "pro"
        ? COINGECKO_PRO_ALLOWED_HOSTS
        : COINGECKO_DEMO_ALLOWED_HOSTS;
    const allowedHosts = options.allowedHosts ?? defaultAllowedHosts;
    const parsedBase = new URL(options.baseUrl ?? defaultOrigin);
    this.baseUrl = parsedBase.origin;
    this.now = options.now ?? (() => new Date().toISOString());
    this.licenseTier = options.licenseTier?.trim() || (this.apiKey ? "byok" : "free");
    this.delayedSeconds = Math.max(0, Math.trunc(options.delayedSeconds ?? 60));
    this.requireApiKey =
      options.requireApiKey ?? (!options.httpGet && !options.dispatcher);

    this.httpGet =
      options.httpGet ??
      createMarketHttpGet({
        source: COINGECKO_SOURCE,
        allowedHosts,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  private async requestJson(
    url: string,
    instrument: string,
    requestedFrom?: Day,
  ): Promise<unknown> {
    if (this.requireApiKey && !this.apiKey) {
      throw new MarketEntitlementError(
        `CoinGecko API key required for ${instrument}`,
        {
          instrument,
          mic: this.mic,
          source: this.source,
          httpStatus: 403,
        },
      );
    }

    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers[
        this.tier === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"
      ] = this.apiKey;
    }
    const secrets = this.apiKey ? [this.apiKey] : [];

    const res = await this.httpGet(url, {
      accept: "application/json",
      headers,
    });

    const parsedBody =
      res.text.trim().length > 0
        ? (() => {
            try {
              return parseLosslessJsonText(
                res.text,
                COINGECKO_SOURCE,
                "INVALID_COINGECKO_PAYLOAD",
                secrets,
              );
            } catch {
              return null;
            }
          })()
        : null;

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
      throw new MarketRateLimitError(
        "CoinGecko rate limit exceeded (HTTP 429)",
        {
          source: this.source,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          url,
        },
      );
    }

    if (parsedBody !== null) {
      const statusErr = CoinGeckoStatusErrorSchema.safeParse(parsedBody);
      if (statusErr.success) {
        const code = statusErr.data.status.error_code;
        const msg = sanitizeMarketErrorText(
          statusErr.data.status.error_message ?? "CoinGecko error",
          200,
          secrets,
        );
        if (code === 429) {
          const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
          throw new MarketRateLimitError(`CoinGecko rate limit: ${msg}`, {
            source: this.source,
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
            url,
          });
        }
        if (code === 10012) {
          throw new CryptoHistoryRangeError(
            `HISTORY_RANGE_EXCEEDED: ${msg}`,
            {
              maxLookbackDays:
                this.maxLookbackDays ?? COINGECKO_DEMO_MAX_LOOKBACK_DAYS,
              requestedFrom:
                requestedFrom ?? assertIsoDay(this.now().slice(0, 10)),
              source: this.source,
            },
          );
        }
        if (
          res.status === 401 ||
          res.status === 403 ||
          code === 10002 ||
          code === 10005 ||
          code === 10010 ||
          code === 10011
        ) {
          throw new MarketEntitlementError(
            `CoinGecko entitlement denied (${code}): ${msg}`,
            {
              instrument,
              mic: this.mic,
              source: this.source,
              httpStatus: res.status === 401 ? 401 : 403,
            },
          );
        }
        throw new DomainError(`CoinGecko API error (${code}): ${msg}`, {
          statusCode: 502,
          code: "COINGECKO_API_ERROR",
          details: { code, url: redactMarketUrl(url) },
        });
      }

      const directErr = CoinGeckoDirectErrorSchema.safeParse(parsedBody);
      if (directErr.success) {
        const code = directErr.data.error_code;
        const msg = sanitizeMarketErrorText(directErr.data.error, 200, secrets);
        if (code === 10012 || /365\s*days|time range/i.test(msg)) {
          throw new CryptoHistoryRangeError(
            `HISTORY_RANGE_EXCEEDED: ${msg}`,
            {
              maxLookbackDays:
                this.maxLookbackDays ?? COINGECKO_DEMO_MAX_LOOKBACK_DAYS,
              requestedFrom:
                requestedFrom ?? assertIsoDay(this.now().slice(0, 10)),
              source: this.source,
            },
          );
        }
      }
    }

    if (res.status === 401 || res.status === 403) {
      throw new MarketEntitlementError(
        `CoinGecko entitlement denied (HTTP ${res.status})`,
        {
          instrument,
          mic: this.mic,
          source: this.source,
          httpStatus: res.status,
        },
      );
    }

    if (res.status < 200 || res.status >= 300) {
      throw new DomainError(
        `CoinGecko request failed with HTTP ${res.status}: ${sanitizeMarketErrorText(res.text, 160, secrets)}`,
        {
          statusCode: 502,
          code: "COINGECKO_HTTP_ERROR",
          details: { status: res.status, url: redactMarketUrl(url) },
        },
      );
    }

    if (parsedBody === null) {
      return parseLosslessJsonText(
        res.text,
        COINGECKO_SOURCE,
        "INVALID_COINGECKO_PAYLOAD",
        secrets,
      );
    }
    return parsedBody;
  }

  async spot(instrument: string, currency: Currency): Promise<MarketQuote> {
    const parsedKey = parseCanonicalMarketKey(instrument, "crypto");
    if (parsedKey.kind !== "crypto") {
      throw new ValidationError(
        `CoinGeckoProvider expects crypto instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const coinId = parsedKey.symbolOrId;
    const expectedCurrency = normalizeCurrency(currency);
    const vsCurrency = expectedCurrency.toLowerCase();

    const params = new URLSearchParams({
      ids: coinId,
      vs_currencies: vsCurrency,
      include_last_updated_at: "true",
    });
    const url = `${this.baseUrl}/api/v3/simple/price?${params.toString()}`;
    const raw = await this.requestJson(url, parsedKey.canonicalInstrument);

    const rootSchema = z.record(z.string(), z.unknown());
    const root = validateLosslessDto(
      raw,
      rootSchema,
      COINGECKO_SOURCE,
      "INVALID_COINGECKO_PAYLOAD",
      this.apiKey ? [this.apiKey] : [],
    );

    const entryRaw = root[coinId];
    if (!entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) {
      throw new DomainError(
        `MISSING_QUOTE: CoinGecko returned no spot price for coin id "${coinId}"`,
        {
          statusCode: 422,
          code: "MISSING_QUOTE",
          details: { source: this.source, instrument: parsedKey.canonicalInstrument },
        },
      );
    }

    const entryRecord = entryRaw as Record<string, unknown>;
    const priceRaw = entryRecord[vsCurrency];
    if (priceRaw === undefined || priceRaw === null) {
      throw new DomainError(
        `MISSING_QUOTE: CoinGecko returned no "${expectedCurrency}" price for coin id "${coinId}"`,
        {
          statusCode: 422,
          code: "MISSING_QUOTE",
          details: { source: this.source, instrument: parsedKey.canonicalInstrument },
        },
      );
    }

    const priceText = validateLosslessDto(
      priceRaw,
      LosslessPositiveDecimalTextSchema,
      COINGECKO_SOURCE,
      "INVALID_COINGECKO_PAYLOAD",
      this.apiKey ? [this.apiKey] : [],
    );

    let at: Instant;
    let effectiveDay: Day;
    let midnightBoundaryShifted = false;
    if (entryRecord.last_updated_at !== undefined) {
      const updatedSec = validateLosslessDto(
        entryRecord.last_updated_at,
        LosslessIntegerSchema,
        COINGECKO_SOURCE,
        "INVALID_COINGECKO_PAYLOAD",
        this.apiKey ? [this.apiKey] : [],
      );
      at = unixSecondsToInstant(updatedSec);
      const assigned = assignCryptoSampleEffectiveDay(Date.parse(at));
      effectiveDay = assigned.effectiveDay;
      midnightBoundaryShifted = assigned.midnightBoundaryShifted;
    } else {
      at = this.now();
      effectiveDay = assertIsoDay(at.slice(0, 10));
    }

    return {
      instrument: parsedKey.canonicalInstrument,
      currency: expectedCurrency,
      value: decimalToRatio(priceText),
      at,
      source: this.source,
      basis: "raw",
      effectiveDay,
      mic: this.mic,
      delayedSeconds: this.delayedSeconds,
      midnightBoundaryShifted,
    };
  }

  async history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<MarketQuote[]> {
    const parsedKey = parseCanonicalMarketKey(instrument, "crypto");
    if (parsedKey.kind !== "crypto") {
      throw new ValidationError(
        `CoinGeckoProvider expects crypto instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const coinId = parsedKey.symbolOrId;
    const expectedCurrency = normalizeCurrency(currency);
    const vsCurrency = expectedCurrency.toLowerCase();

    const startDay = assertIsoDay(from);
    const endDay = assertIsoDay(to);
    if (startDay > endDay) {
      throw new ValidationError(
        `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
        { code: "INVALID_DATE_RANGE" },
      );
    }

    if (this.maxLookbackDays !== null) {
      const todayUtc = assertIsoDay(this.now().slice(0, 10));
      const lookbackDays = Temporal.PlainDate.from(startDay).until(
        Temporal.PlainDate.from(todayUtc),
        { largestUnit: "days" },
      ).days;
      if (lookbackDays > this.maxLookbackDays) {
        throw new CryptoHistoryRangeError(
          `HISTORY_RANGE_EXCEEDED: CoinGecko ${this.tier} tier allows max ${this.maxLookbackDays} days lookback (${startDay} is ${lookbackDays} days ago); supply archive CSV or upgraded BYOK`,
          {
            maxLookbackDays: this.maxLookbackDays,
            requestedFrom: startDay,
            source: this.source,
          },
        );
      }
    }

    const fromUnix = Math.floor(
      Date.parse(`${startDay}T00:00:00.000Z`) / 1000,
    );
    const toUnix = Math.floor(
      Date.parse(`${addIsoDays(endDay, 1)}T00:00:00.000Z`) / 1000,
    );
    const params = new URLSearchParams({
      vs_currency: vsCurrency,
      from: String(fromUnix),
      to: String(toUnix),
    });
    const url = `${this.baseUrl}/api/v3/coins/${encodeURIComponent(coinId)}/market_chart/range?${params.toString()}`;

    const raw = await this.requestJson(
      url,
      parsedKey.canonicalInstrument,
      startDay,
    );
    const dto = validateLosslessDto(
      raw,
      CoinGeckoMarketChartRangeSchema,
      COINGECKO_SOURCE,
      "INVALID_COINGECKO_PAYLOAD",
      this.apiKey ? [this.apiKey] : [],
    );

    if (dto.prices.length === 0) {
      return [];
    }

    const byDay = new Map<Day, MarketQuote>();
    for (const [sampleMs, priceText] of dto.prices) {
      const assigned = assignCryptoSampleEffectiveDay(sampleMs);
      if (assigned.effectiveDay < startDay || assigned.effectiveDay > endDay) {
        continue;
      }
      const existing = byDay.get(assigned.effectiveDay);
      if (existing && existing.at > assigned.at) {
        continue;
      }
      byDay.set(assigned.effectiveDay, {
        instrument: parsedKey.canonicalInstrument,
        currency: expectedCurrency,
        value: decimalToRatio(priceText),
        at: assigned.at,
        source: this.source,
        basis: "raw",
        effectiveDay: assigned.effectiveDay,
        mic: this.mic,
        delayedSeconds: this.delayedSeconds,
        midnightBoundaryShifted: assigned.midnightBoundaryShifted,
      });
    }

    return [...byDay.values()].sort((a, b) =>
      a.effectiveDay.localeCompare(b.effectiveDay),
    );
  }
}
