import {
  assertIsoDay,
  type Currency,
  type Day,
  DomainError,
  type Instant,
  normalizeCurrency,
  type PriceProvider,
  type QuoteBasis,
  type Ratio,
  ValidationError,
} from "@tresorium/core";
import {
  decimalToRatio,
  invertRatio,
  NBP_ALLOWED_HOSTS,
  NBP_API_ORIGIN,
  splitNbpDateRange,
} from "@tresorium/country-packs/pl/fx";
import { type Dispatcher } from "undici";
import { z } from "zod";
import {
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

export const METALPRICE_API_ORIGIN = "https://api.metalpriceapi.com" as const;
export const METALPRICE_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "api.metalpriceapi.com",
  "api-eu.metalpriceapi.com",
]);
export const METALPRICE_SOURCE = "metalpriceapi" as const;

export const NBP_GOLD_SOURCE = "nbp:gold" as const;

const MAX_METALPRICE_HISTORY_DAYS = 366;

export interface MetalpriceApiProviderOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly httpGet?: MarketHttpGet;
  readonly now?: () => Instant;
  readonly basis?: QuoteBasis;
  readonly licenseTier?: string;
  readonly delayedSeconds?: number;
  readonly commercialUseAllowed?: boolean;
  readonly requireApiKey?: boolean;
}

export interface NbpGoldProviderOptions {
  readonly baseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly httpGet?: MarketHttpGet;
  readonly now?: () => Instant;
}

const MetalpriceErrorDtoSchema = z.object({
  success: z.literal(false),
  error: z.object({
    statusCode: LosslessIntegerSchema.optional(),
    code: LosslessIntegerSchema.optional(),
    type: z.string().max(128).optional(),
    info: z.string().max(1024).optional(),
  }),
});

const MetalpriceSuccessDtoSchema = z.object({
  success: z.literal(true),
  base: z.string().min(3).max(8),
  timestamp: LosslessIntegerSchema.optional(),
  date: z.string().min(10).max(32).optional(),
  unit: z.string().min(1).max(32).optional(),
  rates: z.record(z.string(), LosslessPositiveDecimalTextSchema),
});

const NbpGoldRowSchema = z.object({
  data: z.string().min(10).max(16),
  cena: LosslessPositiveDecimalTextSchema,
});
const NbpGoldArraySchema = z.array(NbpGoldRowSchema);

function enumerateIsoDays(from: Day, to: Day): Day[] {
  const days: Day[] = [];
  let cursor = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(to);
  while (Temporal.PlainDate.compare(cursor, end) <= 0) {
    days.push(cursor.toString());
    cursor = cursor.add({ days: 1 });
  }
  return days;
}

function areRatiosConsistentWithinTwoPercent(a: Ratio, b: Ratio): boolean {
  const left = a.n * b.d;
  const right = b.n * a.d;
  const diff = left >= right ? left - right : right - left;
  // diff / left <= 0.02  <=>  diff * 50n <= left
  return diff * 50n <= left;
}

/**
 * MetalpriceAPI adapter (`metal`: XAU, XAG, XPT, XPD) with:
 * - Header-only `X-API-KEY` auth (zero query-string or key leakage).
 * - Strict unit validation (`troy_oz`), rejecting unexpected unit changes (`UNSUPPORTED_METAL_UNIT`).
 * - Exact rational quoting-direction resolution (`direct_pair` e.g. `USDXAU`, or exact
 *   rational reciprocal `1 / rate(XAU)`), failing closed on conflicting quoting directions.
 * - Non-commercial evaluation attribution and delay metadata.
 */
export class MetalpriceApiProvider implements PriceProvider {
  readonly id = "metalpriceapi" as const;
  readonly version = "1.0.0" as const;
  readonly source = METALPRICE_SOURCE;
  readonly basis: QuoteBasis;
  readonly licenseTier: string;
  readonly delayedSeconds: number;
  readonly unit = "troy_oz" as const;
  readonly attribution =
    "MetalpriceAPI (free tier non-commercial evaluation; attribution required)" as const;
  readonly commercialUseAllowed: boolean;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly httpGet: MarketHttpGet;
  private readonly now: () => Instant;
  private readonly requireApiKey: boolean;

