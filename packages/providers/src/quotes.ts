import crypto from "node:crypto";
import {
  assertIsoDay,
  type Ctx,
  type Currency,
  type Day,
  DomainError,
  ForbiddenError,
  type Instant,
  isRole,
  isUuid,
  isVisibility,
  type MoneyTx,
  normalizeCurrency,
  type PriceProvider,
  type Quote,
  type QuoteBasis,
  reducePositiveRatio,
  type Scope,
  type SqlQueryClient,
  type SupportedCurrency,
  ValidationError,
} from "@tresorium/core";
import { CoinGeckoProvider, type CoinGeckoProviderOptions } from "./coingecko.js";
import {
  canonicalMarketInstrumentKey,
  formatRatioDecimal,
  MARKET_EXCHANGES,
  MARKET_KINDS,
  MarketEntitlementError,
  type MarketExchangeMeta,
  type MarketHttpGet,
  type MarketHttpResponse,
  type MarketInstrumentSpec,
  type MarketKind,
  type MarketQuote,
  MarketRateLimitError,
  MarketTimeoutError,
  normalizeCryptoCoinId,
  normalizeEquitySymbol,
  normalizeMetalCode,
  parseCanonicalMarketKey,
  PRECIOUS_METAL_CODES,
  type PreciousMetalCode,
  RawPriceGapError,
  redactMarketUrl,
  resolveMarketExchange,
  sanitizeMarketErrorText,
} from "./marketShared.js";
import {
  MetalpriceApiProvider,
  type MetalpriceApiProviderOptions,
  NbpGoldProvider,
  type NbpGoldProviderOptions,
} from "./metals.js";
import { TwelveDataProvider, type TwelveDataProviderOptions } from "./twelve.js";

export {
  canonicalMarketInstrumentKey,
  formatRatioDecimal,
  MARKET_EXCHANGES,
  MARKET_KINDS,
  MarketEntitlementError,
  type MarketExchangeMeta,
  type MarketHttpGet,
  type MarketHttpResponse,
  type MarketInstrumentSpec,
  type MarketKind,
  type MarketQuote,
  MarketRateLimitError,
  MarketTimeoutError,
  normalizeCryptoCoinId,
  normalizeEquitySymbol,
  normalizeMetalCode,
  parseCanonicalMarketKey,
  PRECIOUS_METAL_CODES,
  type PreciousMetalCode,
  RawPriceGapError,
  redactMarketUrl,
  resolveMarketExchange,
  sanitizeMarketErrorText,
};

const MAX_LAST_ERROR_LENGTH = 512;
const MAX_ENTITLEMENT_ERROR_LENGTH = 256;
const DEFAULT_LEASE_TTL_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const DEFAULT_MAX_WAIT_MS = 30_000;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const QUOTE_BASIS_SET: ReadonlySet<string> = new Set([
  "raw",
  "adjusted",
  "fixing",
]);
const SENSITIVE_TEXT_RE =
  /(?:authorization\s*[:=]\s*(?:(?:bearer|basic|digest|token)\s+)?[^\s,;]+|bearer\s+\S+|x-api-key\s*[:=]\s*[^\s,;]+|(?:apikey|api_key|byok_key|token|secret|password)\s*[:=]\s*[^\s,;]+)/gi;

export type QuoteEntitlementTier =
  | "public"
  | "free"
  | "delayed"
  | "paid"
  | "realtime"
  | "byok";

export interface SpotPolicyConfig {
  readonly openTtlSeconds: number;
  readonly closedTtlSeconds: number;
  readonly defaultDelayedSeconds: number;
}

export const SPOT_TTL_POLICY_BY_TIER: Readonly<
  Record<QuoteEntitlementTier, SpotPolicyConfig>
> = Object.freeze({
  public: Object.freeze({
    openTtlSeconds: 900,
    closedTtlSeconds: 3600,
    defaultDelayedSeconds: 900,
  }),
  free: Object.freeze({
    openTtlSeconds: 900,
    closedTtlSeconds: 3600,
    defaultDelayedSeconds: 900,
  }),
  delayed: Object.freeze({
    openTtlSeconds: 900,
    closedTtlSeconds: 3600,
    defaultDelayedSeconds: 900,
  }),
  paid: Object.freeze({
    openTtlSeconds: 300,
    closedTtlSeconds: 1800,
    defaultDelayedSeconds: 0,
  }),
  realtime: Object.freeze({
    openTtlSeconds: 60,
    closedTtlSeconds: 1800,
    defaultDelayedSeconds: 0,
  }),
  byok: Object.freeze({
    openTtlSeconds: 60,
    closedTtlSeconds: 1800,
    defaultDelayedSeconds: 0,
  }),
});

export interface MarketSessionSchedule {
  readonly timezone: string;
  /** HH:MM in market local time (inclusive) */
  readonly openTime: string;
  /** HH:MM in market local time (exclusive) */
  readonly closeTime: string;
  /** ISO weekdays 1=Mon .. 7=Sun (defaults to Mon-Fri [1,2,3,4,5]) */
  readonly tradingDays?: readonly number[];
  readonly alwaysOpen?: boolean;
}

export const MARKET_SCHEDULES_BY_MIC: Readonly<
  Record<string, MarketSessionSchedule>
> = Object.freeze({
  XWAR: Object.freeze({
    timezone: "Europe/Warsaw",
    openTime: "09:00",
    closeTime: "17:05",
    tradingDays: [1, 2, 3, 4, 5],
  }),
  XNAS: Object.freeze({
    timezone: "America/New_York",
    openTime: "09:30",
    closeTime: "16:00",
    tradingDays: [1, 2, 3, 4, 5],
  }),
  XNYS: Object.freeze({
    timezone: "America/New_York",
    openTime: "09:30",
    closeTime: "16:00",
    tradingDays: [1, 2, 3, 4, 5],
  }),
  XLON: Object.freeze({
    timezone: "Europe/London",
    openTime: "08:00",
    closeTime: "16:30",
    tradingDays: [1, 2, 3, 4, 5],
  }),
  XETR: Object.freeze({
    timezone: "Europe/Berlin",
    openTime: "09:00",
    closeTime: "17:30",
    tradingDays: [1, 2, 3, 4, 5],
  }),
  XPAR: Object.freeze({
    timezone: "Europe/Paris",
    openTime: "09:00",
    closeTime: "17:30",
    tradingDays: [1, 2, 3, 4, 5],
  }),
  CRYPTO: Object.freeze({
    timezone: "UTC",
    openTime: "00:00",
    closeTime: "24:00",
    tradingDays: [1, 2, 3, 4, 5, 6, 7],
    alwaysOpen: true,
  }),
});

export interface CachedQuote extends Quote {
  readonly licenseTier: string;
  readonly mic: string;
  readonly interval: string;
  readonly effectiveDay: Day;
  readonly tableNumber: string | null;
  readonly revision: number;
  readonly isCurrent: boolean;
  readonly delayedSeconds: number;
  readonly quotedAt: Instant;
  readonly fetchedAt: Instant;
  readonly stale: boolean;
}

export interface QuoteSeriesResult {
  readonly quotes: readonly CachedQuote[];
  readonly delayedSeconds: number;
  readonly quotedAt: Instant | null;
  readonly fetchedAt: Instant | null;
  readonly stale: boolean;
  readonly missingDays: readonly Day[];
  readonly entitlementMissing: boolean;
  readonly entitlementError: string | null;
  readonly fromCache: boolean;
  readonly cacheScope: "shared" | "byok";
  readonly splitAdjustmentDetected: boolean;
}

export interface SpotQuoteResult {
  readonly quote: CachedQuote | null;
  readonly delayedSeconds: number;
  readonly quotedAt: Instant | null;
  readonly fetchedAt: Instant | null;
  readonly stale: boolean;
  readonly ttlSeconds: number;
  readonly marketOpen: boolean;
  readonly entitlementMissing: boolean;
  readonly entitlementError: string | null;
  readonly fromCache: boolean;
  readonly cacheScope: "shared" | "byok";
}

export interface ByokPoolLike {
  connect(): Promise<
    SqlQueryClient & {
      release(err?: Error | boolean): void;
    }
  >;
}

export interface ByokQuoteContext {
  readonly scope: Scope;
  readonly tx?: MoneyTx;
  readonly ctx?: Ctx;
  readonly pool?: ByokPoolLike;
  readonly runScoped?: <T>(fn: (tx: MoneyTx) => Promise<T>) => Promise<T>;
  readonly keyFingerprint?: string;
  readonly apiKey?: string;
  readonly licenseTier?: string;
}

export interface QuoteFetchOptions {
  readonly db?: MoneyTx | ByokPoolLike;
  readonly writerDb?: MoneyTx | ByokPoolLike | null;
  readonly source?: string;
  readonly licenseTier?: string;
  readonly mic?: string;
  readonly basis?: QuoteBasis;
  readonly interval?: string;
  readonly delayedSeconds?: number;
  readonly leaseTtlMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly coalesceInProcess?: boolean;
  readonly forceRefresh?: boolean;
  readonly throwOnFenceOut?: boolean;
  readonly now?: () => Instant;
  readonly byok?: ByokQuoteContext;
  readonly entitlementTier?: QuoteEntitlementTier;
  readonly marketSession?: MarketSessionSchedule | "open" | "closed";
  readonly spotTtlSeconds?: number;
  readonly allowStaleOnError?: boolean;
  readonly recordGaps?: boolean;
  readonly onEntitlementDenied?: "throw" | "return";
}

export class QuoteEntitlementError extends ForbiddenError {
  readonly instrument: string;
  readonly mic: string;
  readonly source: string;

  constructor(
    message: string,
    details: {
      readonly instrument: string;
      readonly mic: string;
      readonly source: string;
      readonly cause?: unknown;
    },
  ) {
    super(message, {
      code: "QUOTE_ENTITLEMENT_MISSING",
      cause: details.cause,
    });
    this.instrument = details.instrument;
    this.mic = details.mic;
    this.source = details.source;
  }
}

export class QuoteLeaseFencedError extends DomainError {
  readonly leaseKey: string;
  readonly generation: bigint;

  constructor(leaseKey: string, generation: bigint) {
    super(
      `Market quote lease fenced out before commit (generation ${generation.toString()})`,
      {
        statusCode: 409,
        code: "QUOTE_LEASE_FENCED",
      },
    );
    this.leaseKey = leaseKey;
    this.generation = generation;
  }
}

interface ProviderMetadataLike {
  readonly id?: string;
  readonly source?: string;
  readonly licenseTier?: string;
  readonly mic?: string;
  readonly basis?: QuoteBasis;
  readonly interval?: string;
  readonly delayedSeconds?: number;
}

interface NormalizedQuoteKey {
  readonly explicitSource: string | null;
  readonly fallbackSource: string;
  readonly licenseTier: string;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: SupportedCurrency;
  readonly explicitBasis: QuoteBasis | null;
  readonly defaultBasis: QuoteBasis;
  readonly interval: string;
  readonly delayedSeconds: number;
  readonly byok: {
    readonly scope: Scope;
    readonly keyFingerprint: string;
  } | null;
}

interface LeaseGrant {
  readonly leaseKey: string;
  readonly ownerToken: string;
  readonly generation: bigint;
}

interface InFlightEntry<T> {
  readonly promise: Promise<T>;
  readonly deadlineMs: number;
  readonly wallDeadlineMs: number;
}

interface DayRange {
  readonly from: Day;
  readonly to: Day;
}

