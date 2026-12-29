import {
  type CreateMetalLotBodyDto,
  CreateMetalLotBodySchema,
  type GetMetalsOverviewQueryDto,
  GetMetalsOverviewQuerySchema,
  type MarketQuoteDto,
  type MetalChartPointDto,
  type MetalCodeDto,
  type MetalLotDto,
  type MetalLotIdParamsDto,
  MetalLotIdParamsSchema,
  type MetalLotResponseDto,
  MetalLotResponseSchema,
  type MetalPriceSeriesDto,
  type MetalsByMetalSummaryDto,
  type MetalsOverviewResponseDto,
  MetalsOverviewResponseSchema,
  type NbpGoldPanelDto,
  type UpdateMetalLotBodyDto,
  UpdateMetalLotBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  assertPurityPerMille,
  convertMetalQuoteToDisplayUnit,
  type Ctx,
  type Day,
  DomainError,
  formatRatioDecimalText,
  gramsToTroyOunces,
  type Id,
  type Instant,
  isRole,
  type MetalDisplayUnit,
  type MetalForm,
  normalizeCurrency,
  NotFoundError,
  parsePositiveDecimalToRatio,
  PRECIOUS_METAL_CODES,
  type PreciousMetalCode,
  priceMetalLot,
  type PriceProvider,
  type Quote,
  quotePricePerGramMinor,
  type Ratio,
  reducePositiveRatio,
  type Scope,
  type SupportedCurrency,
  troyOuncesToGrams,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { type ScopeDb, type Tx } from "@tresorium/db";
import {
  type CachedQuote,
  computeSpotTtlSeconds,
  fix,
  type FixOptions,
  isMarketSessionOpen,
  market,
  MarketEntitlementError,
  MissingFixError,
  type QuoteEntitlementTier,
  quotesWithMeta,
  sanitizeMarketErrorText,
  spotQuote,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { resolveTargetScope } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import { resolveWorkspaceMarketProvider } from "./marketProviders.js";
import {
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import {
  mapCachedQuoteDto,
  type MarketProvidersMap,
  mergeQuoteSeriesByDay,
  readScopedByokCachedHistory,
  readScopedByokCachedSpot,
  readScopedManualCsvHistory,
  readScopedManualCsvSpot,
  readSharedCachedHistory,
  readSharedCachedSpot,
  selectPreferredSpotQuote,
} from "./quotes.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import type { KekKeyring } from "./vault.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const DEFAULT_METALPRICE_ATTRIBUTION =
  "MetalpriceAPI (free tier non-commercial evaluation; attribution required)" as const;

export interface RegisterMetalRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly fxOptions?: FixOptions;
  readonly now?: () => Instant;
}

interface MetalLotDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly metal_code: PreciousMetalCode;
  readonly name: string;
  readonly form: MetalForm;
  readonly units: number;
  readonly gross_grams_n: string;
  readonly gross_grams_d: string;
  readonly purity_per_mille_n: string;
  readonly purity_per_mille_d: string;
  readonly acquired_on: string;
  readonly cost_minor: string;
  readonly cost_currency: string;
  readonly spread_bps: string;
  readonly notes: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): Instant {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError("Invalid timestamp", { code: "INVALID_INSTANT" });
  }
  return parsed.toISOString();
}

function toRatioDto(r: Ratio): { readonly n: string; readonly d: string } {
  return { n: r.n.toString(10), d: r.d.toString(10) };
}

function sumRatios(ratios: readonly Ratio[]): Ratio {
  let num = 0n;
  let den = 1n;
  for (const r of ratios) {
    if (r.n === 0n) continue;
    num = num * r.d + r.n * den;
    den = den * r.d;
  }
  if (num === 0n) return { n: 0n, d: 1n };
  return reducePositiveRatio(num, den);
}

function extractMetalProviderMeta(
  provider: PriceProvider,
  overrideLicenseTier?: string,
): {
  readonly provider: PriceProvider;
  readonly source: string;
  readonly licenseTier: string;
  readonly delayedSeconds: number;
  readonly commercialUseAllowed: boolean;
  readonly attribution: string;
  readonly unit: MetalDisplayUnit;
} {
  const meta = provider as unknown as {
    source?: string;
    licenseTier?: string;
    delayedSeconds?: number;
    commercialUseAllowed?: boolean;
    attribution?: string;
    unit?: string;
  };
  return {
    provider,
    source: meta.source?.trim() || "metalpriceapi",
    licenseTier: overrideLicenseTier?.trim() || meta.licenseTier?.trim() || "free",
    delayedSeconds:
      typeof meta.delayedSeconds === "number" &&
      Number.isFinite(meta.delayedSeconds) &&
      meta.delayedSeconds >= 0
        ? Math.trunc(meta.delayedSeconds)
        : 3600,
    commercialUseAllowed: Boolean(meta.commercialUseAllowed),
    attribution: meta.attribution?.trim() || DEFAULT_METALPRICE_ATTRIBUTION,
    unit: meta.unit === "g" ? "g" : "oz",
  };
}

function resolveMetalProviderMeta(options: RegisterMetalRoutesOptions) {
  const provider =
    options.quoteProviders?.metal ??
    market(
      "metal",
      options.marketDispatcher
        ? { dispatcher: options.marketDispatcher }
        : undefined,
    );
  return extractMetalProviderMeta(provider);
}

const VALID_QUOTE_TIERS: ReadonlySet<string> = new Set<QuoteEntitlementTier>([
  "public",
  "free",
  "delayed",
  "paid",
  "realtime",
  "byok",
]);

function normalizeQuoteEntitlementTier(
  licenseTier: string,
  fallback: QuoteEntitlementTier = "free",
): QuoteEntitlementTier {
  const normalized = licenseTier.trim().toLowerCase();
  return VALID_QUOTE_TIERS.has(normalized)
    ? (normalized as QuoteEntitlementTier)
    : fallback;
}

function computeRecommendedPollIntervalSeconds(
  licenseTier: string,
  nowIso: Instant,
): number {
  const tier = normalizeQuoteEntitlementTier(licenseTier, "free");
  const marketOpen = isMarketSessionOpen(nowIso);
  const ttl = computeSpotTtlSeconds({
    entitlementTier: tier,
    marketOpen,
  });
  return Math.max(15, ttl);
}

async function resolveLiveFxBestEffort(params: {
  readonly day: Day;
  readonly from: SupportedCurrency;
  readonly to: SupportedCurrency;
  readonly country: string;
  readonly viewActive: boolean;
  readonly forceCacheOnly: boolean;
  readonly options: RegisterMetalRoutesOptions;
  readonly cache: Map<string, Quote | null>;
}): Promise<Quote | null> {
  if (params.from === params.to) {
    return {
      instrument: `${params.from}/${params.to}`,
      currency: params.to,
      value: { n: 1n, d: 1n },
      at: params.options.now ? params.options.now() : new Date().toISOString(),
      source: "identity",
      basis: "fixing",
    };
  }
  const cacheKey = `${params.from}/${params.to}`;
  if (params.cache.has(cacheKey)) {
    return params.cache.get(cacheKey) ?? null;
  }

  const hasCustomFxProvider = Boolean(
    params.options.fxOptions?.liveProvider ||
      params.options.fxOptions?.nbpProvider ||
      params.options.fxOptions?.ecbProvider,
  );
  if (params.forceCacheOnly || (!params.viewActive && !hasCustomFxProvider)) {
    // Viewers & inactive tabs must never perform outbound network calls; check shared FX cache only
    if (params.options.scopePool) {
      const cached = await readSharedCachedSpot(params.options.scopePool, {
        source: null,
        licenseTier: "public",
        instrument: `${params.from}/${params.to}`,
        mic: "",
        currency: params.to,
        basis: "fixing",
      });
      if (cached) {
        const q: Quote = {
          instrument: cached.instrument,
          currency: cached.currency,
          value: cached.value,
          at: cached.at,
          source: cached.source,
          basis: cached.basis,
        };
        params.cache.set(cacheKey, q);
        return q;
      }
    }
    params.cache.set(cacheKey, null);
    return null;
  }

  const { db: _omitDb, ...safeFx } = params.options.fxOptions ?? {};
  try {
    const q = await fix(params.day, params.from, params.to, "live", {
      ...safeFx,
      country: params.country,
      ...(params.options.now ? { now: params.options.now } : {}),
    });
    params.cache.set(cacheKey, q);
    return q;
  } catch (err) {
    if (err instanceof MissingFixError || err instanceof DomainError) {
      params.cache.set(cacheKey, null);
      return null;
    }
    throw err;
  }
}

