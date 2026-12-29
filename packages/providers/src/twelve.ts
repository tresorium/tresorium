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
  ValidationError,
} from "@tresorium/core";
import { decimalToRatio } from "@tresorium/country-packs/pl/fx";
import { type Dispatcher } from "undici";
import { z } from "zod";
import {
  assertValidCurrencyMatch,
  createMarketHttpGet,
  localDayCloseToInstant,
  LosslessIntegerSchema,
  LosslessOptionalPositiveDecimalSchema,
  LosslessPositiveDecimalTextSchema,
  MarketEntitlementError,
  type MarketExchangeMeta,
  type MarketHttpGet,
  type MarketQuote,
  MarketRateLimitError,
  parseCanonicalMarketKey,
  parseLosslessJsonText,
  parseRetryAfterSeconds,
  RawPriceGapError,
  redactMarketUrl,
  resolveMarketExchange,
  sanitizeMarketErrorText,
  unixSecondsToInstant,
  validateLosslessDto,
} from "./marketShared.js";

export { RawPriceGapError };

export const TWELVEDATA_API_ORIGIN = "https://api.twelvedata.com" as const;
export const TWELVEDATA_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "api.twelvedata.com",
]);
export const TWELVEDATA_SOURCE = "twelvedata" as const;

export interface TwelveDataProviderOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly httpGet?: MarketHttpGet;
  readonly now?: () => Instant;
  readonly defaultMic?: string;
  readonly licenseTier?: string;
  readonly delayedSeconds?: number;
  readonly entitledMics?: readonly string[];
  readonly requireApiKey?: boolean;
}

export interface SplitAdjustmentEvent {
  readonly day: Day;
  readonly reason:
    | "adjusted_series_metadata"
    | "adjusted_bar_flag"
    | "raw_vs_adjusted_ratio_mismatch"
    | "split_factor_reported";
  readonly detail: string;
  readonly splitFactor?: string;
}

export interface TwelveDataHistoryDiagnostics {
  readonly quotes: readonly MarketQuote[];
  readonly rawQuotes: readonly MarketQuote[];
  readonly adjustedQuotes: readonly MarketQuote[];
  readonly splitAdjustmentDetected: boolean;
  readonly rawPriceGap: boolean;
  readonly gapDays: readonly Day[];
  readonly splitEvents: readonly SplitAdjustmentEvent[];
}

export interface RealQuantityQuoteSelection {
  readonly ok: boolean;
  readonly rawPriceGap: boolean;
  readonly quotes: readonly MarketQuote[];
  readonly missingRawDays: readonly Day[];
  readonly rejectedAdjustedDays: readonly Day[];
}

const TwelveDataErrorSchema = z.object({
  status: z.literal("error"),
  code: LosslessIntegerSchema.optional(),
  message: z.string().max(1024).optional(),
});

const TwelveDataQuoteDtoSchema = z.object({
  symbol: z.string().min(1).max(32),
  name: z.string().max(200).optional(),
  exchange: z.string().min(1).max(64).optional(),
  mic_code: z.string().min(2).max(16).optional(),
  currency: z.string().min(3).max(8).optional(),
  datetime: z.string().min(10).max(64).optional(),
  timestamp: LosslessIntegerSchema.optional(),
  close: LosslessPositiveDecimalTextSchema,
  previous_close: LosslessOptionalPositiveDecimalSchema,
  is_market_open: z.boolean().optional(),
  adjusted: z.boolean().optional(),
  adjust: z.string().max(32).optional(),
  basis: z.enum(["raw", "adjusted", "fixing"]).optional(),
});

const TwelveDataBarDtoSchema = z.object({
  datetime: z.string().min(10).max(64),
  open: LosslessOptionalPositiveDecimalSchema,
  high: LosslessOptionalPositiveDecimalSchema,
  low: LosslessOptionalPositiveDecimalSchema,
  close: LosslessOptionalPositiveDecimalSchema,
  adjusted_close: LosslessOptionalPositiveDecimalSchema,
  split_factor: LosslessOptionalPositiveDecimalSchema,
  split_adjusted: z.boolean().optional(),
  basis: z.enum(["raw", "adjusted", "fixing"]).optional(),
});