interface QuoteRowRaw {
  readonly source: string;
  readonly table_number: string | null;
  readonly license_tier: string;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: string;
  readonly effective_day: string;
  readonly quoted_at: Date | string;
  readonly basis: string;
  readonly interval: string;
  readonly value_n: string;
  readonly value_d: string;
  readonly quote_revision: number | string;
  readonly is_current: boolean;
  readonly delayed_seconds: number | string;
  readonly fetched_at: Date | string;
}

const MAX_SPLIT_SERIES_CACHE_ENTRIES = 4096;

const inFlightEodFetches = new Map<string, InFlightEntry<QuoteSeriesResult>>();
const inFlightSpotFetches = new Map<string, InFlightEntry<SpotQuoteResult>>();
const recordedSplitEventsBySeries = new Map<string, Set<Day>>();

export function clearInFlightQuoteState(): void {
  inFlightEodFetches.clear();
  inFlightSpotFetches.clear();
  recordedSplitEventsBySeries.clear();
}

function buildSplitDiagnosticSeriesKey(params: {
  readonly byok?: {
    readonly scope: {
      readonly workspace_id: string;
      readonly scope_id: string;
    };
    readonly keyFingerprint: string;
  } | null;
  readonly source: string | null;
  readonly licenseTier: string;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: SupportedCurrency;
  readonly basis: QuoteBasis | null;
}): string {
  const scopePrefix = params.byok
    ? `byok:${params.byok.scope.workspace_id}:${params.byok.scope.scope_id}:${params.byok.keyFingerprint}`
    : "pub";
  return [
    scopePrefix,
    params.source ?? "default",
    params.licenseTier,
    params.instrument,
    params.mic,
    params.currency,
    params.basis ?? "raw",
  ].join("|");
}

function updateRecordedSplitDays(
  key: NormalizedQuoteKey,
  gap: DayRange,
  splitAdjustmentDetected: boolean,
  splitDays: readonly Day[],
): void {
  const seriesKey = buildSplitDiagnosticSeriesKey({
    byok: key.byok,
    source: key.explicitSource ?? key.fallbackSource,
    licenseTier: key.licenseTier,
    instrument: key.instrument,
    mic: key.mic,
    currency: key.currency,
    basis: key.explicitBasis ?? key.defaultBasis,
  });
  let existing = recordedSplitEventsBySeries.get(seriesKey);
  if (existing) {
    for (const d of [...existing]) {
      if (d >= gap.from && d <= gap.to) {
        existing.delete(d);
      }
    }
  }
  if (!splitAdjustmentDetected) {
    if (existing && existing.size === 0) {
      recordedSplitEventsBySeries.delete(seriesKey);
    }
    return;
  }
  if (!existing) {
    if (recordedSplitEventsBySeries.size >= MAX_SPLIT_SERIES_CACHE_ENTRIES) {
      const oldestKey = recordedSplitEventsBySeries.keys().next().value;
      if (oldestKey !== undefined) {
        recordedSplitEventsBySeries.delete(oldestKey);
      }
    }
    existing = new Set<Day>();
    recordedSplitEventsBySeries.set(seriesKey, existing);
  }
  const toAdd = splitDays.length > 0 ? splitDays : [gap.from];
  for (const d of toAdd) {
    existing.add(assertIsoDay(d));
  }
}

export function hasRecordedSplitAdjustment(params: {
  readonly source: string | null;
  readonly licenseTier: string;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: SupportedCurrency;
  readonly basis: QuoteBasis | null;
  readonly from: Day;
  readonly to: Day;
  readonly byok?: {
    readonly scope: {
      readonly workspace_id: string;
      readonly scope_id: string;
    };
    readonly keyFingerprint: string;
  } | null;
}): boolean {
  const seriesKey = buildSplitDiagnosticSeriesKey(params);
  const recorded = recordedSplitEventsBySeries.get(seriesKey);
  if (!recorded || recorded.size === 0) {
    return false;
  }
  for (const day of recorded) {
    if (day >= params.from && day <= params.to) {
      return true;
    }
  }
  return false;
}

interface ProviderHistoryWithDiagnosticsResult {
  readonly quotes: readonly Quote[];
  readonly splitAdjustmentDetected: boolean;
  readonly rawPriceGap: boolean;
  readonly gapDays: readonly Day[];
  readonly splitEvents?: readonly { readonly day: Day }[];
}

interface ProviderWithHistoryDiagnostics extends PriceProvider {
  historyWithDiagnostics?: (
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ) => Promise<ProviderHistoryWithDiagnosticsResult>;
}

async function fetchHistoryGapWithDiagnostics(
  provider: PriceProvider,
  key: NormalizedQuoteKey,
  gap: DayRange,
): Promise<{
  readonly quotes: readonly Quote[];
  readonly splitAdjustmentDetected: boolean;
  readonly splitDays: readonly Day[];
}> {
  const diagProvider = provider as ProviderWithHistoryDiagnostics;
  if (typeof diagProvider.historyWithDiagnostics === "function") {
    const diag = await diagProvider.historyWithDiagnostics(
      key.instrument,
      key.currency,
      gap.from,
      gap.to,
    );
    if (diag.rawPriceGap) {
      throw new RawPriceGapError(
        `Raw unadjusted price gap detected for ${key.instrument} (${diag.gapDays.join(", ")}); adjusted prices cannot substitute for real share quantities`,
        {
          instrument: key.instrument,
          mic: key.mic,
          gapDays: diag.gapDays,
          splitAdjustmentDetected: diag.splitAdjustmentDetected,
        },
      );
    }
    const eventDays = (diag.splitEvents ?? [])
      .map((ev) => ev.day)
      .filter((d) => d >= gap.from && d <= gap.to);
    const splitDays =
      diag.splitAdjustmentDetected && eventDays.length === 0
        ? [gap.from]
        : eventDays;
    return {
      quotes: diag.quotes,
      splitAdjustmentDetected: diag.splitAdjustmentDetected,
      splitDays,
    };
  }

  const rawList = await provider.history(
    key.instrument,
    key.currency,
    gap.from,
    gap.to,
  );
  return {
    quotes: rawList,
    splitAdjustmentDetected: false,
    splitDays: [],
  };
}

export function hashByokKey(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
    throw new ValidationError("BYOK API key must be a non-empty string", {
      code: "INVALID_BYOK_KEY",
    });
  }
  return crypto.createHash("sha256").update(apiKey, "utf8").digest("hex");
}

function sanitizeSafeErrorText(err: unknown, maxLength: number): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Quote provider request failed";
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(SENSITIVE_TEXT_RE, "[redacted]")
    .trim();
  return (cleaned || "Quote provider request failed").slice(0, maxLength);
}

function isEntitlementDeniedError(err: unknown): boolean {
  if (err instanceof ForbiddenError) return true;
  if (err && typeof err === "object") {
    const rec = err as {
      statusCode?: unknown;
      status?: unknown;
      code?: unknown;
    };
    if (rec.statusCode === 403 || rec.status === 403) return true;
    if (
      typeof rec.code === "string" &&
      (rec.code === "QUOTE_ENTITLEMENT_MISSING" ||
        rec.code === "ENTITLEMENT_DENIED" ||
        rec.code === "FORBIDDEN")
    ) {
      return true;
    }
  }
  return false;
}

function isPoolLike(candidate: unknown): candidate is ByokPoolLike {
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    "connect" in candidate &&
    typeof (candidate as { connect?: unknown }).connect === "function"
  );
}

function getQueryClient(handle: MoneyTx): SqlQueryClient {
  if (
    "client" in handle &&
    handle.client &&
    typeof handle.client.query === "function"
  ) {
    return handle.client;
  }
  if ("query" in handle && typeof handle.query === "function") {
    return handle;
  }
  throw new TypeError("Invalid DB client handle: expected query()");
}

async function runWithDbClient<T>(
  handle: MoneyTx | ByokPoolLike,
  fn: (client: SqlQueryClient) => Promise<T>,
  options: { readonly transactional?: boolean } = {},
): Promise<T> {
  if (isPoolLike(handle)) {
    const client = await handle.connect();
    let inTx = false;
    let destroyClient = false;
    try {
      if (options.transactional) {
        await client.query("BEGIN");
        inTx = true;
      }
      const res = await fn(client);
      if (inTx) {
        await client.query("COMMIT");
        inTx = false;
      }
      return res;
    } catch (err) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
          inTx = false;
        } catch {
          destroyClient = true;
        }
      }
      throw err;
    } finally {
      client.release(destroyClient);
    }
  }
  const client = getQueryClient(handle);
  return await fn(client);
}

async function runInByokScope<T>(
  byok: ByokQuoteContext,
  fn: (client: SqlQueryClient) => Promise<T>,
): Promise<T> {
  if (byok.runScoped) {
    return await byok.runScoped(async (tx) => fn(getQueryClient(tx)));
  }
  if (byok.tx) {
    return await fn(getQueryClient(byok.tx));
  }
  if (byok.ctx && byok.pool && isPoolLike(byok.pool)) {
    const ctx = byok.ctx;
    if (!isUuid(ctx.workspace_id) || !isUuid(ctx.user_id) || !isRole(ctx.role)) {
      throw new ForbiddenError("Invalid workspace scope context for BYOK cache", {
        code: "INVALID_SCOPE_CONTEXT",
      });
    }
    const client = await byok.pool.connect();
    let inTx = false;
    let destroyClient = false;
    try {
      await client.query("BEGIN");
      inTx = true;
      const roleCheck = await client.query(
        `SELECT
           (rolsuper OR rolbypassrls) AS privileged,
           pg_catalog.pg_has_role(current_user, 'tresorium_app', 'MEMBER') AS can_app
         FROM pg_catalog.pg_roles
         WHERE rolname = current_user`,
      );
      const roleRow = roleCheck.rows[0] as
        | { privileged?: boolean | null; can_app?: boolean | null }
        | undefined;
      if (roleRow?.privileged === true || roleRow?.can_app === true) {
        await client.query("SET LOCAL ROLE tresorium_app");
      }
      const postCheck = await client.query(
        `SELECT (rolsuper OR rolbypassrls) AS privileged
         FROM pg_catalog.pg_roles
         WHERE rolname = current_user`,
      );
      if (postCheck.rows[0]?.privileged !== false) {
        throw new ForbiddenError(
          "BYOK cache transaction cannot execute under privileged role",
          { code: "PRIVILEGED_SCOPE_ROLE_FORBIDDEN" },
        );
      }
      await client.query(
        "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.epoch', '', true)",
        [ctx.workspace_id, ctx.user_id, ctx.role],
      );
      const verify = await client.query(
        "SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']) AS ok",
      );
      if (verify.rows[0]?.ok !== true) {
        throw new ForbiddenError("Active workspace membership verification failed", {
          code: "FORBIDDEN_SCOPE_CONTEXT",
        });
      }
      const res = await fn(client);
      await client.query("COMMIT");
      inTx = false;
      return res;
    } catch (err) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
          inTx = false;
        } catch {
          destroyClient = true;
        }
      } else {
        destroyClient = true;
      }
      throw err;
    } finally {
      client.release(destroyClient);
    }
  }
  throw new ValidationError(
    "BYOK cache context requires runScoped, tx, or ctx + pool",
    { code: "INVALID_BYOK_CONTEXT" },
  );
}

function toIsoInstant(value: Date | string): Instant {
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) {
    throw new ValidationError(`Invalid quote timestamp "${String(value)}"`, {
      code: "INVALID_QUOTE_TIMESTAMP",
    });
  }
  return new Date(parsed).toISOString();
}