async function fetchSingleMetalSeries(params: {
  readonly ctx: Ctx;
  readonly scope: Scope;
  readonly metalCode: PreciousMetalCode;
  readonly displayCurrency: SupportedCurrency;
  readonly displayUnit: MetalDisplayUnit;
  readonly from: Day;
  readonly to: Day;
  readonly todayDay: Day;
  readonly workspaceCountry: string;
  readonly viewActive: boolean;
  readonly forceCacheOnly: boolean;
  readonly options: RegisterMetalRoutesOptions;
  readonly runScoped: ScopedRunner;
  readonly fxCache: Map<string, Quote | null>;
  readonly now: () => Instant;
}): Promise<{
  readonly series: MetalPriceSeriesDto;
  readonly minorPerGram: Ratio | null;
  readonly quoteAt: Instant | null;
  readonly quoteSource: string | null;
  readonly delayedSeconds: number;
  readonly stale: boolean;
  readonly providerLicenseTier: string;
  readonly providerDelayedSeconds: number;
}> {
  const canonicalInstrument = `metal:${params.metalCode}`;
  const resolved = await resolveWorkspaceMarketProvider({
    kind: "metal",
    runScoped: params.runScoped,
    ctx: params.ctx,
    quoteScope: params.scope,
    keyring: params.options.keyring,
    injectedProviders: params.options.quoteProviders,
    dispatcher: params.options.marketDispatcher,
    now: params.now,
  });
  const providerMeta = extractMetalProviderMeta(
    resolved.provider,
    resolved.byok?.licenseTier,
  );
  const nowIso = params.now();
  const recommendedPollIntervalSeconds = computeRecommendedPollIntervalSeconds(
    providerMeta.licenseTier,
    nowIso,
  );

  let spotQuoteDto: MarketQuoteDto | null = null;
  let spotQuoteObj: Quote | null = null;
  let historyQuotesDto: MarketQuoteDto[] = [];
  let spotStale = true;
  let entitlementMissing = false;
  let entitlementError: string | null = null;
  let fromCache = false;
  let refreshSkipped = false;

  const tryReadCachedInCurrency = async (
    targetCcy: SupportedCurrency,
  ): Promise<{
    readonly spot: MarketQuoteDto | null;
    readonly history: MarketQuoteDto[];
  }> => {
    let providerSpot: CachedQuote | null = null;
    let providerHistory: CachedQuote[] = [];

    if (resolved.byok) {
      providerSpot = await readScopedByokCachedSpot(params.runScoped, {
        scopeId: params.scope.scope_id,
        keyFingerprint: resolved.byok.keyFingerprint,
        source: providerMeta.source,
        licenseTier: providerMeta.licenseTier,
        instrument: canonicalInstrument,
        mic: "",
        currency: targetCcy,
        basis: "raw",
      });
      providerHistory = await readScopedByokCachedHistory(params.runScoped, {
        scopeId: params.scope.scope_id,
        keyFingerprint: resolved.byok.keyFingerprint,
        source: providerMeta.source,
        licenseTier: providerMeta.licenseTier,
        instrument: canonicalInstrument,
        mic: "",
        currency: targetCcy,
        basis: "raw",
        from: params.from,
        to: params.to,
      });
    } else {
      const sharedSpot = await readSharedCachedSpot(params.options.scopePool, {
        source: providerMeta.source,
        licenseTier: providerMeta.licenseTier,
        instrument: canonicalInstrument,
        mic: "",
        currency: targetCcy,
        basis: "raw",
      });
      const sharedHistory = await readSharedCachedHistory(
        params.options.scopePool,
        {
          source: providerMeta.source,
          licenseTier: providerMeta.licenseTier,
          instrument: canonicalInstrument,
          mic: "",
          currency: targetCcy,
          basis: "raw",
          from: params.from,
          to: params.to,
        },
      );
      const scopedByokSpot = await readScopedByokCachedSpot(params.runScoped, {
        scopeId: params.scope.scope_id,
        source: providerMeta.source,
        instrument: canonicalInstrument,
        mic: "",
        currency: targetCcy,
        basis: "raw",
      });
      const scopedByokHistory = await readScopedByokCachedHistory(
        params.runScoped,
        {
          scopeId: params.scope.scope_id,
          source: providerMeta.source,
          instrument: canonicalInstrument,
          mic: "",
          currency: targetCcy,
          basis: "raw",
          from: params.from,
          to: params.to,
        },
      );
      providerSpot = selectPreferredSpotQuote(sharedSpot, scopedByokSpot);
      providerHistory = mergeQuoteSeriesByDay(sharedHistory, scopedByokHistory);
    }

    const manualSpot = await readScopedManualCsvSpot(params.runScoped, {
      instrument: canonicalInstrument,
      mic: "",
      currency: targetCcy,
      basis: "raw",
      scopeId: params.scope.scope_id,
    });
    const manualHistory = await readScopedManualCsvHistory(params.runScoped, {
      instrument: canonicalInstrument,
      mic: "",
      currency: targetCcy,
      basis: "raw",
      from: params.from,
      to: params.to,
      scopeId: params.scope.scope_id,
    });

    const mergedSpot = selectPreferredSpotQuote(providerSpot, manualSpot);
    const mergedHistory = mergeQuoteSeriesByDay(providerHistory, manualHistory);

    return {
      spot: mergedSpot ? mapCachedQuoteDto(mergedSpot) : null,
      history: mergedHistory.map(mapCachedQuoteDto),
    };
  };

  if (!params.viewActive || params.forceCacheOnly) {
    refreshSkipped = true;
    fromCache = true;
    let cached = await tryReadCachedInCurrency(params.displayCurrency);
    if (
      !cached.spot &&
      cached.history.length === 0 &&
      params.displayCurrency !== "USD"
    ) {
      cached = await tryReadCachedInCurrency("USD");
    }
    spotQuoteDto = cached.spot;
    historyQuotesDto = cached.history;
    spotStale = spotQuoteDto === null;
  } else {
    const fetchForCurrency = async (
      targetCcy: SupportedCurrency,
    ): Promise<{
      readonly spot: MarketQuoteDto | null;
      readonly history: MarketQuoteDto[];
      readonly stale: boolean;
      readonly entitlementMissing: boolean;
      readonly entitlementError: string | null;
      readonly fromCache: boolean;
    }> => {
      let providerSpot: CachedQuote | null = null;
      let localStale = true;
      let localEntMissing = false;
      let localEntError: string | null = null;
      let localFromCache = false;

      try {
        const spotRes = await spotQuote(
          providerMeta.provider,
          canonicalInstrument,
          targetCcy,
          {
            ...(resolved.byok
              ? { byok: resolved.byok }
              : {
                  ...(params.options.scopePool
                    ? { db: params.options.scopePool }
                    : {}),
                  writerDb: params.options.workerPool ?? null,
                }),
            mic: "",
            basis: "raw",
            source: providerMeta.source,
            licenseTier: providerMeta.licenseTier,
            entitlementTier: normalizeQuoteEntitlementTier(
              providerMeta.licenseTier,
              "free",
            ),
            onEntitlementDenied: "return",
            allowStaleOnError: true,
            now: params.now,
          },
        );
        providerSpot = spotRes.quote;
        localStale = spotRes.stale;
        localEntMissing = spotRes.entitlementMissing;
        localEntError = spotRes.entitlementError;
        localFromCache = spotRes.fromCache;
      } catch (err) {
        if (err instanceof MarketEntitlementError) {
          localEntMissing = true;
          localEntError = sanitizeMarketErrorText(err);
        } else if (err instanceof DomainError) {
          localEntError = sanitizeMarketErrorText(err);
        } else {
          localEntError = "Metal spot quote unavailable";
        }
      }

      const manualSpot = await readScopedManualCsvSpot(params.runScoped, {
        instrument: canonicalInstrument,
        mic: "",
        currency: targetCcy,
        basis: "raw",
        scopeId: params.scope.scope_id,
      });
      const winningSpot = selectPreferredSpotQuote(providerSpot, manualSpot);
      if (winningSpot && manualSpot && winningSpot === manualSpot) {
        localStale = false;
        localFromCache = true;
      }

      let providerHistory: CachedQuote[] = [];
      try {
        const histRes = await quotesWithMeta(
          providerMeta.provider,
          canonicalInstrument,
          targetCcy,
          params.from,
          params.to,
          {
            ...(resolved.byok
              ? { byok: resolved.byok }
              : {
                  ...(params.options.scopePool
                    ? { db: params.options.scopePool }
                    : {}),
                  writerDb: params.options.workerPool ?? null,
                }),
            mic: "",
            basis: "raw",
            source: providerMeta.source,
            licenseTier: providerMeta.licenseTier,
            entitlementTier: normalizeQuoteEntitlementTier(
              providerMeta.licenseTier,
              "free",
            ),
            onEntitlementDenied: "return",
            now: params.now,
          },
        );
        providerHistory = [...histRes.quotes];
        if (histRes.entitlementMissing) {
          localEntMissing = true;
          localEntError = localEntError ?? histRes.entitlementError;
        }
      } catch {
        // Fallback to manual history below
      }

      const manualHist = await readScopedManualCsvHistory(params.runScoped, {
        instrument: canonicalInstrument,
        mic: "",
        currency: targetCcy,
        basis: "raw",
        from: params.from,
        to: params.to,
        scopeId: params.scope.scope_id,
      });
      const mergedHistory = mergeQuoteSeriesByDay(providerHistory, manualHist);

      return {
        spot: winningSpot ? mapCachedQuoteDto(winningSpot) : null,
        history: mergedHistory.map(mapCachedQuoteDto),
        stale: localStale,
        entitlementMissing: localEntMissing,
        entitlementError: localEntError,
        fromCache: localFromCache,
      };
    };

    let fetched = await fetchForCurrency(params.displayCurrency);
    if (
      !fetched.spot &&
      fetched.history.length === 0 &&
      params.displayCurrency !== "USD"
    ) {
      const usdFetched = await fetchForCurrency("USD");
      if (usdFetched.spot || usdFetched.history.length > 0) {
        fetched = usdFetched;
      }
    }

    spotQuoteDto = fetched.spot;
    historyQuotesDto = fetched.history;
    spotStale = fetched.stale;
    entitlementMissing = fetched.entitlementMissing;
    entitlementError = fetched.entitlementError;
    fromCache = fetched.fromCache;
  }

  let minorPerGram: Ratio | null = null;
  let spotPerDisplayUnitDecimal: string | null = null;
  let spotPerDisplayUnitMinor: string | null = null;

  const quoteCurrencyNeeded =
    spotQuoteDto?.currency ??
    historyQuotesDto[historyQuotesDto.length - 1]?.currency ??
    null;

  let fxForSeries: Quote | null = null;
  if (
    quoteCurrencyNeeded &&
    normalizeCurrency(quoteCurrencyNeeded) !== params.displayCurrency
  ) {
    fxForSeries = await resolveLiveFxBestEffort({
      day: params.todayDay,
      from: normalizeCurrency(quoteCurrencyNeeded),
      to: params.displayCurrency,
      country: params.workspaceCountry,
      viewActive: params.viewActive,
      forceCacheOnly: params.forceCacheOnly,
      options: params.options,
      cache: params.fxCache,
    });
  }

  if (spotQuoteDto) {
    spotQuoteObj = {
      instrument: spotQuoteDto.instrument,
      currency: spotQuoteDto.currency,
      value: {
        n: BigInt(spotQuoteDto.value.n),
        d: BigInt(spotQuoteDto.value.d),
      },
      at: spotQuoteDto.at,
      source: spotQuoteDto.source,
      basis: spotQuoteDto.basis,
    };

    const quoteCcy = normalizeCurrency(spotQuoteObj.currency);
    if (quoteCcy === params.displayCurrency || fxForSeries !== null) {
      const conv = convertMetalQuoteToDisplayUnit({
        quoteValue: spotQuoteObj.value,
        quoteCurrency: quoteCcy,
        quoteUnit: providerMeta.unit,
        targetCurrency: params.displayCurrency,
        displayUnit: params.displayUnit,
        fxQuote: fxForSeries,
      });
      minorPerGram = conv.minorPerGram;
      spotPerDisplayUnitDecimal = conv.majorPerDisplayUnitDecimal;
      spotPerDisplayUnitMinor = conv.minorPerDisplayUnitRounded.toString(10);
    } else {
      spotStale = true;
    }
  }

  const chartPoints: MetalChartPointDto[] = [];
  for (const h of historyQuotesDto) {
    const pointCcy = normalizeCurrency(h.currency);
    let pointFx: Quote | null = null;
    if (pointCcy !== params.displayCurrency) {
      pointFx =
        quoteCurrencyNeeded && normalizeCurrency(quoteCurrencyNeeded) === pointCcy
          ? fxForSeries
          : await resolveLiveFxBestEffort({
              day: params.todayDay,
              from: pointCcy,
              to: params.displayCurrency,
              country: params.workspaceCountry,
              viewActive: params.viewActive,
              forceCacheOnly: params.forceCacheOnly,
              options: params.options,
              cache: params.fxCache,
            });
      if (!pointFx) {
        continue;
      }
    }
    const conv = convertMetalQuoteToDisplayUnit({
      quoteValue: { n: BigInt(h.value.n), d: BigInt(h.value.d) },
      quoteCurrency: pointCcy,
      quoteUnit: providerMeta.unit,
      targetCurrency: params.displayCurrency,
      displayUnit: params.displayUnit,
      fxQuote: pointFx,
    });
    chartPoints.push({
      day: h.effectiveDay,
      quotedAt: h.quotedAt,
      unitPriceDecimal: conv.majorPerDisplayUnitDecimal,
      unitPriceMinor: conv.minorPerDisplayUnitRounded.toString(10),
      source: h.source,
      delayedSeconds: h.delayedSeconds,
    });
  }

  const effectiveDelayedSeconds =
    spotQuoteDto?.delayedSeconds ??
    historyQuotesDto[historyQuotesDto.length - 1]?.delayedSeconds ??
    providerMeta.delayedSeconds;

  const seriesDto: MetalPriceSeriesDto = {
    metalCode: params.metalCode,
    canonicalInstrument,
    visibility: params.scope.visibility,
    currency: params.displayCurrency,
    displayUnit: params.displayUnit,
    spotQuote: spotQuoteDto,
    spotPerDisplayUnitDecimal,
    spotPerDisplayUnitMinor,
    delayedSeconds: effectiveDelayedSeconds,
    quotedAt: spotQuoteDto?.quotedAt ?? null,
    fetchedAt: spotQuoteDto?.fetchedAt ?? null,
    stale: spotStale,
    entitlementMissing,
    entitlementError,
    licenseTier: providerMeta.licenseTier,
    recommendedPollIntervalSeconds,
    commercialUseAllowed: providerMeta.commercialUseAllowed,
    attribution: providerMeta.attribution,
    history: chartPoints,
    fromCache,
    refreshSkipped,
  };

  return {
    series: seriesDto,
    minorPerGram,
    quoteAt: spotQuoteDto?.quotedAt ?? null,
    quoteSource: spotQuoteDto?.source ?? null,
    delayedSeconds: effectiveDelayedSeconds,
    stale: spotStale,
    providerLicenseTier: providerMeta.licenseTier,
    providerDelayedSeconds: providerMeta.delayedSeconds,
  };
}

