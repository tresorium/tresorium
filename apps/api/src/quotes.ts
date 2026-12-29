import crypto from "node:crypto";
import {
  type GetQuoteHistoryQueryDto,
  GetQuoteHistoryQuerySchema,
  type GetSpotQuoteQueryDto,
  GetSpotQuoteQuerySchema,
  type ImportQuotesCsvBodyDto,
  ImportQuotesCsvBodySchema,
  type ImportQuotesCsvResponseDto,
  ImportQuotesCsvResponseSchema,
  type MarketKindDto,
  type MarketQuoteDto,
  type QuoteBasisDto,
  type QuoteCacheScopeDto,
  type QuoteHistoryResponseDto,
  QuoteHistoryResponseSchema,
  type SplitAdjustmentGapDto,
  type SpotQuoteResponseDto,
  SpotQuoteResponseSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  compareSameDayMarketQuotes,
  type Ctx,
  type Day,
  ForbiddenError,
  type Id,
  type Instant,
  MAX_RECONCILE_ROWS,
  normalizeCurrency,
  NotFoundError,
  type PriceProvider,
  type QuoteBasis,
  type Ratio,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { decimalToRatio, reducePositiveRatio } from "@tresorium/country-packs/pl/fx";
import { type ScopeDb, type Tx } from "@tresorium/db";
import { assertImportSize, readGrid } from "@tresorium/imports";
import {
  type CachedQuote,
  computeSpotTtlSeconds,
  formatRatioDecimal,
  hasRecordedSplitAdjustment,
  isMarketSessionOpen,
  MarketEntitlementError,
  type MarketKind,
  parseCanonicalMarketKey,
  quotesWithMeta,
  RawPriceGapError,
  resolveMarketExchange,
  sanitizeMarketErrorText,
  spotQuote,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { resolveTargetScope } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import { decodeFileBase64, detectRawInputKind } from "./imports.js";
import { resolveWorkspaceMarketProvider } from "./marketProviders.js";
import {
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import type { KekKeyring } from "./vault.js";

export const MANUAL_CSV_QUOTE_SOURCE = "manual_csv" as const;
export const MANUAL_CSV_KEY_FINGERPRINT = crypto
  .createHash("sha256")
  .update("tresorium:manual_csv:v1", "utf8")
  .digest("hex");

export const MANUAL_ENTRY_QUOTE_SOURCE = "manual:entry" as const;
export const MANUAL_ENTRY_KEY_FINGERPRINT = crypto
  .createHash("sha256")
  .update("tresorium:manual:entry:v1", "utf8")
  .digest("hex");

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const MAX_CSV_QUOTE_ROWS = MAX_RECONCILE_ROWS;

export type MarketProvidersMap = Partial<Record<MarketKind, PriceProvider>>;

export interface RegisterQuoteRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly now?: () => Instant;
}

interface ParsedCsvQuoteRow {
  readonly rowIndex: number;
  readonly day: Day;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: SupportedCurrency;
  readonly value: Ratio;
  readonly basis: QuoteBasis;
  readonly quotedAt: Instant;
}

function enumerateDays(from: Day, to: Day): Day[] {
  const days: Day[] = [];
  let cursor = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(to);
  while (Temporal.PlainDate.compare(cursor, end) <= 0) {
    days.push(cursor.toString());
    cursor = cursor.add({ days: 1 });
  }
  return days;
}

function toIsoInstant(value: Date | string): Instant {
  if (value instanceof Date) return value.toISOString();
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    throw new ValidationError(`Invalid quote timestamp "${String(value)}"`, {
      code: "INVALID_QUOTE_TIMESTAMP",
    });
  }
  return new Date(ms).toISOString();
}

export function mapCachedQuoteDto(q: CachedQuote): MarketQuoteDto {
  return {
    instrument: q.instrument,
    currency: q.currency,
    value: {
      n: q.value.n.toString(10),
      d: q.value.d.toString(10),
    },
    decimalPrice: formatRatioDecimal(q.value),
    at: q.at,
    quotedAt: q.quotedAt,
    fetchedAt: q.fetchedAt,
    effectiveDay: q.effectiveDay,
    source: q.source,
    basis: q.basis,
    mic: q.mic,
    interval: q.interval,
    revision: q.revision,
    delayedSeconds: q.delayedSeconds,
    stale: q.stale,
  };
}

interface QuoteDbRowRaw {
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

function mapRawDbRowToCachedQuote(
  row: QuoteDbRowRaw,
  stale = false,
): CachedQuote {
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

function defaultBasisForKind(kind: MarketKind): QuoteBasis {
  return kind === "goldPL" ? "fixing" : "raw";
}

function defaultSourceForKind(kind: MarketKind): string {
  switch (kind) {
    case "equity":
      return "twelvedata";
    case "crypto":
      return "coingecko";
    case "metal":
      return "metalpriceapi";
    case "goldPL":
      return "nbp:gold";
  }
}

function resolveRequestedInstrumentAndMic(params: {
  readonly kind: MarketKindDto;
  readonly instrument: string;
  readonly mic?: string;
}): { readonly canonicalInstrument: string; readonly mic: string } {
  const explicitMic = params.mic
    ? resolveMarketExchange(params.mic).mic
    : undefined;
  const parsed = parseCanonicalMarketKey(
    params.instrument,
    params.kind,
    explicitMic,
  );
  if (parsed.kind !== params.kind) {
    throw new ValidationError(
      `Instrument "${params.instrument}" (${parsed.kind}) does not match requested kind "${params.kind}"`,
      { code: "INVALID_INSTRUMENT" },
    );
  }
  if (explicitMic !== undefined && explicitMic !== parsed.mic) {
    throw new ValidationError(
      `Requested mic "${explicitMic}" conflicts with canonical instrument "${parsed.canonicalInstrument}" (expected "${parsed.mic || "none"}")`,
      { code: "INVALID_MIC" },
    );
  }
  return {
    canonicalInstrument: parsed.canonicalInstrument,
    mic: parsed.mic,
  };
}

export async function readSharedCachedSpot(
  scopePool: ScopeDb | undefined,
  params: {
    readonly source: string | null;
    readonly licenseTier: string;
    readonly instrument: string;
    readonly mic: string;
    readonly currency: SupportedCurrency;
    readonly basis: QuoteBasis | null;
  },
): Promise<CachedQuote | null> {
  if (!scopePool) return null;
  const client = await scopePool.connect();
  try {
    const clauses: string[] = [
      "license_tier = $1::text",
      "instrument = $2::text",
      "mic = $3::text",
      "currency = $4::text",
      "interval = 'spot'",
      "is_current = true",
    ];
    const values: unknown[] = [
      params.licenseTier,
      params.instrument,
      params.mic,
      params.currency,
    ];
    let idx = 5;
    if (params.source !== null) {
      clauses.push(`source = $${idx++}::text`);
      values.push(params.source);
    }
    if (params.basis !== null) {
      clauses.push(`basis = $${idx++}::text`);
      values.push(params.basis);
    }

    const res = await client.query<QuoteDbRowRaw>(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         revision::integer AS quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.market_quotes
       WHERE ${clauses.join(" AND ")}
       ORDER BY fetched_at DESC, quoted_at DESC, revision DESC
       LIMIT 1`,
      values,
    );
    const row = res.rows[0];
    return row ? mapRawDbRowToCachedQuote(row, false) : null;
  } finally {
    client.release();
  }
}

export async function readSharedCachedHistory(
  scopePool: ScopeDb | undefined,
  params: {
    readonly source: string | null;
    readonly licenseTier: string;
    readonly instrument: string;
    readonly mic: string;
    readonly currency: SupportedCurrency;
    readonly basis: QuoteBasis | null;
    readonly from: Day;
    readonly to: Day;
  },
): Promise<CachedQuote[]> {
  if (!scopePool) return [];
  const client = await scopePool.connect();
  try {
    const clauses: string[] = [
      "license_tier = $1::text",
      "instrument = $2::text",
      "mic = $3::text",
      "currency = $4::text",
      "interval = '1day'",
      "is_current = true",
      "effective_day >= $5::date",
      "effective_day <= $6::date",
    ];
    const values: unknown[] = [
      params.licenseTier,
      params.instrument,
      params.mic,
      params.currency,
      params.from,
      params.to,
    ];
    let idx = 7;
    if (params.source !== null) {
      clauses.push(`source = $${idx++}::text`);
      values.push(params.source);
    }
    if (params.basis !== null) {
      clauses.push(`basis = $${idx++}::text`);
      values.push(params.basis);
    }

    const res = await client.query<QuoteDbRowRaw>(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         revision::integer AS quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.market_quotes
       WHERE ${clauses.join(" AND ")}
       ORDER BY effective_day ASC, quoted_at ASC`,
      values,
    );
    return res.rows.map((r) => mapRawDbRowToCachedQuote(r, false));
  } finally {
    client.release();
  }
}

export function cacheScopeForQuote(
  quote: CachedQuote | null,
  defaultScope: QuoteCacheScopeDto,
): QuoteCacheScopeDto {
  if (!quote) return defaultScope;
  if (quote.source === MANUAL_ENTRY_QUOTE_SOURCE) return "manual_entry";
  if (quote.source === MANUAL_CSV_QUOTE_SOURCE) return "manual_csv";
  return defaultScope;
}

export function selectPreferredSpotQuote(
  primary: CachedQuote | null,
  override: CachedQuote | null,
): CachedQuote | null {
  if (!primary) return override;
  if (!override) return primary;
  if (override.effectiveDay > primary.effectiveDay) {
    return override;
  }
  if (override.effectiveDay < primary.effectiveDay) {
    return primary;
  }
  return compareSameDayMarketQuotes(override, primary) > 0 ? override : primary;
}

export function mergeQuoteSeriesByDay(
  primary: readonly CachedQuote[],
  overrides: readonly CachedQuote[],
): CachedQuote[] {
  const byDay = new Map<Day, CachedQuote>();
  for (const q of [...primary, ...overrides]) {
    const existing = byDay.get(q.effectiveDay);
    if (!existing || compareSameDayMarketQuotes(q, existing) > 0) {
      byDay.set(q.effectiveDay, q);
    }
  }
  return [...byDay.values()].sort((a, b) =>
    a.effectiveDay.localeCompare(b.effectiveDay),
  );
}

export async function readScopedByokCachedSpot(
  runScoped: ScopedRunner,
  params: {
    readonly scopeId?: Id;
    readonly keyFingerprint?: string | null;
    readonly source: string | null;
    readonly licenseTier?: string | null;
    readonly instrument: string;
    readonly mic: string;
    readonly currency: SupportedCurrency;
    readonly basis: QuoteBasis | null;
    readonly visibility?: "shared" | "private";
  },
): Promise<CachedQuote | null> {
  return await runScoped(async (tx) => {
    const clauses: string[] = [
      "instrument = $1::text",
      "mic = $2::text",
      "currency = $3::text",
      "interval = 'spot'",
      "is_current = true",
    ];
    const values: unknown[] = [params.instrument, params.mic, params.currency];
    let idx = 4;
    if (params.scopeId !== undefined) {
      clauses.push(`scope_id = $${idx++}::uuid`);
      values.push(params.scopeId);
    }
    if (params.keyFingerprint) {
      clauses.push(`byok_key_fingerprint = $${idx++}::text`);
      values.push(params.keyFingerprint);
    } else {
      clauses.push(
        `NOT ((source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text) OR (source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text))`,
      );
      values.push(
        MANUAL_ENTRY_QUOTE_SOURCE,
        MANUAL_ENTRY_KEY_FINGERPRINT,
        MANUAL_CSV_QUOTE_SOURCE,
        MANUAL_CSV_KEY_FINGERPRINT,
      );
    }
    if (params.source !== null) {
      clauses.push(`source = $${idx++}::text`);
      values.push(params.source);
    }
    if (params.licenseTier) {
      clauses.push(`license_tier = $${idx++}::text`);
      values.push(params.licenseTier);
    }
    if (params.basis !== null) {
      clauses.push(`basis = $${idx++}::text`);
      values.push(params.basis);
    }
    if (params.visibility !== undefined) {
      clauses.push(`visibility = $${idx++}::text`);
      values.push(params.visibility);
    }

    const res = await tx.client.query<QuoteDbRowRaw>(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.byok_market_quotes
       WHERE ${clauses.join(" AND ")}
       ORDER BY fetched_at DESC, quoted_at DESC, quote_revision DESC
       LIMIT 1`,
      values,
    );
    const row = res.rows[0];
    return row ? mapRawDbRowToCachedQuote(row, false) : null;
  });
}

export async function readScopedByokCachedHistory(
  runScoped: ScopedRunner,
  params: {
    readonly scopeId?: Id;
    readonly keyFingerprint?: string | null;
    readonly source: string | null;
    readonly licenseTier?: string | null;
    readonly instrument: string;
    readonly mic: string;
    readonly currency: SupportedCurrency;
    readonly basis: QuoteBasis | null;
    readonly from: Day;
    readonly to: Day;
    readonly visibility?: "shared" | "private";
  },
): Promise<CachedQuote[]> {
  return await runScoped(async (tx) => {
    const clauses: string[] = [
      "instrument = $1::text",
      "mic = $2::text",
      "currency = $3::text",
      "interval = '1day'",
      "is_current = true",
      "effective_day >= $4::date",
      "effective_day <= $5::date",
    ];
    const values: unknown[] = [
      params.instrument,
      params.mic,
      params.currency,
      params.from,
      params.to,
    ];
    let idx = 6;
    if (params.scopeId !== undefined) {
      clauses.push(`scope_id = $${idx++}::uuid`);
      values.push(params.scopeId);
    }
    if (params.keyFingerprint) {
      clauses.push(`byok_key_fingerprint = $${idx++}::text`);
      values.push(params.keyFingerprint);
    } else {
      clauses.push(
        `NOT ((source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text) OR (source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text))`,
      );
      values.push(
        MANUAL_ENTRY_QUOTE_SOURCE,
        MANUAL_ENTRY_KEY_FINGERPRINT,
        MANUAL_CSV_QUOTE_SOURCE,
        MANUAL_CSV_KEY_FINGERPRINT,
      );
    }
    if (params.source !== null) {
      clauses.push(`source = $${idx++}::text`);
      values.push(params.source);
    }
    if (params.licenseTier) {
      clauses.push(`license_tier = $${idx++}::text`);
      values.push(params.licenseTier);
    }
    if (params.basis !== null) {
      clauses.push(`basis = $${idx++}::text`);
      values.push(params.basis);
    }
    if (params.visibility !== undefined) {
      clauses.push(`visibility = $${idx++}::text`);
      values.push(params.visibility);
    }

    const res = await tx.client.query<QuoteDbRowRaw>(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.byok_market_quotes
       WHERE ${clauses.join(" AND ")}
       ORDER BY effective_day ASC, quoted_at ASC`,
      values,
    );
    return mergeQuoteSeriesByDay(
      res.rows.map((r) => mapRawDbRowToCachedQuote(r, false)),
      [],
    );
  });
}

export async function readScopedManualCsvSpot(
  runScoped: ScopedRunner,
  params: {
    readonly instrument: string;
    readonly mic: string;
    readonly currency: SupportedCurrency;
    readonly basis: QuoteBasis | null;
    readonly visibility?: "shared" | "private";
    readonly scopeId?: Id;
    readonly sourceFilter?:
      | typeof MANUAL_CSV_QUOTE_SOURCE
      | typeof MANUAL_ENTRY_QUOTE_SOURCE;
  },
): Promise<CachedQuote | null> {
  return await runScoped(async (tx) => {
    const clauses: string[] = [
      "instrument = $1::text",
      "mic = $2::text",
      "currency = $3::text",
      "is_current = true",
    ];
    const values: unknown[] = [params.instrument, params.mic, params.currency];
    let idx = 4;

    if (params.sourceFilter === MANUAL_CSV_QUOTE_SOURCE) {
      clauses.push(
        `(source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text)`,
      );
      values.push(MANUAL_CSV_QUOTE_SOURCE, MANUAL_CSV_KEY_FINGERPRINT);
    } else if (params.sourceFilter === MANUAL_ENTRY_QUOTE_SOURCE) {
      clauses.push(
        `(source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text)`,
      );
      values.push(MANUAL_ENTRY_QUOTE_SOURCE, MANUAL_ENTRY_KEY_FINGERPRINT);
    } else {
      clauses.push(
        `((source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text) OR (source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text))`,
      );
      values.push(
        MANUAL_ENTRY_QUOTE_SOURCE,
        MANUAL_ENTRY_KEY_FINGERPRINT,
        MANUAL_CSV_QUOTE_SOURCE,
        MANUAL_CSV_KEY_FINGERPRINT,
      );
    }

    if (params.basis !== null) {
      clauses.push(`basis = $${idx++}::text`);
      values.push(params.basis);
    }
    if (params.scopeId !== undefined) {
      clauses.push(`scope_id = $${idx++}::uuid`);
      values.push(params.scopeId);
    }
    if (params.visibility !== undefined) {
      clauses.push(`visibility = $${idx++}::text`);
      values.push(params.visibility);
    }

    const res = await tx.client.query<QuoteDbRowRaw>(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.byok_market_quotes
       WHERE ${clauses.join(" AND ")}
       ORDER BY effective_day DESC,
                CASE WHEN visibility = 'private' THEN 0 ELSE 1 END ASC,
                fetched_at DESC,
                quote_revision DESC
       LIMIT 16`,
      values,
    );
    let best: CachedQuote | null = null;
    for (const row of res.rows) {
      const candidate = mapRawDbRowToCachedQuote(row, false);
      best = selectPreferredSpotQuote(best, candidate);
    }
    return best;
  });
}

export async function readScopedManualCsvHistory(
  runScoped: ScopedRunner,
  params: {
    readonly instrument: string;
    readonly mic: string;
    readonly currency: SupportedCurrency;
    readonly basis: QuoteBasis | null;
    readonly from: Day;
    readonly to: Day;
    readonly visibility?: "shared" | "private";
    readonly scopeId?: Id;
    readonly sourceFilter?:
      | typeof MANUAL_CSV_QUOTE_SOURCE
      | typeof MANUAL_ENTRY_QUOTE_SOURCE;
  },
): Promise<CachedQuote[]> {
  return await runScoped(async (tx) => {
    const clauses: string[] = [
      "instrument = $1::text",
      "mic = $2::text",
      "currency = $3::text",
      "interval = '1day'",
      "is_current = true",
      "effective_day >= $4::date",
      "effective_day <= $5::date",
    ];
    const values: unknown[] = [
      params.instrument,
      params.mic,
      params.currency,
      params.from,
      params.to,
    ];
    let idx = 6;

    if (params.sourceFilter === MANUAL_CSV_QUOTE_SOURCE) {
      clauses.push(
        `(source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text)`,
      );
      values.push(MANUAL_CSV_QUOTE_SOURCE, MANUAL_CSV_KEY_FINGERPRINT);
    } else if (params.sourceFilter === MANUAL_ENTRY_QUOTE_SOURCE) {
      clauses.push(
        `(source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text)`,
      );
      values.push(MANUAL_ENTRY_QUOTE_SOURCE, MANUAL_ENTRY_KEY_FINGERPRINT);
    } else {
      clauses.push(
        `((source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text) OR (source = $${idx++}::text AND byok_key_fingerprint = $${idx++}::text))`,
      );
      values.push(
        MANUAL_ENTRY_QUOTE_SOURCE,
        MANUAL_ENTRY_KEY_FINGERPRINT,
        MANUAL_CSV_QUOTE_SOURCE,
        MANUAL_CSV_KEY_FINGERPRINT,
      );
    }

    if (params.basis !== null) {
      clauses.push(`basis = $${idx++}::text`);
      values.push(params.basis);
    }
    if (params.scopeId !== undefined) {
      clauses.push(`scope_id = $${idx++}::uuid`);
      values.push(params.scopeId);
    }
    if (params.visibility !== undefined) {
      clauses.push(`visibility = $${idx++}::text`);
      values.push(params.visibility);
    }

    const res = await tx.client.query<QuoteDbRowRaw>(
      `SELECT
         source, table_number, license_tier, instrument, mic, currency,
         effective_day::text AS effective_day, quoted_at, basis, interval,
         value_n::text AS value_n, value_d::text AS value_d,
         quote_revision, is_current, delayed_seconds, fetched_at
       FROM public.byok_market_quotes
       WHERE ${clauses.join(" AND ")}
       ORDER BY effective_day ASC,
                CASE WHEN visibility = 'private' THEN 0 ELSE 1 END ASC,
                fetched_at DESC,
                quote_revision DESC`,
      values,
    );
    return mergeQuoteSeriesByDay(
      res.rows.map((r) => mapRawDbRowToCachedQuote(r, false)),
      [],
    );
  });
}

async function resolveQuoteScopeForCaller(
  runScoped: ScopedRunner,
  ctx: Ctx,
  visibility?: Visibility,
): Promise<Scope> {
  const targetVisibility: Visibility = visibility ?? "shared";
  if (ctx.role === "viewer") {
    if (targetVisibility === "private") {
      throw new ForbiddenError(
        "Viewers cannot access private scope market quotes",
        { code: "FORBIDDEN_SCOPE" },
      );
    }
    return await runScoped(async (tx) => {
      const res = await tx.client.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND visibility = 'shared'
         LIMIT 1`,
      );
      const row = res.rows[0];
      if (!row) {
        throw new NotFoundError("Workspace shared scope not found", {
          code: "SCOPE_NOT_FOUND",
        });
      }
      return {
        workspace_id: row.workspace_id,
        scope_id: row.id,
        owner_user_id: row.owner_user_id,
        visibility: "shared",
      };
    });
  }

  return await runScoped(async (tx) =>
    resolveTargetScope(tx, ctx, targetVisibility),
  );
}

function resolveCsvRowInstrumentAndMic(params: {
  readonly rawInstrument: string;
  readonly rawMic: string | undefined;
  readonly defaultMic: string | undefined;
  readonly rowNumber: number;
}): { readonly instrument: string; readonly mic: string } {
  const explicitRowMic =
    params.rawMic && params.rawMic.trim().length > 0
      ? resolveMarketExchange(params.rawMic).mic
      : undefined;

  const trimmedInst = params.rawInstrument.trim();
  const lowerInst = trimmedInst.toLowerCase();
  const hasCanonicalPrefix =
    lowerInst.startsWith("equity:") ||
    lowerInst.startsWith("crypto:") ||
    lowerInst.startsWith("metal:") ||
    lowerInst.startsWith("goldpl:");

  let parsed: ReturnType<typeof parseCanonicalMarketKey>;
  if (hasCanonicalPrefix) {
    parsed = parseCanonicalMarketKey(trimmedInst);
  } else {
    const candidateMic = explicitRowMic ?? params.defaultMic;
    const fallbackKind: MarketKind =
      candidateMic === "CRYPTO" && !trimmedInst.includes(":")
        ? "crypto"
        : "equity";
    parsed = parseCanonicalMarketKey(trimmedInst, fallbackKind, candidateMic);
  }

  if (explicitRowMic !== undefined && explicitRowMic !== parsed.mic) {
    throw new ValidationError(
      `Row ${params.rowNumber}: mic "${explicitRowMic}" conflicts with canonical instrument "${parsed.canonicalInstrument}" (expected "${parsed.mic || "none"}")`,
      { code: "INVALID_MIC", details: { row: params.rowNumber } },
    );
  }

  if (parsed.canonicalInstrument.length > 64) {
    throw new ValidationError(
      `Row ${params.rowNumber}: canonical instrument exceeds 64 characters`,
      { code: "INVALID_INSTRUMENT", details: { row: params.rowNumber } },
    );
  }

  return {
    instrument: parsed.canonicalInstrument,
    mic: parsed.mic,
  };
}

async function parseCsvQuoteUpload(
  body: ImportQuotesCsvBodyDto,
): Promise<ParsedCsvQuoteRow[]> {
  const resolvedDefaultMic =
    body.defaultMic !== undefined && body.defaultMic.trim().length > 0
      ? resolveMarketExchange(body.defaultMic).mic
      : undefined;
  let rawBytes: Uint8Array;
  if (typeof body.fileBase64 === "string") {
    rawBytes = decodeFileBase64(body.fileBase64);
    const kind = detectRawInputKind(rawBytes);
    if (kind !== "csv") {
      throw new ValidationError(
        `Quote CSV import accepts UTF-8/CP1250/ISO-8859-2 CSV text only, received ${kind}`,
        { code: "UNSUPPORTED_QUOTE_IMPORT_FORMAT" },
      );
    }
  } else {
    rawBytes = Buffer.from(body.csvText ?? "", "utf8");
    assertImportSize(rawBytes);
  }

  const grid = await readGrid(
    rawBytes,
    body.encoding ?? "auto",
    body.delimiter !== undefined ? { delimiter: body.delimiter } : undefined,
  );

  if (grid.length < 2) {
    throw new ValidationError(
      "Quote CSV must include header row (day,instrument,currency,price,basis) and at least one data row",
      { code: "INVALID_QUOTE_CSV" },
    );
  }
  if (grid.length - 1 > MAX_CSV_QUOTE_ROWS) {
    throw new ValidationError(
      `Quote CSV exceeds maximum ${MAX_CSV_QUOTE_ROWS} rows`,
      { code: "TOO_MANY_QUOTE_ROWS" },
    );
  }

  const headerRow = grid[0]!.map((cell, idx) =>
    (idx === 0 ? cell.replace(/^\uFEFF/, "") : cell).trim().toLowerCase(),
  );

  const dayIdx = headerRow.indexOf("day");
  const instIdx = headerRow.indexOf("instrument");
  const ccyIdx = headerRow.indexOf("currency");
  const priceIdx = headerRow.indexOf("price");
  const basisIdx = headerRow.indexOf("basis");
  const micIdx = headerRow.indexOf("mic");
  const atIdx =
    headerRow.indexOf("quoted_at") >= 0
      ? headerRow.indexOf("quoted_at")
      : headerRow.indexOf("at");

  if (
    dayIdx < 0 ||
    instIdx < 0 ||
    ccyIdx < 0 ||
    priceIdx < 0 ||
    basisIdx < 0
  ) {
    throw new ValidationError(
      "Quote CSV missing required header columns: day, instrument, currency, price, basis",
      { code: "MISSING_CSV_COLUMNS" },
    );
  }

  const parsedRows: ParsedCsvQuoteRow[] = [];
  for (let i = 1; i < grid.length; i += 1) {
    const row = grid[i]!;
    if (row.every((cell) => cell.trim().length === 0)) {
      continue;
    }

    const rowNumber = i + 1;
    const rawDay = (row[dayIdx] ?? "").trim();
    const rawInst = (row[instIdx] ?? "").trim();
    const rawCcy = (row[ccyIdx] ?? "").trim();
    const rawPrice = (row[priceIdx] ?? "").trim();
    const rawBasis = (row[basisIdx] ?? "").trim().toLowerCase();
    const rawMic = micIdx >= 0 ? (row[micIdx] ?? "").trim() : undefined;
    const rawAt = atIdx >= 0 ? (row[atIdx] ?? "").trim() : "";

    const day = assertIsoDay(rawDay);
    if (rawInst.length === 0 || rawInst.length > 80) {
      throw new ValidationError(
        `Row ${rowNumber}: instrument must be 1..80 characters`,
        { code: "INVALID_INSTRUMENT", details: { row: rowNumber } },
      );
    }
    if (CSV_FORMULA_PREFIX_RE.test(rawInst)) {
      throw new ValidationError(
        `Row ${rowNumber}: instrument starts with disallowed formula prefix`,
        { code: "CSV_FORMULA_INJECTION_BLOCKED", details: { row: rowNumber } },
      );
    }
    assertNoCardSecretsInText(rawInst, `csv row ${rowNumber} instrument`);

    const currency = normalizeCurrency(rawCcy);
    const value = decimalToRatio(rawPrice);

    if (
      rawBasis !== "raw" &&
      rawBasis !== "adjusted" &&
      rawBasis !== "fixing"
    ) {
      throw new ValidationError(
        `Row ${rowNumber}: invalid basis "${rawBasis}"; expected raw, adjusted, or fixing`,
        { code: "INVALID_QUOTE_BASIS", details: { row: rowNumber } },
      );
    }
    const basis = rawBasis as QuoteBasisDto;

    const { instrument: canonicalInstrument, mic } =
      resolveCsvRowInstrumentAndMic({
        rawInstrument: rawInst,
        rawMic,
        defaultMic: resolvedDefaultMic,
        rowNumber,
      });
    const quotedAt =
      rawAt.length > 0 ? toIsoInstant(rawAt) : `${day}T17:00:00.000Z`;

    parsedRows.push({
      rowIndex: rowNumber,
      day,
      instrument: canonicalInstrument,
      mic,
      currency,
      value,
      basis,
      quotedAt,
    });
  }

  if (parsedRows.length === 0) {
    throw new ValidationError("Quote CSV contains no non-empty data rows", {
      code: "EMPTY_QUOTE_CSV",
    });
  }

  return parsedRows;
}

export interface ScopedManualQuoteInput {
  readonly day: Day;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: SupportedCurrency;
  readonly value: Ratio;
  readonly basis: QuoteBasis;
  readonly quotedAt: Instant;
}

export interface UpsertScopedManualQuotesResult {
  readonly savedCount: number;
  readonly importedCount: number;
  readonly unchangedCount: number;
  readonly supersededCount: number;
  readonly quotes: MarketQuoteDto[];
}

export async function upsertScopedManualQuotes(
  tx: Tx,
  scope: Scope,
  rows: readonly ScopedManualQuoteInput[],
  params: {
    readonly source: string;
    readonly byokKeyFingerprint: string;
    readonly nowIso: Instant;
  },
): Promise<UpsertScopedManualQuotesResult> {
  const { source, byokKeyFingerprint, nowIso } = params;
  let savedCount = 0;
  let unchangedCount = 0;
  let supersededCount = 0;
  const savedQuotes: MarketQuoteDto[] = [];

  for (const row of rows) {
    const normalizedValue = reducePositiveRatio(row.value.n, row.value.d);
    const existingRes = await tx.client.query<{
      id: string;
      quote_revision: number;
      value_n: string;
      value_d: string;
      quoted_at: Date | string;
      fetched_at: Date | string;
    }>(
      `SELECT id, quote_revision, value_n::text AS value_n, value_d::text AS value_d, quoted_at, fetched_at
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND byok_key_fingerprint = $3::text
         AND source = $4::text
         AND license_tier = 'byok'
         AND instrument = $5::text
         AND mic = $6::text
         AND currency = $7::text
         AND basis = $8::text
         AND interval = '1day'
         AND effective_day = $9::date
         AND is_current = true
       FOR UPDATE`,
      [
        scope.workspace_id,
        scope.scope_id,
        byokKeyFingerprint,
        source,
        row.instrument,
        row.mic,
        row.currency,
        row.basis,
        row.day,
      ],
    );

    const existing = existingRes.rows[0];
    if (existing) {
      const sameValue =
        BigInt(existing.value_n) === normalizedValue.n &&
        BigInt(existing.value_d) === normalizedValue.d &&
        toIsoInstant(existing.quoted_at) === row.quotedAt;

      if (sameValue) {
        await tx.client.query(
          `UPDATE public.byok_market_quotes
           SET fetched_at = $2::timestamptz
           WHERE id = $1::uuid`,
          [existing.id, nowIso],
        );
        unchangedCount += 1;
        savedQuotes.push(
          mapCachedQuoteDto({
            instrument: row.instrument,
            currency: row.currency,
            value: normalizedValue,
            at: row.quotedAt,
            quotedAt: row.quotedAt,
            fetchedAt: nowIso,
            effectiveDay: row.day,
            source,
            basis: row.basis,
            licenseTier: "byok",
            mic: row.mic,
            interval: "1day",
            tableNumber: null,
            revision: Number(existing.quote_revision),
            isCurrent: true,
            delayedSeconds: 0,
            stale: false,
          }),
        );
        continue;
      }

      await tx.client.query(
        `UPDATE public.byok_market_quotes
         SET is_current = false,
             superseded_at = $2::timestamptz
         WHERE id = $1::uuid`,
        [existing.id, nowIso],
      );
      supersededCount += 1;
    }

    const nextRevision = existing ? Number(existing.quote_revision) + 1 : 1;
    await tx.client.query(
      `INSERT INTO public.byok_market_quotes (
         workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
         source, table_number, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
         delayed_seconds, fetched_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
         $6::text, NULL, 'byok', $7::text, $8::text, $9::text, $10::text, '1day',
         $11::date, $12::timestamptz, $13::numeric(78,0), $14::numeric(78,0), $15::integer, true,
         0, $16::timestamptz
       )`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        byokKeyFingerprint,
        source,
        row.instrument,
        row.mic,
        row.currency,
        row.basis,
        row.day,
        row.quotedAt,
        normalizedValue.n.toString(10),
        normalizedValue.d.toString(10),
        nextRevision,
        nowIso,
      ],
    );
    savedCount += 1;
    savedQuotes.push(
      mapCachedQuoteDto({
        instrument: row.instrument,
        currency: row.currency,
        value: normalizedValue,
        at: row.quotedAt,
        quotedAt: row.quotedAt,
        fetchedAt: nowIso,
        effectiveDay: row.day,
        source,
        basis: row.basis,
        licenseTier: "byok",
        mic: row.mic,
        interval: "1day",
        tableNumber: null,
        revision: nextRevision,
        isCurrent: true,
        delayedSeconds: 0,
        stale: false,
      }),
    );
  }

  return {
    savedCount,
    importedCount: savedCount,
    unchangedCount,
    supersededCount,
    quotes: savedQuotes,
  };
}

async function persistCsvQuotesInTx(
  tx: Tx,
  scope: Scope,
  rows: readonly ParsedCsvQuoteRow[],
  nowIso: Instant,
): Promise<{
  readonly importedCount: number;
  readonly unchangedCount: number;
  readonly supersededCount: number;
  readonly quotes: MarketQuoteDto[];
}> {
  const result = await upsertScopedManualQuotes(tx, scope, rows, {
    source: MANUAL_CSV_QUOTE_SOURCE,
    byokKeyFingerprint: MANUAL_CSV_KEY_FINGERPRINT,
    nowIso,
  });
  return {
    importedCount: result.importedCount,
    unchangedCount: result.unchangedCount,
    supersededCount: result.supersededCount,
    quotes: result.quotes,
  };
}

export function registerQuoteRoutes(
  app: FastifyInstance,
  options: RegisterQuoteRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  const now = options.now ?? (() => new Date().toISOString());

  registerV1Route<unknown, GetSpotQuoteQueryDto, unknown, SpotQuoteResponseDto>(
    app,
    {
      method: "GET",
      path: "/quotes/spot",
      scope: "read:accounts",
      moduleKey: "investments_net_worth",
      summary:
        "Fetch latest cached or live market spot quote with active-view refresh gating",
      tags: ["investments"],
      querySchema: GetSpotQuoteQuerySchema,
      responseSchema: SpotQuoteResponseSchema,
      handler: async ({ ctx, query, withScope: runScoped }) => {
        const { canonicalInstrument, mic } = resolveRequestedInstrumentAndMic({
          kind: query.kind,
          instrument: query.instrument,
          ...(query.mic !== undefined ? { mic: query.mic } : {}),
        });
        const currency = normalizeCurrency(query.currency);
        const basis = query.basis ?? defaultBasisForKind(query.kind);
        const forceCacheOnly = ctx.role === "viewer";
        const viewActive = !forceCacheOnly && query.viewActive !== "false";
        const quoteScope = await resolveQuoteScopeForCaller(
          runScoped,
          ctx,
          query.visibility,
        );
        const manualScopeFilter =
          query.visibility !== undefined
            ? { scopeId: quoteScope.scope_id, visibility: query.visibility }
            : {};

        if (
          query.source === MANUAL_CSV_QUOTE_SOURCE ||
          query.source === MANUAL_ENTRY_QUOTE_SOURCE
        ) {
          const manualSpot = await readScopedManualCsvSpot(runScoped, {
            instrument: canonicalInstrument,
            mic,
            currency,
            basis,
            sourceFilter: query.source,
            ...manualScopeFilter,
          });
          const nowIso = now();
          const marketOpen = isMarketSessionOpen(nowIso, mic || undefined);
          return {
            statusCode: 200,
            body: {
              kind: query.kind,
              canonicalInstrument,
              quote: manualSpot ? mapCachedQuoteDto(manualSpot) : null,
              delayedSeconds: 0,
              quotedAt: manualSpot ? manualSpot.quotedAt : null,
              fetchedAt: manualSpot ? manualSpot.fetchedAt : null,
              stale: manualSpot === null,
              ttlSeconds: 0,
              marketOpen,
              entitlementMissing: false,
              entitlementError: null,
              fromCache: true,
              refreshSkipped: true,
              cacheScope:
                query.source === MANUAL_ENTRY_QUOTE_SOURCE
                  ? "manual_entry"
                  : "manual_csv",
            },
          };
        }

        const resolved = await resolveWorkspaceMarketProvider({
          kind: query.kind,
          runScoped,
          ctx,
          quoteScope,
          keyring: options.keyring,
          injectedProviders: options.quoteProviders,
          dispatcher: options.marketDispatcher,
          now,
        });
        const provider = resolved.provider;
        const meta = provider as unknown as {
          source?: string;
          licenseTier?: string;
          delayedSeconds?: number;
        };
        const expectedSource =
          query.source?.trim() || meta.source || defaultSourceForKind(query.kind);
        const expectedLicenseTier = resolved.byok
          ? (resolved.byok.licenseTier ?? "byok")
          : (meta.licenseTier?.trim() || "public");

        if (!viewActive) {
          const nowIso = now();
          const marketOpen = isMarketSessionOpen(nowIso, mic || undefined);
          const ttlSeconds = computeSpotTtlSeconds({ marketOpen });

          let providerCached: CachedQuote | null = null;
          let providerCacheScope: QuoteCacheScopeDto = resolved.byok
            ? "byok"
            : "shared";

          if (resolved.byok) {
            providerCached = await readScopedByokCachedSpot(runScoped, {
              scopeId: quoteScope.scope_id,
              keyFingerprint: resolved.byok.keyFingerprint,
              source: expectedSource,
              licenseTier: expectedLicenseTier,
              instrument: canonicalInstrument,
              mic,
              currency,
              basis,
            });
          } else {
            const sharedCached = await readSharedCachedSpot(options.scopePool, {
              source: expectedSource,
              licenseTier: expectedLicenseTier,
              instrument: canonicalInstrument,
              mic,
              currency,
              basis,
            });
            const scopedByokCached = await readScopedByokCachedSpot(runScoped, {
              scopeId: quoteScope.scope_id,
              source: expectedSource,
              instrument: canonicalInstrument,
              mic,
              currency,
              basis,
            });
            providerCached = selectPreferredSpotQuote(
              sharedCached,
              scopedByokCached,
            );
            if (
              scopedByokCached &&
              providerCached === scopedByokCached &&
              providerCached !== sharedCached
            ) {
              providerCacheScope = "byok";
            }
          }

          const manualCandidate =
            query.source === undefined
              ? await readScopedManualCsvSpot(runScoped, {
                  instrument: canonicalInstrument,
                  mic,
                  currency,
                  basis,
                  ...manualScopeFilter,
                })
              : null;

          const winner = selectPreferredSpotQuote(
            providerCached,
            manualCandidate,
          );
          const resolvedCacheScope = cacheScopeForQuote(
            winner,
            providerCacheScope,
          );

          return {
            statusCode: 200,
            body: {
              kind: query.kind,
              canonicalInstrument,
              quote: winner ? mapCachedQuoteDto(winner) : null,
              delayedSeconds: winner
                ? winner.delayedSeconds
                : (meta.delayedSeconds ?? 0),
              quotedAt: winner ? winner.quotedAt : null,
              fetchedAt: winner ? winner.fetchedAt : null,
              stale: winner === null,
              ttlSeconds,
              marketOpen,
              entitlementMissing: false,
              entitlementError: null,
              fromCache: true,
              refreshSkipped: true,
              cacheScope: resolvedCacheScope,
            },
          };
        }

        // External provider HTTP executes strictly outside any DB transaction!
        let res: Awaited<ReturnType<typeof spotQuote>> | null = null;
        let providerError: unknown = null;
        try {
          res = await spotQuote(provider, canonicalInstrument, currency, {
            ...(resolved.byok
              ? { byok: resolved.byok }
              : {
                  ...(options.scopePool ? { db: options.scopePool } : {}),
                  writerDb: options.workerPool ?? null,
                }),
            mic,
            basis,
            source: expectedSource,
            licenseTier: expectedLicenseTier,
            forceRefresh: query.forceRefresh === "true",
            onEntitlementDenied: "return",
            allowStaleOnError: true,
            now,
          });
        } catch (err) {
          providerError = err;
        }

        const manualCandidate =
          query.source === undefined
            ? await readScopedManualCsvSpot(runScoped, {
                instrument: canonicalInstrument,
                mic,
                currency,
                basis,
                ...manualScopeFilter,
              })
            : null;

        if (providerError !== null) {
          if (manualCandidate !== null) {
            const nowIso = now();
            const marketOpen = isMarketSessionOpen(nowIso, mic || undefined);
            const ttlSeconds = computeSpotTtlSeconds({ marketOpen });
            const isEntitlementErr =
              providerError instanceof MarketEntitlementError;
            return {
              statusCode: 200,
              body: {
                kind: query.kind,
                canonicalInstrument,
                quote: mapCachedQuoteDto(manualCandidate),
                delayedSeconds: 0,
                quotedAt: manualCandidate.quotedAt,
                fetchedAt: manualCandidate.fetchedAt,
                stale: false,
                ttlSeconds,
                marketOpen,
                entitlementMissing: isEntitlementErr,
                entitlementError: isEntitlementErr
                  ? sanitizeMarketErrorText(providerError)
                  : null,
                fromCache: true,
                refreshSkipped: false,
                cacheScope: cacheScopeForQuote(
                  manualCandidate,
                  resolved.byok ? "byok" : "shared",
                ),
              },
            };
          }
          throw providerError;
        }

        const spotRes = res!;
        const winner = selectPreferredSpotQuote(spotRes.quote, manualCandidate);
        const usedManualOverride =
          winner !== null && manualCandidate !== null && winner === manualCandidate;
        const resolvedCacheScope = cacheScopeForQuote(winner, spotRes.cacheScope);

        return {
          statusCode: 200,
          body: {
            kind: query.kind,
            canonicalInstrument,
            quote: winner ? mapCachedQuoteDto(winner) : null,
            delayedSeconds: usedManualOverride
              ? 0
              : winner
                ? winner.delayedSeconds
                : spotRes.delayedSeconds,
            quotedAt: winner ? winner.quotedAt : spotRes.quotedAt,
            fetchedAt: winner ? winner.fetchedAt : spotRes.fetchedAt,
            stale: usedManualOverride ? false : spotRes.stale,
            ttlSeconds: spotRes.ttlSeconds,
            marketOpen: spotRes.marketOpen,
            entitlementMissing: spotRes.entitlementMissing,
            entitlementError: spotRes.entitlementError,
            fromCache: usedManualOverride ? true : spotRes.fromCache,
            refreshSkipped: false,
            cacheScope: resolvedCacheScope,
          },
        };
      },
    },
  );

  registerV1Route<
    unknown,
    GetQuoteHistoryQueryDto,
    unknown,
    QuoteHistoryResponseDto
  >(app, {
    method: "GET",
    path: "/quotes/history",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Fetch EOD quote series with split-adjustment raw-basis gap detection and active-view gating",
    tags: ["investments"],
    querySchema: GetQuoteHistoryQuerySchema,
    responseSchema: QuoteHistoryResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const fromDay = assertIsoDay(query.from);
      const toDay = assertIsoDay(query.to);
      if (fromDay > toDay) {
        throw new ValidationError(
          `Invalid date range: from (${fromDay}) must be <= to (${toDay})`,
          { code: "INVALID_DATE_RANGE" },
        );
      }

      const { canonicalInstrument, mic } = resolveRequestedInstrumentAndMic({
        kind: query.kind,
        instrument: query.instrument,
        ...(query.mic !== undefined ? { mic: query.mic } : {}),
      });
      const currency = normalizeCurrency(query.currency);
      const basis = query.basis ?? defaultBasisForKind(query.kind);
      const forceCacheOnly = ctx.role === "viewer";
      const viewActive = !forceCacheOnly && query.viewActive !== "false";
      const quoteScope = await resolveQuoteScopeForCaller(
        runScoped,
        ctx,
        query.visibility,
      );
      const manualScopeFilter =
        query.visibility !== undefined
          ? { scopeId: quoteScope.scope_id, visibility: query.visibility }
          : {};

      if (
        query.source === MANUAL_CSV_QUOTE_SOURCE ||
        query.source === MANUAL_ENTRY_QUOTE_SOURCE
      ) {
        const manualQuotes = await readScopedManualCsvHistory(runScoped, {
          instrument: canonicalInstrument,
          mic,
          currency,
          basis,
          from: fromDay,
          to: toDay,
          sourceFilter: query.source,
          ...manualScopeFilter,
        });
        const present = new Set(manualQuotes.map((q) => q.effectiveDay));
        const missingDays = enumerateDays(fromDay, toDay).filter(
          (d) => !present.has(d),
        );
        const latest =
          manualQuotes.length > 0
            ? manualQuotes[manualQuotes.length - 1]!
            : null;
        return {
          statusCode: 200,
          body: {
            kind: query.kind,
            canonicalInstrument,
            quotes: manualQuotes.map(mapCachedQuoteDto),
            delayedSeconds: 0,
            quotedAt: latest ? latest.quotedAt : null,
            fetchedAt: latest ? latest.fetchedAt : null,
            stale: manualQuotes.length === 0,
            missingDays,
            entitlementMissing: false,
            entitlementError: null,
            rawPriceGap: false,
            splitAdjustmentDetected: false,
            gapDetails: [],
            fromCache: true,
            refreshSkipped: true,
            cacheScope:
              query.source === MANUAL_ENTRY_QUOTE_SOURCE
                ? "manual_entry"
                : "manual_csv",
          },
        };
      }

      const resolved = await resolveWorkspaceMarketProvider({
        kind: query.kind,
        runScoped,
        ctx,
        quoteScope,
        keyring: options.keyring,
        injectedProviders: options.quoteProviders,
        dispatcher: options.marketDispatcher,
        now,
      });
      const provider = resolved.provider;
      const meta = provider as unknown as {
        source?: string;
        licenseTier?: string;
        delayedSeconds?: number;
      };
      const expectedSource =
        query.source?.trim() || meta.source || defaultSourceForKind(query.kind);
      const expectedLicenseTier = resolved.byok
        ? (resolved.byok.licenseTier ?? "byok")
        : (meta.licenseTier?.trim() || "public");

      if (!viewActive) {
        let cached: CachedQuote[];
        let baseCacheScope: QuoteCacheScopeDto = resolved.byok
          ? "byok"
          : "shared";
        if (resolved.byok) {
          cached = await readScopedByokCachedHistory(runScoped, {
            scopeId: quoteScope.scope_id,
            keyFingerprint: resolved.byok.keyFingerprint,
            source: expectedSource,
            licenseTier: expectedLicenseTier,
            instrument: canonicalInstrument,
            mic,
            currency,
            basis,
            from: fromDay,
            to: toDay,
          });
        } else {
          const sharedCached = await readSharedCachedHistory(options.scopePool, {
            source: expectedSource,
            licenseTier: expectedLicenseTier,
            instrument: canonicalInstrument,
            mic,
            currency,
            basis,
            from: fromDay,
            to: toDay,
          });
          const scopedByokHist = await readScopedByokCachedHistory(runScoped, {
            scopeId: quoteScope.scope_id,
            source: expectedSource,
            instrument: canonicalInstrument,
            mic,
            currency,
            basis,
            from: fromDay,
            to: toDay,
          });
          cached = mergeQuoteSeriesByDay(sharedCached, scopedByokHist);
          const latestProvider =
            cached.length > 0 ? cached[cached.length - 1]! : null;
          if (
            latestProvider &&
            scopedByokHist.includes(latestProvider) &&
            !sharedCached.includes(latestProvider)
          ) {
            baseCacheScope = "byok";
          }
        }

        const manualCandidates =
          query.source === undefined
            ? await readScopedManualCsvHistory(runScoped, {
                instrument: canonicalInstrument,
                mic,
                currency,
                basis,
                from: fromDay,
                to: toDay,
                ...manualScopeFilter,
              })
            : [];

        const merged = mergeQuoteSeriesByDay(cached, manualCandidates);
        const latest = merged.length > 0 ? merged[merged.length - 1]! : null;
        const resolvedCacheScope = cacheScopeForQuote(latest, baseCacheScope);
        const usedOnlyManual = cached.length === 0 && merged.length > 0;
        const present = new Set(merged.map((q) => q.effectiveDay));
        const missingDays = enumerateDays(fromDay, toDay).filter(
          (d) => !present.has(d),
        );
        return {
          statusCode: 200,
          body: {
            kind: query.kind,
            canonicalInstrument,
            quotes: merged.map(mapCachedQuoteDto),
            delayedSeconds: latest
              ? latest.delayedSeconds
              : (meta.delayedSeconds ?? 0),
            quotedAt: latest ? latest.quotedAt : null,
            fetchedAt: latest ? latest.fetchedAt : null,
            stale: merged.length === 0,
            missingDays,
            entitlementMissing: false,
            entitlementError: null,
            rawPriceGap: false,
            splitAdjustmentDetected:
              !usedOnlyManual &&
              hasRecordedSplitAdjustment({
                source: expectedSource,
                licenseTier: expectedLicenseTier,
                instrument: canonicalInstrument,
                mic,
                currency,
                basis,
                from: fromDay,
                to: toDay,
                ...(resolved.byok
                  ? {
                      byok: {
                        scope: quoteScope,
                        keyFingerprint: resolved.byok.keyFingerprint!,
                      },
                    }
                  : {}),
              }),
            gapDetails: [],
            fromCache: true,
            refreshSkipped: true,
            cacheScope: resolvedCacheScope,
          },
        };
      }

      try {
        const res = await quotesWithMeta(
          provider,
          canonicalInstrument,
          currency,
          fromDay,
          toDay,
          {
            ...(resolved.byok
              ? { byok: resolved.byok }
              : {
                  ...(options.scopePool ? { db: options.scopePool } : {}),
                  writerDb: options.workerPool ?? null,
                }),
            mic,
            basis,
            source: expectedSource,
            licenseTier: expectedLicenseTier,
            forceRefresh: query.forceRefresh === "true",
            onEntitlementDenied: "return",
            now,
          },
        );

        const manualOverrides =
          query.source === undefined
            ? await readScopedManualCsvHistory(runScoped, {
                instrument: canonicalInstrument,
                mic,
                currency,
                basis,
                from: fromDay,
                to: toDay,
                ...manualScopeFilter,
              })
            : [];

        const resultQuotes = mergeQuoteSeriesByDay(res.quotes, manualOverrides);
        const latest =
          resultQuotes.length > 0
            ? resultQuotes[resultQuotes.length - 1]!
            : null;
        const cacheScope: QuoteCacheScopeDto = cacheScopeForQuote(
          latest,
          res.cacheScope,
        );
        const present = new Set(resultQuotes.map((q) => q.effectiveDay));
        const missingDays = enumerateDays(fromDay, toDay).filter(
          (d) => !present.has(d),
        );

        return {
          statusCode: 200,
          body: {
            kind: query.kind,
            canonicalInstrument,
            quotes: resultQuotes.map(mapCachedQuoteDto),
            delayedSeconds: latest ? latest.delayedSeconds : res.delayedSeconds,
            quotedAt: latest ? latest.quotedAt : res.quotedAt,
            fetchedAt: latest ? latest.fetchedAt : res.fetchedAt,
            stale: res.stale && resultQuotes.length === 0,
            missingDays,
            entitlementMissing: res.entitlementMissing,
            entitlementError: res.entitlementError,
            rawPriceGap: false,
            splitAdjustmentDetected:
              res.quotes.length === 0 && resultQuotes.length > 0
                ? false
                : res.splitAdjustmentDetected,
            gapDetails: [],
            fromCache: res.fromCache,
            refreshSkipped: false,
            cacheScope,
          },
        };
      } catch (err) {
        if (err instanceof RawPriceGapError) {
          const gapDetails: SplitAdjustmentGapDto[] = err.gapDays.map((day) => ({
            day,
            reason: "adjusted_basis_rejected",
            detail: `Raw unadjusted price unavailable on ${day}; split-adjusted series excluded for real quantities`,
          }));
          return {
            statusCode: 200,
            body: {
              kind: query.kind,
              canonicalInstrument,
              quotes: [],
              delayedSeconds: meta.delayedSeconds ?? 0,
              quotedAt: null,
              fetchedAt: null,
              stale: true,
              missingDays: enumerateDays(fromDay, toDay),
              entitlementMissing: false,
              entitlementError: null,
              rawPriceGap: true,
              splitAdjustmentDetected: err.splitAdjustmentDetected,
              gapDetails,
              fromCache: false,
              refreshSkipped: false,
              cacheScope: resolved.byok ? "byok" : "shared",
            },
          };
        }
        if (err instanceof MarketEntitlementError) {
          const manualFallback =
            query.source === undefined
              ? await readScopedManualCsvHistory(runScoped, {
                  instrument: canonicalInstrument,
                  mic,
                  currency,
                  basis,
                  from: fromDay,
                  to: toDay,
                  ...manualScopeFilter,
                })
              : [];
          const latest =
            manualFallback.length > 0
              ? manualFallback[manualFallback.length - 1]!
              : null;
          const present = new Set(manualFallback.map((q) => q.effectiveDay));
          return {
            statusCode: 200,
            body: {
              kind: query.kind,
              canonicalInstrument,
              quotes: manualFallback.map(mapCachedQuoteDto),
              delayedSeconds: latest ? 0 : (meta.delayedSeconds ?? 0),
              quotedAt: latest ? latest.quotedAt : null,
              fetchedAt: latest ? latest.fetchedAt : null,
              stale: manualFallback.length === 0,
              missingDays: enumerateDays(fromDay, toDay).filter(
                (d) => !present.has(d),
              ),
              entitlementMissing: true,
              entitlementError: sanitizeMarketErrorText(err),
              rawPriceGap: false,
              splitAdjustmentDetected: false,
              gapDetails: [],
              fromCache: manualFallback.length > 0,
              refreshSkipped: false,
              cacheScope: cacheScopeForQuote(
                latest,
                resolved.byok ? "byok" : "shared",
              ),
            },
          };
        }
        if (query.source === undefined) {
          const manualFallback = await readScopedManualCsvHistory(runScoped, {
            instrument: canonicalInstrument,
            mic,
            currency,
            basis,
            from: fromDay,
            to: toDay,
            ...manualScopeFilter,
          });
          if (manualFallback.length > 0) {
            const latest = manualFallback[manualFallback.length - 1]!;
            const present = new Set(manualFallback.map((q) => q.effectiveDay));
            return {
              statusCode: 200,
              body: {
                kind: query.kind,
                canonicalInstrument,
                quotes: manualFallback.map(mapCachedQuoteDto),
                delayedSeconds: 0,
                quotedAt: latest.quotedAt,
                fetchedAt: latest.fetchedAt,
                stale: false,
                missingDays: enumerateDays(fromDay, toDay).filter(
                  (d) => !present.has(d),
                ),
                entitlementMissing: false,
                entitlementError: null,
                rawPriceGap: false,
                splitAdjustmentDetected: false,
                gapDetails: [],
                fromCache: true,
                refreshSkipped: false,
                cacheScope: cacheScopeForQuote(
                  latest,
                  resolved.byok ? "byok" : "shared",
                ),
              },
            };
          }
        }
        throw err;
      }
    },
  });

  registerV1Route<
    unknown,
    unknown,
    ImportQuotesCsvBodyDto,
    ImportQuotesCsvResponseDto,
    readonly ParsedCsvQuoteRow[]
  >(app, {
    method: "POST",
    path: "/quotes/import-csv",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Import controlled EOD CSV quotes (day,instrument,currency,price,basis) into tenant-isolated BYOK quote storage",
    tags: ["investments"],
    bodySchema: ImportQuotesCsvBodySchema,
    responseSchema: ImportQuotesCsvResponseSchema,
    prepare: async ({ body }) => {
      // Parse untrusted CSV strictly outside any PostgreSQL transaction/lock
      return await parseCsvQuoteUpload(body);
    },
    handler: async ({ request, ctx, body, prepared, tx }) => {
      await assertWriterRole(tx!);
      const visibility = body.visibility ?? "shared";
      const scope = await resolveTargetScope(tx!, ctx, visibility);
      const nowIso = now();
      const persisted = await persistCsvQuotesInTx(
        tx!,
        scope,
        prepared,
        nowIso,
      );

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
          action: AUDIT_ACTIONS.QUOTES_IMPORT_CSV,
          result: "success",
          scope,
        },
      );

      return {
        statusCode: 201,
        body: {
          source: MANUAL_CSV_QUOTE_SOURCE,
          scopeVisibility: scope.visibility,
          importedCount: persisted.importedCount,
          unchangedCount: persisted.unchangedCount,
          supersededCount: persisted.supersededCount,
          quotes: persisted.quotes,
        },
      };
    },
  });
}