function parseMinutesHhMm(hhmm: string): number {
  const [hRaw, mRaw] = hhmm.split(":");
  const h = Number.parseInt(hRaw ?? "0", 10);
  const m = Number.parseInt(mRaw ?? "0", 10);
  return h * 60 + m;
}

const ISO_WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export function isMarketSessionOpen(
  nowInstant: Instant,
  scheduleOrMic?: MarketSessionSchedule | string | "open" | "closed",
): boolean {
  if (scheduleOrMic === "open") return true;
  if (scheduleOrMic === "closed") return false;

  const schedule: MarketSessionSchedule =
    typeof scheduleOrMic === "object" && scheduleOrMic !== null
      ? scheduleOrMic
      : MARKET_SCHEDULES_BY_MIC[
          (typeof scheduleOrMic === "string" ? scheduleOrMic : "")
            .trim()
            .toUpperCase()
        ] ?? {
          timezone: "UTC",
          openTime: "08:00",
          closeTime: "21:00",
          tradingDays: [1, 2, 3, 4, 5],
        };

  if (schedule.alwaysOpen) {
    return true;
  }

  const instantMs = Date.parse(nowInstant);
  if (!Number.isFinite(instantMs)) {
    throw new ValidationError(`Invalid clock instant "${nowInstant}"`, {
      code: "INVALID_INSTANT",
    });
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: schedule.timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instantMs));

  const weekdayText = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hour = Number.parseInt(
    parts.find((p) => p.type === "hour")?.value ?? "0",
    10,
  );
  const minute = Number.parseInt(
    parts.find((p) => p.type === "minute")?.value ?? "0",
    10,
  );

  const isoWeekday = ISO_WEEKDAY_MAP[weekdayText] ?? 1;
  const tradingDays = schedule.tradingDays ?? [1, 2, 3, 4, 5];
  if (!tradingDays.includes(isoWeekday)) {
    return false;
  }

  const currentMinutes = hour * 60 + minute;
  const openMinutes = parseMinutesHhMm(schedule.openTime);
  const closeMinutes = parseMinutesHhMm(schedule.closeTime);
  return currentMinutes >= openMinutes && currentMinutes < closeMinutes;
}

export function computeSpotTtlSeconds(options: {
  readonly entitlementTier?: QuoteEntitlementTier;
  readonly marketOpen: boolean;
  readonly spotTtlSeconds?: number;
}): number {
  if (options.spotTtlSeconds !== undefined) {
    const safe = Math.trunc(options.spotTtlSeconds);
    if (!Number.isFinite(safe) || safe < 0) {
      throw new ValidationError("spotTtlSeconds must be >= 0", {
        code: "INVALID_SPOT_TTL",
      });
    }
    return safe;
  }
  const tier = options.entitlementTier ?? "public";
  const policy =
    SPOT_TTL_POLICY_BY_TIER[tier] ?? SPOT_TTL_POLICY_BY_TIER.public;
  return options.marketOpen ? policy.openTtlSeconds : policy.closedTtlSeconds;
}

function normalizeOptionsAndKey(
  provider: PriceProvider,
  instrument: string,
  currency: Currency,
  options: QuoteFetchOptions,
  defaultInterval: string,
): NormalizedQuoteKey {
  if (typeof instrument !== "string" || instrument.trim().length === 0 || instrument.trim().length > 64) {
    throw new ValidationError("Instrument must be 1..64 characters", {
      code: "INVALID_INSTRUMENT",
    });
  }
  const cleanInstrument = instrument.trim();
  const normalizedCurrency = normalizeCurrency(currency);
  const meta = provider as unknown as ProviderMetadataLike;

  const rawMic = (options.mic ?? meta.mic ?? "").trim().toUpperCase();
  if (rawMic !== "" && (rawMic.length < 2 || rawMic.length > 16)) {
    throw new ValidationError("MIC code must be empty or 2..16 characters", {
      code: "INVALID_MIC",
    });
  }

  const explicitBasis = options.basis ?? meta.basis ?? null;
  if (explicitBasis !== null && !QUOTE_BASIS_SET.has(explicitBasis)) {
    throw new ValidationError(`Invalid quote basis "${String(explicitBasis)}"`, {
      code: "INVALID_QUOTE_BASIS",
    });
  }

  const interval = (options.interval ?? meta.interval ?? defaultInterval)
    .trim()
    .toLowerCase();
  if (interval.length === 0 || interval.length > 32) {
    throw new ValidationError("Quote interval must be 1..32 characters", {
      code: "INVALID_INTERVAL",
    });
  }

  const explicitSourceRaw = (options.source ?? meta.source ?? meta.id ?? "").trim();
  if (explicitSourceRaw.length > 64) {
    throw new ValidationError("Quote source must be <= 64 characters", {
      code: "INVALID_SOURCE",
    });
  }

  let byokInfo: NormalizedQuoteKey["byok"] = null;
  if (options.byok) {
    const scope = options.byok.scope;
    if (
      !scope ||
      !isUuid(scope.workspace_id) ||
      !isUuid(scope.scope_id) ||
      !isUuid(scope.owner_user_id) ||
      !isVisibility(scope.visibility)
    ) {
      throw new ValidationError("Invalid scope descriptor for BYOK quote cache", {
        code: "INVALID_SCOPE",
      });
    }
    let keyFingerprint: string;
    if (options.byok.keyFingerprint !== undefined) {
      const fp = options.byok.keyFingerprint.trim().toLowerCase();
      if (!HEX_SHA256_RE.test(fp)) {
        throw new ValidationError(
          "BYOK keyFingerprint must be a 64-character lowercase SHA-256 hex digest",
          { code: "INVALID_BYOK_FINGERPRINT" },
        );
      }
      keyFingerprint = fp;
    } else if (options.byok.apiKey !== undefined) {
      keyFingerprint = hashByokKey(options.byok.apiKey);
    } else {
      throw new ValidationError(
        "BYOK quote cache requires keyFingerprint or apiKey",
        { code: "INVALID_BYOK_KEY" },
      );
    }
    byokInfo = { scope, keyFingerprint };
  }

  const defaultTier = byokInfo ? "byok" : "public";
  const licenseTier = (
    options.byok?.licenseTier ??
    options.licenseTier ??
    meta.licenseTier ??
    defaultTier
  ).trim();
  if (licenseTier.length === 0 || licenseTier.length > 64) {
    throw new ValidationError("licenseTier must be 1..64 characters", {
      code: "INVALID_LICENSE_TIER",
    });
  }

  const tierForDelay = options.entitlementTier ?? (byokInfo ? "byok" : "public");
  const policyDelay =
    SPOT_TTL_POLICY_BY_TIER[tierForDelay]?.defaultDelayedSeconds ?? 0;
  const delayedSeconds = Math.max(
    0,
    Math.trunc(
      options.delayedSeconds ??
        meta.delayedSeconds ??
        (defaultInterval === "spot" ? policyDelay : 0),
    ),
  );

  return {
    explicitSource: explicitSourceRaw.length > 0 ? explicitSourceRaw : null,
    fallbackSource: explicitSourceRaw.length > 0 ? explicitSourceRaw : "default",
    licenseTier,
    instrument: cleanInstrument,
    mic: rawMic,
    currency: normalizedCurrency,
    explicitBasis,
    defaultBasis: explicitBasis ?? "raw",
    interval,
    delayedSeconds,
    byok: byokInfo,
  };
}

function buildLeaseKey(key: NormalizedQuoteKey, suffix: string): string {
  const sourcePart = key.explicitSource ?? "*";
  const basisPart = key.explicitBasis ?? "*";
  const coreParts = [
    sourcePart,
    key.licenseTier,
    key.instrument,
    key.mic,
    key.currency,
    basisPart,
    key.interval,
    suffix,
  ].join("|");

  if (key.byok) {
    const digest = crypto
      .createHash("sha256")
      .update(
        `${key.byok.scope.workspace_id}|${key.byok.scope.scope_id}|${key.byok.keyFingerprint}|${coreParts}`,
        "utf8",
      )
      .digest("hex");
    return `byok:${digest}`;
  }

  const raw = `pub:${coreParts}`;
  if (raw.length <= 450) {
    return raw;
  }
  const digest = crypto.createHash("sha256").update(raw, "utf8").digest("hex");
  return `pub:h:${digest}`;
}

function buildInFlightKey(
  key: NormalizedQuoteKey,
  suffix: string,
  forceRefresh: boolean,
): string {
  const leaseKey = buildLeaseKey(key, suffix);
  return `${leaseKey}|${forceRefresh ? "force" : "normal"}`;
}

function mapDbQuoteRow(row: QuoteRowRaw, stale = false): CachedQuote {
  const quotedAt = toIsoInstant(row.quoted_at);
  const fetchedAt = toIsoInstant(row.fetched_at);
  return {
    instrument: String(row.instrument),
    currency: normalizeCurrency(String(row.currency)),
    value: reducePositiveRatio(
      BigInt(String(row.value_n)),
      BigInt(String(row.value_d)),
    ),
    at: quotedAt,
    source: String(row.source),
    basis: String(row.basis) as QuoteBasis,
    licenseTier: String(row.license_tier),
    mic: String(row.mic),
    interval: String(row.interval),
    effectiveDay: assertIsoDay(String(row.effective_day).slice(0, 10)),
    tableNumber:
      typeof row.table_number === "string" && row.table_number.length > 0
        ? row.table_number
        : null,
    revision: Number(row.quote_revision),
    isCurrent: Boolean(row.is_current),
    delayedSeconds: Number(row.delayed_seconds),
    quotedAt,
    fetchedAt,
    stale,
  };
}