async function fetchNbpGoldPanel(params: {
  readonly from: Day;
  readonly to: Day;
  readonly viewActive: boolean;
  readonly forceCacheOnly: boolean;
  readonly visibility?: Visibility;
  readonly options: RegisterMetalRoutesOptions;
  readonly runScoped: ScopedRunner;
  readonly now: () => Instant;
}): Promise<NbpGoldPanelDto> {
  const goldProvider =
    params.options.quoteProviders?.goldPL ??
    market(
      "goldPL",
      params.options.marketDispatcher
        ? { dispatcher: params.options.marketDispatcher }
        : undefined,
    );
  const meta = goldProvider as unknown as {
    source?: string;
    licenseTier?: string;
  };
  const source = meta.source?.trim() || "nbp:gold";
  const licenseTier = meta.licenseTier?.trim() || "public";

  if (!params.viewActive || params.forceCacheOnly) {
    const sharedSpot = await readSharedCachedSpot(params.options.scopePool, {
      source,
      licenseTier,
      instrument: "goldPL:XAU",
      mic: "",
      currency: "PLN",
      basis: "fixing",
    });
    const manualSpot = await readScopedManualCsvSpot(params.runScoped, {
      instrument: "goldPL:XAU",
      mic: "",
      currency: "PLN",
      basis: "fixing",
      ...(params.visibility ? { visibility: params.visibility } : {}),
    });
    const cachedSpot = selectPreferredSpotQuote(sharedSpot, manualSpot);

    const sharedHist = await readSharedCachedHistory(params.options.scopePool, {
      source,
      licenseTier,
      instrument: "goldPL:XAU",
      mic: "",
      currency: "PLN",
      basis: "fixing",
      from: params.from,
      to: params.to,
    });
    const manualHist = await readScopedManualCsvHistory(params.runScoped, {
      instrument: "goldPL:XAU",
      mic: "",
      currency: "PLN",
      basis: "fixing",
      from: params.from,
      to: params.to,
      ...(params.visibility ? { visibility: params.visibility } : {}),
    });
    const hist = mergeQuoteSeriesByDay(sharedHist, manualHist);

    const latestQuote = cachedSpot
      ? mapCachedQuoteDto(cachedSpot)
      : hist.length > 0
        ? mapCachedQuoteDto(hist[hist.length - 1]!)
        : null;
    return {
      instrument: "goldPL:XAU",
      source,
      basis: "fixing",
      unit: "g",
      currency: "PLN",
      latestQuote,
      history: hist.map(mapCachedQuoteDto),
      stale: latestQuote === null,
      fromCache: true,
      refreshSkipped: true,
    };
  }

  let providerSpot: CachedQuote | null = null;
  let stale = true;
  let fromCache = false;
  try {
    const spotRes = await spotQuote(goldProvider, "goldPL:XAU", "PLN", {
      ...(params.options.scopePool ? { db: params.options.scopePool } : {}),
      writerDb: params.options.workerPool ?? null,
      mic: "",
      basis: "fixing",
      source,
      licenseTier,
      entitlementTier: normalizeQuoteEntitlementTier(licenseTier, "public"),
      onEntitlementDenied: "return",
      allowStaleOnError: true,
      now: params.now,
    });
    providerSpot = spotRes.quote;
    stale = spotRes.stale;
    fromCache = spotRes.fromCache;
  } catch {
    // Graceful fallback to cached/manual fixing
  }

  let providerHist: CachedQuote[] = [];
  try {
    const histRes = await quotesWithMeta(
      goldProvider,
      "goldPL:XAU",
      "PLN",
      params.from,
      params.to,
      {
        ...(params.options.scopePool ? { db: params.options.scopePool } : {}),
        writerDb: params.options.workerPool ?? null,
        mic: "",
        basis: "fixing",
        source,
        licenseTier,
        onEntitlementDenied: "return",
        now: params.now,
      },
    );
    providerHist = [...histRes.quotes];
  } catch {
    // Graceful fallback to manual fixing
  }

  const manualHist = await readScopedManualCsvHistory(params.runScoped, {
    instrument: "goldPL:XAU",
    mic: "",
    currency: "PLN",
    basis: "fixing",
    from: params.from,
    to: params.to,
    ...(params.visibility ? { visibility: params.visibility } : {}),
  });
  const mergedHist = mergeQuoteSeriesByDay(providerHist, manualHist);
  const historyDtos = mergedHist.map(mapCachedQuoteDto);

  const manualSpot = await readScopedManualCsvSpot(params.runScoped, {
    instrument: "goldPL:XAU",
    mic: "",
    currency: "PLN",
    basis: "fixing",
    ...(params.visibility ? { visibility: params.visibility } : {}),
  });
  const winningSpot = selectPreferredSpotQuote(providerSpot, manualSpot);
  let latestDto: MarketQuoteDto | null = winningSpot
    ? mapCachedQuoteDto(winningSpot)
    : null;
  if (winningSpot && manualSpot && winningSpot === manualSpot) {
    stale = false;
    fromCache = true;
  } else if (!latestDto && historyDtos.length > 0) {
    latestDto = historyDtos[historyDtos.length - 1]!;
    stale = false;
  }

  return {
    instrument: "goldPL:XAU",
    source,
    basis: "fixing",
    unit: "g",
    currency: "PLN",
    latestQuote: latestDto,
    history: historyDtos,
    stale,
    fromCache,
    refreshSkipped: false,
  };
}

