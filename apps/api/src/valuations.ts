import {
  type GetValuationItemsQueryDto,
  GetValuationItemsQuerySchema,
  type GetValuationItemsResponseDto,
  GetValuationItemsResponseSchema,
  type MarketProviderIdDto,
  type MarketQuoteDto,
  type PostRefreshByokValuationsBodyDto,
  PostRefreshByokValuationsBodySchema,
  type PostRefreshByokValuationsResponseDto,
  PostRefreshByokValuationsResponseSchema,
  type PostRefreshFreeValuationsBodyDto,
  PostRefreshFreeValuationsBodySchema,
  type PostRefreshFreeValuationsResponseDto,
  PostRefreshFreeValuationsResponseSchema,
  type PostValuationsBatchBodyDto,
  PostValuationsBatchBodySchema,
  type PostValuationsBatchResponseDto,
  PostValuationsBatchResponseSchema,
  type RefreshByokItemResultDto,
  type RefreshFreeWalletItemResultDto,
  type ValuationFreeSourcesSummaryDto,
  type ValuationItemDto,
  type ValuationItemKindDto,
  type ValuationPriceUnitDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPublicCryptoAddress,
  type CryptoChain,
  type CryptoManualChain,
  type CryptoManualHoldingInput,
  type CryptoObservedAddressInput,
  type CryptoReconciliationChoice,
  type CryptoReconciliationDecisionInput,
  type Ctx,
  type Day,
  DomainError,
  ForbiddenError,
  formatRatioDecimalText,
  gramsToTroyOunces,
  type Id,
  type Instant,
  isRole,
  maskCryptoSecretsInText,
  normalizeCurrency,
  type PreciousMetalCode,
  pureGrams,
  type QuoteBasis,
  type Ratio,
  reconcileCryptoBalances,
  type Scope,
  type SupportedCurrency,
  totalGrossGrams,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import {
  decimalToRatio,
  reducePositiveRatio,
} from "@tresorium/country-packs/pl/fx";
import { type ScopeDb, type Tx } from "@tresorium/db";
import {
  type CachedQuote,
  currentBalance,
  ECB_FALLBACK_SOURCE,
  EcbExrProvider,
  type FixOptions,
  formatRatioDecimal,
  type FxQuote,
  MarketEntitlementError,
  type MarketKind,
  MarketRateLimitError,
  MarketTimeoutError,
  NbpGoldProvider,
  NbpTableAProvider,
  normalizeEquitySymbol,
  parseCanonicalMarketKey,
  quotesWithMeta,
  resolveMarketExchange,
  sanitizeMarketErrorText,
  upsertMarketQuote,
  type WalletBalanceOptions,
  type WalletBalanceResult,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { TooManyRequestsError } from "./access.js";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import {
  AUDIT_ACTIONS,
  audit,
  type AuditDb,
  type AuditResult,
} from "./audit.js";
import { ensureAndPublishScopeWealth } from "./backfill.js";
import { recordWalletBalanceObservationInTx } from "./crypto.js";
import {
  getConfiguredMarketProvidersInTx,
  type MarketProviderId,
  resolveWorkspaceMarketProvider,
} from "./marketProviders.js";
import {
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import {
  MANUAL_ENTRY_KEY_FINGERPRINT,
  MANUAL_ENTRY_QUOTE_SOURCE,
  type MarketProvidersMap,
  type ScopedManualQuoteInput,
  selectPreferredSpotQuote,
  upsertScopedManualQuotes,
} from "./quotes.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import type { KekKeyring } from "./vault.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const FREE_REFRESH_COOLDOWN_MS = 30_000;
const REFRESH_TOTAL_DEADLINE_MS = 25_000;
const FREE_WALLET_TIMEOUT_MS = 8_000;
const FREE_WALLET_CONCURRENCY_CAP = 3;
const FREE_WALLET_MAX_COUNT = 20;
const FREE_FX_LOOKBACK_DAYS = 14;
const BYOK_LOOKBACK_DAYS = 7;
const BYOK_MAX_ITEMS = 25;
const BYOK_RATE_WINDOW_MS = 60_000;
const BYOK_MAX_CALLS_PER_WINDOW = 6;
const BYOK_DEFAULT_429_COOLDOWN_SECONDS = 60;
const BYOK_MAX_429_COOLDOWN_SECONDS = 300;
const MAX_BATCH_ENTRIES = 200;
const STALE_VALUATION_DAYS = 30;
const STRICT_BATCH_PRICE_RE = /^\d+(?:[.,]\d+)?$/;

function badRequestError(
  message: string,
  code: string,
  cause?: unknown,
): DomainError {
  return new DomainError(message, {
    statusCode: 400,
    code,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export interface RegisterValuationRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly walletOptions?: WalletBalanceOptions;
  readonly now?: () => Instant;
}

const inFlightFreeRefreshes = new Map<
  Id,
  Promise<PostRefreshFreeValuationsResponseDto>
>();
const freeRefreshLastCompletedAtMs = new Map<Id, number>();

const inFlightByokRefreshes = new Map<
  string,
  Promise<PostRefreshByokValuationsResponseDto>
>();
const byokRefreshRateTimestamps = new Map<Id, number[]>();
const byokProviderCooldownUntilMs = new Map<string, number>();

export function clearValuationRefreshState(): void {
  inFlightFreeRefreshes.clear();
  freeRefreshLastCompletedAtMs.clear();
  inFlightByokRefreshes.clear();
  byokRefreshRateTimestamps.clear();
  byokProviderCooldownUntilMs.clear();
}

interface ScopeRowDb {
  readonly workspace_id: Id;
  readonly id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
}

interface QuoteLookupRowDb {
  readonly scope_id?: Id;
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
  readonly delayed_seconds: number | string;
  readonly fetched_at: Date | string;
}

interface InternalHoldingEntry {
  readonly itemKey: string;
  readonly scope: Scope;
  readonly visibility: Visibility;
  readonly kind: ValuationItemKindDto;
  readonly marketKind: MarketKind;
  readonly instrument: string;
  readonly displayName: string;
  readonly symbol: string;
  readonly mic: string;
  readonly missingMic: boolean;
  readonly currency: SupportedCurrency;
  readonly basis: QuoteBasis;
  readonly unit: ValuationPriceUnitDto;
  readonly qtyRatio: Ratio;
  readonly openQtyDecimal: string;
}

function toIsoInstant(val: Date | string): Instant {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapQuoteRowToCached(row: QuoteLookupRowDb): CachedQuote {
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
    quotedAt,
    fetchedAt,
    effectiveDay: assertIsoDay(String(row.effective_day).slice(0, 10)),
    source: String(row.source),
    basis: String(row.basis) as QuoteBasis,
    licenseTier: String(row.license_tier),
    mic: String(row.mic ?? ""),
    interval: String(row.interval),
    tableNumber:
      typeof row.table_number === "string" && row.table_number.length > 0
        ? row.table_number
        : null,
    revision: Number(row.quote_revision),
    isCurrent: true,
    delayedSeconds: Number(row.delayed_seconds ?? 0),
    stale: false,
  };
}

function addPositiveRatios(a: Ratio, b: Ratio): Ratio {
  return reducePositiveRatio(a.n * b.d + b.n * a.d, a.d * b.d);
}

function scaleAtoms(atoms: bigint, fromScale: number, toScale: number): bigint {
  if (fromScale === toScale) return atoms;
  if (fromScale < toScale) {
    return atoms * 10n ** BigInt(toScale - fromScale);
  }
  return atoms / 10n ** BigInt(fromScale - toScale);
}

function formatAtomsDecimal(atoms: bigint, scale: number): string {
  if (scale <= 0) return atoms.toString(10);
  const str = atoms.toString(10).padStart(scale + 1, "0");
  const intPart = str.slice(0, -scale);
  const fracPart = str.slice(-scale).replace(/0+$/, "");
  return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
}

function qtyToPositiveRatio(atoms: bigint, scale: number): Ratio {
  return reducePositiveRatio(atoms, 10n ** BigInt(scale));
}

function calendarDaysBetween(olderDay: Day, newerDay: Day): number {
  const older = Temporal.PlainDate.from(olderDay);
  const newer = Temporal.PlainDate.from(newerDay);
  return Math.max(0, older.until(newer, { largestUnit: "days" }).days);
}

function subtractDays(day: Day, days: number): Day {
  return Temporal.PlainDate.from(day).subtract({ days }).toString() as Day;
}

/**
 * Losslessly parses user-entered decimal strings (including Polish comma decimals
 * and space/NBSP thousands grouping such as `"412,50"` or `"1 234,56"`) into a
 * strictly positive reduced `Ratio { n, d }` without ever touching IEEE-754 floats.
 */
export function parseBatchPriceDecimalToRatio(raw: string): Ratio {
  if (typeof raw !== "string") {
    throw badRequestError(
      "priceDecimal must be a non-empty string",
      "INVALID_PRICE_DECIMAL",
    );
  }
  const compact = raw.trim().replace(/[ \u00A0\u202F]+/g, "");
  if (compact.length === 0 || compact.length > 64) {
    throw badRequestError(
      "priceDecimal must be 1..64 characters",
      "INVALID_PRICE_DECIMAL",
    );
  }
  if (compact.includes(",") && compact.includes(".")) {
    throw badRequestError(
      `Ambiguous decimal separators in priceDecimal "${raw}"`,
      "INVALID_PRICE_DECIMAL",
    );
  }
  if (!STRICT_BATCH_PRICE_RE.test(compact)) {
    throw badRequestError(
      `Malformed priceDecimal "${raw}"`,
      "INVALID_PRICE_DECIMAL",
    );
  }
  const normalized = compact.replace(",", ".");
  try {
    return decimalToRatio(normalized);
  } catch (err) {
    throw badRequestError(
      `priceDecimal must be strictly positive ("${raw}")`,
      "INVALID_PRICE_DECIMAL",
      err,
    );
  }
}

function providerIdForMarketKind(kind: MarketKind): MarketProviderId | null {
  switch (kind) {
    case "equity":
      return "twelvedata";
    case "crypto":
      return "coingecko";
    case "metal":
      return "metalpriceapi";
    case "goldPL":
      return null;
  }
}

export function resolveBatchEntryCanonicalKey(entry: {
  readonly kind: ValuationItemKindDto;
  readonly instrument: string;
  readonly mic?: string;
  readonly currency: SupportedCurrency;
}): {
  readonly canonicalInstrument: string;
  readonly mic: string;
  readonly basis: QuoteBasis;
} {
  const trimmedInst = entry.instrument.trim();
  assertNoCardSecretsInText(trimmedInst, "valuation instrument");

  try {
    if (
      entry.kind === "metal" &&
      trimmedInst.toLowerCase().startsWith("goldpl:")
    ) {
      const parsed = parseCanonicalMarketKey(trimmedInst, "goldPL");
      if (entry.mic !== undefined && entry.mic.trim().length > 0) {
        throw badRequestError(
          `goldPL instrument "${parsed.canonicalInstrument}" must not specify a MIC`,
          "INVALID_MIC",
        );
      }
      if (entry.currency !== "PLN") {
        throw badRequestError(
          `goldPL:XAU valuations must use PLN currency, received "${entry.currency}"`,
          "CURRENCY_MISMATCH",
        );
      }
      return {
        canonicalInstrument: parsed.canonicalInstrument,
        mic: "",
        basis: "fixing",
      };
    }

    const explicitMic =
      entry.mic !== undefined && entry.mic.trim().length > 0
        ? resolveMarketExchange(entry.mic).mic
        : undefined;

    const parsed = parseCanonicalMarketKey(trimmedInst, entry.kind, explicitMic);
    if (parsed.kind !== entry.kind) {
      throw badRequestError(
        `Instrument "${trimmedInst}" (${parsed.kind}) does not match kind "${entry.kind}"`,
        "INVALID_INSTRUMENT",
      );
    }
    if (explicitMic !== undefined && explicitMic !== parsed.mic) {
      throw badRequestError(
        `Requested mic "${explicitMic}" conflicts with canonical instrument "${parsed.canonicalInstrument}"`,
        "INVALID_MIC",
      );
    }

    return {
      canonicalInstrument: parsed.canonicalInstrument,
      mic: parsed.mic,
      basis: "raw",
    };
  } catch (err) {
    if (err instanceof ValidationError) {
      throw badRequestError(err.message, err.code, err);
    }
    throw err;
  }
}

async function resolveSharedScopeInTx(tx: Tx): Promise<Scope | null> {
  const scopeIds = await visibleScopes(tx, "all");
  if (scopeIds.length === 0) return null;
  const res = await tx.client.query<ScopeRowDb>(
    `SELECT workspace_id, id, owner_user_id, visibility
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND id = ANY($1::uuid[])
     ORDER BY CASE WHEN visibility = 'shared' THEN 0 ELSE 1 END ASC, id ASC
     LIMIT 1`,
    [scopeIds],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

export interface ValuationsAuditTarget {
  readonly auditDb?: AuditDb;
  readonly auditEnabled: boolean;
}

export interface RequestAuditMeta {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
}

export interface ExecuteFreeValuationsRefreshParams {
  readonly ctx: Ctx;
  readonly runScoped: ScopedRunner;
  readonly view?: View;
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly fxOptions?: FixOptions;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly walletOptions?: WalletBalanceOptions;
  readonly includeCryptoWallets: boolean;
  readonly auditTarget: ValuationsAuditTarget;
  readonly auditMeta: RequestAuditMeta;
  readonly now?: () => Instant;
}

async function emitValuationsAudit(
  target: ValuationsAuditTarget,
  event: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope: Scope | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
    readonly at: Instant;
  },
): Promise<void> {
  if (!target.auditEnabled) return;
  await audit(
    {
      actor: event.actor,
      action: event.action,
      result: event.result,
      ip: event.ip,
      userAgent: event.userAgent,
      at: event.at,
      ...(event.scope ? { scope: event.scope } : {}),
    },
    target.auditDb ? { db: target.auditDb } : {},
  );
}

async function mapWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIdx;
        nextIdx += 1;
        if (current >= items.length) return;
        results[current] = await worker(items[current]!, current);
      }
    }),
  );
  return results;
}

async function loadVisibleValuationsSnapshotInTx(
  tx: Tx,
  ctx: Ctx,
  viewInput: string | undefined,
  nowIso: Instant,
  options: { readonly includeQuotesAndFxSummary?: boolean } = {},
): Promise<{
  readonly view: "mine" | "ours" | "all";
  readonly today: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly workspaceCountry: string;
  readonly canWrite: boolean;
  readonly scopes: Scope[];
  readonly sharedScope: Scope | null;
  readonly configuredByokProviders: MarketProviderIdDto[];
  readonly holdings: InternalHoldingEntry[];
  readonly items: ValuationItemDto[];
  readonly freeSourcesSummary: ValuationFreeSourcesSummaryDto;
  readonly skippedItemsCount: number;
}> {
  const includeQuotesAndFxSummary = options.includeQuotesAndFxSummary !== false;
  const view = parseViewParam(viewInput ?? "all");
  const scopeIds = await visibleScopes(tx, view);

  const wsRes = await tx.client.query<{
    base_currency: string;
    country: string;
    timezone: string;
  }>(
    `SELECT base_currency, country, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const ws = wsRes.rows[0];
  const baseCurrency = normalizeCurrency(ws?.base_currency ?? "PLN");
  const workspaceCountry = (ws?.country ?? "PL").trim().toUpperCase();
  const today = getTodayInTimeZone(ws?.timezone ?? "UTC", new Date(nowIso));

  const roleRes = await tx.client.query<{ role: string }>(
    `SELECT app_rls.ctx_role() AS role`,
  );
  const roleRaw = roleRes.rows[0]?.role ?? ctx.role;
  const canWrite =
    isRole(roleRaw) && (roleRaw === "owner" || roleRaw === "member");

  const configuredByokProviders = await getConfiguredMarketProvidersInTx(tx);
  const configuredSet = new Set<MarketProviderIdDto>(configuredByokProviders);

  const scopeRes =
    scopeIds.length > 0
      ? await tx.client.query<ScopeRowDb>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND id = ANY($1::uuid[])
           ORDER BY CASE WHEN visibility = 'private' THEN 0 ELSE 1 END ASC, id ASC`,
          [scopeIds],
        )
      : { rows: [] as ScopeRowDb[] };

  const scopes: Scope[] = scopeRes.rows.map((r) => ({
    workspace_id: r.workspace_id,
    scope_id: r.id,
    owner_user_id: r.owner_user_id,
    visibility: r.visibility,
  }));
  const scopeById = new Map<Id, Scope>(scopes.map((s) => [s.scope_id, s]));
  const sharedScope = scopes.find((s) => s.visibility === "shared") ?? null;

  let skippedItemsCount = 0;
  const foreignCurrencies = new Set<SupportedCurrency>();
  const holdingsByKey = new Map<string, InternalHoldingEntry>();

  const addHolding = (entry: InternalHoldingEntry) => {
    const existing = holdingsByKey.get(entry.itemKey);
    if (!existing) {
      holdingsByKey.set(entry.itemKey, entry);
      return;
    }
    const summed = addPositiveRatios(existing.qtyRatio, entry.qtyRatio);
    holdingsByKey.set(entry.itemKey, {
      ...existing,
      qtyRatio: summed,
      openQtyDecimal: formatRatioDecimalText(summed, 8),
    });
  };

  // 1. Foreign currencies from active accounts, properties, loans, personal loans
  if (scopeIds.length > 0) {
    const ccyRes = await tx.client.query<{ currency: string }>(
      `SELECT DISTINCT currency
       FROM (
         SELECT currency FROM public.accounts
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND archived_at IS NULL
         UNION
         SELECT currency FROM public.properties
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND archived_at IS NULL
             AND disposed_on IS NULL
         UNION
         SELECT currency FROM public.loans
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND archived_at IS NULL
         UNION
         SELECT currency FROM public.personal_loans
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
       ) AS active_ccys`,
      [scopeIds],
    );
    for (const r of ccyRes.rows) {
      const ccy = normalizeCurrency(r.currency);
      if (ccy !== baseCurrency) foreignCurrencies.add(ccy);
    }
  }

  // 2. Open broker / equity / ETF / crypto / metal positions from active trades (per scope_id!)
  if (scopeIds.length > 0) {
    const tradesRes = await tx.client.query<{
      scope_id: Id;
      portfolio_id: Id;
      instrument_id: Id;
      kind: string;
      qty_atoms: string | null;
      qty_scale: number | null;
      split_n: string | null;
      split_d: string | null;
      inst_symbol: string;
      inst_mic: string | null;
      inst_name: string;
      inst_kind: string;
      inst_currency: string;
      inst_scale: number;
    }>(
      `SELECT t.scope_id, t.portfolio_id, t.instrument_id, t.kind,
              t.qty_atoms::text AS qty_atoms, t.qty_scale,
              t.split_n::text AS split_n, t.split_d::text AS split_d,
              i.symbol AS inst_symbol, i.mic AS inst_mic, i.name AS inst_name,
              i.kind AS inst_kind, i.currency AS inst_currency, i.scale AS inst_scale
       FROM public.trades AS t
       JOIN public.instruments AS i ON i.id = t.instrument_id
       WHERE t.workspace_id = app_rls.ctx_workspace_id()
         AND t.scope_id = ANY($1::uuid[])
         AND t.status = 'active'
         AND t.kind IN ('buy', 'sell', 'split')
         AND t.instrument_id IS NOT NULL
       ORDER BY t.occurred_at ASC, t.sequence ASC, t.id ASC`,
      [scopeIds],
    );

    interface BrokerPosAcc {
      readonly scopeId: Id;
      readonly instrumentId: Id;
      readonly symbol: string;
      readonly mic: string | null;
      readonly name: string;
      readonly instKind: string;
      readonly currency: SupportedCurrency;
      readonly scale: number;
      atoms: bigint;
    }

    const perPortfolioPos = new Map<string, BrokerPosAcc>();
    for (const r of tradesRes.rows) {
      const pKey = `${r.scope_id}::${r.portfolio_id}::${r.instrument_id}`;
      let pos = perPortfolioPos.get(pKey);
      if (!pos) {
        pos = {
          scopeId: r.scope_id,
          instrumentId: r.instrument_id,
          symbol: r.inst_symbol.trim(),
          mic: r.inst_mic ? r.inst_mic.trim().toUpperCase() : null,
          name: r.inst_name.trim(),
          instKind: r.inst_kind,
          currency: normalizeCurrency(r.inst_currency),
          scale: r.inst_scale ?? 8,
          atoms: 0n,
        };
        perPortfolioPos.set(pKey, pos);
      }
      if (r.kind === "buy" && r.qty_atoms !== null && r.qty_scale !== null) {
        pos.atoms += scaleAtoms(BigInt(r.qty_atoms), r.qty_scale, pos.scale);
      } else if (
        r.kind === "sell" &&
        r.qty_atoms !== null &&
        r.qty_scale !== null
      ) {
        pos.atoms -= scaleAtoms(BigInt(r.qty_atoms), r.qty_scale, pos.scale);
      } else if (
        r.kind === "split" &&
        r.split_n !== null &&
        r.split_d !== null
      ) {
        const sn = BigInt(r.split_n);
        const sd = BigInt(r.split_d);
        if (sn > 0n && sd > 0n) {
          pos.atoms = (pos.atoms * sn) / sd;
        }
      }
    }

    // Aggregate open positive positions per (scope_id, instrument_id)
    const perScopeInst = new Map<string, BrokerPosAcc>();
    for (const pos of perPortfolioPos.values()) {
      if (pos.atoms <= 0n) continue;
      const sKey = `${pos.scopeId}::${pos.instrumentId}`;
      const existing = perScopeInst.get(sKey);
      if (!existing) {
        perScopeInst.set(sKey, { ...pos });
      } else {
        existing.atoms += pos.atoms;
      }
    }

    for (const pos of perScopeInst.values()) {
      const scope = scopeById.get(pos.scopeId);
      if (!scope || pos.atoms <= 0n) continue;
      if (pos.currency !== baseCurrency) {
        foreignCurrencies.add(pos.currency);
      }

      const qtyRatio = qtyToPositiveRatio(pos.atoms, pos.scale);
      const openQtyDecimal = formatAtomsDecimal(pos.atoms, pos.scale);

      if (
        pos.instKind === "equity" ||
        pos.instKind === "etf" ||
        pos.instKind === "fund"
      ) {
        if (pos.mic && pos.mic.length > 0) {
          try {
            const parsed = parseCanonicalMarketKey(
              pos.symbol,
              "equity",
              pos.mic,
            );
            addHolding({
              itemKey: `${scope.visibility}:${parsed.canonicalInstrument}:${pos.currency}`,
              scope,
              visibility: scope.visibility,
              kind: "equity",
              marketKind: "equity",
              instrument: parsed.canonicalInstrument,
              displayName: pos.name || parsed.symbolOrId,
              symbol: parsed.symbolOrId,
              mic: parsed.mic,
              missingMic: false,
              currency: pos.currency,
              basis: "raw",
              unit: "unit",
              qtyRatio,
              openQtyDecimal,
            });
          } catch {
            skippedItemsCount += 1;
          }
        } else {
          try {
            const sym = normalizeEquitySymbol(pos.symbol);
            addHolding({
              itemKey: `${scope.visibility}:missing_mic:${sym}:${pos.currency}`,
              scope,
              visibility: scope.visibility,
              kind: "equity",
              marketKind: "equity",
              instrument: sym,
              displayName: pos.name || sym,
              symbol: sym,
              mic: "",
              missingMic: true,
              currency: pos.currency,
              basis: "raw",
              unit: "unit",
              qtyRatio,
              openQtyDecimal,
            });
          } catch {
            skippedItemsCount += 1;
          }
        }
      } else if (pos.instKind === "crypto") {
        try {
          const parsed = parseCanonicalMarketKey(pos.symbol, "crypto");
          addHolding({
            itemKey: `${scope.visibility}:${parsed.canonicalInstrument}:${pos.currency}`,
            scope,
            visibility: scope.visibility,
            kind: "crypto",
            marketKind: "crypto",
            instrument: parsed.canonicalInstrument,
            displayName: pos.name || pos.symbol.toUpperCase(),
            symbol: pos.symbol.toUpperCase(),
            mic: "CRYPTO",
            missingMic: false,
            currency: pos.currency,
            basis: "raw",
            unit: "unit",
            qtyRatio,
            openQtyDecimal,
          });
        } catch {
          skippedItemsCount += 1;
        }
      } else if (pos.instKind === "metal") {
        try {
          const parsed = parseCanonicalMarketKey(pos.symbol, "metal");
          addHolding({
            itemKey: `${scope.visibility}:${parsed.canonicalInstrument}:${pos.currency}`,
            scope,
            visibility: scope.visibility,
            kind: "metal",
            marketKind: "metal",
            instrument: parsed.canonicalInstrument,
            displayName: pos.name || parsed.symbolOrId,
            symbol: parsed.symbolOrId,
            mic: "",
            missingMic: false,
            currency: pos.currency,
            basis: "raw",
            unit: "troy_oz",
            qtyRatio,
            openQtyDecimal,
          });
        } catch {
          skippedItemsCount += 1;
        }
      } else {
        skippedItemsCount += 1;
      }
    }
  }

  // 3. Crypto holdings from watch-only addresses & manual positions (reconciled per scope/chain/asset, with fee deduction)
  let activeWalletCount = 0;
  if (scopeIds.length > 0) {
    const addrRes = await tx.client.query<{
      id: Id;
      scope_id: Id;
      chain: CryptoChain;
      coingecko_id: string;
      native_symbol: string;
      latest_atoms: string | null;
      latest_scale: number | null;
      latest_observed_at: Date | string | null;
    }>(
      `SELECT id, scope_id, chain, coingecko_id, native_symbol,
              latest_atoms::text AS latest_atoms, latest_scale, latest_observed_at
       FROM public.crypto_addresses
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
         AND archived_at IS NULL
       ORDER BY created_at ASC, id ASC`,
      [scopeIds],
    );
    activeWalletCount = addrRes.rows.length;

    const manualCryptoRes = await tx.client.query<{
      scope_id: Id;
      chain: CryptoManualChain;
      coingecko_id: string;
      symbol: string;
      trade_kind: string;
      atoms: string;
      scale: number;
    }>(
      `SELECT scope_id, chain, coingecko_id, symbol, trade_kind,
              atoms::text AS atoms, scale
       FROM public.crypto_manual_positions
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
       ORDER BY tax_day ASC, acquired_at ASC, id ASC`,
      [scopeIds],
    );

    const reconDecRes = await tx.client.query<{
      scope_id: Id;
      chain: CryptoChain;
      coingecko_id: string;
      choice: CryptoReconciliationChoice;
      manual_atoms: string;
      observed_atoms: string;
      scale: number;
      reconciled_at: Date | string;
      note: string | null;
    }>(
      `SELECT scope_id, chain, coingecko_id, choice,
              manual_atoms::text AS manual_atoms,
              observed_atoms::text AS observed_atoms,
              scale, reconciled_at, note
       FROM public.crypto_reconciliations
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])`,
      [scopeIds],
    );

    const observedInputs: CryptoObservedAddressInput[] = [];
    for (const addr of addrRes.rows) {
      if (!scopeById.has(addr.scope_id)) continue;
      observedInputs.push({
        id: addr.id,
        scopeId: addr.scope_id,
        chain: addr.chain,
        coingeckoId: addr.coingecko_id.trim().toLowerCase(),
        symbol: addr.native_symbol.trim().toUpperCase(),
        latestQuantity:
          addr.latest_atoms !== null && addr.latest_scale !== null
            ? { atoms: BigInt(addr.latest_atoms), scale: Number(addr.latest_scale) }
            : null,
        latestObservedAt: addr.latest_observed_at
          ? toIsoInstant(addr.latest_observed_at)
          : null,
      });
    }

    const manualInputs: CryptoManualHoldingInput[] = [];
    const feeRowsByBucket = new Map<
      string,
      Array<{ readonly atoms: bigint; readonly scale: number }>
    >();
    for (const row of manualCryptoRes.rows) {
      if (!scopeById.has(row.scope_id)) continue;
      if (
        row.trade_kind !== "buy" &&
        row.trade_kind !== "sell" &&
        row.trade_kind !== "deposit" &&
        row.trade_kind !== "withdrawal" &&
        row.trade_kind !== "fee"
      ) {
        continue;
      }
      const cgId = row.coingecko_id.trim().toLowerCase();
      const qty = { atoms: BigInt(row.atoms), scale: Number(row.scale) };
      manualInputs.push({
        scopeId: row.scope_id,
        chain: row.chain,
        coingeckoId: cgId,
        symbol: row.symbol.trim().toUpperCase(),
        tradeKind: row.trade_kind,
        quantity: qty,
      });
      if (row.trade_kind === "fee" && qty.atoms > 0n) {
        const bKey = `${row.scope_id}::${row.chain}::${cgId}`;
        let list = feeRowsByBucket.get(bKey);
        if (!list) {
          list = [];
          feeRowsByBucket.set(bKey, list);
        }
        list.push(qty);
      }
    }

    const decisionInputs: CryptoReconciliationDecisionInput[] =
      reconDecRes.rows.map((d) => ({
        scopeId: d.scope_id,
        chain: d.chain,
        coingeckoId: d.coingecko_id.trim().toLowerCase(),
        choice: d.choice,
        manualAtoms: BigInt(d.manual_atoms),
        observedAtoms: BigInt(d.observed_atoms),
        scale: Number(d.scale),
        reconciledAt: toIsoInstant(d.reconciled_at),
        note: d.note,
      }));

    const reconciledBuckets = reconcileCryptoBalances({
      manualPositions: manualInputs,
      observedAddresses: observedInputs,
      decisions: decisionInputs,
    });

    const cryptoByScopeId = new Map<
      string,
      {
        readonly scope: Scope;
        readonly coingeckoId: string;
        readonly symbol: string;
        qty: Ratio;
      }
    >();

    for (const rec of reconciledBuckets) {
      const scope = scopeById.get(rec.scopeId);
      if (!scope) continue;
      const bKey = `${rec.scopeId}::${rec.chain}::${rec.coingeckoId}`;
      const feeRows = feeRowsByBucket.get(bKey) ?? [];
      let feeAtoms = 0n;
      for (const f of feeRows) {
        feeAtoms += scaleAtoms(f.atoms, f.scale, rec.scale);
      }
      const netManualAtoms = rec.manualAtoms - feeAtoms;

      let effectiveAtoms: bigint;
      if (rec.status === "manual_only" || rec.status === "pending_observation") {
        effectiveAtoms = netManualAtoms;
      } else if (rec.status === "aligned") {
        effectiveAtoms = rec.observedAtoms ?? netManualAtoms;
      } else if (rec.status === "resolved") {
        effectiveAtoms =
          rec.choice === "prefer_observed"
            ? (rec.observedAtoms ?? 0n)
            : netManualAtoms;
      } else {
        // Unresolved conflict on the same (scope, chain, asset): prefer non-zero observed balance rather than double-counting
        effectiveAtoms =
          rec.observedAtoms !== null && rec.observedAtoms > 0n
            ? rec.observedAtoms
            : netManualAtoms;
      }

      if (effectiveAtoms <= 0n) continue;
      const qty = qtyToPositiveRatio(effectiveAtoms, rec.scale);
      const key = `${scope.scope_id}::${rec.coingeckoId}`;
      const prev = cryptoByScopeId.get(key);
      if (!prev) {
        cryptoByScopeId.set(key, {
          scope,
          coingeckoId: rec.coingeckoId,
          symbol: rec.symbol,
          qty,
        });
      } else {
        prev.qty = addPositiveRatios(prev.qty, qty);
      }
    }

    for (const c of cryptoByScopeId.values()) {
      try {
        const parsed = parseCanonicalMarketKey(c.coingeckoId, "crypto");
        addHolding({
          itemKey: `${c.scope.visibility}:${parsed.canonicalInstrument}:${baseCurrency}`,
          scope: c.scope,
          visibility: c.scope.visibility,
          kind: "crypto",
          marketKind: "crypto",
          instrument: parsed.canonicalInstrument,
          displayName: `${c.symbol} (${parsed.symbolOrId})`,
          symbol: c.symbol,
          mic: "CRYPTO",
          missingMic: false,
          currency: baseCurrency,
          basis: "raw",
          unit: "unit",
          qtyRatio: c.qty,
          openQtyDecimal: formatRatioDecimalText(c.qty, 8),
        });
      } catch {
        skippedItemsCount += 1;
      }
    }
  }

  // 4. Physical metals per (scope_id, metal_code)
  const metalHoldingsRaw: Array<{
    readonly scope: Scope;
    readonly metalCode: PreciousMetalCode;
    readonly pureGramsTotal: Ratio;
    readonly pureTroyOzTotal: Ratio;
  }> = [];

  if (scopeIds.length > 0) {
    const metalsRes = await tx.client.query<{
      scope_id: Id;
      metal_code: PreciousMetalCode;
      units: number;
      gross_grams_n: string;
      gross_grams_d: string;
      purity_per_mille_n: string;
      purity_per_mille_d: string;
    }>(
      `SELECT scope_id, metal_code, units,
              gross_grams_n::text AS gross_grams_n,
              gross_grams_d::text AS gross_grams_d,
              purity_per_mille_n::text AS purity_per_mille_n,
              purity_per_mille_d::text AS purity_per_mille_d
       FROM public.metal_lots
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
         AND archived_at IS NULL
       ORDER BY metal_code ASC, id ASC`,
      [scopeIds],
    );

    const metalAcc = new Map<
      string,
      { readonly scope: Scope; readonly metalCode: PreciousMetalCode; grams: Ratio }
    >();
    for (const row of metalsRes.rows) {
      const scope = scopeById.get(row.scope_id);
      if (!scope) continue;
      const unitGross = reducePositiveRatio(
        BigInt(row.gross_grams_n),
        BigInt(row.gross_grams_d),
      );
      const purity = reducePositiveRatio(
        BigInt(row.purity_per_mille_n),
        BigInt(row.purity_per_mille_d),
      );
      const lotGrams = pureGrams(
        totalGrossGrams(unitGross, Number(row.units)),
        purity,
      );
      if (lotGrams.n <= 0n) continue;
      const mKey = `${scope.scope_id}::${row.metal_code}`;
      const prev = metalAcc.get(mKey);
      if (!prev) {
        metalAcc.set(mKey, {
          scope,
          metalCode: row.metal_code,
          grams: lotGrams,
        });
      } else {
        prev.grams = addPositiveRatios(prev.grams, lotGrams);
      }
    }

    for (const entry of metalAcc.values()) {
      metalHoldingsRaw.push({
        scope: entry.scope,
        metalCode: entry.metalCode,
        pureGramsTotal: entry.grams,
        pureTroyOzTotal: gramsToTroyOunces(entry.grams),
      });
    }
  }

  const isPlGoldContext = workspaceCountry === "PL" || baseCurrency === "PLN";
  for (const m of metalHoldingsRaw) {
    try {
      const useNbpGoldGram =
        m.metalCode === "XAU" &&
        isPlGoldContext &&
        !configuredSet.has("metalpriceapi");
      if (useNbpGoldGram) {
        addHolding({
          itemKey: `${m.scope.visibility}:goldPL:XAU:PLN`,
          scope: m.scope,
          visibility: m.scope.visibility,
          kind: "metal",
          marketKind: "goldPL",
          instrument: "goldPL:XAU",
          displayName: "Gold (NBP PLN/g)",
          symbol: "XAU",
          mic: "",
          missingMic: false,
          currency: "PLN",
          basis: "fixing",
          unit: "gram",
          qtyRatio: m.pureGramsTotal,
          openQtyDecimal: formatRatioDecimalText(m.pureGramsTotal, 8),
        });
      } else {
        const parsed = parseCanonicalMarketKey(m.metalCode, "metal");
        addHolding({
          itemKey: `${m.scope.visibility}:${parsed.canonicalInstrument}:${baseCurrency}`,
          scope: m.scope,
          visibility: m.scope.visibility,
          kind: "metal",
          marketKind: "metal",
          instrument: parsed.canonicalInstrument,
          displayName: m.metalCode,
          symbol: m.metalCode,
          mic: "",
          missingMic: false,
          currency: baseCurrency,
          basis: "raw",
          unit: "troy_oz",
          qtyRatio: m.pureTroyOzTotal,
          openQtyDecimal: formatRatioDecimalText(m.pureTroyOzTotal, 8),
        });
      }
    } catch {
      skippedItemsCount += 1;
    }
  }

  // 5. Active PL bonds count
  let activeBondCount = 0;
  if (scopeIds.length > 0) {
    const bondRes = await tx.client.query<{ cnt: number }>(
      `SELECT COUNT(*)::integer AS cnt
       FROM public.bond_positions
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
         AND redeemed_on IS NULL
         AND archived_at IS NULL`,
      [scopeIds],
    );
    activeBondCount = Number(bondRes.rows[0]?.cnt ?? 0);
    if (activeBondCount > 0 && baseCurrency !== "PLN") {
      foreignCurrencies.add("PLN");
    }
  }

  const holdings = [...holdingsByKey.values()].sort(
    (a, b) =>
      a.visibility.localeCompare(b.visibility) ||
      a.kind.localeCompare(b.kind) ||
      a.instrument.localeCompare(b.instrument) ||
      a.currency.localeCompare(b.currency),
  );

  const fxForeignCurrencies = [...foreignCurrencies].sort();

  if (!includeQuotesAndFxSummary) {
    return {
      view,
      today,
      baseCurrency,
      workspaceCountry,
      canWrite,
      scopes,
      sharedScope,
      configuredByokProviders,
      holdings,
      items: [],
      freeSourcesSummary: {
        fxLatestDay: null,
        fxForeignCurrencies,
        goldPlLatestDay: null,
        goldPlPriceDecimal: null,
        activeWalletCount,
        activeBondCount,
      },
      skippedItemsCount,
    };
  }

  // 6. Scope-isolated bounded latest quote lookup (DISTINCT ON per source) across byok_market_quotes & public.market_quotes
  const candidateInstruments = new Set<string>(["goldPL:XAU"]);
  for (const h of holdings) {
    if (!h.missingMic) {
      candidateInstruments.add(h.instrument);
    }
  }
  const instrumentList = [...candidateInstruments];

  const byokQuotesRows =
    scopeIds.length > 0 && instrumentList.length > 0
      ? (
          await tx.client.query<QuoteLookupRowDb & { readonly scope_id: Id }>(
            `SELECT DISTINCT ON (scope_id, instrument, mic, currency, basis, source)
                    scope_id, source, table_number, license_tier, instrument, mic, currency,
                    effective_day::text AS effective_day, quoted_at, basis, interval,
                    value_n::text AS value_n, value_d::text AS value_d,
                    quote_revision, delayed_seconds, fetched_at
             FROM public.byok_market_quotes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])
               AND is_current = true
               AND effective_day <= $2::date
               AND instrument = ANY($3::text[])
             ORDER BY scope_id, instrument, mic, currency, basis, source,
                      effective_day DESC, quote_revision DESC, quoted_at DESC, fetched_at DESC`,
            [scopeIds, today, instrumentList],
          )
        ).rows
      : [];

  const publicQuotesRows =
    instrumentList.length > 0
      ? (
          await tx.client.query<QuoteLookupRowDb>(
            `SELECT DISTINCT ON (instrument, mic, currency, basis, source)
                    source, table_number, license_tier, instrument, mic, currency,
                    effective_day::text AS effective_day, quoted_at, basis, interval,
                    value_n::text AS value_n, value_d::text AS value_d,
                    revision::integer AS quote_revision, delayed_seconds, fetched_at
             FROM public.market_quotes
             WHERE is_current = true
               AND effective_day <= $1::date
               AND instrument = ANY($2::text[])
             ORDER BY instrument, mic, currency, basis, source,
                      effective_day DESC, revision DESC, quoted_at DESC, fetched_at DESC`,
            [today, instrumentList],
          )
        ).rows
      : [];

  // Index winning quotes strictly by (scopeId, instrument, mic, currency, basis) + public index
  const bestByokByScopeSlot = new Map<string, CachedQuote>();
  for (const row of byokQuotesRows) {
    const q = mapQuoteRowToCached(row);
    const slot = `${row.scope_id}|${q.instrument}|${q.mic}|${q.currency}|${q.basis}`;
    const prev = bestByokByScopeSlot.get(slot) ?? null;
    const winner = selectPreferredSpotQuote(prev, q);
    if (winner) bestByokByScopeSlot.set(slot, winner);
  }

  const bestPublicBySlot = new Map<string, CachedQuote>();
  for (const row of publicQuotesRows) {
    const q = mapQuoteRowToCached(row);
    const slot = `${q.instrument}|${q.mic}|${q.currency}|${q.basis}`;
    const prev = bestPublicBySlot.get(slot) ?? null;
    const winner = selectPreferredSpotQuote(prev, q);
    if (winner) bestPublicBySlot.set(slot, winner);
  }

  const items: ValuationItemDto[] = holdings.map((h) => {
    const pubSlot = `${h.instrument}|${h.mic}|${h.currency}|${h.basis}`;
    const scopedSlot = `${h.scope.scope_id}|${pubSlot}`;
    const pubQuote = h.missingMic ? null : (bestPublicBySlot.get(pubSlot) ?? null);
    const scopedQuote = h.missingMic
      ? null
      : (bestByokByScopeSlot.get(scopedSlot) ?? null);
    const winner = selectPreferredSpotQuote(pubQuote, scopedQuote);

    const daysSinceUpdate = winner
      ? calendarDaysBetween(winner.effectiveDay, today)
      : null;
    const stale =
      winner === null ||
      (daysSinceUpdate !== null && daysSinceUpdate > STALE_VALUATION_DAYS);

    const requiredProvider = providerIdForMarketKind(h.marketKind);
    const autoAvailable =
      !h.missingMic &&
      (h.marketKind === "goldPL" ||
        (requiredProvider !== null && configuredSet.has(requiredProvider)));

    return {
      itemKey: h.itemKey,
      visibility: h.visibility,
      kind: h.kind,
      instrument: h.instrument,
      displayName: h.displayName,
      symbol: h.symbol,
      mic: h.mic,
      missingMic: h.missingMic,
      currency: h.currency,
      baseCurrency,
      unit: h.unit,
      openQtyDecimal: h.openQtyDecimal,
      latestPriceDecimal: winner ? formatRatioDecimal(winner.value) : null,
      latestPriceDay: winner ? winner.effectiveDay : null,
      latestSource: winner ? winner.source : null,
      daysSinceUpdate,
      stale,
      autoAvailable,
    };
  });

  // 7. Free sources summary (FX latest day + NBP Gold latest quote + wallets + bonds)
  let fxLatestDay: Day | null = null;
  if (fxForeignCurrencies.length > 0) {
    const directPairs = fxForeignCurrencies.map((c) => `${c}/${baseCurrency}`);
    const inversePairs = fxForeignCurrencies.map((c) => `${baseCurrency}/${c}`);
    const fxMaxRes = await tx.client.query<{ max_day: string | null }>(
      `SELECT MAX(effective_day)::text AS max_day
       FROM public.market_quotes
       WHERE interval = '1day'
         AND is_current = true
         AND effective_day <= $1::date
         AND source IN ('nbp:a', 'nbp:table_a', 'ecb:exr', 'ecb:fallback')
         AND (
           (upper(instrument) = ANY($2::text[]) AND currency = $3::text)
           OR (upper(instrument) = ANY($4::text[]) AND currency = ANY($5::text[]))
         )`,
      [today, directPairs, baseCurrency, inversePairs, fxForeignCurrencies],
    );
    const rawMax = fxMaxRes.rows[0]?.max_day;
    fxLatestDay = rawMax ? assertIsoDay(rawMax.slice(0, 10)) : null;
  }

  let bestGoldPl: CachedQuote | null =
    bestPublicBySlot.get("goldPL:XAU||PLN|fixing") ?? null;
  for (const s of scopes) {
    const scopedGold =
      bestByokByScopeSlot.get(`${s.scope_id}|goldPL:XAU||PLN|fixing`) ?? null;
    bestGoldPl = selectPreferredSpotQuote(bestGoldPl, scopedGold);
  }

  return {
    view,
    today,
    baseCurrency,
    workspaceCountry,
    canWrite,
    scopes,
    sharedScope,
    configuredByokProviders,
    holdings,
    items,
    freeSourcesSummary: {
      fxLatestDay,
      fxForeignCurrencies,
      goldPlLatestDay: bestGoldPl ? bestGoldPl.effectiveDay : null,
      goldPlPriceDecimal: bestGoldPl
        ? formatRatioDecimal(bestGoldPl.value)
        : null,
      activeWalletCount,
      activeBondCount,
    },
    skippedItemsCount,
  };
}

async function persistPublicFxQuotesWithWorker(
  workerPool: pg.Pool | undefined,
  quotes: readonly FxQuote[],
): Promise<number> {
  if (quotes.length === 0) {
    return 0;
  }
  if (!workerPool) {
    throw new DomainError(
      "Public market writer pool is unavailable; FX quotes cannot be persisted",
      { statusCode: 503, code: "PUBLIC_WRITER_UNAVAILABLE" },
    );
  }
  const client = await workerPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    for (const q of quotes) {
      await upsertMarketQuote(client, q);
    }
    await client.query("COMMIT");
    inTx = false;
    return quotes.length;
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

/**
 * Executes the non-transactional three-phase free market & optional on-chain
 * wallet refresh (Phase 1 short scoped read -> Phase 2 outbound NBP/ECB/Gold
 * & optional watch-only crypto wallet RPCs strictly outside DB locks -> Phase 3
 * short scoped persistence & wealth_days recompute), with per-user coalescing
 * and shared per-workspace 30s cooldown.
 */
export async function executeFreeValuationsRefresh(
  params: ExecuteFreeValuationsRefreshParams,
): Promise<PostRefreshFreeValuationsResponseDto> {
  const { ctx, runScoped, auditTarget, auditMeta } = params;
  const now = params.now ?? (() => new Date().toISOString());

  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Write access requires owner or member role",
      { code: "FORBIDDEN" },
    );
  }

  const effectiveView: View = params.view ?? "all";
  const coalesceKey = `${ctx.workspace_id}:${ctx.user_id}:${effectiveView}:${params.includeCryptoWallets ? "all" : "quotes"}`;
  const cooldownKey = ctx.workspace_id;
  const existingInFlight = inFlightFreeRefreshes.get(coalesceKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const wallNowMs = Date.now();
  const lastCompletedMs = freeRefreshLastCompletedAtMs.get(cooldownKey) ?? 0;
  const cooldownRemainingMs =
    lastCompletedMs + FREE_REFRESH_COOLDOWN_MS - wallNowMs;
  if (lastCompletedMs > 0 && cooldownRemainingMs > 0) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(cooldownRemainingMs / 1000),
    );
    const sharedScope = await runScoped((tx) =>
      resolveSharedScopeInTx(tx),
    ).catch(() => null);
    await emitValuationsAudit(auditTarget, {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.VALUATIONS_REFRESH_RUN,
      result: "denied",
      scope: sharedScope,
      ip: auditMeta.auditIp,
      userAgent: auditMeta.auditUserAgent,
      at: now(),
    });
    throw new TooManyRequestsError(
      "Free market refresh is on cooldown; please retry shortly",
      { retryAfterSeconds },
    );
  }

  const refreshPromise =
    (async (): Promise<PostRefreshFreeValuationsResponseDto> => {
      const nowIso = now();

      // Phase 1: short scoped read + DB-level RBAC check (commits & releases BEFORE any HTTP!)
      const preRead = await runScoped(async (tx) => {
        await assertWriterRole(tx);
        const snap = await loadVisibleValuationsSnapshotInTx(
          tx,
          ctx,
          effectiveView,
          nowIso,
          { includeQuotesAndFxSummary: false },
        );
        const scopeIds = snap.scopes.map((s) => s.scope_id);

        const walletsRes =
          params.includeCryptoWallets && scopeIds.length > 0
            ? await tx.client.query<{
                id: Id;
                scope_id: Id;
                visibility: Visibility;
                chain: CryptoChain;
                address: string;
                coingecko_id: string;
              }>(
                `SELECT id, scope_id, visibility, chain, address, coingecko_id
                 FROM public.crypto_addresses
                 WHERE workspace_id = app_rls.ctx_workspace_id()
                   AND scope_id = ANY($1::uuid[])
                   AND archived_at IS NULL
                 ORDER BY latest_observed_at ASC NULLS FIRST, created_at ASC, id ASC
                 LIMIT $2::integer`,
                [scopeIds, FREE_WALLET_MAX_COUNT],
              )
            : { rows: [] };

        const hasXauLotsRes =
          scopeIds.length > 0
            ? await tx.client.query<{ scope_id: Id }>(
                `SELECT DISTINCT scope_id
                 FROM public.metal_lots
                 WHERE workspace_id = app_rls.ctx_workspace_id()
                   AND scope_id = ANY($1::uuid[])
                   AND metal_code = 'XAU'
                   AND archived_at IS NULL`,
                [scopeIds],
              )
            : { rows: [] };

        return {
          today: snap.today,
          baseCurrency: snap.baseCurrency,
          workspaceCountry: snap.workspaceCountry,
          scopes: snap.scopes,
          sharedScope: snap.sharedScope,
          fxForeignCurrencies: snap.freeSourcesSummary.fxForeignCurrencies,
          activeBondCount: snap.freeSourcesSummary.activeBondCount,
          wallets: walletsRes.rows,
          xauScopeIds: new Set<Id>(
            hasXauLotsRes.rows.map((r) => r.scope_id),
          ),
        };
      });

      const deadlineAtMs = Date.now() + REFRESH_TOTAL_DEADLINE_MS;
      const remainingMs = () => Math.max(0, deadlineAtMs - Date.now());
      const fromDay = subtractDays(preRead.today, FREE_FX_LOOKBACK_DAYS);

      // 2a. FX Refresh (NBP Table A + ECB EXR via workerPool writer, strictly outside app DB tx!)
      const currenciesAttempted = [...preRead.fxForeignCurrencies];
      const currenciesRefreshed: string[] = [];
      let fxQuotesSaved = 0;
      let fxLatestDay: Day | null = null;
      let fxEarliestDirtyDay: Day | null = null;
      const fxErrors: string[] = [];

      if (currenciesAttempted.length > 0) {
        if (!params.workerPool) {
          fxErrors.push(
            "Public market writer pool is unavailable; FX quotes cannot be persisted",
          );
        } else {
          const preferNbp =
            preRead.workspaceCountry === "PL" ||
            preRead.baseCurrency === "PLN";

          for (const fromCcy of currenciesAttempted) {
            const rem = remainingMs();
            if (rem < 500) {
              fxErrors.push("Deadline reached before refreshing all FX pairs");
              break;
            }
            const callTimeoutMs = Math.min(8_000, rem);
            const nbpProvider =
              params.fxOptions?.nbpProvider ??
              new NbpTableAProvider({
                ...(params.marketDispatcher
                  ? { dispatcher: params.marketDispatcher }
                  : {}),
                timeoutMs: callTimeoutMs,
                now,
              });
            const ecbProvider =
              params.fxOptions?.ecbProvider ??
              new EcbExrProvider({
                ...(params.marketDispatcher
                  ? { dispatcher: params.marketDispatcher }
                  : {}),
                timeoutMs: callTimeoutMs,
                now,
              });

            const providerChain = preferNbp
              ? [
                  { provider: nbpProvider, fallbackSource: undefined },
                  {
                    provider: ecbProvider,
                    fallbackSource: ECB_FALLBACK_SOURCE,
                  },
                ]
              : [
                  { provider: ecbProvider, fallbackSource: undefined },
                  { provider: nbpProvider, fallbackSource: undefined },
                ];

            let fetchedQuotes: FxQuote[] = [];
            let lastPairErr: unknown = null;
            for (const step of providerChain) {
              try {
                const rawList = await step.provider.history(
                  fromCcy,
                  preRead.baseCurrency,
                  fromDay,
                  preRead.today,
                );
                if (rawList.length > 0) {
                  fetchedQuotes = rawList.map((q) => {
                    const maybeFx = q as Partial<FxQuote>;
                    return {
                      instrument: q.instrument,
                      currency: normalizeCurrency(q.currency),
                      value: q.value,
                      at: q.at,
                      source: step.fallbackSource ?? q.source,
                      basis: q.basis,
                      effectiveDay: assertIsoDay(
                        maybeFx.effectiveDay ?? q.at.slice(0, 10),
                      ),
                      tableNumber: maybeFx.tableNumber ?? null,
                    };
                  });
                  break;
                }
              } catch (err) {
                lastPairErr = err;
              }
            }

            if (fetchedQuotes.length > 0) {
              try {
                const persistedCount = await persistPublicFxQuotesWithWorker(
                  params.workerPool,
                  fetchedQuotes,
                );
                fxQuotesSaved += persistedCount;
                currenciesRefreshed.push(fromCcy);
                for (const q of fetchedQuotes) {
                  if (fxLatestDay === null || q.effectiveDay > fxLatestDay) {
                    fxLatestDay = q.effectiveDay;
                  }
                  if (
                    fxEarliestDirtyDay === null ||
                    q.effectiveDay < fxEarliestDirtyDay
                  ) {
                    fxEarliestDirtyDay = q.effectiveDay;
                  }
                }
              } catch (err) {
                fxErrors.push(sanitizeMarketErrorText(err, 160));
              }
            } else if (lastPairErr !== null) {
              fxErrors.push(sanitizeMarketErrorText(lastPairErr, 160));
            }
          }
        }
      }

      const fxStatus: PostRefreshFreeValuationsResponseDto["fx"]["status"] =
        currenciesAttempted.length === 0
          ? "skipped"
          : currenciesRefreshed.length === currenciesAttempted.length
            ? "ok"
            : currenciesRefreshed.length > 0
              ? "partial"
              : "error";

      // 2b. NBP Gold PLN/g (`goldPL:XAU`)
      const shouldFetchGoldPl =
        preRead.workspaceCountry === "PL" ||
        preRead.baseCurrency === "PLN" ||
        preRead.xauScopeIds.size > 0;
      let goldStatus: PostRefreshFreeValuationsResponseDto["goldPl"]["status"] =
        "skipped";
      let goldLatestDay: Day | null = null;
      let goldPriceDecimal: string | null = null;
      let goldErrorMessage: string | null = null;
      let goldEarliestDirtyDay: Day | null = null;

      if (shouldFetchGoldPl) {
        const rem = remainingMs();
        if (!params.workerPool) {
          goldStatus = "error";
          goldErrorMessage =
            "Public market writer pool is unavailable; NBP Gold quote cannot be persisted";
        } else if (rem < 500) {
          goldStatus = "error";
          goldErrorMessage = "Deadline reached before refreshing NBP Gold";
        } else {
          try {
            const goldTimeoutMs = Math.min(8_000, rem);
            const goldProvider =
              params.quoteProviders?.goldPL ??
              new NbpGoldProvider({
                ...(params.marketDispatcher
                  ? { dispatcher: params.marketDispatcher }
                  : {}),
                timeoutMs: goldTimeoutMs,
              });
            const goldRes = await quotesWithMeta(
              goldProvider,
              "goldPL:XAU",
              "PLN",
              fromDay,
              preRead.today,
              {
                ...(params.scopePool ? { db: params.scopePool } : {}),
                writerDb: params.workerPool,
                mic: "",
                basis: "fixing",
                source: "nbp:gold",
                licenseTier: "public",
                forceRefresh: true,
                onEntitlementDenied: "return",
                maxWaitMs: goldTimeoutMs,
                leaseTtlMs: goldTimeoutMs,
                now,
              },
            );
            if (goldRes.quotes.length > 0) {
              const latest = goldRes.quotes[goldRes.quotes.length - 1]!;
              goldStatus = "ok";
              goldLatestDay = latest.effectiveDay;
              goldPriceDecimal = formatRatioDecimal(latest.value);
              goldEarliestDirtyDay = goldRes.quotes[0]!.effectiveDay;
            } else {
              goldStatus = "error";
              goldErrorMessage = "NBP Gold returned no observations";
            }
          } catch (err) {
            goldStatus = "error";
            goldErrorMessage = sanitizeMarketErrorText(err, 200);
          }
        }
      }

      // 2c. Watch-only on-chain crypto wallets (up to 20, concurrency cap 3, 8s timeout, strictly outside DB tx!)
      interface FetchedWalletObservation {
        readonly wallet: (typeof preRead.wallets)[number];
        readonly balance: WalletBalanceResult | null;
        readonly errorCode: string | null;
        readonly errorMessage: string | null;
      }

      const walletFetches: FetchedWalletObservation[] =
        params.includeCryptoWallets && preRead.wallets.length > 0
          ? await mapWithConcurrencyLimit(
              preRead.wallets,
              FREE_WALLET_CONCURRENCY_CAP,
              async (wallet): Promise<FetchedWalletObservation> => {
                const rem = remainingMs();
                if (rem < 500) {
                  return {
                    wallet,
                    balance: null,
                    errorCode: "DEADLINE_EXCEEDED",
                    errorMessage:
                      "Refresh deadline reached before checking wallet",
                  };
                }
                try {
                  const validated = assertPublicCryptoAddress(
                    wallet.chain,
                    wallet.address,
                  );
                  const balance = await currentBalance(
                    validated.chain,
                    validated.address,
                    {
                      ...params.walletOptions,
                      ...(params.marketDispatcher &&
                      !params.walletOptions?.dispatcher
                        ? { dispatcher: params.marketDispatcher }
                        : {}),
                      timeoutMs: Math.min(FREE_WALLET_TIMEOUT_MS, rem),
                      now,
                    },
                  );
                  return {
                    wallet,
                    balance,
                    errorCode: null,
                    errorMessage: null,
                  };
                } catch (err) {
                  const code =
                    err instanceof DomainError
                      ? err.code
                      : "WALLET_RPC_ERROR";
                  const safeMsg = maskCryptoSecretsInText(
                    sanitizeMarketErrorText(err, 200),
                  );
                  return {
                    wallet,
                    balance: null,
                    errorCode: code,
                    errorMessage: safeMsg,
                  };
                }
              },
            )
          : [];

      // Phase 3: Short scoped DB persistence for fetched wallet observations & wealth_days recompute
      const walletResults: RefreshFreeWalletItemResultDto[] = [];
      const dirtyDayByScopeId = new Map<
        Id,
        { readonly scope: Scope; dirtyDay: Day }
      >();

      const markScopeDirty = (scope: Scope, day: Day) => {
        const existing = dirtyDayByScopeId.get(scope.scope_id);
        if (!existing) {
          dirtyDayByScopeId.set(scope.scope_id, { scope, dirtyDay: day });
        } else if (day < existing.dirtyDay) {
          existing.dirtyDay = day;
        }
      };

      let walletsRefreshed = 0;
      let walletsFailed = 0;

      for (const fetched of walletFetches) {
        if (!fetched.balance) {
          walletsFailed += 1;
          walletResults.push({
            addressId: fetched.wallet.id,
            visibility: fetched.wallet.visibility,
            chain: fetched.wallet.chain,
            coingeckoId: fetched.wallet.coingecko_id,
            status: "failed",
            observedAt: null,
            errorCode: fetched.errorCode,
            errorMessage: fetched.errorMessage,
          });
          continue;
        }
        try {
          const recorded = await runScoped((tx) =>
            recordWalletBalanceObservationInTx(tx, {
              addressId: fetched.wallet.id,
              balance: fetched.balance!,
              nowIso: now(),
              includeAllObservations: false,
            }),
          );
          walletsRefreshed += 1;
          markScopeDirty(recorded.scope, recorded.observedDay);
          walletResults.push({
            addressId: fetched.wallet.id,
            visibility: fetched.wallet.visibility,
            chain: fetched.wallet.chain,
            coingeckoId: fetched.wallet.coingecko_id,
            status: "ok",
            observedAt: recorded.observation.observedAt,
            errorCode: null,
            errorMessage: null,
          });
        } catch (err) {
          walletsFailed += 1;
          walletResults.push({
            addressId: fetched.wallet.id,
            visibility: fetched.wallet.visibility,
            chain: fetched.wallet.chain,
            coingeckoId: fetched.wallet.coingecko_id,
            status: "failed",
            observedAt: null,
            errorCode:
              err instanceof DomainError ? err.code : "WALLET_SAVE_ERROR",
            errorMessage: maskCryptoSecretsInText(
              sanitizeMarketErrorText(err, 200),
            ),
          });
        }
      }

      if (fxQuotesSaved > 0 && fxEarliestDirtyDay !== null) {
        for (const sc of preRead.scopes) {
          markScopeDirty(sc, fxEarliestDirtyDay);
        }
      }
      if (goldStatus === "ok" && goldEarliestDirtyDay !== null) {
        for (const sc of preRead.scopes) {
          if (preRead.xauScopeIds.has(sc.scope_id)) {
            markScopeDirty(sc, goldEarliestDirtyDay);
          }
        }
      }

      let recomputedScopes = 0;
      for (const entry of dirtyDayByScopeId.values()) {
        await runScoped(async (tx) => {
          await ensureAndPublishScopeWealth(
            tx,
            ctx,
            entry.scope,
            entry.dirtyDay,
            preRead.today,
            { now },
          );
        });
        recomputedScopes += 1;
      }

      const walletsStatus: PostRefreshFreeValuationsResponseDto["wallets"]["status"] =
        preRead.wallets.length === 0
          ? "skipped"
          : walletsFailed === 0
            ? "ok"
            : walletsRefreshed > 0
              ? "partial"
              : "error";

      const sectionStatuses = [fxStatus, goldStatus, walletsStatus].filter(
        (s) => s !== "skipped",
      );
      const anyErrorOrPartial = sectionStatuses.some(
        (s) => s === "error" || s === "partial",
      );
      const anyOkOrPartial = sectionStatuses.some(
        (s) => s === "ok" || s === "partial",
      );
      const overallStatus: PostRefreshFreeValuationsResponseDto["overallStatus"] =
        !anyErrorOrPartial
          ? "ok"
          : anyOkOrPartial
            ? "partial"
            : "error";

      freeRefreshLastCompletedAtMs.set(cooldownKey, Date.now());

      const refreshedAt = now();
      await emitValuationsAudit(auditTarget, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.VALUATIONS_REFRESH_RUN,
        result: overallStatus === "error" ? "error" : "success",
        scope: preRead.sharedScope,
        ip: auditMeta.auditIp,
        userAgent: auditMeta.auditUserAgent,
        at: refreshedAt,
      });

      return {
        refreshedAt,
        overallStatus,
        fx: {
          status: fxStatus,
          currenciesAttempted,
          currenciesRefreshed,
          quotesSaved: fxQuotesSaved,
          latestDay: fxLatestDay,
          errorMessage: fxErrors.length > 0 ? fxErrors[0]! : null,
        },
        goldPl: {
          status: goldStatus,
          latestDay: goldLatestDay,
          priceDecimal: goldPriceDecimal,
          errorMessage: goldErrorMessage,
        },
        wallets: {
          status: walletsStatus,
          attemptedCount: preRead.wallets.length,
          refreshedCount: walletsRefreshed,
          failedCount: walletsFailed,
          results: walletResults,
        },
        bonds: {
          status: "local_computed",
          activeCount: preRead.activeBondCount,
        },
        recomputedScopes,
      };
    })();

  inFlightFreeRefreshes.set(coalesceKey, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    if (inFlightFreeRefreshes.get(coalesceKey) === refreshPromise) {
      inFlightFreeRefreshes.delete(coalesceKey);
    }
  }
}