function normalizeProviderQuote(
  raw: Quote,
  key: NormalizedQuoteKey,
  fetchedAtIso: Instant,
): CachedQuote {
  const maybeExtra = raw as Partial<CachedQuote>;
  const rawSource =
    typeof raw.source === "string" ? raw.source.trim() : "";
  const source = (rawSource.length > 0 ? rawSource : key.fallbackSource) || "default";
  if (key.explicitSource !== null && source !== key.explicitSource) {
    throw new ValidationError(
      `Provider quote source "${source}" does not match requested "${key.explicitSource}"`,
      { code: "SOURCE_MISMATCH" },
    );
  }
  const rawBasisValue =
    raw.basis !== undefined &&
    raw.basis !== null &&
    String(raw.basis).trim().length > 0
      ? String(raw.basis).trim()
      : null;
  if (rawBasisValue !== null && !QUOTE_BASIS_SET.has(rawBasisValue as QuoteBasis)) {
    throw new ValidationError(
      `Invalid provider quote basis "${rawBasisValue}"`,
      { code: "INVALID_QUOTE_BASIS" },
    );
  }
  const basis: QuoteBasis =
    rawBasisValue !== null ? (rawBasisValue as QuoteBasis) : key.defaultBasis;
  if (key.explicitBasis !== null && basis !== key.explicitBasis) {
    throw new ValidationError(
      `Provider quote basis "${basis}" does not match requested "${key.explicitBasis}"`,
      { code: "BASIS_MISMATCH" },
    );
  }
  const quotedAt = toIsoInstant(raw.at);
  const effectiveDay =
    typeof maybeExtra.effectiveDay === "string"
      ? assertIsoDay(maybeExtra.effectiveDay)
      : assertIsoDay(quotedAt.slice(0, 10));
  const value = reducePositiveRatio(raw.value.n, raw.value.d);
  const currency = normalizeCurrency(raw.currency ?? key.currency);
  if (currency !== key.currency) {
    throw new ValidationError(
      `Provider quote currency "${currency}" does not match requested "${key.currency}"`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  const tableNumber =
    typeof maybeExtra.tableNumber === "string" &&
    maybeExtra.tableNumber.trim().length > 0
      ? maybeExtra.tableNumber.trim()
      : null;
  const delayedSeconds = Math.max(
    0,
    Math.trunc(maybeExtra.delayedSeconds ?? key.delayedSeconds),
  );

  return {
    instrument: key.instrument,
    currency,
    value,
    at: quotedAt,
    source,
    basis,
    licenseTier: key.licenseTier,
    mic: key.mic,
    interval: key.interval,
    effectiveDay,
    tableNumber,
    revision: 1,
    isCurrent: true,
    delayedSeconds,
    quotedAt,
    fetchedAt: fetchedAtIso,
    stale: false,
  };
}

function addDays(day: Day, delta: number): Day {
  return Temporal.PlainDate.from(day).add({ days: delta }).toString();
}

function enumerateDays(from: Day, to: Day): Day[] {
  const out: Day[] = [];
  let cur = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(to);
  while (Temporal.PlainDate.compare(cur, end) <= 0) {
    out.push(cur.toString());
    cur = cur.add({ days: 1 });
  }
  return out;
}

function computeUncoveredRanges(
  from: Day,
  to: Day,
  cachedQuotes: readonly CachedQuote[],
  resolvedRanges: readonly DayRange[],
  forceRefresh: boolean,
): DayRange[] {
  if (forceRefresh) {
    return [{ from, to }];
  }

  const intervals: DayRange[] = [];
  for (const r of resolvedRanges) {
    if (r.to < from || r.from > to) continue;
    intervals.push({
      from: r.from < from ? from : r.from,
      to: r.to > to ? to : r.to,
    });
  }
  for (const q of cachedQuotes) {
    if (q.effectiveDay < from || q.effectiveDay > to) continue;
    intervals.push({ from: q.effectiveDay, to: q.effectiveDay });
  }

  if (intervals.length === 0) {
    return [{ from, to }];
  }

  intervals.sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );

  const merged: DayRange[] = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push({ ...iv });
      continue;
    }
    const nextAfterLast = addDays(last.to, 1);
    if (iv.from <= nextAfterLast) {
      if (iv.to > last.to) {
        merged[merged.length - 1] = { from: last.from, to: iv.to };
      }
    } else {
      merged.push({ ...iv });
    }
  }

  const gaps: DayRange[] = [];
  let cursor = from;
  for (const cov of merged) {
    if (cursor < cov.from) {
      gaps.push({ from: cursor, to: addDays(cov.from, -1) });
    }
    const afterCov = addDays(cov.to, 1);
    if (afterCov > cursor) {
      cursor = afterCov;
    }
  }
  if (cursor <= to) {
    gaps.push({ from: cursor, to });
  }
  return gaps;
}

function buildFilterClause(
  key: NormalizedQuoteKey,
  startIdx: number,
  alias = "",
): { readonly sql: string; readonly params: unknown[]; readonly nextIdx: number } {
  const prefix = alias ? `${alias}.` : "";
  const clauses: string[] = [];
  const params: unknown[] = [];
  let idx = startIdx;

  if (key.byok) {
    clauses.push(`${prefix}workspace_id = $${idx++}::uuid`);
    params.push(key.byok.scope.workspace_id);
    clauses.push(`${prefix}scope_id = $${idx++}::uuid`);
    params.push(key.byok.scope.scope_id);
    clauses.push(`${prefix}byok_key_fingerprint = $${idx++}::text`);
    params.push(key.byok.keyFingerprint);
  }

  if (key.explicitSource !== null) {
    clauses.push(`${prefix}source = $${idx++}::text`);
    params.push(key.explicitSource);
  }

  clauses.push(`${prefix}license_tier = $${idx++}::text`);
  params.push(key.licenseTier);

  clauses.push(`${prefix}instrument = $${idx++}::text`);
  params.push(key.instrument);

  clauses.push(`${prefix}mic = $${idx++}::text`);
  params.push(key.mic);

  clauses.push(`${prefix}currency = $${idx++}::text`);
  params.push(key.currency);

  if (key.explicitBasis !== null) {
    clauses.push(`${prefix}basis = $${idx++}::text`);
    params.push(key.explicitBasis);
  }

  clauses.push(`${prefix}interval = $${idx++}::text`);
  params.push(key.interval);

  return {
    sql: clauses.join(" AND "),
    params,
    nextIdx: idx,
  };
}

async function readCachedEodInClient(
  client: SqlQueryClient,
  key: NormalizedQuoteKey,
  from: Day,
  to: Day,
): Promise<{
  readonly quotes: CachedQuote[];
  readonly resolvedRanges: DayRange[];
}> {
  const isByok = Boolean(key.byok);
  const quotesTable = isByok
    ? "public.byok_market_quotes"
    : "public.market_quotes";
  const gapsTable = isByok ? "public.byok_market_gaps" : "public.market_gaps";
  const revCol = isByok ? "quote_revision" : "revision";
  const gapPrefix = isByok ? "" : "gap_kind = 'market' AND ";
  const filter = buildFilterClause(key, 1);

  // Read quotes and resolved gap coverage in a single SQL statement so both
  // tables observe the exact same PostgreSQL MVCC snapshot under concurrent commits.
  const combinedSql = `
    WITH q AS (
      SELECT
        source,
        table_number,
        license_tier,
        instrument,
        mic,
        currency,
        effective_day::text AS effective_day,
        quoted_at,
        basis,
        interval,
        value_n::text AS value_n,
        value_d::text AS value_d,
        ${revCol}::integer AS quote_revision,
        is_current,
        delayed_seconds,
        fetched_at
      FROM ${quotesTable}
      WHERE ${filter.sql}
        AND is_current = true
        AND effective_day >= $${filter.nextIdx}::date
        AND effective_day <= $${filter.nextIdx + 1}::date
    ),
    g AS (
      SELECT
        range_from::text AS range_from,
        range_to::text AS range_to
      FROM ${gapsTable}
      WHERE ${gapPrefix}${filter.sql}
        AND status = 'resolved'
        AND range_to >= $${filter.nextIdx}::date
        AND range_from <= $${filter.nextIdx + 1}::date
    )
    SELECT
      'quote'::text AS row_kind,
      q.source,
      q.table_number,
      q.license_tier,
      q.instrument,
      q.mic,
      q.currency,
      q.effective_day,
      q.quoted_at,
      q.basis,
      q.interval,
      q.value_n,
      q.value_d,
      q.quote_revision,
      q.is_current,
      q.delayed_seconds,
      q.fetched_at,
      NULL::text AS range_from,
      NULL::text AS range_to
    FROM q
    UNION ALL
    SELECT
      'gap'::text AS row_kind,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::timestamptz,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::integer,
      NULL::boolean,
      NULL::integer,
      NULL::timestamptz,
      g.range_from,
      g.range_to
    FROM g
    ORDER BY row_kind DESC, effective_day ASC, quoted_at ASC, range_from ASC`;

  const res = await client.query(combinedSql, [...filter.params, from, to]);

  const mappedQuotes: CachedQuote[] = [];
  const resolvedRanges: DayRange[] = [];
  for (const row of res.rows) {
    if (row.row_kind === "quote") {
      mappedQuotes.push(mapDbQuoteRow(row as unknown as QuoteRowRaw, false));
    } else if (row.row_kind === "gap") {
      resolvedRanges.push({
        from: assertIsoDay(String(row.range_from).slice(0, 10)),
        to: assertIsoDay(String(row.range_to).slice(0, 10)),
      });
    }
  }

  return { quotes: mappedQuotes, resolvedRanges };
}

async function readLatestSpotInClient(
  client: SqlQueryClient,
  key: NormalizedQuoteKey,
): Promise<CachedQuote | null> {
  const isByok = Boolean(key.byok);
  const table = isByok ? "public.byok_market_quotes" : "public.market_quotes";
  const revCol = isByok ? "quote_revision" : "revision";
  const filter = buildFilterClause(key, 1);

  const res = await client.query(
    `SELECT
       source,
       table_number,
       license_tier,
       instrument,
       mic,
       currency,
       effective_day::text AS effective_day,
       quoted_at,
       basis,
       interval,
       value_n::text AS value_n,
       value_d::text AS value_d,
       ${revCol}::integer AS quote_revision,
       is_current,
       delayed_seconds,
       fetched_at
     FROM ${table}
     WHERE ${filter.sql}
       AND is_current = true
     ORDER BY fetched_at DESC, quoted_at DESC, ${revCol} DESC
     LIMIT 1`,
    filter.params,
  );

  const row = res.rows[0];
  return row ? mapDbQuoteRow(row as unknown as QuoteRowRaw, false) : null;
}

async function persistRevisionedQuotesInTx(
  client: SqlQueryClient,
  key: NormalizedQuoteKey,
  items: readonly CachedQuote[],
  nowIso: Instant,
): Promise<void> {
  const isByok = Boolean(key.byok);
  const table = isByok ? "public.byok_market_quotes" : "public.market_quotes";
  const revCol = isByok ? "quote_revision" : "revision";

  for (const q of items) {
    const isEod = q.interval === "1day";
    const whereSlot = isEod ? "effective_day = $8::date" : "quoted_at = $8::timestamptz";
    const slotValue = isEod ? q.effectiveDay : q.quotedAt;

    const existingRes = await client.query(
      isByok
        ? `SELECT id, ${revCol}::integer AS quote_revision, value_n::text AS value_n, value_d::text AS value_d, table_number, quoted_at
           FROM public.byok_market_quotes
           WHERE workspace_id = $9::uuid
             AND scope_id = $10::uuid
             AND byok_key_fingerprint = $11::text
             AND source = $1::text
             AND license_tier = $2::text
             AND instrument = $3::text
             AND mic = $4::text
             AND currency = $5::text
             AND basis = $6::text
             AND interval = $7::text
             AND ${whereSlot}
             AND is_current = true
           FOR UPDATE`
        : `SELECT id, ${revCol}::integer AS quote_revision, value_n::text AS value_n, value_d::text AS value_d, table_number, quoted_at
           FROM public.market_quotes
           WHERE source = $1::text
             AND license_tier = $2::text
             AND instrument = $3::text
             AND mic = $4::text
             AND currency = $5::text
             AND basis = $6::text
             AND interval = $7::text
             AND ${whereSlot}
             AND is_current = true
           FOR UPDATE`,
      isByok
        ? [
            q.source,
            q.licenseTier,
            q.instrument,
            q.mic,
            q.currency,
            q.basis,
            q.interval,
            slotValue,
            key.byok!.scope.workspace_id,
            key.byok!.scope.scope_id,
            key.byok!.keyFingerprint,
          ]
        : [
            q.source,
            q.licenseTier,
            q.instrument,
            q.mic,
            q.currency,
            q.basis,
            q.interval,
            slotValue,
          ],
    );

    const existing = existingRes.rows[0] as
      | {
          id: string;
          quote_revision: number;
          value_n: string;
          value_d: string;
          table_number: string | null;
          quoted_at: Date | string;
        }
      | undefined;

    if (existing) {
      const sameValue =
        BigInt(existing.value_n) === q.value.n &&
        BigInt(existing.value_d) === q.value.d &&
        (existing.table_number ?? null) === q.tableNumber &&
        toIsoInstant(existing.quoted_at) === q.quotedAt;

      if (sameValue) {
        await client.query(
          `UPDATE ${table}
           SET fetched_at = $2::timestamptz,
               delayed_seconds = $3::integer
           WHERE id = $1::uuid`,
          [existing.id, nowIso, q.delayedSeconds],
        );
        continue;
      }

      await client.query(
        `UPDATE ${table}
         SET is_current = false,
             superseded_at = $2::timestamptz
         WHERE id = $1::uuid`,
        [existing.id, nowIso],
      );
    }

    const nextRev = existing ? Number(existing.quote_revision) + 1 : 1;

    if (isByok) {
      const sc = key.byok!.scope;
      await client.query(
        `INSERT INTO public.byok_market_quotes (
           workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
           source, table_number, license_tier, instrument, mic, currency, basis, interval,
           effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
           delayed_seconds, fetched_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
           $6::text, $7::text, $8::text, $9::text, $10::text, $11::text, $12::text, $13::text,
           $14::date, $15::timestamptz, $16::numeric(78,0), $17::numeric(78,0), $18::integer, true,
           $19::integer, $20::timestamptz
         )`,
        [
          sc.workspace_id,
          sc.scope_id,
          sc.owner_user_id,
          sc.visibility,
          key.byok!.keyFingerprint,
          q.source,
          q.tableNumber,
          q.licenseTier,
          q.instrument,
          q.mic,
          q.currency,
          q.basis,
          q.interval,
          q.effectiveDay,
          q.quotedAt,
          q.value.n.toString(10),
          q.value.d.toString(10),
          nextRev,
          q.delayedSeconds,
          nowIso,
        ],
      );
    } else {
      await client.query(
        `INSERT INTO public.market_quotes (
           source, table_number, license_tier, instrument, mic, currency, basis, interval,
           effective_day, quoted_at, value_n, value_d, revision, is_current,
           delayed_seconds, fetched_at
         )
         VALUES (
           $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
           $9::date, $10::timestamptz, $11::numeric(78,0), $12::numeric(78,0), $13::integer, true,
           $14::integer, $15::timestamptz
         )`,
        [
          q.source,
          q.tableNumber,
          q.licenseTier,
          q.instrument,
          q.mic,
          q.currency,
          q.basis,
          q.interval,
          q.effectiveDay,
          q.quotedAt,
          q.value.n.toString(10),
          q.value.d.toString(10),
          nextRev,
          q.delayedSeconds,
          nowIso,
        ],
      );
    }
  }
}