function mapMetalLotRowToDto(params: {
  readonly row: MetalLotDbRow;
  readonly displayCurrency: SupportedCurrency;
  readonly displayUnit: MetalDisplayUnit;
  readonly minorPerGram: Ratio | null;
  readonly costFxQuote: Quote | null;
  readonly quoteAt: Instant | null;
  readonly quoteSource: string | null;
  readonly delayedSeconds: number;
  readonly stale: boolean;
}): {
  readonly dto: MetalLotDto;
  readonly pureGramsRatio: Ratio;
  readonly pureTroyOuncesRatio: Ratio;
} {
  const { row } = params;
  const unitGross: Ratio = reducePositiveRatio(
    BigInt(row.gross_grams_n),
    BigInt(row.gross_grams_d),
  );
  const purity: Ratio = reducePositiveRatio(
    BigInt(row.purity_per_mille_n),
    BigInt(row.purity_per_mille_d),
  );
  const spreadBps = BigInt(row.spread_bps);
  const costMinor = BigInt(row.cost_minor);
  const costCurrency = normalizeCurrency(row.cost_currency);
  const acquiredOn = assertIsoDay(String(row.acquired_on).slice(0, 10));

  const priced = priceMetalLot(
    {
      id: row.id,
      metalCode: row.metal_code,
      name: row.name,
      form: row.form,
      units: Number(row.units),
      grossGramsPerUnit: unitGross,
      purityPerMille: purity,
      acquiredOn,
      costMinor,
      costCurrency,
      spreadBps,
    },
    {
      targetCurrency: params.displayCurrency,
      displayUnit: params.displayUnit,
      minorPerGram: params.minorPerGram,
      costFxQuote: params.costFxQuote,
    },
  );

  const dto: MetalLotDto = {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    metalCode: row.metal_code,
    name: row.name,
    form: row.form,
    units: Number(row.units),
    unitGrossGrams: toRatioDto(priced.unitGrossGrams),
    unitGrossGramsDecimal: formatRatioDecimalText(priced.unitGrossGrams, 8),
    totalGrossGrams: toRatioDto(priced.totalGrossGrams),
    totalGrossGramsDecimal: formatRatioDecimalText(priced.totalGrossGrams, 8),
    purityPerMille: toRatioDto(priced.purityPerMille),
    purityPerMilleDecimal: formatRatioDecimalText(priced.purityPerMille, 4),
    pureGrams: toRatioDto(priced.pureGrams),
    pureGramsDecimal: formatRatioDecimalText(priced.pureGrams, 8),
    pureTroyOunces: toRatioDto(priced.pureTroyOunces),
    pureTroyOuncesDecimal: formatRatioDecimalText(priced.pureTroyOunces, 8),
    acquiredOn,
    cost: {
      minor: costMinor.toString(10),
      currency: costCurrency,
    },
    spreadBps: spreadBps.toString(10),
    notes: row.notes,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: String(row.revision),
    valuation: {
      displayCurrency: params.displayCurrency,
      displayUnit: params.displayUnit,
      pureMassDisplay: priced.displayPureMassText,
      minorPerGram: params.minorPerGram ? toRatioDto(params.minorPerGram) : null,
      spotValue:
        priced.spotMinor !== null
          ? {
              minor: priced.spotMinor.toString(10),
              currency: params.displayCurrency,
            }
          : null,
      buybackValue:
        priced.buybackMinor !== null
          ? {
              minor: priced.buybackMinor.toString(10),
              currency: params.displayCurrency,
            }
          : null,
      costInDisplayCurrency:
        priced.costInTargetMinor !== null
          ? {
              minor: priced.costInTargetMinor.toString(10),
              currency: params.displayCurrency,
            }
          : null,
      spotGainLoss:
        priced.spotGainLossMinor !== null
          ? {
              minor: priced.spotGainLossMinor.toString(10),
              currency: params.displayCurrency,
            }
          : null,
      buybackGainLoss:
        priced.buybackGainLossMinor !== null
          ? {
              minor: priced.buybackGainLossMinor.toString(10),
              currency: params.displayCurrency,
            }
          : null,
      spreadCost:
        priced.spreadCostMinor !== null
          ? {
              minor: priced.spreadCostMinor.toString(10),
              currency: params.displayCurrency,
            }
          : null,
      fxMissing: priced.fxMissing,
      quoteAt: params.quoteAt,
      quoteSource: params.quoteSource,
      delayedSeconds: params.delayedSeconds,
      stale: params.stale || params.minorPerGram === null,
    },
  };

  return {
    dto,
    pureGramsRatio: priced.pureGrams,
    pureTroyOuncesRatio: priced.pureTroyOunces,
  };
}