  constructor(options: MetalpriceApiProviderOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    const allowedHosts = options.allowedHosts ?? METALPRICE_ALLOWED_HOSTS;
    const parsedBase = new URL(options.baseUrl ?? METALPRICE_API_ORIGIN);
    this.baseUrl = parsedBase.origin;
    this.now = options.now ?? (() => new Date().toISOString());
    this.basis = options.basis ?? "raw";
    this.licenseTier = options.licenseTier?.trim() || (this.apiKey ? "byok" : "free");
    this.delayedSeconds = Math.max(0, Math.trunc(options.delayedSeconds ?? 3600));
    this.commercialUseAllowed = options.commercialUseAllowed ?? false;
    this.requireApiKey =
      options.requireApiKey ?? (!options.httpGet && !options.dispatcher);

    this.httpGet =
      options.httpGet ??
      createMarketHttpGet({
        source: METALPRICE_SOURCE,
        allowedHosts,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  private async requestRates(
    url: string,
    instrument: string,
    options: { readonly allow404?: boolean } = {},
  ): Promise<z.infer<typeof MetalpriceSuccessDtoSchema> | null> {
    if (this.requireApiKey && !this.apiKey) {
      throw new MarketEntitlementError(
        `MetalpriceAPI key required for ${instrument}`,
        {
          instrument,
          mic: "",
          source: this.source,
          httpStatus: 403,
        },
      );
    }

    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers["X-API-KEY"] = this.apiKey;
    }
    const secrets = this.apiKey ? [this.apiKey] : [];

    const res = await this.httpGet(url, {
      accept: "application/json",
      headers,
    });

    if (options.allow404 && res.status === 404) {
      return null;
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
      throw new MarketRateLimitError(
        "MetalpriceAPI rate limit exceeded (HTTP 429)",
        {
          source: this.source,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          url,
        },
      );
    }

    const parsedBody =
      res.text.trim().length > 0
        ? (() => {
            try {
              return parseLosslessJsonText(
                res.text,
                METALPRICE_SOURCE,
                "INVALID_METALPRICE_PAYLOAD",
                secrets,
              );
            } catch {
              return null;
            }
          })()
        : null;

    if (parsedBody !== null) {
      const errCheck = MetalpriceErrorDtoSchema.safeParse(parsedBody);
      if (errCheck.success) {
        const errObj = errCheck.data.error;
        const statusCode = errObj.statusCode ?? res.status;
        const code = errObj.code;
        const type = (errObj.type ?? "").toLowerCase();
        const info = sanitizeMarketErrorText(
          errObj.info ?? "MetalpriceAPI returned an error",
          200,
          secrets,
        );

        if (
          statusCode === 429 ||
          code === 104 ||
          code === 429 ||
          type.includes("rate_limit") ||
          type.includes("usage_limit")
        ) {
          const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
          throw new MarketRateLimitError(`MetalpriceAPI quota/rate error: ${info}`, {
            source: this.source,
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
            url,
          });
        }

        if (
          statusCode === 401 ||
          statusCode === 403 ||
          code === 101 ||
          code === 102 ||
          code === 103 ||
          code === 105 ||
          type.includes("access_restricted") ||
          type.includes("invalid_access_key")
        ) {
          throw new MarketEntitlementError(
            `MetalpriceAPI entitlement denied (${code ?? statusCode}): ${info}`,
            {
              instrument,
              mic: "",
              source: this.source,
              httpStatus: statusCode === 401 ? 401 : 403,
            },
          );
        }

        throw new DomainError(`MetalpriceAPI error: ${info}`, {
          statusCode: 502,
          code: "METALPRICE_API_ERROR",
          details: { code: code ?? null, url: redactMarketUrl(url) },
        });
      }
    }

    if (res.status === 401 || res.status === 403) {
      throw new MarketEntitlementError(
        `MetalpriceAPI entitlement denied (HTTP ${res.status})`,
        {
          instrument,
          mic: "",
          source: this.source,
          httpStatus: res.status,
        },
      );
    }

    if (res.status < 200 || res.status >= 300) {
      throw new DomainError(
        `MetalpriceAPI request failed with HTTP ${res.status}: ${sanitizeMarketErrorText(res.text, 160, secrets)}`,
        {
          statusCode: 502,
          code: "METALPRICE_HTTP_ERROR",
          details: { status: res.status, url: redactMarketUrl(url) },
        },
      );
    }

    const finalParsed =
      parsedBody ??
      parseLosslessJsonText(
        res.text,
        METALPRICE_SOURCE,
        "INVALID_METALPRICE_PAYLOAD",
        secrets,
      );

    return validateLosslessDto(
      finalParsed,
      MetalpriceSuccessDtoSchema,
      METALPRICE_SOURCE,
      "INVALID_METALPRICE_PAYLOAD",
      secrets,
    );
  }

  private resolveNormalizedMetalQuote(params: {
    readonly dto: z.infer<typeof MetalpriceSuccessDtoSchema>;
    readonly canonicalInstrument: string;
    readonly metal: string;
    readonly expectedCurrency: Currency;
    readonly fallbackDay?: Day;
  }): MarketQuote | null {
    const { dto, canonicalInstrument, metal, expectedCurrency } = params;
    const expectedCcy = normalizeCurrency(expectedCurrency);
    const respBase = dto.base.trim().toUpperCase();

    if (dto.unit !== undefined && dto.unit.trim().toLowerCase() !== "troy_oz") {
      throw new DomainError(
        `Unexpected metal unit "${dto.unit}" from MetalpriceAPI; expected "troy_oz"`,
        {
          statusCode: 502,
          code: "UNSUPPORTED_METAL_UNIT",
          details: { unit: dto.unit, expectedUnit: "troy_oz" },
        },
      );
    }

    if (respBase !== expectedCcy && respBase !== metal) {
      throw new ValidationError(
        `MetalpriceAPI base "${respBase}" does not match currency "${expectedCcy}" or metal "${metal}"`,
        { code: "CURRENCY_MISMATCH" },
      );
    }

    let value: Ratio | null = null;
    let quotingDirection: MarketQuote["quotingDirection"] = "direct";

    if (respBase === metal) {
      const directText = dto.rates[expectedCcy];
      if (!directText) return null;
      value = decimalToRatio(directText);
      quotingDirection = "direct";
    } else {
      const directPairKey = `${expectedCcy}${metal}`;
      const directText = dto.rates[directPairKey];
      const invertedText = dto.rates[metal];

      if (!directText && !invertedText) {
        return null;
      }

      if (directText && invertedText) {
        const directRatio = decimalToRatio(directText);
        const invertedAsDirectRatio = invertRatio(decimalToRatio(invertedText));
        if (!areRatiosConsistentWithinTwoPercent(directRatio, invertedAsDirectRatio)) {
          throw new DomainError(
            `Conflicting quoting directions in MetalpriceAPI response for ${directPairKey} vs ${metal}`,
            {
              statusCode: 502,
              code: "QUOTING_DIRECTION_AMBIGUOUS",
              details: { base: respBase, metal, currency: expectedCcy },
            },
          );
        }
        value = directRatio;
        quotingDirection = "direct_pair";
      } else if (directText) {
        value = decimalToRatio(directText);
        quotingDirection = "direct_pair";
      } else if (invertedText) {
        value = invertRatio(decimalToRatio(invertedText));
        quotingDirection = "inverted_from_base";
      }
    }

    if (!value) return null;

    const at =
      dto.timestamp !== undefined
        ? unixSecondsToInstant(dto.timestamp)
        : dto.date
          ? `${assertIsoDay(dto.date.slice(0, 10))}T23:59:59.000Z`
          : params.fallbackDay
            ? `${params.fallbackDay}T23:59:59.000Z`
            : this.now();

    const effectiveDay = params.fallbackDay
      ? assertIsoDay(params.fallbackDay)
      : dto.date
        ? assertIsoDay(dto.date.slice(0, 10))
        : assertIsoDay(at.slice(0, 10));

    return {
      instrument: canonicalInstrument,
      currency: expectedCcy,
      value,
      at,
      source: this.source,
      basis: this.basis,
      effectiveDay,
      mic: "",
      delayedSeconds: this.delayedSeconds,
      unit: this.unit,
      quotingDirection,
    };
  }

  async spot(instrument: string, currency: Currency): Promise<MarketQuote> {
    const parsedKey = parseCanonicalMarketKey(instrument, "metal");
    if (parsedKey.kind !== "metal") {
      throw new ValidationError(
        `MetalpriceApiProvider expects metal instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const metal = parsedKey.symbolOrId;
    const expectedCurrency = normalizeCurrency(currency);

    const params = new URLSearchParams({
      base: expectedCurrency,
      currencies: metal,
      unit: "troy_oz",
    });
    const url = `${this.baseUrl}/v1/latest?${params.toString()}`;
    const dto = await this.requestRates(url, parsedKey.canonicalInstrument);
    if (!dto) {
      throw new DomainError(
        `MISSING_QUOTE: MetalpriceAPI returned no spot data for ${parsedKey.canonicalInstrument}`,
        {
          statusCode: 422,
          code: "MISSING_QUOTE",
          details: { source: this.source, instrument: parsedKey.canonicalInstrument },
        },
      );
    }

    const quote = this.resolveNormalizedMetalQuote({
      dto,
      canonicalInstrument: parsedKey.canonicalInstrument,
      metal,
      expectedCurrency,
    });
    if (!quote) {
      throw new DomainError(
        `MISSING_QUOTE: MetalpriceAPI returned empty rates for ${parsedKey.canonicalInstrument}/${expectedCurrency}`,
        {
          statusCode: 422,
          code: "MISSING_QUOTE",
          details: { source: this.source, instrument: parsedKey.canonicalInstrument },
        },
      );
    }
    return quote;
  }

  async history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<MarketQuote[]> {
    const parsedKey = parseCanonicalMarketKey(instrument, "metal");
    if (parsedKey.kind !== "metal") {
      throw new ValidationError(
        `MetalpriceApiProvider expects metal instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const metal = parsedKey.symbolOrId;
    const expectedCurrency = normalizeCurrency(currency);

    const startDay = assertIsoDay(from);
    const endDay = assertIsoDay(to);
    if (startDay > endDay) {
      throw new ValidationError(
        `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
        { code: "INVALID_DATE_RANGE" },
      );
    }

    const days = enumerateIsoDays(startDay, endDay);
    if (days.length > MAX_METALPRICE_HISTORY_DAYS) {
      throw new ValidationError(
        `MetalpriceAPI historical range exceeds maximum ${MAX_METALPRICE_HISTORY_DAYS} days`,
        { code: "INVALID_DATE_RANGE" },
      );
    }

    const quotes: MarketQuote[] = [];
    for (const day of days) {
      const params = new URLSearchParams({
        base: expectedCurrency,
        currencies: metal,
        unit: "troy_oz",
      });
      const url = `${this.baseUrl}/v1/${day}?${params.toString()}`;
      const dto = await this.requestRates(url, parsedKey.canonicalInstrument, {
        allow404: true,
      });
      if (!dto) continue;

      const quote = this.resolveNormalizedMetalQuote({
        dto,
        canonicalInstrument: parsedKey.canonicalInstrument,
        metal,
        expectedCurrency,
        fallbackDay: day,
      });
      if (quote) {
        quotes.push(quote);
      }
    }

    return quotes.sort((a, b) => a.effectiveDay.localeCompare(b.effectiveDay));
  }
}

/**
 * National Bank of Poland (NBP) daily gold fixing provider (`/api/cenyzlota`)
 * quoting PLN per 1 gram (`basis: "fixing"`, `unit: "g"`, `source: "nbp:gold"`).
 */
export class NbpGoldProvider implements PriceProvider {
  readonly id = "nbp-gold" as const;
  readonly version = "1.0.0" as const;
  readonly source = NBP_GOLD_SOURCE;
  readonly basis: QuoteBasis = "fixing";
  readonly licenseTier = "public" as const;
  readonly delayedSeconds = 0 as const;
  readonly unit = "g" as const;

  private readonly baseUrl: string;
  private readonly httpGet: MarketHttpGet;

  constructor(options: NbpGoldProviderOptions = {}) {
    const allowedHosts = options.allowedHosts ?? NBP_ALLOWED_HOSTS;
    const parsedBase = new URL(options.baseUrl ?? NBP_API_ORIGIN);
    this.baseUrl = parsedBase.origin;

    this.httpGet =
      options.httpGet ??
      createMarketHttpGet({
        source: NBP_GOLD_SOURCE,
        allowedHosts,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  private async fetchGoldRows(
    url: string,
    instrument: string,
  ): Promise<z.infer<typeof NbpGoldArraySchema>> {
    const res = await this.httpGet(url, { accept: "application/json" });

    if (res.status === 404) {
      return [];
    }
    if (res.status === 401 || res.status === 403) {
      throw new MarketEntitlementError(
        `NBP Gold endpoint denied (HTTP ${res.status})`,
        {
          instrument,
          mic: "",
          source: this.source,
          httpStatus: res.status,
        },
      );
    }
    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
      throw new MarketRateLimitError("NBP Gold rate limit exceeded (HTTP 429)", {
        source: this.source,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        url,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError(
        `NBP Gold request failed with HTTP ${res.status}: ${sanitizeMarketErrorText(res.text, 160)}`,
        {
          statusCode: 502,
          code: "NBP_HTTP_ERROR",
          details: { status: res.status, url: redactMarketUrl(url) },
        },
      );
    }

    const parsed = parseLosslessJsonText(
      res.text,
      NBP_GOLD_SOURCE,
      "INVALID_NBP_GOLD_PAYLOAD",
    );
    const rows = validateLosslessDto(
      parsed,
      NbpGoldArraySchema,
      NBP_GOLD_SOURCE,
      "INVALID_NBP_GOLD_PAYLOAD",
    );
    for (const row of rows) {
      assertIsoDay(row.data.trim());
    }
    return rows;
  }

  async spot(instrument: string, currency: Currency): Promise<MarketQuote> {
    const parsedKey = parseCanonicalMarketKey(instrument, "goldPL");
    if (parsedKey.kind !== "goldPL") {
      throw new ValidationError(
        `NbpGoldProvider expects goldPL instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const expectedCurrency = normalizeCurrency(currency);
    if (expectedCurrency !== "PLN") {
      throw new ValidationError(
        `NBP /api/cenyzlota quotes strictly in PLN per gram, not "${expectedCurrency}"`,
        { code: "CURRENCY_MISMATCH" },
      );
    }

    const url = `${this.baseUrl}/api/cenyzlota/?format=json`;
    const rows = await this.fetchGoldRows(url, parsedKey.canonicalInstrument);
    const sortedDesc = [...rows].sort((a, b) =>
      b.data.trim().localeCompare(a.data.trim()),
    );
    const latest = sortedDesc[0];
    if (!latest) {
      throw new DomainError(
        `MISSING_QUOTE: NBP Gold returned no latest observation`,
        {
          statusCode: 422,
          code: "MISSING_QUOTE",
          details: { source: this.source, instrument: parsedKey.canonicalInstrument },
        },
      );
    }

    const day = assertIsoDay(latest.data.trim());
    return {
      instrument: parsedKey.canonicalInstrument,
      currency: "PLN",
      value: decimalToRatio(latest.cena),
      at: `${day}T12:00:00.000Z`,
      source: this.source,
      basis: this.basis,
      effectiveDay: day,
      mic: "",
      delayedSeconds: this.delayedSeconds,
      unit: this.unit,
    };
  }

  async history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<MarketQuote[]> {
    const parsedKey = parseCanonicalMarketKey(instrument, "goldPL");
    if (parsedKey.kind !== "goldPL") {
      throw new ValidationError(
        `NbpGoldProvider expects goldPL instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const expectedCurrency = normalizeCurrency(currency);
    if (expectedCurrency !== "PLN") {
      throw new ValidationError(
        `NBP /api/cenyzlota quotes strictly in PLN per gram, not "${expectedCurrency}"`,
        { code: "CURRENCY_MISMATCH" },
      );
    }

    const startDay = assertIsoDay(from);
    const endDay = assertIsoDay(to);
    const chunks = splitNbpDateRange(startDay, endDay);
    const byDay = new Map<Day, MarketQuote>();

    for (const chunk of chunks) {
      const url = `${this.baseUrl}/api/cenyzlota/${chunk.from}/${chunk.to}/?format=json`;
      const rows = await this.fetchGoldRows(url, parsedKey.canonicalInstrument);
      for (const row of rows) {
        const day = assertIsoDay(row.data.trim());
        if (day < startDay || day > endDay) continue;
        byDay.set(day, {
          instrument: parsedKey.canonicalInstrument,
          currency: "PLN",
          value: decimalToRatio(row.cena),
          at: `${day}T12:00:00.000Z`,
          source: this.source,
          basis: this.basis,
          effectiveDay: day,
          mic: "",
          delayedSeconds: this.delayedSeconds,
          unit: this.unit,
        });
      }
    }

    return [...byDay.values()].sort((a, b) =>
      a.effectiveDay.localeCompare(b.effectiveDay),
    );
  }
}