async function upsertMarketGapInClient(
  client: SqlQueryClient,
  key: NormalizedQuoteKey,
  params: {
    readonly source: string;
    readonly basis: QuoteBasis;
    readonly rangeFrom: Day;
    readonly rangeTo: Day;
    readonly status: "pending" | "resolved" | "entitlement_denied" | "unavailable";
    readonly entitlementError?: string | null;
    readonly lastError?: string | null;
    readonly httpStatus?: number | null;
    readonly nowIso: Instant;
  },
): Promise<void> {
  const entErr = params.entitlementError
    ? params.entitlementError.slice(0, MAX_ENTITLEMENT_ERROR_LENGTH)
    : null;
  const lastErr = params.lastError
    ? params.lastError.slice(0, MAX_LAST_ERROR_LENGTH)
    : null;
  const resolvedAt = params.status === "resolved" ? params.nowIso : null;

  if (key.byok) {
    const sc = key.byok.scope;
    await client.query(
      `INSERT INTO public.byok_market_gaps (
         workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
         source, license_tier, instrument, mic, currency, basis, interval,
         range_from, range_to, status, attempts, entitlement_error, last_error,
         http_status, resolved_at, updated_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
         $6::text, $7::text, $8::text, $9::text, $10::text, $11::text, $12::text,
         $13::date, $14::date, $15::text, 1, $16::text, $17::text,
         $18::integer, $19::timestamptz, $20::timestamptz
       )
       ON CONFLICT (
         workspace_id, scope_id, byok_key_fingerprint, source, license_tier,
         instrument, mic, currency, basis, interval, range_from, range_to
       )
       DO UPDATE SET
         status = EXCLUDED.status,
         attempts = public.byok_market_gaps.attempts + 1,
         entitlement_error = EXCLUDED.entitlement_error,
         last_error = EXCLUDED.last_error,
         http_status = EXCLUDED.http_status,
         resolved_at = COALESCE(EXCLUDED.resolved_at, public.byok_market_gaps.resolved_at),
         updated_at = EXCLUDED.updated_at`,
      [
        sc.workspace_id,
        sc.scope_id,
        sc.owner_user_id,
        sc.visibility,
        key.byok.keyFingerprint,
        params.source,
        key.licenseTier,
        key.instrument,
        key.mic,
        key.currency,
        params.basis,
        key.interval,
        params.rangeFrom,
        params.rangeTo,
        params.status,
        entErr,
        lastErr,
        params.httpStatus ?? null,
        resolvedAt,
        params.nowIso,
      ],
    );
    return;
  }

  await client.query(
    `INSERT INTO public.market_gaps (
       gap_kind, source, license_tier, instrument, mic, currency, basis, interval,
       range_from, range_to, status, attempts, entitlement_error, last_error,
       http_status, resolved_at, updated_at
     )
     VALUES (
       'market', $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text,
       $8::date, $9::date, $10::text, 1, $11::text, $12::text,
       $13::integer, $14::timestamptz, $15::timestamptz
     )
     ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, range_from, range_to)
     WHERE gap_kind = 'market'
     DO UPDATE SET
       status = EXCLUDED.status,
       attempts = public.market_gaps.attempts + 1,
       entitlement_error = EXCLUDED.entitlement_error,
       last_error = EXCLUDED.last_error,
       http_status = EXCLUDED.http_status,
       resolved_at = COALESCE(EXCLUDED.resolved_at, public.market_gaps.resolved_at),
       updated_at = EXCLUDED.updated_at`,
    [
      params.source,
      key.licenseTier,
      key.instrument,
      key.mic,
      key.currency,
      params.basis,
      key.interval,
      params.rangeFrom,
      params.rangeTo,
      params.status,
      entErr,
      lastErr,
      params.httpStatus ?? null,
      resolvedAt,
      params.nowIso,
    ],
  );
}

async function acquireMarketLeaseInClient(
  client: SqlQueryClient,
  leaseKey: string,
  ownerToken: string,
  leaseTtlMs: number,
  nowIso: Instant,
): Promise<LeaseGrant | null> {
  const res = await client.query(
    `INSERT INTO public.market_leases (
       lease_key, owner_token, generation, lease_until, updated_at
     )
     VALUES (
       $1::text,
       $2::uuid,
       1,
       $3::timestamptz + ($4::bigint * interval '1 millisecond'),
       $3::timestamptz
     )
     ON CONFLICT (lease_key) DO UPDATE
     SET
       owner_token = EXCLUDED.owner_token,
       generation = public.market_leases.generation + 1,
       lease_until = EXCLUDED.lease_until,
       updated_at = EXCLUDED.updated_at
     WHERE public.market_leases.lease_until <= $3::timestamptz
     RETURNING owner_token, generation::text AS generation`,
    [leaseKey, ownerToken, nowIso, leaseTtlMs],
  );

  const row = res.rows[0] as
    | { owner_token?: string; generation?: string }
    | undefined;
  if (!row || !row.owner_token || !row.generation) {
    return null;
  }
  return {
    leaseKey,
    ownerToken: String(row.owner_token),
    generation: BigInt(String(row.generation)),
  };
}

async function verifyAndConsumeLeaseInTx(
  client: SqlQueryClient,
  lease: LeaseGrant,
  nowIso: Instant,
): Promise<boolean> {
  const check = await client.query(
    `SELECT owner_token, generation::text AS generation
     FROM public.market_leases
     WHERE lease_key = $1::text
     FOR UPDATE`,
    [lease.leaseKey],
  );
  const row = check.rows[0] as
    | { owner_token?: string; generation?: string }
    | undefined;
  if (
    !row ||
    row.owner_token !== lease.ownerToken ||
    BigInt(String(row.generation)) !== lease.generation
  ) {
    return false;
  }

  await client.query(
    `UPDATE public.market_leases
     SET lease_until = to_timestamp(0),
         updated_at = $4::timestamptz
     WHERE lease_key = $1::text
       AND owner_token = $2::uuid
       AND generation = $3::bigint`,
    [lease.leaseKey, lease.ownerToken, lease.generation.toString(), nowIso],
  );
  return true;
}

async function releaseMarketLeaseInClient(
  client: SqlQueryClient,
  lease: LeaseGrant,
  nowIso: Instant,
): Promise<void> {
  await client.query(
    `UPDATE public.market_leases
     SET lease_until = to_timestamp(0),
         updated_at = $4::timestamptz
     WHERE lease_key = $1::text
       AND owner_token = $2::uuid
       AND generation = $3::bigint`,
    [lease.leaseKey, lease.ownerToken, lease.generation.toString(), nowIso],
  );
}

function hasByokLeaseSupport(byok: ByokQuoteContext | undefined): boolean {
  if (!byok) return false;
  if (byok.runScoped) return true;
  if (byok.tx) return false;
  return Boolean(byok.ctx && byok.pool && isPoolLike(byok.pool));
}

async function acquireLeaseForCall(
  key: NormalizedQuoteKey,
  options: QuoteFetchOptions,
  leaseDb: MoneyTx | ByokPoolLike | null,
  leaseKey: string,
  ownerToken: string,
  leaseTtlMs: number,
  nowIso: Instant,
): Promise<LeaseGrant | null> {
  if (key.byok) {
    return await runInByokScope(options.byok!, (client) =>
      acquireMarketLeaseInClient(client, leaseKey, ownerToken, leaseTtlMs, nowIso),
    );
  }
  return await runWithDbClient(leaseDb!, (client) =>
    acquireMarketLeaseInClient(client, leaseKey, ownerToken, leaseTtlMs, nowIso),
  );
}

async function releaseLeaseForCall(
  key: NormalizedQuoteKey,
  options: QuoteFetchOptions,
  leaseDb: MoneyTx | ByokPoolLike | null,
  lease: LeaseGrant,
  nowIso: Instant,
): Promise<void> {
  try {
    if (key.byok) {
      await runInByokScope(options.byok!, (client) =>
        releaseMarketLeaseInClient(client, lease, nowIso),
      );
      return;
    }
    if (!leaseDb) return;
    await runWithDbClient(leaseDb, (client) =>
      releaseMarketLeaseInClient(client, lease, nowIso),
    );
  } catch {
    // Best-effort lease release on error or fallback paths
  }
}