function parseBodyGrossGrams(
  grossWeight: string,
  grossUnit: MetalDisplayUnit | undefined,
): Ratio {
  const parsed = parsePositiveDecimalToRatio(grossWeight, 12);
  return grossUnit === "oz" ? troyOuncesToGrams(parsed) : parsed;
}

export interface CreateMetalLotOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly now?: () => Instant;
}

export async function createMetalLot(
  tx: Tx,
  ctx: Ctx,
  body: CreateMetalLotBodyDto,
  options: CreateMetalLotOptions = {},
): Promise<MetalLotDto> {
  await assertWriterRole(tx);
  const trimmedName = body.name.trim();
  assertNoCardSecretsInText(trimmedName, "name");
  if (typeof body.notes === "string" && body.notes.length > 0) {
    assertNoCardSecretsInText(body.notes, "notes");
  }

  const visibility = body.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const grossGramsPerUnit = parseBodyGrossGrams(
    body.grossWeight,
    body.grossUnit,
  );
  const purityPerMille = assertPurityPerMille(
    parsePositiveDecimalToRatio(body.purityPerMille, 6),
  );
  const acquiredOn = assertIsoDay(body.acquiredOn);
  const costCurrency = normalizeCurrency(body.cost.currency);
  const costMinor = assertPgBigInt(BigInt(body.cost.minor), "cost.minor");
  const units = body.units ?? 1;
  const spreadBps = BigInt(body.spreadBps ?? 0);
  const notes =
    body.notes !== undefined &&
    body.notes !== null &&
    body.notes.trim().length > 0
      ? body.notes.trim()
      : null;
  const nowIso = (options.now ?? (() => new Date().toISOString()))();

  const insRes = await tx.client.query<MetalLotDbRow>(
    `INSERT INTO public.metal_lots (
       workspace_id, scope_id, owner_user_id, visibility,
       metal_code, name, form, units,
       gross_grams_n, gross_grams_d,
       purity_per_mille_n, purity_per_mille_d,
       acquired_on, cost_minor, cost_currency, spread_bps,
       notes, created_at, updated_at
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::text, $6::text, $7::text, $8::integer,
       $9::numeric(78,0), $10::numeric(78,0),
       $11::numeric(78,0), $12::numeric(78,0),
       $13::date, $14::bigint, $15::text, $16::bigint,
       $17::text, $18::timestamptz, $18::timestamptz
     )
     RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
               metal_code, name, form, units,
               gross_grams_n::text AS gross_grams_n,
               gross_grams_d::text AS gross_grams_d,
               purity_per_mille_n::text AS purity_per_mille_n,
               purity_per_mille_d::text AS purity_per_mille_d,
               acquired_on::text AS acquired_on,
               cost_minor::text AS cost_minor,
               cost_currency,
               spread_bps::text AS spread_bps,
               notes, archived_at, created_at, updated_at,
               revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      body.metalCode,
      trimmedName,
      body.form,
      units,
      grossGramsPerUnit.n.toString(10),
      grossGramsPerUnit.d.toString(10),
      purityPerMille.n.toString(10),
      purityPerMille.d.toString(10),
      acquiredOn,
      costMinor.toString(10),
      costCurrency,
      spreadBps.toString(10),
      notes,
      nowIso,
    ],
  );
  const row = insRes.rows[0]!;

  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  schedulePortfolioAudit(
    tx,
    {
      ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      auditEnabled,
      auditIp: options.auditIp ?? null,
      auditUserAgent: options.auditUserAgent ?? null,
    },
    {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.METAL_LOT_CREATE,
      result: "success",
      scope,
    },
  );

  const mapped = mapMetalLotRowToDto({
    row,
    displayCurrency: costCurrency,
    displayUnit: body.grossUnit ?? "g",
    minorPerGram: null,
    costFxQuote: null,
    quoteAt: null,
    quoteSource: null,
    delayedSeconds: 0,
    stale: true,
  });
  return mapped.dto;
}

export function registerMetalRoutes(
  app: FastifyInstance,
  options: RegisterMetalRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  const now = options.now ?? (() => new Date().toISOString());

  registerV1Route<
    unknown,
    GetMetalsOverviewQueryDto,
    unknown,
    MetalsOverviewResponseDto
  >(app, {
    method: "GET",
    path: "/metals/overview",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Fetch physical precious-metal holdings (XAU/XAG/XPT/XPD) with immutable exact pure mass, cost vs spot vs buyback valuation, license-aware MetalpriceAPI series, and separate official NBP Gold PLN/g fixing panel",
    tags: ["investments"],
    querySchema: GetMetalsOverviewQuerySchema,
    responseSchema: MetalsOverviewResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view = parseViewParam(query.view ?? "all");
      const displayUnit: MetalDisplayUnit = query.unit ?? "g";
      const selectedMetal: MetalCodeDto = query.metal ?? "XAU";
      const includeArchived = query.includeArchived === "true";
      const viewActive = query.viewActive !== "false";

      const todayDay = assertIsoDay(now().slice(0, 10));
      const toDay = query.to ? assertIsoDay(query.to) : todayDay;
      const fromDay = query.from
        ? assertIsoDay(query.from)
        : Temporal.PlainDate.from(toDay).subtract({ days: 30 }).toString();
      if (fromDay > toDay) {
        throw new ValidationError(
          `Invalid date range: from (${fromDay}) must be <= to (${toDay})`,
          { code: "INVALID_DATE_RANGE" },
        );
      }

      const dbSnapshot = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        const wsRes = await tx.client.query<{
          base_currency: string;
          country: string;
        }>(
          `SELECT base_currency, country
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const roleRes = await tx.client.query<{ role: string }>(
          `SELECT app_rls.ctx_role() AS role`,
        );
        const roleRaw = roleRes.rows[0]?.role ?? ctx.role;
        const canWrite =
          isRole(roleRaw) && (roleRaw === "owner" || roleRaw === "member");
        const workspaceCurrency = normalizeCurrency(
          wsRes.rows[0]?.base_currency ?? "PLN",
        );
        const workspaceCountry = (wsRes.rows[0]?.country ?? "PL").trim().toUpperCase();

        const lotsRes = await tx.client.query<MetalLotDbRow>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  metal_code, name, form, units,
                  gross_grams_n::text AS gross_grams_n,
                  gross_grams_d::text AS gross_grams_d,
                  purity_per_mille_n::text AS purity_per_mille_n,
                  purity_per_mille_d::text AS purity_per_mille_d,
                  acquired_on::text AS acquired_on,
                  cost_minor::text AS cost_minor,
                  cost_currency,
                  spread_bps::text AS spread_bps,
                  notes, archived_at, created_at, updated_at,
                  revision::text AS revision
           FROM public.metal_lots
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             ${includeArchived ? "" : "AND archived_at IS NULL"}
           ORDER BY acquired_on DESC, created_at DESC, id DESC`,
          [scopeIds],
        );

        const scopesRes = await tx.client.query<{
          id: string;
          workspace_id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT id, workspace_id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND id = ANY($1::uuid[])
           ORDER BY visibility DESC, id ASC`,
          [scopeIds],
        );

        return {
          canWrite,
          workspaceCurrency,
          workspaceCountry,
          lots: lotsRes.rows,
          scopes: scopesRes.rows,
        };
      });

      const forceCacheOnly = ctx.role === "viewer" || !dbSnapshot.canWrite;
      const effectiveViewActive = !forceCacheOnly && viewActive;

      const displayCurrency = query.currency
        ? normalizeCurrency(query.currency)
        : dbSnapshot.workspaceCurrency;

      const scopeById = new Map<Id, Scope>();
      for (const s of dbSnapshot.scopes) {
        scopeById.set(s.id, {
          workspace_id: s.workspace_id,
          scope_id: s.id,
          owner_user_id: s.owner_user_id,
          visibility: s.visibility,
        });
      }

      const scopeMetalPairsMap = new Map<
        string,
        { readonly scope: Scope; readonly metalCode: PreciousMetalCode }
      >();
      let hasSelectedMetal = false;
      for (const l of dbSnapshot.lots) {
        const sc = scopeById.get(l.scope_id);
        if (!sc) continue;
        if (l.metal_code === selectedMetal) {
          hasSelectedMetal = true;
        }
        const pairKey = `${sc.scope_id}::${l.metal_code}`;
        if (!scopeMetalPairsMap.has(pairKey)) {
          scopeMetalPairsMap.set(pairKey, {
            scope: sc,
            metalCode: l.metal_code,
          });
        }
      }

      if (!hasSelectedMetal && dbSnapshot.scopes.length > 0) {
        const preferredVis: Visibility = view === "mine" ? "private" : "shared";
        const defaultScopeRow =
          dbSnapshot.scopes.find((s) => s.visibility === preferredVis) ??
          dbSnapshot.scopes[0]!;
        const defaultScope = scopeById.get(defaultScopeRow.id)!;
        scopeMetalPairsMap.set(`${defaultScope.scope_id}::${selectedMetal}`, {
          scope: defaultScope,
          metalCode: selectedMetal,
        });
      }

      const scopeMetalPairs = [...scopeMetalPairsMap.values()].sort(
        (a, b) =>
          a.metalCode.localeCompare(b.metalCode) ||
          a.scope.visibility.localeCompare(b.scope.visibility) ||
          a.scope.scope_id.localeCompare(b.scope.scope_id),
      );

      const fxCache = new Map<string, Quote | null>();
      const seriesList: MetalPriceSeriesDto[] = [];
      const pricingByScopeAndMetal = new Map<
        string,
        {
          readonly minorPerGram: Ratio | null;
          readonly quoteAt: Instant | null;
          readonly quoteSource: string | null;
          readonly delayedSeconds: number;
          readonly stale: boolean;
        }
      >();

      let resolvedOverviewProviderMeta: {
        readonly licenseTier: string;
        readonly delayedSeconds: number;
      } | null = null;

      // Strictly outside any DB transaction: fetch MetalpriceAPI series & live FX isolated per (scope_id, metalCode)
      for (const pair of scopeMetalPairs) {
        const res = await fetchSingleMetalSeries({
          ctx,
          scope: pair.scope,
          metalCode: pair.metalCode,
          displayCurrency,
          displayUnit,
          from: fromDay,
          to: toDay,
          todayDay,
          workspaceCountry: dbSnapshot.workspaceCountry,
          viewActive: effectiveViewActive,
          forceCacheOnly,
          options,
          runScoped,
          fxCache,
          now,
        });
        seriesList.push(res.series);
        if (
          resolvedOverviewProviderMeta === null ||
          pair.metalCode === selectedMetal
        ) {
          resolvedOverviewProviderMeta = {
            licenseTier: res.providerLicenseTier,
            delayedSeconds: res.providerDelayedSeconds,
          };
        }
        pricingByScopeAndMetal.set(`${pair.scope.scope_id}::${pair.metalCode}`, {
          minorPerGram: res.minorPerGram,
          quoteAt: res.quoteAt,
          quoteSource: res.quoteSource,
          delayedSeconds: res.delayedSeconds,
          stale: res.stale,
        });
      }

      // Resolve live FX for lot cost currencies != displayCurrency
      const uniqueCostCurrencies = [
        ...new Set(
          dbSnapshot.lots.map((l) => normalizeCurrency(l.cost_currency)),
        ),
      ].sort();
      for (const costCcy of uniqueCostCurrencies) {
        await resolveLiveFxBestEffort({
          day: todayDay,
          from: costCcy,
          to: displayCurrency,
          country: dbSnapshot.workspaceCountry,
          viewActive: effectiveViewActive,
          forceCacheOnly,
          options,
          cache: fxCache,
        });
      }

      // Strictly separate Official NBP Gold PLN/g fixing panel
      const nbpManualVisibility: Visibility | undefined =
        view === "mine" ? "private" : view === "ours" ? "shared" : undefined;
      const nbpGold = await fetchNbpGoldPanel({
        from: fromDay,
        to: toDay,
        viewActive: effectiveViewActive,
        forceCacheOnly,
        ...(nbpManualVisibility ? { visibility: nbpManualVisibility } : {}),
        options,
        runScoped,
        now,
      });

      const lotDtos: MetalLotDto[] = [];
      const activeLotsForSummary: Array<{
        readonly dto: MetalLotDto;
        readonly pureGramsRatio: Ratio;
        readonly pureTroyOuncesRatio: Ratio;
      }> = [];

      const providerMeta =
        resolvedOverviewProviderMeta ?? resolveMetalProviderMeta(options);
      for (const row of dbSnapshot.lots) {
        const marketInfo = pricingByScopeAndMetal.get(
          `${row.scope_id}::${row.metal_code}`,
        );
        const costCcy = normalizeCurrency(row.cost_currency);
        const costFx =
          costCcy === displayCurrency
            ? null
            : fxCache.get(`${costCcy}/${displayCurrency}`) ?? null;
        const mapped = mapMetalLotRowToDto({
          row,
          displayCurrency,
          displayUnit,
          minorPerGram: marketInfo?.minorPerGram ?? null,
          costFxQuote: costFx,
          quoteAt: marketInfo?.quoteAt ?? null,
          quoteSource: marketInfo?.quoteSource ?? null,
          delayedSeconds:
            marketInfo?.delayedSeconds ?? providerMeta.delayedSeconds,
          stale: marketInfo?.stale ?? true,
        });
        lotDtos.push(mapped.dto);
        if (row.archived_at === null) {
          activeLotsForSummary.push(mapped);
        }
      }

      let valuedLotCount = 0;
      let totalCost = 0n;
      let hasAllCosts = activeLotsForSummary.length > 0;
      let totalSpot = 0n;
      let hasAnySpot = false;
      let hasAllSpots = activeLotsForSummary.length > 0;
      let totalBuyback = 0n;

      const byMetalBuckets = new Map<
        PreciousMetalCode,
        {
          readonly pureGrams: Ratio[];
          readonly pureOunces: Ratio[];
          costMinor: bigint | null;
          spotMinor: bigint | null;
          buybackMinor: bigint | null;
        }
      >();

      for (const entry of activeLotsForSummary) {
        const { dto, pureGramsRatio, pureTroyOuncesRatio } = entry;
        let bucket = byMetalBuckets.get(dto.metalCode);
        if (!bucket) {
          bucket = {
            pureGrams: [],
            pureOunces: [],
            costMinor: 0n,
            spotMinor: 0n,
            buybackMinor: 0n,
          };
          byMetalBuckets.set(dto.metalCode, bucket);
        }
        bucket.pureGrams.push(pureGramsRatio);
        bucket.pureOunces.push(pureTroyOuncesRatio);

        if (dto.valuation.costInDisplayCurrency) {
          const c = BigInt(dto.valuation.costInDisplayCurrency.minor);
          totalCost = assertPgBigInt(totalCost + c, "totalCostMinor");
          if (bucket.costMinor !== null) {
            bucket.costMinor = assertPgBigInt(
              bucket.costMinor + c,
              "metalCostMinor",
            );
          }
        } else {
          hasAllCosts = false;
          bucket.costMinor = null;
        }

        if (dto.valuation.spotValue && dto.valuation.buybackValue) {
          valuedLotCount += 1;
          hasAnySpot = true;
          const sp = BigInt(dto.valuation.spotValue.minor);
          const bb = BigInt(dto.valuation.buybackValue.minor);
          totalSpot = assertPgBigInt(totalSpot + sp, "totalSpotMinor");
          totalBuyback = assertPgBigInt(totalBuyback + bb, "totalBuybackMinor");
          if (bucket.spotMinor !== null) {
            bucket.spotMinor = assertPgBigInt(
              bucket.spotMinor + sp,
              "metalSpotMinor",
            );
          }
          if (bucket.buybackMinor !== null) {
            bucket.buybackMinor = assertPgBigInt(
              bucket.buybackMinor + bb,
              "metalBuybackMinor",
            );
          }
        } else {
          hasAllSpots = false;
          bucket.spotMinor = null;
          bucket.buybackMinor = null;
        }
      }

      const totalsByMetal: MetalsByMetalSummaryDto[] = PRECIOUS_METAL_CODES.filter(
        (m) => byMetalBuckets.has(m),
      ).map((m) => {
        const b = byMetalBuckets.get(m)!;
        return {
          metalCode: m,
          pureGramsDecimal: formatRatioDecimalText(sumRatios(b.pureGrams), 8),
          pureTroyOuncesDecimal: formatRatioDecimalText(
            sumRatios(b.pureOunces),
            8,
          ),
          costMinor: b.costMinor !== null ? b.costMinor.toString(10) : null,
          spotMinor: b.spotMinor !== null ? b.spotMinor.toString(10) : null,
          buybackMinor:
            b.buybackMinor !== null ? b.buybackMinor.toString(10) : null,
        };
      });

      const resolvedCostTotal =
        activeLotsForSummary.length === 0
          ? "0"
          : hasAllCosts
            ? totalCost.toString(10)
            : null;
      const resolvedSpotTotal =
        activeLotsForSummary.length === 0
          ? "0"
          : hasAnySpot && hasAllSpots
            ? totalSpot.toString(10)
            : null;
      const resolvedBuybackTotal =
        activeLotsForSummary.length === 0
          ? "0"
          : hasAnySpot && hasAllSpots
            ? totalBuyback.toString(10)
            : null;

      const recommendedPollIntervalSeconds = computeRecommendedPollIntervalSeconds(
        providerMeta.licenseTier,
        now(),
      );

      return {
        statusCode: 200,
        body: {
          view,
          canWrite: dbSnapshot.canWrite,
          displayCurrency,
          displayUnit,
          selectedMetal,
          recommendedPollIntervalSeconds,
          lots: lotDtos,
          summary: {
            lotCount: activeLotsForSummary.length,
            valuedLotCount,
            displayCurrency,
            displayUnit,
            totalCostMinor: resolvedCostTotal,
            totalSpotMinor: resolvedSpotTotal,
            totalBuybackMinor: resolvedBuybackTotal,
            spotGainLossMinor:
              resolvedSpotTotal !== null && resolvedCostTotal !== null
                ? (
                    BigInt(resolvedSpotTotal) - BigInt(resolvedCostTotal)
                  ).toString(10)
                : null,
            buybackGainLossMinor:
              resolvedBuybackTotal !== null && resolvedCostTotal !== null
                ? (
                    BigInt(resolvedBuybackTotal) - BigInt(resolvedCostTotal)
                  ).toString(10)
                : null,
            totalSpreadCostMinor:
              resolvedSpotTotal !== null && resolvedBuybackTotal !== null
                ? (
                    BigInt(resolvedSpotTotal) - BigInt(resolvedBuybackTotal)
                  ).toString(10)
                : null,
            totalsByMetal,
          },
          series: seriesList,
          nbpGold,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    CreateMetalLotBodyDto,
    MetalLotResponseDto
  >(app, {
    method: "POST",
    path: "/metals/lots",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record a physical precious-metal holding (XAU/XAG/XPT/XPD) with exact rational gross mass, purity per-mille, cost basis, and dealer buyback spread",
    tags: ["investments"],
    bodySchema: CreateMetalLotBodySchema,
    responseSchema: MetalLotResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      const lot = await createMetalLot(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        auditEnabled,
        auditIp,
        auditUserAgent,
        now,
      });
      return {
        statusCode: 201,
        body: { lot },
      };
    },
  });

  registerV1Route<
    MetalLotIdParamsDto,
    unknown,
    UpdateMetalLotBodyDto,
    MetalLotResponseDto
  >(app, {
    method: "PATCH",
    path: "/metals/lots/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary: "Update a physical precious-metal lot in the active scope",
    tags: ["investments"],
    paramsSchema: MetalLotIdParamsSchema,
    bodySchema: UpdateMetalLotBodySchema,
    responseSchema: MetalLotResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      await assertWriterRole(tx!);

      const existingRes = await tx!.client.query<MetalLotDbRow>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                metal_code, name, form, units,
                gross_grams_n::text AS gross_grams_n,
                gross_grams_d::text AS gross_grams_d,
                purity_per_mille_n::text AS purity_per_mille_n,
                purity_per_mille_d::text AS purity_per_mille_d,
                acquired_on::text AS acquired_on,
                cost_minor::text AS cost_minor,
                cost_currency,
                spread_bps::text AS spread_bps,
                notes, archived_at, created_at, updated_at,
                revision::text AS revision
         FROM public.metal_lots
         WHERE id = $1::uuid
           AND workspace_id = app_rls.ctx_workspace_id()
         FOR UPDATE`,
        [params.id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new NotFoundError("Metal lot not found in active scope", {
          code: "NOT_FOUND",
        });
      }
      if (existing.archived_at !== null) {
        throw new ValidationError("Archived metal lot cannot be modified", {
          code: "METAL_LOT_ARCHIVED",
        });
      }

      const nextMetalCode = body.metalCode ?? existing.metal_code;
      const nextName =
        body.name !== undefined ? body.name.trim() : existing.name;
      assertNoCardSecretsInText(nextName, "name");
      const nextForm = body.form ?? existing.form;
      const nextUnits = body.units ?? Number(existing.units);
      const nextGrossGrams =
        body.grossWeight !== undefined
          ? parseBodyGrossGrams(body.grossWeight, body.grossUnit)
          : reducePositiveRatio(
              BigInt(existing.gross_grams_n),
              BigInt(existing.gross_grams_d),
            );
      const nextPurity =
        body.purityPerMille !== undefined
          ? assertPurityPerMille(
              parsePositiveDecimalToRatio(body.purityPerMille, 6),
            )
          : reducePositiveRatio(
              BigInt(existing.purity_per_mille_n),
              BigInt(existing.purity_per_mille_d),
            );
      const nextAcquiredOn =
        body.acquiredOn !== undefined
          ? assertIsoDay(body.acquiredOn)
          : assertIsoDay(String(existing.acquired_on).slice(0, 10));
      const nextCostMinor =
        body.cost !== undefined
          ? assertPgBigInt(BigInt(body.cost.minor), "cost.minor")
          : BigInt(existing.cost_minor);
      const nextCostCurrency =
        body.cost !== undefined
          ? normalizeCurrency(body.cost.currency)
          : normalizeCurrency(existing.cost_currency);
      const nextSpreadBps =
        body.spreadBps !== undefined
          ? BigInt(body.spreadBps)
          : BigInt(existing.spread_bps);
      const nextNotes =
        body.notes === undefined
          ? existing.notes
          : body.notes === null || body.notes.trim().length === 0
            ? null
            : body.notes.trim();
      if (nextNotes) {
        assertNoCardSecretsInText(nextNotes, "notes");
      }
      const nowIso = now();

      const updRes = await tx!.client.query<MetalLotDbRow>(
        `UPDATE public.metal_lots
         SET metal_code = $2::text,
             name = $3::text,
             form = $4::text,
             units = $5::integer,
             gross_grams_n = $6::numeric(78,0),
             gross_grams_d = $7::numeric(78,0),
             purity_per_mille_n = $8::numeric(78,0),
             purity_per_mille_d = $9::numeric(78,0),
             acquired_on = $10::date,
             cost_minor = $11::bigint,
             cost_currency = $12::text,
             spread_bps = $13::bigint,
             notes = $14::text,
             updated_at = $15::timestamptz,
             revision = revision + 1
         WHERE id = $1::uuid
           AND workspace_id = app_rls.ctx_workspace_id()
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   metal_code, name, form, units,
                   gross_grams_n::text AS gross_grams_n,
                   gross_grams_d::text AS gross_grams_d,
                   purity_per_mille_n::text AS purity_per_mille_n,
                   purity_per_mille_d::text AS purity_per_mille_d,
                   acquired_on::text AS acquired_on,
                   cost_minor::text AS cost_minor,
                   cost_currency,
                   spread_bps::text AS spread_bps,
                   notes, archived_at, created_at, updated_at,
                   revision::text AS revision`,
        [
          existing.id,
          nextMetalCode,
          nextName,
          nextForm,
          nextUnits,
          nextGrossGrams.n.toString(10),
          nextGrossGrams.d.toString(10),
          nextPurity.n.toString(10),
          nextPurity.d.toString(10),
          nextAcquiredOn,
          nextCostMinor.toString(10),
          nextCostCurrency,
          nextSpreadBps.toString(10),
          nextNotes,
          nowIso,
        ],
      );
      const updatedRow = updRes.rows[0]!;

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.METAL_LOT_UPDATE,
          result: "success",
          scope: {
            workspace_id: updatedRow.workspace_id,
            scope_id: updatedRow.scope_id,
            owner_user_id: updatedRow.owner_user_id,
            visibility: updatedRow.visibility,
          },
        },
      );

      const mapped = mapMetalLotRowToDto({
        row: updatedRow,
        displayCurrency: nextCostCurrency,
        displayUnit: body.grossUnit ?? "g",
        minorPerGram: null,
        costFxQuote: null,
        quoteAt: null,
        quoteSource: null,
        delayedSeconds: 0,
        stale: true,
      });

      return {
        statusCode: 200,
        body: { lot: mapped.dto },
      };
    },
  });

  registerV1Route<MetalLotIdParamsDto, unknown, unknown, MetalLotResponseDto>(
    app,
    {
      method: "DELETE",
      path: "/metals/lots/:id",
      scope: "write:accounts",
      moduleKey: "investments_net_worth",
      idempotent: true,
      summary:
        "Archive a physical precious-metal lot while preserving audit trail",
      tags: ["investments"],
      paramsSchema: MetalLotIdParamsSchema,
      responseSchema: MetalLotResponseSchema,
      handler: async ({ request, ctx, params, tx }) => {
        await assertWriterRole(tx!);
        const nowIso = now();

        const updRes = await tx!.client.query<MetalLotDbRow>(
          `UPDATE public.metal_lots
           SET archived_at = COALESCE(archived_at, $2::timestamptz),
               updated_at = $2::timestamptz,
               revision = revision + 1
           WHERE id = $1::uuid
             AND workspace_id = app_rls.ctx_workspace_id()
           RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                     metal_code, name, form, units,
                     gross_grams_n::text AS gross_grams_n,
                     gross_grams_d::text AS gross_grams_d,
                     purity_per_mille_n::text AS purity_per_mille_n,
                     purity_per_mille_d::text AS purity_per_mille_d,
                     acquired_on::text AS acquired_on,
                     cost_minor::text AS cost_minor,
                     cost_currency,
                     spread_bps::text AS spread_bps,
                     notes, archived_at, created_at, updated_at,
                     revision::text AS revision`,
          [params.id, nowIso],
        );
        const row = updRes.rows[0];
        if (!row) {
          throw new NotFoundError("Metal lot not found in active scope", {
            code: "NOT_FOUND",
          });
        }

        const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
        schedulePortfolioAudit(
          tx!,
          {
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            auditEnabled,
            auditIp,
            auditUserAgent,
          },
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.METAL_LOT_ARCHIVE,
            result: "success",
            scope: {
              workspace_id: row.workspace_id,
              scope_id: row.scope_id,
              owner_user_id: row.owner_user_id,
              visibility: row.visibility,
            },
          },
        );

        const mapped = mapMetalLotRowToDto({
          row,
          displayCurrency: normalizeCurrency(row.cost_currency),
          displayUnit: "g",
          minorPerGram: null,
          costFxQuote: null,
          quoteAt: null,
          quoteSource: null,
          delayedSeconds: 0,
          stale: true,
        });

        return {
          statusCode: 200,
          body: { lot: mapped.dto },
        };
      },
    },
  );
}