export function registerValuationRoutes(
  app: FastifyInstance,
  options: RegisterValuationRoutesOptions = {},
): void {
  const auditTarget = {
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled ?? Boolean(options.auditDb),
  };
  const now = options.now ?? (() => new Date().toISOString());

  // 1. GET /api/v1/valuations/items?view=mine|ours|all
  registerV1Route<
    unknown,
    GetValuationItemsQueryDto,
    unknown,
    GetValuationItemsResponseDto
  >(app, {
    method: "GET",
    path: "/valuations/items",
    scope: "read:accounts",
    summary:
      "List active priced holdings per scope visibility with latest price provenance, staleness, and free data source status",
    tags: ["investments"],
    querySchema: GetValuationItemsQuerySchema,
    responseSchema: GetValuationItemsResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const nowIso = now();
      const snapshot = await runScoped((tx) =>
        loadVisibleValuationsSnapshotInTx(tx, ctx, query.view, nowIso),
      );
      return {
        statusCode: 200,
        body: {
          view: snapshot.view,
          today: snapshot.today,
          baseCurrency: snapshot.baseCurrency,
          items: snapshot.items,
          freeSourcesSummary: snapshot.freeSourcesSummary,
          configuredByokProviders: snapshot.configuredByokProviders,
          skippedItemsCount: snapshot.skippedItemsCount,
          canWrite: snapshot.canWrite,
        },
      };
    },
  });

  // 2. POST /api/v1/valuations/batch (idempotent via Idempotency-Key, scope-partitioned atomic write + wealth_days recompute)
  registerV1Route<
    unknown,
    unknown,
    PostValuationsBatchBodyDto,
    PostValuationsBatchResponseDto
  >(app, {
    method: "POST",
    path: "/valuations/batch",
    scope: "write:accounts",
    idempotent: true,
    summary:
      "Atomically record scope-isolated manual batch valuations and recompute affected daily wealth history",
    tags: ["investments"],
    bodySchema: PostValuationsBatchBodySchema,
    responseSchema: PostValuationsBatchResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      await assertWriterRole(tx!);
      const nowIso = now();
      if (body.entries.length < 1 || body.entries.length > MAX_BATCH_ENTRIES) {
        throw badRequestError(
          `Batch valuations require between 1 and ${MAX_BATCH_ENTRIES} entries (received ${body.entries.length})`,
          "INVALID_BATCH_SIZE",
        );
      }
      const valuationDay = assertIsoDay(body.valuationDay);

      const wsRes = await tx!.client.query<{ timezone: string }>(
        `SELECT timezone
         FROM public.workspaces
         WHERE id = app_rls.ctx_workspace_id()
         LIMIT 1`,
      );
      const today = getTodayInTimeZone(
        wsRes.rows[0]?.timezone ?? "UTC",
        new Date(nowIso),
      );
      if (valuationDay > today) {
        throw badRequestError(
          `valuationDay (${valuationDay}) cannot be in the future (today is ${today})`,
          "FUTURE_VALUATION_DAY",
        );
      }

      const seenCanonicalKeys = new Set<string>();
      const entriesByVisibility = new Map<Visibility, ScopedManualQuoteInput[]>();
      const quotedAt: Instant = `${valuationDay}T17:00:00.000Z`;

      for (const entry of body.entries) {
        let currency: SupportedCurrency;
        try {
          currency = normalizeCurrency(entry.currency);
        } catch (err) {
          throw badRequestError(
            `Unsupported currency "${entry.currency}"`,
            "INVALID_CURRENCY",
            err,
          );
        }
        const value = parseBatchPriceDecimalToRatio(entry.priceDecimal);
        const { canonicalInstrument, mic, basis } =
          resolveBatchEntryCanonicalKey({
            kind: entry.kind,
            instrument: entry.instrument,
            ...(entry.mic !== undefined ? { mic: entry.mic } : {}),
            currency,
          });

        const dedupeKey = `${entry.visibility}|${canonicalInstrument}|${mic}|${currency}`;
        if (seenCanonicalKeys.has(dedupeKey)) {
          throw badRequestError(
            `Duplicate valuation entry for (${entry.visibility}, ${canonicalInstrument}, ${mic || "-"}, ${currency})`,
            "DUPLICATE_VALUATION_ENTRY",
          );
        }
        seenCanonicalKeys.add(dedupeKey);

        let list = entriesByVisibility.get(entry.visibility);
        if (!list) {
          list = [];
          entriesByVisibility.set(entry.visibility, list);
        }
        list.push({
          day: valuationDay,
          instrument: canonicalInstrument,
          mic,
          currency,
          value,
          basis,
          quotedAt,
        });
      }

      let savedCount = 0;
      let unchangedCount = 0;
      let supersededCount = 0;
      const allQuotes: MarketQuoteDto[] = [];
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);

      for (const visibility of ["private", "shared"] as const) {
        const rows = entriesByVisibility.get(visibility);
        if (!rows || rows.length === 0) continue;

        const targetScope = await resolveTargetScope(tx!, ctx, visibility);
        const persisted = await upsertScopedManualQuotes(tx!, targetScope, rows, {
          source: MANUAL_ENTRY_QUOTE_SOURCE,
          byokKeyFingerprint: MANUAL_ENTRY_KEY_FINGERPRINT,
          nowIso,
        });
        savedCount += persisted.savedCount;
        unchangedCount += persisted.unchangedCount;
        supersededCount += persisted.supersededCount;
        allQuotes.push(...persisted.quotes);

        await ensureAndPublishScopeWealth(
          tx!,
          ctx,
          targetScope,
          valuationDay,
          today,
          { now },
        );

        schedulePortfolioAudit(
          tx!,
          {
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            auditEnabled: auditTarget.auditEnabled,
            auditIp,
            auditUserAgent,
          },
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.VALUATIONS_BATCH_SAVE,
            result: "success",
            scope: targetScope,
          },
        );
      }

      return {
        statusCode: 200,
        body: {
          valuationDay,
          savedCount,
          unchangedCount,
          supersededCount,
          quotes: allQuotes,
        },
      };
    },
  });

  // 3. POST /api/v1/valuations/refresh-free (non-transactional outbound HTTP, coalescing, 1/30s cooldown, 25s deadline)
  registerV1Route<
    unknown,
    unknown,
    PostRefreshFreeValuationsBodyDto,
    PostRefreshFreeValuationsResponseDto
  >(app, {
    method: "POST",
    path: "/valuations/refresh-free",
    scope: "write:accounts",
    idempotent: false,
    summary:
      "Refresh zero-key free official market and on-chain wallet sources (NBP/ECB FX, NBP Gold, watch-only crypto wallets) outside DB transactions",
    tags: ["investments"],
    bodySchema: PostRefreshFreeValuationsBodySchema,
    responseSchema: PostRefreshFreeValuationsResponseSchema,
    handler: async ({ request, ctx, withScope: runScoped }) => {
      const meta = getRequestAuditMeta(request);
      const result = await executeFreeValuationsRefresh({
        ctx,
        runScoped,
        ...(options.scopePool ? { scopePool: options.scopePool } : {}),
        ...(options.workerPool ? { workerPool: options.workerPool } : {}),
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        ...(options.quoteProviders
          ? { quoteProviders: options.quoteProviders }
          : {}),
        ...(options.marketDispatcher
          ? { marketDispatcher: options.marketDispatcher }
          : {}),
        ...(options.walletOptions
          ? { walletOptions: options.walletOptions }
          : {}),
        includeCryptoWallets: true,
        auditTarget,
        auditMeta: meta,
        now,
      });
      return { statusCode: 200, body: result };
    },
  });

  // 4. POST /api/v1/valuations/refresh-byok (allowlisted holdings only, non-transactional HTTP, '1day' persistence + wealth_days recompute)
  registerV1Route<
    unknown,
    unknown,
    PostRefreshByokValuationsBodyDto,
    PostRefreshByokValuationsResponseDto
  >(app, {
    method: "POST",
    path: "/valuations/refresh-byok",
    scope: "write:accounts",
    idempotent: false,
    summary:
      "Refresh allowlisted active holdings using configured workspace BYOK market keys into per-holding scoped quote storage",
    tags: ["investments"],
    bodySchema: PostRefreshByokValuationsBodySchema,
    responseSchema: PostRefreshByokValuationsResponseSchema,
    handler: async ({ request, ctx, body, withScope: runScoped }) => {
      const meta = getRequestAuditMeta(request);
      if (ctx.role !== "owner" && ctx.role !== "member") {
        throw new ForbiddenError(
          "Write access requires owner or member role",
          { code: "FORBIDDEN" },
        );
      }

      const normalizedView = body.view ?? "all";
      const requestedSig = (body.items ?? [])
        .map((i) => `${i.visibility}:${i.instrument.trim().toLowerCase()}`)
        .sort()
        .join(",");
      const coalesceKey = `${ctx.workspace_id}:${ctx.user_id}:${normalizedView}:${requestedSig}`;
      const existingInFlight = inFlightByokRefreshes.get(coalesceKey);
      if (existingInFlight) {
        const result = await existingInFlight;
        return { statusCode: 200, body: result };
      }

      const byokPromise =
        (async (): Promise<PostRefreshByokValuationsResponseDto> => {
          const nowIso = now();

          // Phase 1: short scoped read + DB-level RBAC + strict allowlist check (commits & releases BEFORE any HTTP!)
          const preRead = await runScoped(async (tx) => {
            await assertWriterRole(tx);
            const snap = await loadVisibleValuationsSnapshotInTx(
              tx,
              ctx,
              body.view,
              nowIso,
              { includeQuotesAndFxSummary: false },
            );

            let selectedHoldings: InternalHoldingEntry[];
            if (body.items !== undefined) {
              const matched: InternalHoldingEntry[] = [];
              const seenKeys = new Set<string>();
              for (const reqItem of body.items) {
                const reqInst = reqItem.instrument.trim();
                assertNoCardSecretsInText(reqInst, "refresh-byok instrument");
                const found = snap.holdings.filter(
                  (h) =>
                    h.visibility === reqItem.visibility &&
                    (h.instrument === reqInst ||
                      h.instrument.toLowerCase() === reqInst.toLowerCase()),
                );
                if (found.length === 0) {
                  throw badRequestError(
                    `Instrument "${reqInst}" (${reqItem.visibility}) is not an active holding in your visible scopes`,
                    "INSTRUMENT_NOT_HELD",
                  );
                }
                for (const h of found) {
                  if (!seenKeys.has(h.itemKey)) {
                    seenKeys.add(h.itemKey);
                    matched.push(h);
                  }
                }
              }
              selectedHoldings = matched.slice(0, BYOK_MAX_ITEMS);
            } else {
              selectedHoldings = snap.holdings
                .filter((h) => h.marketKind !== "goldPL")
                .slice(0, BYOK_MAX_ITEMS);
            }

            return {
              view: snap.view,
              today: snap.today,
              sharedScope: snap.sharedScope,
              targets: selectedHoldings,
            };
          });

          const wallNowMs = Date.now();
          const windowStart = wallNowMs - BYOK_RATE_WINDOW_MS;
          const recentCalls = (
            byokRefreshRateTimestamps.get(ctx.workspace_id) ?? []
          ).filter((ts) => ts > windowStart);
          if (recentCalls.length >= BYOK_MAX_CALLS_PER_WINDOW) {
            const oldestMs = recentCalls[0] ?? wallNowMs;
            const retryAfterSeconds = Math.max(
              1,
              Math.ceil((oldestMs + BYOK_RATE_WINDOW_MS - wallNowMs) / 1000),
            );
            byokRefreshRateTimestamps.set(ctx.workspace_id, recentCalls);
            await emitValuationsAudit(auditTarget, {
              actor: ctx.user_id,
              action: AUDIT_ACTIONS.VALUATIONS_REFRESH_RUN,
              result: "denied",
              scope: preRead.sharedScope,
              ip: meta.auditIp,
              userAgent: meta.auditUserAgent,
              at: now(),
            });
            throw new TooManyRequestsError(
              "Too many BYOK valuation refresh requests; retry shortly",
              { retryAfterSeconds },
            );
          }
          recentCalls.push(wallNowMs);
          byokRefreshRateTimestamps.set(ctx.workspace_id, recentCalls);

          const deadlineAtMs = Date.now() + REFRESH_TOTAL_DEADLINE_MS;
          const remainingMs = () => Math.max(0, deadlineAtMs - Date.now());
          const lookbackDay = subtractDays(preRead.today, BYOK_LOOKBACK_DAYS);

          let refreshedCount = 0;
          let skippedNoKeyCount = 0;
          let entitlementLimitedCount = 0;
          let rateLimitedCount = 0;
          let failedCount = 0;
          const results: RefreshByokItemResultDto[] = [];
          const affectedScopes = new Map<
            Id,
            { readonly scope: Scope; earliestDay: Day }
          >();

          for (const target of preRead.targets) {
            if (target.missingMic) {
              failedCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "missing_mic",
                latestPriceDecimal: null,
                latestPriceDay: null,
                source: null,
                errorCode: "MISSING_MIC",
                errorMessage:
                  "Exchange MIC is required before refreshing quotes automatically",
              });
              continue;
            }

            const remBeforeResolve = remainingMs();
            if (remBeforeResolve < 500) {
              failedCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "deadline_exceeded",
                latestPriceDecimal: null,
                latestPriceDay: null,
                source: null,
                errorCode: "DEADLINE_EXCEEDED",
                errorMessage:
                  "Total refresh deadline reached before processing this holding",
              });
              continue;
            }

            const providerId = providerIdForMarketKind(target.marketKind);
            const providerCooldownKey = providerId
              ? `${ctx.workspace_id}:${providerId}`
              : null;
            if (
              providerCooldownKey &&
              (byokProviderCooldownUntilMs.get(providerCooldownKey) ?? 0) >
                Date.now()
            ) {
              rateLimitedCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "rate_limited",
                latestPriceDecimal: null,
                latestPriceDay: null,
                source: null,
                errorCode: "RATE_LIMITED",
                errorMessage:
                  "Provider rate-limit cooldown is active; skipped remaining calls",
              });
              continue;
            }

            const resolveTimeoutMs = Math.min(8_000, remBeforeResolve);
            // Resolve provider strictly inside target.scope (credentials decrypted in shared scope; quotes stored in target.scope!)
            const resolved = await resolveWorkspaceMarketProvider({
              kind: target.marketKind,
              runScoped,
              ctx,
              quoteScope: target.scope,
              keyring: options.keyring,
              injectedProviders: options.quoteProviders,
              dispatcher: options.marketDispatcher,
              timeoutMs: resolveTimeoutMs,
              now,
            });

            if (resolved.source === "default" && target.marketKind !== "goldPL") {
              skippedNoKeyCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "skipped_no_key",
                latestPriceDecimal: null,
                latestPriceDay: null,
                source: null,
                errorCode: "NO_BYOK_KEY",
                errorMessage:
                  "No BYOK API key configured for this market data provider",
              });
              continue;
            }

            if (!resolved.byok && !options.workerPool) {
              failedCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "failed",
                latestPriceDecimal: null,
                latestPriceDay: null,
                source: null,
                errorCode: "PUBLIC_WRITER_UNAVAILABLE",
                errorMessage:
                  "Public market writer pool is unavailable; quote cannot be persisted",
              });
              continue;
            }

            const remBeforeCall = remainingMs();
            if (remBeforeCall < 500) {
              failedCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "deadline_exceeded",
                latestPriceDecimal: null,
                latestPriceDay: null,
                source: null,
                errorCode: "DEADLINE_EXCEEDED",
                errorMessage:
                  "Total refresh deadline reached before processing this holding",
              });
              continue;
            }
            const callCapMs = Math.min(8_000, remBeforeCall);

            try {
              // Strictly outside any DB tx! Persists interval='1day' directly into holding's scope!
              const seriesRes = await quotesWithMeta(
                resolved.provider,
                target.instrument,
                target.currency,
                lookbackDay,
                preRead.today,
                {
                  ...(resolved.byok
                    ? {
                        byok: resolved.byok,
                        licenseTier: resolved.byok.licenseTier ?? "byok",
                      }
                    : {
                        ...(options.scopePool ? { db: options.scopePool } : {}),
                        writerDb: options.workerPool ?? null,
                      }),
                  mic: target.mic,
                  basis: target.basis,
                  forceRefresh: true,
                  onEntitlementDenied: "return",
                  maxWaitMs: callCapMs,
                  leaseTtlMs: callCapMs,
                  now,
                },
              );

              if (seriesRes.entitlementMissing) {
                entitlementLimitedCount += 1;
                results.push({
                  itemKey: target.itemKey,
                  visibility: target.visibility,
                  kind: target.kind,
                  instrument: target.instrument,
                  mic: target.mic,
                  currency: target.currency,
                  status: "entitlement_not_in_plan",
                  latestPriceDecimal: null,
                  latestPriceDay: null,
                  source: null,
                  errorCode: "ENTITLEMENT_NOT_IN_PLAN",
                  errorMessage:
                    seriesRes.entitlementError ??
                    "Instrument exchange is not included in current API plan",
                });
                continue;
              }

              if (seriesRes.quotes.length === 0) {
                failedCount += 1;
                results.push({
                  itemKey: target.itemKey,
                  visibility: target.visibility,
                  kind: target.kind,
                  instrument: target.instrument,
                  mic: target.mic,
                  currency: target.currency,
                  status: "failed",
                  latestPriceDecimal: null,
                  latestPriceDay: null,
                  source: null,
                  errorCode: "NO_QUOTES_RETURNED",
                  errorMessage: "Provider returned no daily quotes in lookback window",
                });
                continue;
              }

              const latest = seriesRes.quotes[seriesRes.quotes.length - 1]!;
              const earliest = seriesRes.quotes[0]!;
              refreshedCount += 1;
              results.push({
                itemKey: target.itemKey,
                visibility: target.visibility,
                kind: target.kind,
                instrument: target.instrument,
                mic: target.mic,
                currency: target.currency,
                status: "refreshed",
                latestPriceDecimal: formatRatioDecimal(latest.value),
                latestPriceDay: latest.effectiveDay,
                source: latest.source,
                errorCode: null,
                errorMessage: null,
              });

              const existingScope = affectedScopes.get(target.scope.scope_id);
              if (!existingScope) {
                affectedScopes.set(target.scope.scope_id, {
                  scope: target.scope,
                  earliestDay: earliest.effectiveDay,
                });
              } else if (earliest.effectiveDay < existingScope.earliestDay) {
                existingScope.earliestDay = earliest.effectiveDay;
              }
            } catch (err) {
              if (err instanceof MarketEntitlementError) {
                entitlementLimitedCount += 1;
                results.push({
                  itemKey: target.itemKey,
                  visibility: target.visibility,
                  kind: target.kind,
                  instrument: target.instrument,
                  mic: target.mic,
                  currency: target.currency,
                  status: "entitlement_not_in_plan",
                  latestPriceDecimal: null,
                  latestPriceDay: null,
                  source: null,
                  errorCode: "ENTITLEMENT_NOT_IN_PLAN",
                  errorMessage: sanitizeMarketErrorText(err, 256),
                });
              } else if (err instanceof MarketRateLimitError) {
                rateLimitedCount += 1;
                if (providerCooldownKey) {
                  const cooldownSec = Math.max(
                    1,
                    Math.min(
                      BYOK_MAX_429_COOLDOWN_SECONDS,
                      err.retryAfterSeconds ?? BYOK_DEFAULT_429_COOLDOWN_SECONDS,
                    ),
                  );
                  byokProviderCooldownUntilMs.set(
                    providerCooldownKey,
                    Date.now() + cooldownSec * 1000,
                  );
                }
                results.push({
                  itemKey: target.itemKey,
                  visibility: target.visibility,
                  kind: target.kind,
                  instrument: target.instrument,
                  mic: target.mic,
                  currency: target.currency,
                  status: "rate_limited",
                  latestPriceDecimal: null,
                  latestPriceDay: null,
                  source: null,
                  errorCode: "RATE_LIMITED",
                  errorMessage: sanitizeMarketErrorText(err, 256),
                });
              } else if (err instanceof MarketTimeoutError) {
                failedCount += 1;
                results.push({
                  itemKey: target.itemKey,
                  visibility: target.visibility,
                  kind: target.kind,
                  instrument: target.instrument,
                  mic: target.mic,
                  currency: target.currency,
                  status: "failed",
                  latestPriceDecimal: null,
                  latestPriceDay: null,
                  source: null,
                  errorCode: "TIMEOUT",
                  errorMessage: sanitizeMarketErrorText(err, 256),
                });
              } else {
                failedCount += 1;
                results.push({
                  itemKey: target.itemKey,
                  visibility: target.visibility,
                  kind: target.kind,
                  instrument: target.instrument,
                  mic: target.mic,
                  currency: target.currency,
                  status: "failed",
                  latestPriceDecimal: null,
                  latestPriceDay: null,
                  source: null,
                  errorCode:
                    err instanceof DomainError ? err.code : "PROVIDER_ERROR",
                  errorMessage: sanitizeMarketErrorText(err, 256),
                });
              }
            }
          }

          // Phase 3: Recompute & publish wealth_days for each affected scope strictly AFTER HTTP completes
          let recomputedScopes = 0;
          for (const entry of affectedScopes.values()) {
            await runScoped(async (tx) => {
              await ensureAndPublishScopeWealth(
                tx,
                ctx,
                entry.scope,
                entry.earliestDay,
                preRead.today,
                { now },
              );
            });
            recomputedScopes += 1;
          }

          const refreshedAt = now();
          await emitValuationsAudit(auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.VALUATIONS_REFRESH_RUN,
            result:
              refreshedCount > 0 || (failedCount === 0 && rateLimitedCount === 0)
                ? "success"
                : "error",
            scope: preRead.sharedScope,
            ip: meta.auditIp,
            userAgent: meta.auditUserAgent,
            at: refreshedAt,
          });

          return {
            refreshedAt,
            refreshedCount,
            skippedNoKeyCount,
            entitlementLimitedCount,
            rateLimitedCount,
            failedCount,
            recomputedScopes,
            results,
          };
        })();

      inFlightByokRefreshes.set(coalesceKey, byokPromise);
      try {
        const result = await byokPromise;
        return { statusCode: 200, body: result };
      } finally {
        if (inFlightByokRefreshes.get(coalesceKey) === byokPromise) {
          inFlightByokRefreshes.delete(coalesceKey);
        }
      }
    },
  });
}