function resolveDbHandles(
  options: QuoteFetchOptions,
): {
  readonly readerDb: MoneyTx | ByokPoolLike | null;
  readonly writerDb: MoneyTx | ByokPoolLike | null;
  readonly leaseDb: MoneyTx | ByokPoolLike | null;
} {
  if (options.byok) {
    // BYOK reads, writes, and lease fencing execute exclusively via runInByokScope(options.byok).
    return {
      readerDb: null,
      writerDb: null,
      leaseDb: null,
    };
  }
  const readerDb = options.db ?? options.writerDb ?? null;
  const writerDb =
    options.writerDb === undefined ? (options.db ?? null) : options.writerDb;
  const leaseDb = writerDb ?? readerDb;
  return { readerDb, writerDb, leaseDb };
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runCoalescedInProcess<T>(
  map: Map<string, InFlightEntry<T>>,
  key: string,
  coalesceInProcess: boolean,
  leaseTtlMs: number,
  now: () => Instant,
  task: () => Promise<T>,
): Promise<T> {
  if (!coalesceInProcess) {
    return await task();
  }

  while (true) {
    const nowLogicalMs = Date.parse(now());
    const nowWallMs = Date.now();
    const existing = map.get(key);

    if (
      existing &&
      nowLogicalMs < existing.deadlineMs &&
      nowWallMs < existing.wallDeadlineMs
    ) {
      const remainingWallMs = Math.max(1, existing.wallDeadlineMs - nowWallMs + 5);
      let timeoutHandle: NodeJS.Timeout | undefined;
      const raceResult = await Promise.race([
        existing.promise.then(
          (val) => ({ kind: "settled" as const, val }),
          (err: unknown) => ({ kind: "rejected" as const, err }),
        ),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timeoutHandle = setTimeout(() => resolve({ kind: "timeout" }), remainingWallMs);
          timeoutHandle.unref?.();
        }),
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);

      if (raceResult.kind === "settled") {
        return raceResult.val;
      }
      if (raceResult.kind === "rejected") {
        throw raceResult.err;
      }
      // Leader timed out -> evict stalled entry and take over cleanly
      if (map.get(key) === existing) {
        map.delete(key);
      }
      continue;
    }

    if (existing) {
      map.delete(key);
    }

    const entryPromise = task();
    const entry: InFlightEntry<T> = {
      promise: entryPromise,
      deadlineMs: nowLogicalMs + leaseTtlMs,
      wallDeadlineMs: nowWallMs + leaseTtlMs,
    };
    map.set(key, entry);
    // Avoid unhandled rejection if followers already moved past timed-out leader
    entryPromise.catch(() => undefined);

    try {
      return await entryPromise;
    } finally {
      if (map.get(key) === entry) {
        map.delete(key);
      }
    }
  }
}

async function readEodCache(
  key: NormalizedQuoteKey,
  readerDb: MoneyTx | ByokPoolLike | null,
  from: Day,
  to: Day,
  byokCtx?: ByokQuoteContext,
): Promise<{
  readonly quotes: CachedQuote[];
  readonly resolvedRanges: DayRange[];
}> {
  if (key.byok) {
    if (!byokCtx) {
      throw new ValidationError(
        "BYOK cache context is required for BYOK cache reads",
        { code: "INVALID_BYOK_CONTEXT" },
      );
    }
    return await runInByokScope(byokCtx, (client) =>
      readCachedEodInClient(client, key, from, to),
    );
  }
  if (!readerDb) {
    return { quotes: [], resolvedRanges: [] };
  }
  return await runWithDbClient(readerDb, (client) =>
    readCachedEodInClient(client, key, from, to),
  );
}

function buildSeriesResult(params: {
  readonly key: NormalizedQuoteKey;
  readonly quotes: readonly CachedQuote[];
  readonly from: Day;
  readonly to: Day;
  readonly entitlementMissing: boolean;
  readonly entitlementError: string | null;
  readonly fromCache: boolean;
  readonly splitAdjustmentDetected?: boolean;
}): QuoteSeriesResult {
  const presentDays = new Set(params.quotes.map((q) => q.effectiveDay));
  const missingDays = enumerateDays(params.from, params.to).filter(
    (d) => !presentDays.has(d),
  );
  const latest =
    params.quotes.length > 0
      ? params.quotes[params.quotes.length - 1]!
      : null;
  const splitAdjustmentDetected =
    params.splitAdjustmentDetected === true ||
    hasRecordedSplitAdjustment({
      byok: params.key.byok,
      source: params.key.explicitSource ?? params.key.fallbackSource,
      licenseTier: params.key.licenseTier,
      instrument: params.key.instrument,
      mic: params.key.mic,
      currency: params.key.currency,
      basis: params.key.explicitBasis ?? params.key.defaultBasis,
      from: params.from,
      to: params.to,
    });

  return {
    quotes: params.quotes,
    delayedSeconds: latest ? latest.delayedSeconds : params.key.delayedSeconds,
    quotedAt: latest ? latest.quotedAt : null,
    fetchedAt: latest ? latest.fetchedAt : null,
    stale: params.entitlementMissing || params.quotes.length === 0,
    missingDays,
    entitlementMissing: params.entitlementMissing,
    entitlementError: params.entitlementError,
    fromCache: params.fromCache,
    cacheScope: params.key.byok ? "byok" : "shared",
    splitAdjustmentDetected,
  };
}