const TwelveDataTimeSeriesDtoSchema = z.object({
  meta: z
    .object({
      symbol: z.string().min(1).max(32).optional(),
      interval: z.string().min(1).max(32).optional(),
      currency: z.string().min(3).max(8).optional(),
      exchange_timezone: z.string().min(1).max(128).optional(),
      exchange: z.string().min(1).max(64).optional(),
      mic_code: z.string().min(2).max(16).optional(),
      adjust: z.string().max(32).optional(),
      adjusted: z.boolean().optional(),
      split_adjusted: z.boolean().optional(),
      type: z.string().max(64).optional(),
    })
    .optional(),
  values: z.array(TwelveDataBarDtoSchema).optional(),
  status: z.string().min(1).max(32),
});

function isValidTimeZone(tz: string | undefined): tz is string {
  if (!tz || tz.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

function dayInTimezone(instant: Instant, timeZone: string): Day {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(Date.parse(instant)));
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return assertIsoDay(`${y}-${m}-${d}`);
}

function resolveResponseExchange(
  requestedMic: string,
  responseMic?: string,
  responseExchange?: string,
): MarketExchangeMeta {
  const reqMeta = resolveMarketExchange(requestedMic);
  if (responseMic && responseMic.trim().length > 0) {
    const respMeta = resolveMarketExchange(responseMic);
    if (respMeta.mic !== reqMeta.mic) {
      throw new ValidationError(
        `Twelve Data mic_code "${respMeta.mic}" does not match requested "${reqMeta.mic}"`,
        { code: "MIC_MISMATCH" },
      );
    }
  } else if (responseExchange && responseExchange.trim().length > 0) {
    const respMeta = resolveMarketExchange(responseExchange);
    if (respMeta.mic !== reqMeta.mic) {
      throw new ValidationError(
        `Twelve Data exchange "${responseExchange}" (${respMeta.mic}) does not match requested "${reqMeta.mic}"`,
        { code: "MIC_MISMATCH" },
      );
    }
  }
  return reqMeta;
}

function isEmptySeriesError(code: number | undefined, message: string): boolean {
  if (code === 404) return true;
  return /no data is available|no data found/i.test(message);
}

/**
 * Compares raw and adjusted quote series by `effectiveDay` to detect corporate
 * split adjustments where historical adjusted prices diverge from raw unadjusted
 * prices (`raw / adjusted != 1`).
 */
export function analyzeSplitAdjustments(params: {
  readonly rawQuotes: readonly (Quote & { readonly effectiveDay?: Day })[];
  readonly adjustedQuotes: readonly (Quote & { readonly effectiveDay?: Day })[];
}): {
  readonly splitAdjustmentDetected: boolean;
  readonly events: readonly SplitAdjustmentEvent[];
} {
  const adjustedByDay = new Map<Day, Quote>();
  for (const aq of params.adjustedQuotes) {
    const day = aq.effectiveDay ?? assertIsoDay(aq.at.slice(0, 10));
    adjustedByDay.set(day, aq);
  }

  const events: SplitAdjustmentEvent[] = [];
  for (const rq of params.rawQuotes) {
    const day = rq.effectiveDay ?? assertIsoDay(rq.at.slice(0, 10));
    const aq = adjustedByDay.get(day);
    if (!aq) continue;
    const rawCross = rq.value.n * aq.value.d;
    const adjCross = aq.value.n * rq.value.d;
    if (rawCross !== adjCross) {
      const factorApprox = (
        Number(rawCross) / Number(adjCross)
      ).toFixed(4);
      events.push({
        day,
        reason: "raw_vs_adjusted_ratio_mismatch",
        detail: `Raw price diverges from adjusted price on ${day} (implied factor ~${factorApprox})`,
        splitFactor: factorApprox,
      });
    }
  }

  return {
    splitAdjustmentDetected: events.length > 0,
    events,
  };
}

/**
 * Enforces that real share-quantity valuation uses ONLY `basis === "raw"`
 * quotes and flags a `rawPriceGap` whenever any quote is `adjusted` or a
 * required day lacks a raw observation.
 */
export function selectQuotesForRealQuantities(
  candidates: readonly (Quote & { readonly effectiveDay?: Day })[],
  requiredDays?: readonly Day[],
): RealQuantityQuoteSelection {
  const rawQuotes: MarketQuote[] = [];
  const rawDays = new Set<Day>();
  const rejectedAdjustedDays: Day[] = [];

  for (const q of candidates) {
    const day = q.effectiveDay ?? assertIsoDay(q.at.slice(0, 10));
    if (q.basis === "adjusted") {
      rejectedAdjustedDays.push(day);
      continue;
    }
    if (q.basis !== "raw") {
      continue;
    }
    rawDays.add(day);
    rawQuotes.push({
      ...q,
      effectiveDay: day,
    });
  }

  const missingRawDays: Day[] = [];
  if (requiredDays) {
    for (const d of requiredDays) {
      const validDay = assertIsoDay(d);
      if (!rawDays.has(validDay)) {
        missingRawDays.push(validDay);
      }
    }
  } else {
    for (const d of rejectedAdjustedDays) {
      if (!rawDays.has(d)) {
        missingRawDays.push(d);
      }
    }
  }

  const uniqueAdjusted = [...new Set(rejectedAdjustedDays)].sort();
  const uniqueMissing = [...new Set(missingRawDays)].sort();
  const rawPriceGap = uniqueAdjusted.length > 0 || uniqueMissing.length > 0;

  return {
    ok: !rawPriceGap,
    rawPriceGap,
    quotes: rawQuotes.sort((a, b) => a.effectiveDay.localeCompare(b.effectiveDay)),
    missingRawDays: uniqueMissing,
    rejectedAdjustedDays: uniqueAdjusted,
  };
}

/**
 * Twelve Data market adapter (`equity` / ETF) enforcing:
 * - Exchange & DST-aware close timezone mapping (`XWAR` 17:05 Warsaw, `XNAS`/`XNYS` 16:00 NY, etc.).
 * - Header-only authentication (`Authorization: apikey <key>`), zero query-string/key leakage.
 * - Explicit `adjust=none` raw prices + split-adjustment detection and raw-basis gap protection.
 */
export class TwelveDataProvider implements PriceProvider {
  readonly id = "twelvedata" as const;
  readonly version = "1.0.0" as const;
  readonly source = TWELVEDATA_SOURCE;
  readonly basis: QuoteBasis = "raw";
  readonly licenseTier: string;
  readonly delayedSeconds: number;
  readonly mic?: string;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly httpGet: MarketHttpGet;
  private readonly now: () => Instant;
  private readonly defaultMic?: string;
  private readonly entitledMics?: ReadonlySet<string>;
  private readonly requireApiKey: boolean;

  constructor(options: TwelveDataProviderOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    const allowedHosts = options.allowedHosts ?? TWELVEDATA_ALLOWED_HOSTS;
    const parsedBase = new URL(options.baseUrl ?? TWELVEDATA_API_ORIGIN);
    this.baseUrl = parsedBase.origin;
    this.now = options.now ?? (() => new Date().toISOString());
    this.defaultMic = options.defaultMic
      ? resolveMarketExchange(options.defaultMic).mic
      : undefined;
    if (this.defaultMic) {
      this.mic = this.defaultMic;
    }
    this.licenseTier = options.licenseTier?.trim() || (this.apiKey ? "byok" : "free");
    this.delayedSeconds = Math.max(0, Math.trunc(options.delayedSeconds ?? 900));
    this.entitledMics = options.entitledMics
      ? new Set(options.entitledMics.map((m) => resolveMarketExchange(m).mic))
      : undefined;
    this.requireApiKey =
      options.requireApiKey ?? (!options.httpGet && !options.dispatcher);

    this.httpGet =
      options.httpGet ??
      createMarketHttpGet({
        source: TWELVEDATA_SOURCE,
        allowedHosts,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  hasExchangeEntitlement(micOrExchange: string): boolean {
    if (!this.entitledMics) return true;
    const meta = resolveMarketExchange(micOrExchange);
    return this.entitledMics.has(meta.mic);
  }

  private assertEntitlement(instrument: string, mic: string): void {
    if (this.requireApiKey && !this.apiKey) {
      throw new MarketEntitlementError(
        `Twelve Data API key required for ${instrument} (${mic})`,
        {
          instrument,
          mic,
          source: this.source,
          httpStatus: 403,
        },
      );
    }
    if (this.entitledMics && !this.entitledMics.has(mic)) {
      throw new MarketEntitlementError(
        `Twelve Data plan does not include ${mic} entitlement for ${instrument}`,
        {
          instrument,
          mic,
          source: this.source,
          httpStatus: 403,
        },
      );
    }
  }

  private async requestJson(
    url: string,
    instrument: string,
    mic: string,
    options: { readonly allowEmptySeries?: boolean } = {},
  ): Promise<unknown | null> {
    this.assertEntitlement(instrument, mic);

    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers.Authorization = `apikey ${this.apiKey}`;
    }
    const secrets = this.apiKey ? [this.apiKey] : [];

    const res = await this.httpGet(url, {
      accept: "application/json",
      headers,
    });

    if (res.status === 401 || res.status === 403) {
      throw new MarketEntitlementError(
        `Twelve Data entitlement denied (HTTP ${res.status}) for ${mic}`,
        {
          instrument,
          mic,
          source: this.source,
          httpStatus: res.status,
        },
      );
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
      throw new MarketRateLimitError(
        `Twelve Data rate limit exceeded (HTTP 429)`,
        {
          source: this.source,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          url,
        },
      );
    }

    if (res.status < 200 || res.status >= 300) {
      throw new DomainError(
        `Twelve Data request failed with HTTP ${res.status}: ${sanitizeMarketErrorText(res.text, 160, secrets)}`,
        {
          statusCode: 502,
          code: "TWELVEDATA_HTTP_ERROR",
          details: { status: res.status, url: redactMarketUrl(url) },
        },
      );
    }

    const parsed = parseLosslessJsonText(
      res.text,
      TWELVEDATA_SOURCE,
      "INVALID_TWELVEDATA_PAYLOAD",
      secrets,
    );

    const errCheck = TwelveDataErrorSchema.safeParse(parsed);
    if (errCheck.success) {
      const code = errCheck.data.code;
      const msg = sanitizeMarketErrorText(
        errCheck.data.message ?? "Twelve Data returned error status",
        200,
        secrets,
      );
      if (
        code === 401 ||
        code === 403 ||
        /upgrade|plan|pro|entitlement|forbidden/i.test(msg)
      ) {
        throw new MarketEntitlementError(
          `Twelve Data plan restriction (${code ?? 403}) for ${mic}: ${msg}`,
          {
            instrument,
            mic,
            source: this.source,
            httpStatus: code === 401 ? 401 : 403,
          },
        );
      }
      if (code === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
        throw new MarketRateLimitError(
          `Twelve Data rate limit exceeded: ${msg}`,
          {
            source: this.source,
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
            url,
          },
        );
      }
      if (options.allowEmptySeries && isEmptySeriesError(code, msg)) {
        return null;
      }
      throw new DomainError(`Twelve Data API error: ${msg}`, {
        statusCode: 502,
        code: "TWELVEDATA_API_ERROR",
        details: { code: code ?? null, url: redactMarketUrl(url) },
      });
    }

    return parsed;
  }

  async spot(instrument: string, currency: Currency): Promise<MarketQuote> {
    const parsedKey = parseCanonicalMarketKey(
      instrument,
      "equity",
      this.defaultMic,
    );
    if (parsedKey.kind !== "equity") {
      throw new ValidationError(
        `TwelveDataProvider expects equity instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }

    const expectedCurrency = normalizeCurrency(currency);
    const exMeta = resolveMarketExchange(parsedKey.mic);
    const params = new URLSearchParams({
      symbol: parsedKey.symbolOrId,
      mic_code: exMeta.mic,
      interval: "1day",
    });
    const url = `${this.baseUrl}/quote?${params.toString()}`;
    const raw = await this.requestJson(
      url,
      parsedKey.canonicalInstrument,
      exMeta.mic,
    );
    const dto = validateLosslessDto(
      raw,
      TwelveDataQuoteDtoSchema,
      TWELVEDATA_SOURCE,
      "INVALID_TWELVEDATA_PAYLOAD",
      this.apiKey ? [this.apiKey] : [],
    );

    if (
      dto.adjusted === true ||
      dto.basis === "adjusted" ||
      (dto.adjust !== undefined && dto.adjust.toLowerCase() !== "none")
    ) {
      const day = dto.datetime
        ? assertIsoDay(dto.datetime.slice(0, 10))
        : assertIsoDay(this.now().slice(0, 10));
      throw new RawPriceGapError(
        `Twelve Data returned split-adjusted spot price when raw basis is required for ${parsedKey.canonicalInstrument}`,
        {
          instrument: parsedKey.canonicalInstrument,
          mic: exMeta.mic,
          gapDays: [day],
          splitAdjustmentDetected: true,
        },
      );
    }

    resolveResponseExchange(exMeta.mic, dto.mic_code, dto.exchange);
    assertValidCurrencyMatch(dto.currency, expectedCurrency, TWELVEDATA_SOURCE);

    const value: Ratio = decimalToRatio(dto.close);
    let at: Instant;
    let effectiveDay: Day;
    if (dto.timestamp !== undefined) {
      at = unixSecondsToInstant(dto.timestamp);
      effectiveDay = dayInTimezone(at, exMeta.timezone);
    } else if (dto.datetime) {
      const day = assertIsoDay(dto.datetime.slice(0, 10));
      effectiveDay = day;
      at = localDayCloseToInstant(day, exMeta.closeTime, exMeta.timezone);
    } else {
      at = this.now();
      effectiveDay = dayInTimezone(at, exMeta.timezone);
    }

    return {
      instrument: parsedKey.canonicalInstrument,
      currency: expectedCurrency,
      value,
      at,
      source: this.source,
      basis: "raw",
      effectiveDay,
      mic: exMeta.mic,
      delayedSeconds: this.delayedSeconds,
    };
  }

  async historyWithDiagnostics(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<TwelveDataHistoryDiagnostics> {
    const parsedKey = parseCanonicalMarketKey(
      instrument,
      "equity",
      this.defaultMic,
    );
    if (parsedKey.kind !== "equity") {
      throw new ValidationError(
        `TwelveDataProvider expects equity instrument, received "${instrument}"`,
        { code: "INVALID_INSTRUMENT" },
      );
    }
    const startDay = assertIsoDay(from);
    const endDay = assertIsoDay(to);
    if (startDay > endDay) {
      throw new ValidationError(
        `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
        { code: "INVALID_DATE_RANGE" },
      );
    }

    const expectedCurrency = normalizeCurrency(currency);
    const exMeta = resolveMarketExchange(parsedKey.mic);
    const params = new URLSearchParams({
      symbol: parsedKey.symbolOrId,
      mic_code: exMeta.mic,
      interval: "1day",
      start_date: startDay,
      end_date: endDay,
      adjust: "none",
      order: "ASC",
    });
    const url = `${this.baseUrl}/time_series?${params.toString()}`;

    const raw = await this.requestJson(
      url,
      parsedKey.canonicalInstrument,
      exMeta.mic,
      { allowEmptySeries: true },
    );

    if (raw === null) {
      return {
        quotes: [],
        rawQuotes: [],
        adjustedQuotes: [],
        splitAdjustmentDetected: false,
        rawPriceGap: false,
        gapDays: [],
        splitEvents: [],
      };
    }

    const dto = validateLosslessDto(
      raw,
      TwelveDataTimeSeriesDtoSchema,
      TWELVEDATA_SOURCE,
      "INVALID_TWELVEDATA_PAYLOAD",
      this.apiKey ? [this.apiKey] : [],
    );

    if (dto.status.toLowerCase() !== "ok") {
      throw new DomainError(
        `Unexpected Twelve Data status "${dto.status}"`,
        {
          statusCode: 502,
          code: "TWELVEDATA_API_ERROR",
          details: { url: redactMarketUrl(url) },
        },
      );
    }

    const meta = dto.meta;
    if (meta) {
      resolveResponseExchange(exMeta.mic, meta.mic_code, meta.exchange);
      assertValidCurrencyMatch(
        meta.currency,
        expectedCurrency,
        TWELVEDATA_SOURCE,
      );
    }

    const values = dto.values ?? [];
    if (values.length === 0) {
      return {
        quotes: [],
        rawQuotes: [],
        adjustedQuotes: [],
        splitAdjustmentDetected: false,
        rawPriceGap: false,
        gapDays: [],
        splitEvents: [],
      };
    }

    const timezone = isValidTimeZone(meta?.exchange_timezone)
      ? meta.exchange_timezone.trim()
      : exMeta.timezone;

    const seriesMarkedAdjusted = Boolean(
      meta?.adjusted === true ||
        meta?.split_adjusted === true ||
        (meta?.adjust !== undefined && meta.adjust.toLowerCase() !== "none"),
    );

    const rawQuotes: MarketQuote[] = [];
    const adjustedQuotes: MarketQuote[] = [];
    const splitEvents: SplitAdjustmentEvent[] = [];
    const gapDaysSet = new Set<Day>();

    if (seriesMarkedAdjusted) {
      splitEvents.push({
        day: startDay,
        reason: "adjusted_series_metadata",
        detail: `Series metadata indicates adjusted prices (adjust=${String(meta?.adjust ?? "true")})`,
      });
    }

    for (const bar of values) {
      const barDay = assertIsoDay(bar.datetime.slice(0, 10));
      if (barDay < startDay || barDay > endDay) continue;

      const at = localDayCloseToInstant(barDay, exMeta.closeTime, timezone);

      if (bar.split_factor !== undefined) {
        const factorRatio = decimalToRatio(bar.split_factor);
        if (factorRatio.n !== factorRatio.d) {
          splitEvents.push({
            day: barDay,
            reason: "split_factor_reported",
            detail: `Corporate split factor ${bar.split_factor} recorded on ${barDay}`,
            splitFactor: bar.split_factor,
          });
        }
      }

      const barIsAdjusted =
        seriesMarkedAdjusted ||
        bar.split_adjusted === true ||
        bar.basis === "adjusted";

      if (barIsAdjusted || !bar.close) {
        const priceText = bar.adjusted_close ?? bar.close;
        if (priceText) {
          adjustedQuotes.push({
            instrument: parsedKey.canonicalInstrument,
            currency: expectedCurrency,
            value: decimalToRatio(priceText),
            at,
            source: this.source,
            basis: "adjusted",
            effectiveDay: barDay,
            mic: exMeta.mic,
            delayedSeconds: this.delayedSeconds,
            splitAdjusted: true,
          });
        }
        gapDaysSet.add(barDay);
        if (!seriesMarkedAdjusted) {
          splitEvents.push({
            day: barDay,
            reason: "adjusted_bar_flag",
            detail: `Bar on ${barDay} lacks unadjusted raw close`,
          });
        }
        continue;
      }

      rawQuotes.push({
        instrument: parsedKey.canonicalInstrument,
        currency: expectedCurrency,
        value: decimalToRatio(bar.close),
        at,
        source: this.source,
        basis: "raw",
        effectiveDay: barDay,
        mic: exMeta.mic,
        delayedSeconds: this.delayedSeconds,
      });

      if (bar.adjusted_close !== undefined) {
        adjustedQuotes.push({
          instrument: parsedKey.canonicalInstrument,
          currency: expectedCurrency,
          value: decimalToRatio(bar.adjusted_close),
          at,
          source: this.source,
          basis: "adjusted",
          effectiveDay: barDay,
          mic: exMeta.mic,
          delayedSeconds: this.delayedSeconds,
          splitAdjusted: true,
        });
      }
    }

    if (rawQuotes.length > 0 && adjustedQuotes.length > 0) {
      const cmp = analyzeSplitAdjustments({ rawQuotes, adjustedQuotes });
      if (cmp.splitAdjustmentDetected) {
        for (const ev of cmp.events) {
          splitEvents.push(ev);
        }
      }
    }

    const sortedRaw = [...rawQuotes].sort((a, b) =>
      a.effectiveDay.localeCompare(b.effectiveDay),
    );
    const sortedAdj = [...adjustedQuotes].sort((a, b) =>
      a.effectiveDay.localeCompare(b.effectiveDay),
    );
    const gapDays = [...gapDaysSet].sort();
    const rawPriceGap = gapDays.length > 0;
    const splitAdjustmentDetected =
      splitEvents.length > 0 || sortedAdj.length > 0;

    return {
      quotes: sortedRaw,
      rawQuotes: sortedRaw,
      adjustedQuotes: sortedAdj,
      splitAdjustmentDetected,
      rawPriceGap,
      gapDays,
      splitEvents,
    };
  }

  async history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<MarketQuote[]> {
    const diag = await this.historyWithDiagnostics(
      instrument,
      currency,
      from,
      to,
    );
    if (diag.rawPriceGap) {
      throw new RawPriceGapError(
        `Raw unadjusted price gap detected for ${instrument} (${diag.gapDays.join(", ")}); adjusted prices cannot substitute for real share quantities`,
        {
          instrument,
          mic:
            parseCanonicalMarketKey(instrument, "equity", this.defaultMic).mic,
          gapDays: diag.gapDays,
          splitAdjustmentDetected: diag.splitAdjustmentDetected,
        },
      );
    }
    return [...diag.rawQuotes];
  }
}