async function fetchUncoveredEodAndPersist(
  provider: PriceProvider,
  key: NormalizedQuoteKey,
  options: QuoteFetchOptions,
  from: Day,
  to: Day,
  now: () => Instant,
): Promise<QuoteSeriesResult> {
  const { readerDb, writerDb, leaseDb } = resolveDbHandles(options);
  const forceRefresh = options.forceRefresh === true;
  const leaseTtlMs = Math.max(10, Math.trunc(options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS));
  const pollIntervalMs = Math.max(5, Math.trunc(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
  const maxWaitMs = Math.max(leaseTtlMs, Math.trunc(options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS));
  const recordGaps = options.recordGaps !== false;

  // 1. Initial cache read outside any lock
  const initialCache = await readEodCache(key, readerDb, from, to, options.byok);
  const initialGaps = computeUncoveredRanges(
    from,
    to,
    initialCache.quotes,
    initialCache.resolvedRanges,
    forceRefresh,
  );
  if (initialGaps.length === 0) {
    return buildSeriesResult({
      key,
      quotes: initialCache.quotes,
      from,
      to,
      entitlementMissing: false,
      entitlementError: null,
      fromCache: true,
    });
  }

  // No PG lease store available (e.g. unit test without DB or inline byok.tx only)
  const canLeaseInPg = key.byok
    ? hasByokLeaseSupport(options.byok)
    : Boolean(leaseDb);
  if (!canLeaseInPg) {
    const nowIso = now();
    const fetchedQuotes: CachedQuote[] = [];
    let observedSplitAdjustment = false;
    for (const gap of initialGaps) {
      try {
        const fetched = await fetchHistoryGapWithDiagnostics(provider, key, gap);
        if (fetched.splitAdjustmentDetected) {
          observedSplitAdjustment = true;
        }
        updateRecordedSplitDays(
          key,
          gap,
          fetched.splitAdjustmentDetected,
          fetched.splitDays,
        );
        for (const r of fetched.quotes) {
          const norm = normalizeProviderQuote(r, key, nowIso);
          if (norm.effectiveDay >= gap.from && norm.effectiveDay <= gap.to) {
            fetchedQuotes.push(norm);
          }
        }
      } catch (err) {
        if (isEntitlementDeniedError(err)) {
          const safeMsg = sanitizeSafeErrorText(err, MAX_ENTITLEMENT_ERROR_LENGTH);
          if (options.byok?.tx) {
            await upsertMarketGapInClient(getQueryClient(options.byok.tx), key, {
              source: key.fallbackSource,
              basis: key.defaultBasis,
              rangeFrom: gap.from,
              rangeTo: gap.to,
              status: "entitlement_denied",
              entitlementError: safeMsg,
              lastError: safeMsg,
              httpStatus: 403,
              nowIso,
            });
          }
          return buildSeriesResult({
            key,
            quotes: initialCache.quotes,
            from,
            to,
            entitlementMissing: true,
            entitlementError: safeMsg,
            fromCache: false,
            splitAdjustmentDetected: observedSplitAdjustment,
          });
        }
        throw err;
      }
    }

    if (options.byok?.tx && fetchedQuotes.length > 0) {
      await persistRevisionedQuotesInTx(
        getQueryClient(options.byok.tx),
        key,
        fetchedQuotes,
        nowIso,
      );
      const afterTx = await readEodCache(key, readerDb, from, to, options.byok);
      return buildSeriesResult({
        key,
        quotes: afterTx.quotes,
        from,
        to,
        entitlementMissing: false,
        entitlementError: null,
        fromCache: false,
        splitAdjustmentDetected: observedSplitAdjustment,
      });
    }

    const mergedByDay = new Map<Day, CachedQuote>();
    for (const q of initialCache.quotes) mergedByDay.set(q.effectiveDay, q);
    for (const q of fetchedQuotes) mergedByDay.set(q.effectiveDay, q);
    const merged = [...mergedByDay.values()].sort((a, b) =>
      a.effectiveDay.localeCompare(b.effectiveDay),
    );
    return buildSeriesResult({
      key,
      quotes: merged,
      from,
      to,
      entitlementMissing: false,
      entitlementError: null,
      fromCache: false,
      splitAdjustmentDetected: observedSplitAdjustment,
    });
  }

  // 2. PG fencing lease loop
  const leaseKey = buildLeaseKey(key, `${from}:${to}`);
  const wallStartMs = Date.now();

  while (true) {
    const ownerToken = crypto.randomUUID();
    const acquireIso = now();
    const lease = await acquireLeaseForCall(
      key,
      options,
      leaseDb,
      leaseKey,
      ownerToken,
      leaseTtlMs,
      acquireIso,
    );

    if (!lease) {
      const elapsed = Date.now() - wallStartMs;
      if (elapsed >= maxWaitMs) {
        throw new DomainError("Timed out waiting for market quote lease", {
          statusCode: 504,
          code: "MARKET_LEASE_TIMEOUT",
        });
      }
      await sleepMs(Math.min(pollIntervalMs, maxWaitMs - elapsed));
      const recheck = await readEodCache(key, readerDb, from, to, options.byok);
      const recheckGaps = computeUncoveredRanges(
        from,
        to,
        recheck.quotes,
        recheck.resolvedRanges,
        forceRefresh,
      );
      if (recheckGaps.length === 0) {
        return buildSeriesResult({
          key,
          quotes: recheck.quotes,
          from,
          to,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
        });
      }
      continue;
    }

    let consumedOrReleased = false;
    try {
      // 2a. Double-check DB cache AFTER acquiring PG lease
      const postAcquireCache = await readEodCache(key, readerDb, from, to, options.byok);
      const gapsToFetch = computeUncoveredRanges(
        from,
        to,
        postAcquireCache.quotes,
        postAcquireCache.resolvedRanges,
        forceRefresh,
      );
      if (gapsToFetch.length === 0) {
        await releaseLeaseForCall(key, options, leaseDb, lease, now());
        consumedOrReleased = true;
        return buildSeriesResult({
          key,
          quotes: postAcquireCache.quotes,
          from,
          to,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
        });
      }

      // 2b. Fetch uncovered gaps STRICTLY OUTSIDE any DB transaction or lock
      const fetchStartIso = now();
      const fetchedByGap: Array<{
        readonly gap: DayRange;
        readonly quotes: CachedQuote[];
      }> = [];
      let observedSplitAdjustment = false;

      for (const gap of gapsToFetch) {
        let rawList: readonly Quote[];
        try {
          const fetched = await fetchHistoryGapWithDiagnostics(provider, key, gap);
          rawList = fetched.quotes;
          if (fetched.splitAdjustmentDetected) {
            observedSplitAdjustment = true;
          }
          updateRecordedSplitDays(
            key,
            gap,
            fetched.splitAdjustmentDetected,
            fetched.splitDays,
          );
        } catch (err) {
          if (isEntitlementDeniedError(err)) {
            const safeMsg = sanitizeSafeErrorText(err, MAX_ENTITLEMENT_ERROR_LENGTH);
            const commitIso = now();
            const commitDeniedInTx = async (client: SqlQueryClient): Promise<void> => {
              const stillOwner = await verifyAndConsumeLeaseInTx(
                client,
                lease,
                commitIso,
              );
              if (stillOwner && recordGaps) {
                await upsertMarketGapInClient(client, key, {
                  source: key.fallbackSource,
                  basis: key.defaultBasis,
                  rangeFrom: gap.from,
                  rangeTo: gap.to,
                  status: "entitlement_denied",
                  entitlementError: safeMsg,
                  lastError: safeMsg,
                  httpStatus: 403,
                  nowIso: commitIso,
                });
              }
            };
            if (key.byok) {
              await runInByokScope(options.byok!, commitDeniedInTx);
            } else if (writerDb) {
              await runWithDbClient(writerDb, commitDeniedInTx, { transactional: true });
            } else {
              await releaseLeaseForCall(key, options, leaseDb, lease, commitIso);
            }
            consumedOrReleased = true;

            return buildSeriesResult({
              key,
              quotes: postAcquireCache.quotes,
              from,
              to,
              entitlementMissing: true,
              entitlementError: safeMsg,
              fromCache: false,
              splitAdjustmentDetected: observedSplitAdjustment,
            });
          }
          throw err;
        }

        const dedupedByDay = new Map<Day, CachedQuote>();
        for (const r of rawList) {
          const norm = normalizeProviderQuote(r, key, fetchStartIso);
          if (norm.effectiveDay >= gap.from && norm.effectiveDay <= gap.to) {
            dedupedByDay.set(norm.effectiveDay, norm);
          }
        }
        fetchedByGap.push({
          gap,
          quotes: [...dedupedByDay.values()].sort((a, b) =>
            a.effectiveDay.localeCompare(b.effectiveDay),
          ),
        });
      }

      // 2c. Fenced atomic commit: write ONLY if (owner_token, generation) is STILL current!
      const commitIso = now();
      const todayUtc = assertIsoDay(commitIso.slice(0, 10));
      const allFetchedQuotes = fetchedByGap.flatMap((entry) => entry.quotes);

      let fencedOut = false;

      const commitEodInTx = async (client: SqlQueryClient): Promise<void> => {
        const stillOwner = await verifyAndConsumeLeaseInTx(
          client,
          lease,
          commitIso,
        );
        if (!stillOwner) {
          fencedOut = true;
          return;
        }
        await persistRevisionedQuotesInTx(client, key, allFetchedQuotes, commitIso);
        for (const entry of fetchedByGap) {
          await recordGapCoverageInTx(
            client,
            key,
            entry.gap,
            entry.quotes,
            todayUtc,
            recordGaps,
            commitIso,
          );
        }
      };

      if (key.byok) {
        await runInByokScope(options.byok!, commitEodInTx);
        consumedOrReleased = true;
      } else if (writerDb) {
        await runWithDbClient(writerDb, commitEodInTx, { transactional: true });
        consumedOrReleased = true;
      } else {
        await releaseLeaseForCall(key, options, leaseDb, lease, commitIso);
        consumedOrReleased = true;
      }

      if (fencedOut) {
        if (options.throwOnFenceOut) {
          throw new QuoteLeaseFencedError(lease.leaseKey, lease.generation);
        }
        const winnerCache = await readEodCache(key, readerDb, from, to, options.byok);
        return buildSeriesResult({
          key,
          quotes: winnerCache.quotes,
          from,
          to,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
        });
      }

      if (readerDb || key.byok) {
        const finalCache = await readEodCache(key, readerDb, from, to, options.byok);
        return buildSeriesResult({
          key,
          quotes: finalCache.quotes,
          from,
          to,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: false,
          splitAdjustmentDetected: observedSplitAdjustment,
        });
      }

      return buildSeriesResult({
        key,
        quotes: allFetchedQuotes,
        from,
        to,
        entitlementMissing: false,
        entitlementError: null,
        fromCache: false,
        splitAdjustmentDetected: observedSplitAdjustment,
      });
    } finally {
      if (!consumedOrReleased) {
        await releaseLeaseForCall(key, options, leaseDb, lease, now());
      }
    }
  }
}

async function recordGapCoverageInTx(
  client: SqlQueryClient,
  key: NormalizedQuoteKey,
  gap: DayRange,
  fetchedQuotes: readonly CachedQuote[],
  todayUtc: Day,
  recordGaps: boolean,
  nowIso: Instant,
): Promise<void> {
  if (fetchedQuotes.length > 0) {
    const sample = fetchedQuotes[0]!;
    // Historical days strictly before today with >=1 observation in the fetched range
    // confirm non-returned dates inside the window are market holidays/weekends.
    const coveredEnd = gap.to < todayUtc ? gap.to : addDays(todayUtc, -1);
    if (gap.from <= coveredEnd) {
      await upsertMarketGapInClient(client, key, {
        source: sample.source,
        basis: sample.basis,
        rangeFrom: gap.from,
        rangeTo: coveredEnd,
        status: "resolved",
        entitlementError: null,
        lastError: null,
        httpStatus: null,
        nowIso,
      });
    }
  } else if (recordGaps) {
    await upsertMarketGapInClient(client, key, {
      source: key.fallbackSource,
      basis: key.defaultBasis,
      rangeFrom: gap.from,
      rangeTo: gap.to,
      status: "unavailable",
      entitlementError: null,
      lastError: `Empty series returned by provider for ${key.instrument} (${gap.from}..${gap.to})`,
      httpStatus: null,
      nowIso,
    });
  }
}

export async function quotesWithMeta(
  provider: PriceProvider,
  instrument: string,
  currency: Currency,
  from: Day,
  to: Day,
  options: QuoteFetchOptions = {},
): Promise<QuoteSeriesResult> {
  const startDay = assertIsoDay(from);
  const endDay = assertIsoDay(to);
  if (
    Temporal.PlainDate.compare(
      Temporal.PlainDate.from(startDay),
      Temporal.PlainDate.from(endDay),
    ) > 0
  ) {
    throw new ValidationError(
      `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }

  const key = normalizeOptionsAndKey(provider, instrument, currency, options, "1day");
  const now = options.now ?? (() => new Date().toISOString());
  const leaseTtlMs = Math.max(10, Math.trunc(options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS));
  const inFlightKey = buildInFlightKey(
    key,
    `${startDay}:${endDay}`,
    options.forceRefresh === true,
  );

  const result = await runCoalescedInProcess(
    inFlightEodFetches,
    inFlightKey,
    options.coalesceInProcess !== false,
    leaseTtlMs,
    now,
    () => fetchUncoveredEodAndPersist(provider, key, options, startDay, endDay, now),
  );

  if (result.entitlementMissing && options.onEntitlementDenied === "throw") {
    throw new QuoteEntitlementError(
      result.entitlementError ?? "Missing quote entitlement",
      {
        instrument: key.instrument,
        mic: key.mic,
        source: key.fallbackSource,
      },
    );
  }

  return result;
}

/**
 * M3-06 primary shared coalesced quote cache interface.
 */
export async function quotes(
  provider: PriceProvider,
  instrument: string,
  currency: Currency,
  from: Day,
  to: Day,
  options: QuoteFetchOptions = {},
): Promise<CachedQuote[]> {
  const effectiveOptions: QuoteFetchOptions =
    options.onEntitlementDenied === undefined
      ? { ...options, onEntitlementDenied: "throw" }
      : options;
  const result = await quotesWithMeta(
    provider,
    instrument,
    currency,
    from,
    to,
    effectiveOptions,
  );
  return [...result.quotes];
}

async function readSpotCache(
  key: NormalizedQuoteKey,
  readerDb: MoneyTx | ByokPoolLike | null,
  byokCtx?: ByokQuoteContext,
): Promise<CachedQuote | null> {
  if (key.byok) {
    if (!byokCtx) {
      throw new ValidationError(
        "BYOK cache context is required for BYOK spot cache reads",
        { code: "INVALID_BYOK_CONTEXT" },
      );
    }
    return await runInByokScope(byokCtx, (client) =>
      readLatestSpotInClient(client, key),
    );
  }
  if (!readerDb) return null;
  return await runWithDbClient(readerDb, (client) =>
    readLatestSpotInClient(client, key),
  );
}

function isSpotFresh(
  cached: CachedQuote | null,
  nowIso: Instant,
  ttlSeconds: number,
  forceRefresh: boolean,
): boolean {
  if (forceRefresh || !cached) return false;
  const ageMs = Date.parse(nowIso) - Date.parse(cached.fetchedAt);
  return ageMs >= 0 && ageMs <= ttlSeconds * 1000;
}

async function fetchSpotAndPersist(
  provider: PriceProvider,
  key: NormalizedQuoteKey,
  options: QuoteFetchOptions,
  now: () => Instant,
): Promise<SpotQuoteResult> {
  const { readerDb, writerDb, leaseDb } = resolveDbHandles(options);
  const nowIso = now();
  const marketOpen = isMarketSessionOpen(
    nowIso,
    options.marketSession ?? (key.mic || undefined),
  );
  const entitlementTier =
    options.entitlementTier ?? (key.byok ? "byok" : "public");
  const ttlSeconds = computeSpotTtlSeconds({
    entitlementTier,
    marketOpen,
    spotTtlSeconds: options.spotTtlSeconds,
  });
  const forceRefresh = options.forceRefresh === true;
  const leaseTtlMs = Math.max(10, Math.trunc(options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS));
  const pollIntervalMs = Math.max(5, Math.trunc(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
  const maxWaitMs = Math.max(leaseTtlMs, Math.trunc(options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS));
  const recordGaps = options.recordGaps !== false;

  const initialSpot = await readSpotCache(key, readerDb, options.byok);
  if (initialSpot && isSpotFresh(initialSpot, nowIso, ttlSeconds, forceRefresh)) {
    return {
      quote: initialSpot,
      delayedSeconds: initialSpot.delayedSeconds,
      quotedAt: initialSpot.quotedAt,
      fetchedAt: initialSpot.fetchedAt,
      stale: false,
      ttlSeconds,
      marketOpen,
      entitlementMissing: false,
      entitlementError: null,
      fromCache: true,
      cacheScope: key.byok ? "byok" : "shared",
    };
  }

  const canLeaseInPg = key.byok
    ? hasByokLeaseSupport(options.byok)
    : Boolean(leaseDb);
  if (!canLeaseInPg) {
    try {
      const raw = await provider.spot(key.instrument, key.currency);
      const norm = normalizeProviderQuote(raw, key, now());
      if (options.byok?.tx) {
        await persistRevisionedQuotesInTx(
          getQueryClient(options.byok.tx),
          key,
          [norm],
          norm.fetchedAt,
        );
      }
      return {
        quote: norm,
        delayedSeconds: norm.delayedSeconds,
        quotedAt: norm.quotedAt,
        fetchedAt: norm.fetchedAt,
        stale: false,
        ttlSeconds,
        marketOpen,
        entitlementMissing: false,
        entitlementError: null,
        fromCache: false,
        cacheScope: key.byok ? "byok" : "shared",
      };
    } catch (err) {
      if (isEntitlementDeniedError(err)) {
        const safeMsg = sanitizeSafeErrorText(err, MAX_ENTITLEMENT_ERROR_LENGTH);
        return {
          quote: null,
          delayedSeconds: key.delayedSeconds,
          quotedAt: null,
          fetchedAt: null,
          stale: true,
          ttlSeconds,
          marketOpen,
          entitlementMissing: true,
          entitlementError: safeMsg,
          fromCache: false,
          cacheScope: key.byok ? "byok" : "shared",
        };
      }
      if (options.allowStaleOnError && initialSpot) {
        return {
          quote: { ...initialSpot, stale: true },
          delayedSeconds: initialSpot.delayedSeconds,
          quotedAt: initialSpot.quotedAt,
          fetchedAt: initialSpot.fetchedAt,
          stale: true,
          ttlSeconds,
          marketOpen,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
          cacheScope: key.byok ? "byok" : "shared",
        };
      }
      throw err;
    }
  }

  const leaseKey = buildLeaseKey(key, "spot");
  const wallStartMs = Date.now();

  while (true) {
    const ownerToken = crypto.randomUUID();
    const acquireIso = now();
    const lease = await acquireLeaseForCall(
      key,
      options,
      leaseDb,
      leaseKey,
      ownerToken,
      leaseTtlMs,
      acquireIso,
    );

    if (!lease) {
      const elapsed = Date.now() - wallStartMs;
      if (elapsed >= maxWaitMs) {
        throw new DomainError("Timed out waiting for spot quote lease", {
          statusCode: 504,
          code: "MARKET_LEASE_TIMEOUT",
        });
      }
      await sleepMs(Math.min(pollIntervalMs, maxWaitMs - elapsed));
      const recheck = await readSpotCache(key, readerDb, options.byok);
      if (recheck && isSpotFresh(recheck, now(), ttlSeconds, forceRefresh)) {
        return {
          quote: recheck,
          delayedSeconds: recheck.delayedSeconds,
          quotedAt: recheck.quotedAt,
          fetchedAt: recheck.fetchedAt,
          stale: false,
          ttlSeconds,
          marketOpen,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
          cacheScope: key.byok ? "byok" : "shared",
        };
      }
      continue;
    }

    let consumedOrReleased = false;
    try {
      const postAcquire = await readSpotCache(key, readerDb, options.byok);
      if (postAcquire && isSpotFresh(postAcquire, now(), ttlSeconds, forceRefresh)) {
        await releaseLeaseForCall(key, options, leaseDb, lease, now());
        consumedOrReleased = true;
        return {
          quote: postAcquire,
          delayedSeconds: postAcquire.delayedSeconds,
          quotedAt: postAcquire.quotedAt,
          fetchedAt: postAcquire.fetchedAt,
          stale: false,
          ttlSeconds,
          marketOpen,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
          cacheScope: key.byok ? "byok" : "shared",
        };
      }

      let norm: CachedQuote;
      try {
        const raw = await provider.spot(key.instrument, key.currency);
        norm = normalizeProviderQuote(raw, key, now());
      } catch (err) {
        if (isEntitlementDeniedError(err)) {
          const safeMsg = sanitizeSafeErrorText(err, MAX_ENTITLEMENT_ERROR_LENGTH);
          const errIso = now();
          const errDay = assertIsoDay(errIso.slice(0, 10));
          const commitSpotDeniedInTx = async (client: SqlQueryClient): Promise<void> => {
            const stillOwner = await verifyAndConsumeLeaseInTx(
              client,
              lease,
              errIso,
            );
            if (stillOwner && recordGaps) {
              await upsertMarketGapInClient(client, key, {
                source: key.fallbackSource,
                basis: key.defaultBasis,
                rangeFrom: errDay,
                rangeTo: errDay,
                status: "entitlement_denied",
                entitlementError: safeMsg,
                lastError: safeMsg,
                httpStatus: 403,
                nowIso: errIso,
              });
            }
          };
          if (key.byok) {
            await runInByokScope(options.byok!, commitSpotDeniedInTx);
          } else if (writerDb) {
            await runWithDbClient(writerDb, commitSpotDeniedInTx, { transactional: true });
          } else {
            await releaseLeaseForCall(key, options, leaseDb, lease, errIso);
          }
          consumedOrReleased = true;

          return {
            quote: null,
            delayedSeconds: key.delayedSeconds,
            quotedAt: null,
            fetchedAt: null,
            stale: true,
            ttlSeconds,
            marketOpen,
            entitlementMissing: true,
            entitlementError: safeMsg,
            fromCache: false,
            cacheScope: key.byok ? "byok" : "shared",
          };
        }
        if (options.allowStaleOnError && postAcquire) {
          await releaseLeaseForCall(key, options, leaseDb, lease, now());
          consumedOrReleased = true;
          return {
            quote: { ...postAcquire, stale: true },
            delayedSeconds: postAcquire.delayedSeconds,
            quotedAt: postAcquire.quotedAt,
            fetchedAt: postAcquire.fetchedAt,
            stale: true,
            ttlSeconds,
            marketOpen,
            entitlementMissing: false,
            entitlementError: null,
            fromCache: true,
            cacheScope: key.byok ? "byok" : "shared",
          };
        }
        throw err;
      }

      const commitIso = norm.fetchedAt;
      let fencedOut = false;

      const commitSpotInTx = async (client: SqlQueryClient): Promise<void> => {
        const stillOwner = await verifyAndConsumeLeaseInTx(
          client,
          lease,
          commitIso,
        );
        if (!stillOwner) {
          fencedOut = true;
          return;
        }
        await persistRevisionedQuotesInTx(client, key, [norm], commitIso);
      };

      if (key.byok) {
        await runInByokScope(options.byok!, commitSpotInTx);
        consumedOrReleased = true;
      } else if (writerDb) {
        await runWithDbClient(writerDb, commitSpotInTx, { transactional: true });
        consumedOrReleased = true;
      } else {
        await releaseLeaseForCall(key, options, leaseDb, lease, commitIso);
        consumedOrReleased = true;
      }

      if (fencedOut) {
        if (options.throwOnFenceOut) {
          throw new QuoteLeaseFencedError(lease.leaseKey, lease.generation);
        }
        const winner = await readSpotCache(key, readerDb, options.byok);
        return {
          quote: winner,
          delayedSeconds: winner ? winner.delayedSeconds : key.delayedSeconds,
          quotedAt: winner ? winner.quotedAt : null,
          fetchedAt: winner ? winner.fetchedAt : null,
          stale: false,
          ttlSeconds,
          marketOpen,
          entitlementMissing: false,
          entitlementError: null,
          fromCache: true,
          cacheScope: key.byok ? "byok" : "shared",
        };
      }

      const stored = (readerDb || key.byok) ? await readSpotCache(key, readerDb, options.byok) : norm;
      const finalQuote = stored ?? norm;
      return {
        quote: finalQuote,
        delayedSeconds: finalQuote.delayedSeconds,
        quotedAt: finalQuote.quotedAt,
        fetchedAt: finalQuote.fetchedAt,
        stale: false,
        ttlSeconds,
        marketOpen,
        entitlementMissing: false,
        entitlementError: null,
        fromCache: false,
        cacheScope: key.byok ? "byok" : "shared",
      };
    } finally {
      if (!consumedOrReleased) {
        await releaseLeaseForCall(key, options, leaseDb, lease, now());
      }
    }
  }
}

export async function spotQuote(
  provider: PriceProvider,
  instrument: string,
  currency: Currency,
  options: QuoteFetchOptions = {},
): Promise<SpotQuoteResult> {
  const key = normalizeOptionsAndKey(provider, instrument, currency, options, "spot");
  const now = options.now ?? (() => new Date().toISOString());
  const leaseTtlMs = Math.max(10, Math.trunc(options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS));
  const inFlightKey = buildInFlightKey(
    key,
    "spot",
    options.forceRefresh === true,
  );

  const result = await runCoalescedInProcess(
    inFlightSpotFetches,
    inFlightKey,
    options.coalesceInProcess !== false,
    leaseTtlMs,
    now,
    () => fetchSpotAndPersist(provider, key, options, now),
  );

  if (result.entitlementMissing && options.onEntitlementDenied === "throw") {
    throw new QuoteEntitlementError(
      result.entitlementError ?? "Missing spot quote entitlement",
      {
        instrument: key.instrument,
        mic: key.mic,
        source: key.fallbackSource,
      },
    );
  }

  return result;
}

export async function listQuoteRevisions(
  db: MoneyTx | ByokPoolLike,
  params: {
    readonly source: string;
    readonly licenseTier?: string;
    readonly instrument: string;
    readonly mic?: string;
    readonly currency: Currency;
    readonly basis: QuoteBasis;
    readonly interval?: string;
    readonly effectiveDay: Day;
    readonly byok?: ByokQuoteContext;
  },
): Promise<CachedQuote[]> {
  const day = assertIsoDay(params.effectiveDay);
  const currency = normalizeCurrency(params.currency);
  const mic = (params.mic ?? "").trim().toUpperCase();
  const interval = (params.interval ?? "1day").trim().toLowerCase();
  const licenseTier = (params.licenseTier ?? (params.byok ? "byok" : "public")).trim();

  if (params.byok) {
    return await runInByokScope(params.byok, async (client) => {
      const fp = params.byok!.keyFingerprint
        ? params.byok!.keyFingerprint.trim().toLowerCase()
        : hashByokKey(params.byok!.apiKey ?? "");
      const res = await client.query(
        `SELECT
           source, table_number, license_tier, instrument, mic, currency,
           effective_day::text AS effective_day, quoted_at, basis, interval,
           value_n::text AS value_n, value_d::text AS value_d,
           quote_revision, is_current, delayed_seconds, fetched_at
         FROM public.byok_market_quotes
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND byok_key_fingerprint = $3::text
           AND source = $4::text
           AND license_tier = $5::text
           AND instrument = $6::text
           AND mic = $7::text
           AND currency = $8::text
           AND basis = $9::text
           AND interval = $10::text
           AND effective_day = $11::date
         ORDER BY quote_revision ASC`,
        [
          params.byok!.scope.workspace_id,
          params.byok!.scope.scope_id,
          fp,
          params.source.trim(),
          licenseTier,
          params.instrument.trim(),
          mic,
          currency,
          params.basis,
          interval,
          day,
        ],
      );
      return res.rows.map((r) => mapDbQuoteRow(r as unknown as QuoteRowRaw, false));
    });
  }

  return await runWithDbClient(db, async (client) => {
    const res = await client.query(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         revision::integer AS quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.market_quotes
       WHERE source = $1::text
         AND license_tier = $2::text
         AND instrument = $3::text
         AND mic = $4::text
         AND currency = $5::text
         AND basis = $6::text
         AND interval = $7::text
         AND effective_day = $8::date
       ORDER BY revision ASC`,
      [
        params.source.trim(),
        licenseTier,
        params.instrument.trim(),
        mic,
        currency,
        params.basis,
        interval,
        day,
      ],
    );
    return res.rows.map((r) => mapDbQuoteRow(r as unknown as QuoteRowRaw, false));
  });
}

export type MarketProviderOptions = TwelveDataProviderOptions &
  CoinGeckoProviderOptions &
  MetalpriceApiProviderOptions &
  NbpGoldProviderOptions;

export function market(
  kind: "equity",
  options?: TwelveDataProviderOptions,
): TwelveDataProvider;
export function market(
  kind: "crypto",
  options?: CoinGeckoProviderOptions,
): CoinGeckoProvider;
export function market(
  kind: "metal",
  options?: MetalpriceApiProviderOptions,
): MetalpriceApiProvider;
export function market(
  kind: "goldPL",
  options?: NbpGoldProviderOptions,
): NbpGoldProvider;
export function market(
  kind: MarketKind,
  options?: MarketProviderOptions,
): PriceProvider;
export function market(
  kind: MarketKind,
  options: MarketProviderOptions = {},
): PriceProvider {
  switch (kind) {
    case "equity":
      return new TwelveDataProvider(options);
    case "crypto":
      return new CoinGeckoProvider(options);
    case "metal":
      return new MetalpriceApiProvider(options);
    case "goldPL":
      return new NbpGoldProvider(options);
    default:
      throw new ValidationError(
        `Unsupported market provider kind "${String(kind)}"; expected one of ${MARKET_KINDS.join(", ")}`,
        { code: "INVALID_MARKET_KIND" },
      );
  }
}
