import {
  addCalendarDays,
  assertIsoDay,
  convertMoney,
  type Ctx,
  currencyScale,
  type Day,
  enabled,
  ForbiddenError,
  getWorkspaceModulesState,
  type Id,
  type Instant,
  isCapabilityEnabled,
  isSkillContextReadonlyToolName,
  listPositionsForPortfolios,
  maskCardSecretsInImportedText,
  type ModuleKey,
  normalizeCurrency,
  NotFoundError,
  parseSkillContextReadonlyToolArgs,
  type PortfolioPositionRecord,
  type Quote,
  type QuoteBasis,
  type Ratio,
  sanitizeForLlmToolResult,
  SKILL_CONTEXT_READONLY_TOOL_DEFINITIONS,
  SKILL_CONTEXT_READONLY_TOOL_NAMES,
  type SkillContextReadonlyToolName,
  type SupportedCurrency,
  type View,
  type Visibility,
} from "@tresorium/core";
import { reducePositiveRatio } from "@tresorium/country-packs/pl/fx";
import { type ScopeDb, type Tx, withScope } from "@tresorium/db";
import {
  type CachedQuote,
  parseCanonicalMarketKey,
} from "@tresorium/providers";
import { getTodayInTimeZone, listAccounts } from "../accounts.js";
import { listWorkspaceBondPositions } from "../bonds.js";
import { listPortfolioPlans } from "../portfolioPlans.js";
import { selectPreferredSpotQuote } from "../quotes.js";
import { loadAllowanceExcludedTransactionIds } from "../reportTools.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "../visibility.js";

const DEFAULT_ASSETS_LIMIT = 30;
const MAX_ASSETS_LIMIT = 50;
const DEFAULT_PLANS_LIMIT = 10;
const MAX_PLANS_LIMIT = 20;
const MAX_PORTFOLIOS_LIMIT = 50;
const MAX_LOANS_LIMIT = 30;

interface FxRateEdge {
  readonly from: SupportedCurrency;
  readonly to: SupportedCurrency;
  readonly value: Ratio;
  readonly effectiveDay: Day;
  readonly basis: QuoteBasis;
  readonly source: string;
  readonly quotedAt: Instant;
}

interface MissingPriceEntry {
  readonly portfolioId: string | null;
  readonly symbol: string;
  readonly currency: SupportedCurrency;
  readonly reason: "missing_mic" | "missing_quote" | "missing_bond_valuation";
}

interface ValuedPortfolioHolding {
  readonly portfolioId: Id;
  readonly instrumentId: Id | null;
  readonly assetClass: string;
  readonly symbol: string;
  readonly nativeCurrency: SupportedCurrency;
  readonly nativeMinor: bigint | null;
  readonly reason: "ok" | "missing_mic" | "missing_quote" | "missing_bond_valuation";
}

function toIsoInstant(val: Date | string): Instant {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function multiplyPositionQtyByPriceMinor(
  atoms: bigint,
  scale: number,
  price: Ratio,
  currency: SupportedCurrency,
): bigint {
  if (atoms <= 0n || price.n <= 0n || price.d <= 0n) return 0n;
  const minorScale = 10n ** BigInt(currencyScale(currency));
  const num = atoms * price.n * minorScale;
  const den = 10n ** BigInt(scale) * price.d;
  const q = num / den;
  const r = num % den;
  const twiceR = r * 2n;
  if (twiceR > den) return q + 1n;
  if (twiceR === den && q % 2n !== 0n) return q + 1n;
  return q;
}

function fxBasisRank(basis: string): number {
  if (basis === "fixing") return 3;
  if (basis === "midpoint") return 2;
  return 1;
}

function isBetterFxEdge(candidate: FxRateEdge, current: FxRateEdge | undefined): boolean {
  if (!current) return true;
  if (candidate.effectiveDay !== current.effectiveDay) {
    return candidate.effectiveDay > current.effectiveDay;
  }
  const cRank = fxBasisRank(candidate.basis);
  const pRank = fxBasisRank(current.basis);
  if (cRank !== pRank) return cRank > pRank;
  return candidate.quotedAt > current.quotedAt;
}

async function loadFxConverter(
  tx: Tx,
  scopeIds: readonly Id[],
  currencies: ReadonlySet<SupportedCurrency>,
  today: Day,
): Promise<{
  readonly convert: (
    minor: bigint,
    from: SupportedCurrency,
    to: SupportedCurrency,
  ) => bigint | null;
}> {
  if (currencies.size <= 1) {
    return {
      convert: (minor, from, to) => (from === to ? minor : null),
    };
  }

  const allCurrencies = new Set<SupportedCurrency>(currencies);
  allCurrencies.add("PLN");
  allCurrencies.add("EUR");
  const ccyList = [...allCurrencies];

  const pairMap = new Map<string, FxRateEdge>();
  const registerEdge = (edge: FxRateEdge) => {
    if (edge.from === edge.to || edge.value.n <= 0n || edge.value.d <= 0n) {
      return;
    }
    const key = `${edge.from}->${edge.to}`;
    if (isBetterFxEdge(edge, pairMap.get(key))) {
      pairMap.set(key, edge);
    }
    const invKey = `${edge.to}->${edge.from}`;
    const invEdge: FxRateEdge = {
      from: edge.to,
      to: edge.from,
      value: reducePositiveRatio(edge.value.d, edge.value.n),
      effectiveDay: edge.effectiveDay,
      basis: edge.basis,
      source: edge.source,
      quotedAt: edge.quotedAt,
    };
    if (isBetterFxEdge(invEdge, pairMap.get(invKey))) {
      pairMap.set(invKey, invEdge);
    }
  };

  const [marketFxRes, snapFxRes] = await Promise.all([
    tx.client.query<{
      source: string;
      basis: string;
      effective_day: string;
      quoted_at: Date | string;
      value_n: string;
      value_d: string;
      from_currency: string;
      to_currency: string;
    }>(
      `SELECT source,
              basis,
              effective_day::text AS effective_day,
              quoted_at,
              value_n::text AS value_n,
              value_d::text AS value_d,
              CASE
                WHEN position('/' in instrument) > 0
                THEN split_part(upper(instrument), '/', 1)
                ELSE upper(instrument)
              END AS from_currency,
              CASE
                WHEN position('/' in instrument) > 0
                THEN split_part(upper(instrument), '/', 2)
                ELSE upper(currency)
              END AS to_currency
       FROM public.market_quotes
       WHERE interval = '1day'
         AND is_current = true
         AND basis IN ('fixing', 'raw', 'midpoint')
         AND effective_day <= $1::date
         AND (
           (CASE WHEN position('/' in instrument) > 0 THEN split_part(upper(instrument), '/', 1) ELSE upper(instrument) END) = ANY($2::text[])
           AND (CASE WHEN position('/' in instrument) > 0 THEN split_part(upper(instrument), '/', 2) ELSE upper(currency) END) = ANY($2::text[])
         )`,
      [today, ccyList],
    ),
    scopeIds.length > 0
      ? tx.client.query<{
          source: string;
          basis: string;
          effective_day: string;
          quoted_at: Date | string;
          from_currency: string;
          to_currency: string;
          rate_n: string;
          rate_d: string;
        }>(
          `SELECT source,
                  basis,
                  effective_day::text AS effective_day,
                  quoted_at,
                  from_currency,
                  to_currency,
                  rate_n::text AS rate_n,
                  rate_d::text AS rate_d
           FROM public.fx_snapshots
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND effective_day <= $2::date
             AND from_currency = ANY($3::text[])
             AND to_currency = ANY($3::text[])`,
          [scopeIds, today, ccyList],
        )
      : Promise.resolve({ rows: [] }),
  ]);

  for (const r of marketFxRes.rows) {
    try {
      const from = normalizeCurrency(r.from_currency);
      const to = normalizeCurrency(r.to_currency);
      const n = BigInt(r.value_n);
      const d = BigInt(r.value_d);
      if (n <= 0n || d <= 0n) continue;
      registerEdge({
        from,
        to,
        value: reducePositiveRatio(n, d),
        effectiveDay: assertIsoDay(String(r.effective_day).slice(0, 10)),
        basis: r.basis as QuoteBasis,
        source: r.source,
        quotedAt: toIsoInstant(r.quoted_at),
      });
    } catch {
      continue;
    }
  }

  for (const r of snapFxRes.rows) {
    try {
      const from = normalizeCurrency(r.from_currency);
      const to = normalizeCurrency(r.to_currency);
      const n = BigInt(r.rate_n);
      const d = BigInt(r.rate_d);
      if (n <= 0n || d <= 0n) continue;
      registerEdge({
        from,
        to,
        value: reducePositiveRatio(n, d),
        effectiveDay: assertIsoDay(String(r.effective_day).slice(0, 10)),
        basis: r.basis as QuoteBasis,
        source: r.source,
        quotedAt: toIsoInstant(r.quoted_at),
      });
    } catch {
      continue;
    }
  }

  const resolveQuote = (
    from: SupportedCurrency,
    to: SupportedCurrency,
  ): Quote | null => {
    const direct = pairMap.get(`${from}->${to}`);
    if (direct) {
      return {
        instrument: `${from}/${to}`,
        currency: to,
        value: direct.value,
        at: direct.quotedAt,
        source: direct.source,
        basis: direct.basis,
      };
    }
    for (const bridge of ["PLN", "EUR"] as const) {
      if (bridge === from || bridge === to) continue;
      const leg1 = pairMap.get(`${from}->${bridge}`);
      const leg2 = pairMap.get(`${bridge}->${to}`);
      if (leg1 && leg2) {
        return {
          instrument: `${from}/${to}`,
          currency: to,
          value: reducePositiveRatio(
            leg1.value.n * leg2.value.n,
            leg1.value.d * leg2.value.d,
          ),
          at: leg1.quotedAt < leg2.quotedAt ? leg1.quotedAt : leg2.quotedAt,
          source: `${leg1.source}+${leg2.source}`,
          basis: "fixing",
        };
      }
    }
    return null;
  };

  return {
    convert: (minor, from, to) => {
      if (from === to || minor === 0n) return minor;
      const quote = resolveQuote(from, to);
      if (!quote) return null;
      return convertMoney({ minor, currency: from }, quote).minor;
    },
  };
}

interface MarketSpotQuoteRowDb {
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

function mapSpotRowToCached(row: MarketSpotQuoteRowDb): CachedQuote {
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

function resolveCanonicalInstrumentQuery(
  pos: PortfolioPositionRecord,
):
  | {
      readonly ok: true;
      readonly instrument: string;
      readonly mic: string;
      readonly currency: SupportedCurrency;
      readonly basis: QuoteBasis;
    }
  | { readonly ok: false; readonly reason: "missing_mic" | "missing_quote" } {
  const inst = pos.instrument;
  const currency = normalizeCurrency(inst.currency);
  const symbol = inst.symbol.trim();
  const mic = inst.mic ? inst.mic.trim().toUpperCase() : "";

  if (inst.kind === "equity" || inst.kind === "etf" || inst.kind === "fund") {
    if (!mic) {
      return { ok: false, reason: "missing_mic" };
    }
    try {
      const parsed = parseCanonicalMarketKey(symbol, "equity", mic);
      return {
        ok: true,
        instrument: parsed.canonicalInstrument,
        mic: parsed.mic,
        currency,
        basis: "raw",
      };
    } catch {
      return { ok: false, reason: "missing_quote" };
    }
  }
  if (inst.kind === "crypto") {
    try {
      const parsed = parseCanonicalMarketKey(symbol, "crypto");
      return {
        ok: true,
        instrument: parsed.canonicalInstrument,
        mic: "CRYPTO",
        currency,
        basis: "raw",
      };
    } catch {
      return { ok: false, reason: "missing_quote" };
    }
  }
  if (inst.kind === "metal") {
    try {
      const parsed = parseCanonicalMarketKey(symbol, "metal");
      return {
        ok: true,
        instrument: parsed.canonicalInstrument,
        mic: "",
        currency,
        basis: "raw",
      };
    } catch {
      return { ok: false, reason: "missing_quote" };
    }
  }
  return { ok: false, reason: "missing_quote" };
}

async function loadValuedPortfolioHoldings(
  tx: Tx,
  scopeIds: readonly Id[],
  portfolios: ReadonlyArray<{
    readonly id: Id;
    readonly scope_id: Id;
    readonly currency: string;
  }>,
  view: View,
  today: Day,
): Promise<{
  readonly holdings: readonly ValuedPortfolioHolding[];
  readonly unlinkedBondMinorPln: bigint;
  readonly unlinkedBondMissingValuation: boolean;
  readonly currenciesNeeded: ReadonlySet<SupportedCurrency>;
}> {
  const portfolioIds = portfolios.map((p) => p.id);
  const scopeIdByPortfolio = new Map<Id, Id>(
    portfolios.map((p) => [p.id, p.scope_id]),
  );
  const portfolioIdSet = new Set<Id>(portfolioIds);
  const currenciesNeeded = new Set<SupportedCurrency>();

  const [positionsByPortfolio, bondsResult] = await Promise.all([
    portfolioIds.length > 0
      ? listPositionsForPortfolios(tx, portfolioIds, { includeZero: false })
      : Promise.resolve(new Map<Id, PortfolioPositionRecord[]>()),
    listWorkspaceBondPositions(tx, { view, asOf: today }),
  ]);

  interface PendingPosLookup {
    readonly portfolioId: Id;
    readonly scopeId: Id;
    readonly pos: PortfolioPositionRecord;
    readonly resolved: ReturnType<typeof resolveCanonicalInstrumentQuery>;
  }

  const lookups: PendingPosLookup[] = [];
  const candidateInstruments = new Set<string>();

  for (const [portfolioId, positions] of positionsByPortfolio.entries()) {
    const scopeId = scopeIdByPortfolio.get(portfolioId);
    if (!scopeId) continue;
    for (const pos of positions) {
      if (pos.quantity.atoms <= 0n) continue;
      const resolved = resolveCanonicalInstrumentQuery(pos);
      lookups.push({ portfolioId, scopeId, pos, resolved });
      if (resolved.ok) {
        candidateInstruments.add(resolved.instrument);
        currenciesNeeded.add(resolved.currency);
      } else {
        currenciesNeeded.add(normalizeCurrency(pos.instrument.currency));
      }
    }
  }

  const instrumentList = [...candidateInstruments];
  const [byokRows, publicRows] =
    instrumentList.length > 0
      ? await Promise.all([
          tx.client
            .query<MarketSpotQuoteRowDb & { readonly scope_id: Id }>(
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
            .then((r) => r.rows),
          tx.client
            .query<MarketSpotQuoteRowDb>(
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
            .then((r) => r.rows),
        ])
      : [[], []];

  const bestByokByScopeSlot = new Map<string, CachedQuote>();
  for (const row of byokRows) {
    const q = mapSpotRowToCached(row);
    const slot = `${row.scope_id}|${q.instrument}|${q.mic}|${q.currency}|${q.basis}`;
    const winner = selectPreferredSpotQuote(
      bestByokByScopeSlot.get(slot) ?? null,
      q,
    );
    if (winner) bestByokByScopeSlot.set(slot, winner);
  }

  const bestPublicBySlot = new Map<string, CachedQuote>();
  for (const row of publicRows) {
    const q = mapSpotRowToCached(row);
    const slot = `${q.instrument}|${q.mic}|${q.currency}|${q.basis}`;
    const winner = selectPreferredSpotQuote(
      bestPublicBySlot.get(slot) ?? null,
      q,
    );
    if (winner) bestPublicBySlot.set(slot, winner);
  }

  const holdings: ValuedPortfolioHolding[] = [];
  for (const item of lookups) {
    const inst = item.pos.instrument;
    const nativeCurrency = normalizeCurrency(inst.currency);
    if (!item.resolved.ok) {
      holdings.push({
        portfolioId: item.portfolioId,
        instrumentId: inst.id,
        assetClass: inst.kind,
        symbol: inst.symbol,
        nativeCurrency,
        nativeMinor: null,
        reason: item.resolved.reason,
      });
      continue;
    }

    const pubSlot = `${item.resolved.instrument}|${item.resolved.mic}|${item.resolved.currency}|${item.resolved.basis}`;
    const scopedSlot = `${item.scopeId}|${pubSlot}`;
    const winner = selectPreferredSpotQuote(
      bestPublicBySlot.get(pubSlot) ?? null,
      bestByokByScopeSlot.get(scopedSlot) ?? null,
    );
    if (!winner) {
      holdings.push({
        portfolioId: item.portfolioId,
        instrumentId: inst.id,
        assetClass: inst.kind,
        symbol: inst.symbol,
        nativeCurrency,
        nativeMinor: null,
        reason: "missing_quote",
      });
      continue;
    }

    const winnerCurrency = normalizeCurrency(winner.currency);
    currenciesNeeded.add(winnerCurrency);
    const nativeMinor = multiplyPositionQtyByPriceMinor(
      item.pos.quantity.atoms,
      item.pos.quantity.scale,
      winner.value,
      winnerCurrency,
    );
    holdings.push({
      portfolioId: item.portfolioId,
      instrumentId: inst.id,
      assetClass: inst.kind,
      symbol: inst.symbol,
      nativeCurrency: winnerCurrency,
      nativeMinor,
      reason: "ok",
    });
  }

  // Value active retail bonds using deterministic bond engine (netValueMinor in PLN)
  let unlinkedBondMinorPln = 0n;
  let unlinkedBondMissingValuation = false;
  for (const entry of bondsResult.positions) {
    const bp = entry.position;
    if (bp.archivedAt !== null || bp.redeemedOn !== null) continue;
    currenciesNeeded.add("PLN");
    const isLinked =
      bp.portfolioId !== null && portfolioIdSet.has(bp.portfolioId);
    if (!entry.valuation) {
      if (isLinked) {
        holdings.push({
          portfolioId: bp.portfolioId!,
          instrumentId: null,
          assetClass: "bond",
          symbol: bp.series,
          nativeCurrency: "PLN",
          nativeMinor: null,
          reason: "missing_bond_valuation",
        });
      } else {
        unlinkedBondMissingValuation = true;
      }
      continue;
    }
    const netMinor = BigInt(entry.valuation.netValueMinor);
    if (netMinor <= 0n) continue;
    if (isLinked) {
      holdings.push({
        portfolioId: bp.portfolioId!,
        instrumentId: null,
        assetClass: "bond",
        symbol: bp.series,
        nativeCurrency: "PLN",
        nativeMinor: netMinor,
        reason: "ok",
      });
    } else {
      unlinkedBondMinorPln += netMinor;
    }
  }

  return {
    holdings,
    unlinkedBondMinorPln,
    unlinkedBondMissingValuation,
    currenciesNeeded,
  };
}

export interface ExecuteSkillContextReadonlyToolOptions {
  readonly pinnedView: View;
  readonly expectedEpoch?: bigint;
  readonly requireAiAssistantModule?: boolean;
}

const ALLOWED_FIRE_ASSUMPTION_KEYS: ReadonlySet<string> = new Set([
  "preset",
  "withdrawalBps",
  "annualGapMinor",
  "horizonMonths",
  "growthBps",
  "inflationBps",
  "monthlyContributionMinor",
  "monthlyExpenseMinor",
  "monthlyIncomeMinor",
  "targetAge",
  "retirementAge",
  "rentalMode",
]);

function maskText(raw: string): string {
  return maskCardSecretsInImportedText(raw);
}

function clampLimit(
  raw: number | undefined,
  defaultLimit: number,
  maxLimit: number,
): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return defaultLimit;
  }
  return Math.max(1, Math.min(maxLimit, Math.trunc(raw)));
}

function resolveEffectiveView(pinnedView: View, requestedView?: View): View {
  return parseViewParam(
    pinnedView !== "all" ? pinnedView : requestedView,
    DEFAULT_VIEW,
  );
}

async function getWorkspaceMeta(tx: Tx): Promise<{
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT base_currency, timezone, country
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone,
    country: (row.country ?? "").trim().toUpperCase(),
  };
}

function mapPortfolioWrapperToFireKind(
  taxWrapper: string,
): "taxable" | "ike" | "ikze" | "oipe" | "ppe" | "ppk" | "oki" {
  switch (taxWrapper) {
    case "ike":
    case "ikze":
    case "oipe":
    case "ppe":
    case "ppk":
    case "oki":
      return taxWrapper;
    default:
      return "taxable";
  }
}

function extractSafeFireAssumptions(
  rawAssumptions: Record<string, unknown> | null | undefined,
): Record<string, string | number | boolean> {
  if (!rawAssumptions || typeof rawAssumptions !== "object") return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(rawAssumptions)) {
    if (!ALLOWED_FIRE_ASSUMPTION_KEYS.has(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === "boolean") {
      out[k] = v;
    } else if (typeof v === "string" && v.length <= 64) {
      out[k] = maskText(v);
    }
  }
  return out;
}

/**
 * Returns the subset of the 3 strictly read-only skill context helper tools
 * enabled for the caller's active workspace inside an already-scoped tx.
 * Strictly session-only (never exposed on external `/api/v1/mcp`).
 */
export async function availableSkillContextReadonlyTools(
  tx: Tx,
  _ctx: Ctx,
): Promise<SkillContextReadonlyToolName[]> {
  await readActiveMembershipEpoch(tx);
  const ws = await getWorkspaceModulesState(tx);
  const allowed: SkillContextReadonlyToolName[] = [];
  for (const toolName of SKILL_CONTEXT_READONLY_TOOL_NAMES) {
    const reqMods: readonly ModuleKey[] =
      SKILL_CONTEXT_READONLY_TOOL_DEFINITIONS[toolName].requiredModules;
    if (reqMods.every((mod) => isCapabilityEnabled(ws.enabledModules, mod))) {
      allowed.push(toolName);
    }
  }
  return allowed;
}

/**
 * Executes one of the 3 strictly read-only skill context helper tools
 * (`list_tracked_assets`, `get_portfolio_rebalance_context`,
 * `get_fire_planning_context`) inside PostgreSQL `FORCE RLS` (`withScope(ctx)`),
 * pinning `view`, enforcing active membership epoch and module gates,
 * performing ZERO writes, and sanitizing all output fields.
 */
export async function executeSkillContextReadonlyTool(
  pool: ScopeDb | undefined,
  ctx: Ctx,
  toolName: SkillContextReadonlyToolName,
  rawArgs: unknown,
  options: ExecuteSkillContextReadonlyToolOptions,
): Promise<unknown> {
  if (!isSkillContextReadonlyToolName(toolName)) {
    throw new ForbiddenError(
      `Tool '${String(toolName)}' is not a permitted skill context read tool`,
      { code: "AI_TOOL_FORBIDDEN" },
    );
  }

  const runScoped = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withScope(
      ctx,
      async (tx) => {
        const liveEpoch = await readActiveMembershipEpoch(tx);
        if (
          options.expectedEpoch !== undefined &&
          liveEpoch !== options.expectedEpoch
        ) {
          throw new ForbiddenError("Workspace membership epoch has changed", {
            code: "MEMBERSHIP_EPOCH_CHANGED",
          });
        }
        if (
          options.requireAiAssistantModule &&
          !(await enabled(tx, "ai_assistant"))
        ) {
          throw new ForbiddenError(
            "Module 'ai_assistant' is disabled for this workspace",
            { code: "MODULE_DISABLED" },
          );
        }
        const reqMods =
          SKILL_CONTEXT_READONLY_TOOL_DEFINITIONS[toolName].requiredModules;
        for (const mod of reqMods) {
          if (!(await enabled(tx, mod))) {
            throw new ForbiddenError(
              `Module '${mod}' is disabled for this workspace`,
              { code: "MODULE_DISABLED" },
            );
          }
        }
        return fn(tx);
      },
      {
        ...(pool ? { pool } : {}),
        isolationLevel: "repeatable read",
        ...(options.expectedEpoch !== undefined
          ? { expectedEpoch: options.expectedEpoch }
          : {}),
      },
    );

  switch (toolName) {
    case "list_tracked_assets": {
      const args = parseSkillContextReadonlyToolArgs(
        "list_tracked_assets",
        rawArgs,
      );
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(
        args.limit,
        DEFAULT_ASSETS_LIMIT,
        MAX_ASSETS_LIMIT,
      );
      const includeDisposed = args.includeDisposed === true;

      const result = await runScoped(async (tx) => {
        const meta = await getWorkspaceMeta(tx);
        const today = getTodayInTimeZone(meta.timezone);
        const scopeIds = await visibleScopes(tx, view);

        if (scopeIds.length === 0) {
          return {
            view,
            today,
            baseCurrency: meta.baseCurrency,
            truncated: false,
            assets: [],
          };
        }

        const propsRes = await tx.client.query<{
          id: string;
          name: string;
          asset_kind: "real_estate" | "vehicle";
          currency: string;
          visibility: Visibility;
          acquired_on: string;
          acquisition_cost_minor: string;
          disposed_on: string | null;
        }>(
          `SELECT
             id,
             name,
             asset_kind,
             currency,
             visibility,
             acquired_on::text AS acquired_on,
             acquisition_cost_minor::text AS acquisition_cost_minor,
             disposed_on::text AS disposed_on
           FROM public.properties
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND archived_at IS NULL
             AND ($2::boolean OR disposed_on IS NULL)
             AND ($3::text IS NULL OR asset_kind = $3::text)
           ORDER BY asset_kind ASC, name ASC, id ASC
           LIMIT $4::integer`,
          [scopeIds, includeDisposed, args.assetKind ?? null, limit + 1],
        );

        const truncated = propsRes.rows.length > limit;
        const rows = propsRes.rows.slice(0, limit);
        const assetIds = rows.map((r) => r.id);

        const latestAppraisalByAsset = new Map<
          string,
          { readonly valuedOn: string; readonly valueMinor: string; readonly currency: string }
        >();
        const rentalUsageAssets = new Set<string>();

        if (assetIds.length > 0) {
          const [apprRes, usageRes] = await Promise.all([
            tx.client.query<{
              property_id: string;
              valued_on: string;
              value_minor: string;
              currency: string;
            }>(
              `SELECT DISTINCT ON (property_id)
                      property_id,
                      valued_on::text AS valued_on,
                      value_minor::text AS value_minor,
                      currency
               FROM public.appraisals
               WHERE workspace_id = app_rls.ctx_workspace_id()
                 AND scope_id = ANY($1::uuid[])
                 AND property_id = ANY($2::uuid[])
               ORDER BY property_id, valued_on DESC, created_at DESC, id DESC`,
              [scopeIds, assetIds],
            ),
            tx.client.query<{ asset_id: string }>(
              `SELECT DISTINCT asset_id
               FROM public.property_usage
               WHERE workspace_id = app_rls.ctx_workspace_id()
                 AND scope_id = ANY($1::uuid[])
                 AND asset_id = ANY($2::uuid[])
                 AND kind = 'rent'`,
              [scopeIds, assetIds],
            ),
          ]);

          for (const a of apprRes.rows) {
            latestAppraisalByAsset.set(a.property_id, {
              valuedOn: assertIsoDay(String(a.valued_on).slice(0, 10)),
              valueMinor: a.value_minor,
              currency: a.currency,
            });
          }
          for (const u of usageRes.rows) {
            rentalUsageAssets.add(u.asset_id);
          }
        }

        return {
          view,
          today,
          baseCurrency: meta.baseCurrency,
          truncated,
          assets: rows.map((row) => {
            const appr = latestAppraisalByAsset.get(row.id) ?? null;
            return {
              assetId: row.id,
              name: maskText(row.name),
              assetKind: row.asset_kind,
              currency: row.currency,
              visibility: row.visibility,
              acquiredOn: assertIsoDay(String(row.acquired_on).slice(0, 10)),
              acquisitionCostMinor: row.acquisition_cost_minor,
              disposedOn: row.disposed_on
                ? assertIsoDay(String(row.disposed_on).slice(0, 10))
                : null,
              hasRentalUsage: rentalUsageAssets.has(row.id),
              latestValuationMinor: appr?.valueMinor ?? null,
              latestValuationCurrency: appr?.currency ?? null,
              latestValuedOn: appr?.valuedOn ?? null,
            };
          }),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "get_portfolio_rebalance_context": {
      const args = parseSkillContextReadonlyToolArgs(
        "get_portfolio_rebalance_context",
        rawArgs,
      );
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(
        args.limit,
        DEFAULT_PLANS_LIMIT,
        MAX_PLANS_LIMIT,
      );

      const result = await runScoped(async (tx) => {
        const meta = await getWorkspaceMeta(tx);
        const today = getTodayInTimeZone(meta.timezone);
        const scopeIds = await visibleScopes(tx, view);

        if (scopeIds.length === 0) {
          return {
            view,
            asOf: today,
            baseCurrency: meta.baseCurrency,
            truncated: false,
            incompleteValuation: false,
            missingPrices: [],
            missingFxCurrencies: [],
            plans: [],
            portfolios: [],
          };
        }

        const allPlans = await listPortfolioPlans(tx, ctx, view);
        const filteredPlans = args.planId
          ? allPlans.filter((p) => p.id === args.planId)
          : allPlans;
        const truncated = filteredPlans.length > limit;
        const plans = filteredPlans.slice(0, limit);

        const portfoliosRes = await tx.client.query<{
          id: Id;
          scope_id: Id;
          name: string;
          tax_wrapper: string;
          asset_class: string;
          currency: string;
          visibility: Visibility;
        }>(
          `SELECT id, scope_id, name, tax_wrapper, asset_class, currency, visibility
           FROM public.portfolios
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND archived_at IS NULL
           ORDER BY name ASC, id ASC
           LIMIT $2::integer`,
          [scopeIds, MAX_PORTFOLIOS_LIMIT],
        );

        const valued = await loadValuedPortfolioHoldings(
          tx,
          scopeIds,
          portfoliosRes.rows,
          view,
          today,
        );

        const fxCurrencies = new Set<SupportedCurrency>(valued.currenciesNeeded);
        fxCurrencies.add(meta.baseCurrency);
        for (const p of plans) {
          fxCurrencies.add(normalizeCurrency(p.currency));
        }
        const fx = await loadFxConverter(tx, scopeIds, fxCurrencies, today);

        const globalMissingPrices: MissingPriceEntry[] = [];
        const globalMissingFx = new Set<string>();

        const holdingsByPortfolio = new Map<Id, ValuedPortfolioHolding[]>();
        for (const h of valued.holdings) {
          const list = holdingsByPortfolio.get(h.portfolioId) ?? [];
          list.push(h);
          holdingsByPortfolio.set(h.portfolioId, list);
          if (h.nativeMinor === null && h.reason !== "ok") {
            globalMissingPrices.push({
              portfolioId: h.portfolioId,
              symbol: maskText(h.symbol),
              currency: h.nativeCurrency,
              reason: h.reason,
            });
          }
        }

        const mappedPortfolios = portfoliosRes.rows.map((p) => {
          const items = holdingsByPortfolio.get(p.id) ?? [];
          let totalBaseMinor = 0n;
          let valuedCount = 0;
          let missingPriceCount = 0;
          let missingFxCount = 0;

          for (const h of items) {
            if (h.nativeMinor === null) {
              missingPriceCount += 1;
              continue;
            }
            const converted = fx.convert(
              h.nativeMinor,
              h.nativeCurrency,
              meta.baseCurrency,
            );
            if (converted === null) {
              missingFxCount += 1;
              globalMissingFx.add(`${h.nativeCurrency}/${meta.baseCurrency}`);
              continue;
            }
            totalBaseMinor += converted;
            valuedCount += 1;
          }

          const valuationStatus:
            | "empty"
            | "market"
            | "partial"
            | "missing_price"
            | "missing_fx" =
            items.length === 0
              ? "empty"
              : missingPriceCount === 0 && missingFxCount === 0
                ? "market"
                : valuedCount > 0
                  ? "partial"
                  : missingFxCount > 0
                    ? "missing_fx"
                    : "missing_price";

          return {
            portfolioId: p.id,
            name: maskText(p.name),
            taxWrapper: p.tax_wrapper,
            assetClass: p.asset_class,
            currency: p.currency,
            baseCurrency: meta.baseCurrency,
            visibility: p.visibility,
            marketValueBaseMinor:
              valuationStatus === "missing_price" ||
              valuationStatus === "missing_fx"
                ? null
                : totalBaseMinor.toString(10),
            valuationStatus,
            openPositionCount: items.length,
            missingValuationCount: missingPriceCount + missingFxCount,
          };
        });

        const mappedPlans = plans.map((plan) => {
          const planCurrency = normalizeCurrency(plan.currency);
          const linkedPortfolioIds = plan.portfolioIds;
          const planMissingPrices: MissingPriceEntry[] = [];
          const planMissingFx = new Set<string>();

          const rebalanceTargets = plan.targets.map((target) => {
            let currentMinor = 0n;
            let matchedCount = 0;
            let missingCount = 0;

            for (const pid of linkedPortfolioIds) {
              const items = holdingsByPortfolio.get(pid) ?? [];
              for (const h of items) {
                const matches = target.instrumentId
                  ? h.instrumentId === target.instrumentId
                  : h.assetClass === target.targetKey;
                if (!matches) continue;

                matchedCount += 1;
                if (h.nativeMinor === null) {
                  missingCount += 1;
                  if (h.reason !== "ok") {
                    planMissingPrices.push({
                      portfolioId: h.portfolioId,
                      symbol: maskText(h.symbol),
                      currency: h.nativeCurrency,
                      reason: h.reason,
                    });
                  }
                  continue;
                }
                const converted = fx.convert(
                  h.nativeMinor,
                  h.nativeCurrency,
                  planCurrency,
                );
                if (converted === null) {
                  missingCount += 1;
                  const pair = `${h.nativeCurrency}/${planCurrency}`;
                  planMissingFx.add(pair);
                  globalMissingFx.add(pair);
                  continue;
                }
                currentMinor += converted;
              }
            }

            const valuationStatus:
              | "market"
              | "partial"
              | "missing_valuation"
              | "empty" =
              matchedCount === 0
                ? "empty"
                : missingCount === 0
                  ? "market"
                  : missingCount < matchedCount
                    ? "partial"
                    : "missing_valuation";

            return {
              id: target.targetKey,
              label: maskText(target.label),
              current: currentMinor.toString(10),
              currency: planCurrency,
              bps: target.targetBps,
              lotCost: target.lotCostMinor,
              fee: target.feeMinor,
              feeBps: target.feeBps,
              valuationStatus,
            };
          });

          return {
            planId: plan.id,
            name: maskText(plan.name),
            visibility: plan.visibility,
            currency: planCurrency,
            objective: plan.objective,
            axis: plan.axis,
            portfolioIds: [...plan.portfolioIds],
            incompleteValuation:
              planMissingPrices.length > 0 || planMissingFx.size > 0,
            missingPrices: planMissingPrices,
            missingFxCurrencies: [...planMissingFx].sort(),
            rebalanceTargets,
          };
        });

        return {
          view,
          asOf: today,
          baseCurrency: meta.baseCurrency,
          truncated,
          incompleteValuation:
            globalMissingPrices.length > 0 || globalMissingFx.size > 0,
          missingPrices: globalMissingPrices,
          missingFxCurrencies: [...globalMissingFx].sort(),
          plans: mappedPlans,
          portfolios: mappedPortfolios,
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "get_fire_planning_context": {
      const args = parseSkillContextReadonlyToolArgs(
        "get_fire_planning_context",
        rawArgs,
      );
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const includeLoans = args.includeLoans !== false;

      const result = await runScoped(async (tx) => {
        const meta = await getWorkspaceMeta(tx);
        const today = getTodayInTimeZone(meta.timezone);
        const scopeIds = await visibleScopes(tx, view);

        if (scopeIds.length === 0) {
          return {
            view,
            asOf: today,
            baseCurrency: meta.baseCurrency,
            ownerOccupiedHomeExcluded: true,
            incompleteValuation: false,
            missingPrices: [],
            missingFxCurrencies: [],
            savedAssumptions: {},
            fireAccounts: [],
            activeLoans: [],
            monthlyBaseline: {
              avgIncomeMinor: "0",
              avgExpenseMinor: "0",
              totalMonthlyDebtServiceMinor: "0",
              monthsObserved: 0,
              debtServiceIncomplete: false,
              baselineIncomplete: false,
            },
          };
        }

        const [plans, accountsRes, portfoliosRes, loansRes] = await Promise.all([
          listPortfolioPlans(tx, ctx, view),
          listAccounts(tx, { view, includeArchived: false }),
          tx.client.query<{
            id: Id;
            scope_id: Id;
            name: string;
            tax_wrapper: string;
            currency: string;
            visibility: Visibility;
          }>(
            `SELECT id, scope_id, name, tax_wrapper, currency, visibility
             FROM public.portfolios
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])
               AND archived_at IS NULL
             ORDER BY tax_wrapper ASC, name ASC, id ASC
             LIMIT $2::integer`,
            [scopeIds, MAX_PORTFOLIOS_LIMIT],
          ),
          includeLoans
            ? tx.client.query<{
                id: string;
                name: string;
                loan_kind: string;
                currency: string;
                current_balance_minor: string;
                annual_rate_bps: number;
                remaining_months: number;
                scheduled_payment_minor: string;
                visibility: Visibility;
              }>(
                `SELECT id, name, loan_kind, currency,
                        current_balance_minor::text AS current_balance_minor,
                        annual_rate_bps,
                        remaining_months,
                        scheduled_payment_minor::text AS scheduled_payment_minor,
                        visibility
                 FROM public.loans
                 WHERE workspace_id = app_rls.ctx_workspace_id()
                   AND scope_id = ANY($1::uuid[])
                   AND archived_at IS NULL
                   AND current_balance_minor > 0
                 ORDER BY current_balance_minor DESC, id ASC
                 LIMIT $2::integer`,
                [scopeIds, MAX_LOANS_LIMIT],
              )
            : Promise.resolve({ rows: [] }),
        ]);

        const valued = await loadValuedPortfolioHoldings(
          tx,
          scopeIds,
          portfoliosRes.rows,
          view,
          today,
        );

        const fxCurrencies = new Set<SupportedCurrency>(valued.currenciesNeeded);
        fxCurrencies.add(meta.baseCurrency);
        for (const acc of accountsRes.accounts) {
          fxCurrencies.add(normalizeCurrency(acc.currency));
        }
        for (const l of loansRes.rows) {
          fxCurrencies.add(normalizeCurrency(l.currency));
        }
        const fx = await loadFxConverter(tx, scopeIds, fxCurrencies, today);

        const missingPrices: MissingPriceEntry[] = [];
        const missingFxCurrencies = new Set<string>();

        const holdingsByPortfolio = new Map<Id, ValuedPortfolioHolding[]>();
        for (const h of valued.holdings) {
          const list = holdingsByPortfolio.get(h.portfolioId) ?? [];
          list.push(h);
          holdingsByPortfolio.set(h.portfolioId, list);
          if (h.nativeMinor === null && h.reason !== "ok") {
            missingPrices.push({
              portfolioId: h.portfolioId,
              symbol: maskText(h.symbol),
              currency: h.nativeCurrency,
              reason: h.reason,
            });
          }
        }
        if (valued.unlinkedBondMissingValuation) {
          missingPrices.push({
            portfolioId: null,
            symbol: "bonds:retail",
            currency: "PLN",
            reason: "missing_bond_valuation",
          });
        }

        const fireAccounts: Array<{
          readonly id: string;
          readonly label: string;
          readonly kind: "taxable" | "ike" | "ikze" | "oipe" | "ppe" | "ppk" | "oki";
          readonly valueMinor: string | null;
          readonly currency: string;
          readonly nativeValueMinor?: string;
          readonly nativeCurrency?: string;
          readonly valuationStatus:
            | "exact"
            | "market"
            | "partial"
            | "missing_price"
            | "missing_fx"
            | "empty";
          readonly visibility: Visibility;
          readonly source: "bank_account" | "portfolio" | "treasury_bonds";
        }> = [];

        for (const acc of accountsRes.accounts) {
          if (acc.balanceMinor === null) continue;
          const bal = BigInt(acc.balanceMinor);
          if (bal <= 0n) continue;
          const accCcy = normalizeCurrency(acc.currency);
          const converted = fx.convert(bal, accCcy, meta.baseCurrency);
          if (converted === null) {
            missingFxCurrencies.add(`${accCcy}/${meta.baseCurrency}`);
          }
          fireAccounts.push({
            id: `acct:${acc.id.slice(0, 8)}`,
            label: maskText(acc.name),
            kind: "taxable",
            valueMinor: converted !== null ? converted.toString(10) : null,
            currency: meta.baseCurrency,
            nativeValueMinor: bal.toString(10),
            nativeCurrency: accCcy,
            valuationStatus: converted !== null ? "exact" : "missing_fx",
            visibility: acc.visibility,
            source: "bank_account",
          });
        }

        for (const p of portfoliosRes.rows) {
          const items = holdingsByPortfolio.get(p.id) ?? [];
          let totalBaseMinor = 0n;
          let valuedCount = 0;
          let missingPriceCount = 0;
          let missingFxCount = 0;

          for (const h of items) {
            if (h.nativeMinor === null) {
              missingPriceCount += 1;
              continue;
            }
            const converted = fx.convert(
              h.nativeMinor,
              h.nativeCurrency,
              meta.baseCurrency,
            );
            if (converted === null) {
              missingFxCount += 1;
              missingFxCurrencies.add(`${h.nativeCurrency}/${meta.baseCurrency}`);
              continue;
            }
            totalBaseMinor += converted;
            valuedCount += 1;
          }

          const valuationStatus:
            | "empty"
            | "market"
            | "partial"
            | "missing_price"
            | "missing_fx" =
            items.length === 0
              ? "empty"
              : missingPriceCount === 0 && missingFxCount === 0
                ? "market"
                : valuedCount > 0
                  ? "partial"
                  : missingFxCount > 0
                    ? "missing_fx"
                    : "missing_price";

          fireAccounts.push({
            id: `port:${p.id.slice(0, 8)}`,
            label: maskText(p.name),
            kind: mapPortfolioWrapperToFireKind(p.tax_wrapper),
            valueMinor:
              valuationStatus === "missing_price" ||
              valuationStatus === "missing_fx"
                ? null
                : totalBaseMinor.toString(10),
            currency: meta.baseCurrency,
            valuationStatus,
            visibility: p.visibility,
            source: "portfolio",
          });
        }

        if (valued.unlinkedBondMinorPln > 0n || valued.unlinkedBondMissingValuation) {
          const convertedBonds =
            valued.unlinkedBondMinorPln > 0n
              ? fx.convert(
                  valued.unlinkedBondMinorPln,
                  "PLN",
                  meta.baseCurrency,
                )
              : null;
          if (valued.unlinkedBondMinorPln > 0n && convertedBonds === null) {
            missingFxCurrencies.add(`PLN/${meta.baseCurrency}`);
          }
          const bondStatus: "market" | "partial" | "missing_price" | "missing_fx" =
            valued.unlinkedBondMinorPln > 0n && convertedBonds === null
              ? "missing_fx"
              : valued.unlinkedBondMissingValuation
                ? convertedBonds !== null
                  ? "partial"
                  : "missing_price"
                : "market";

          fireAccounts.push({
            id: "bonds:retail",
            label: "Treasury bonds",
            kind: "taxable",
            valueMinor: convertedBonds !== null ? convertedBonds.toString(10) : null,
            currency: meta.baseCurrency,
            ...(valued.unlinkedBondMinorPln > 0n
              ? {
                  nativeValueMinor: valued.unlinkedBondMinorPln.toString(10),
                  nativeCurrency: "PLN",
                }
              : {}),
            valuationStatus: bondStatus,
            visibility: view === "ours" ? "shared" : "private",
            source: "treasury_bonds",
          });
        }

        // Compute recent 90-day income & expense baseline strictly in visible scopes
        // without ever mixing native foreign currencies into baseCurrency totals.
        const fromDay = addCalendarDays(today, -90);
        const excludedTxIds = await loadAllowanceExcludedTransactionIds(
          tx,
          scopeIds,
        );
        const baselineRes = await tx.client.query<{
          ym: string;
          currency: string;
          has_base: boolean;
          income_minor: string;
          expense_minor: string;
        }>(
          `SELECT
             to_char(t.booked_on, 'YYYY-MM') AS ym,
             UPPER(t.currency) AS currency,
             (t.base_amount_minor IS NOT NULL) AS has_base,
             COALESCE(SUM(CASE WHEN COALESCE(t.base_amount_minor, t.amount_minor) > 0 THEN COALESCE(t.base_amount_minor, t.amount_minor) ELSE 0 END), 0)::text AS income_minor,
             COALESCE(SUM(CASE WHEN COALESCE(t.base_amount_minor, t.amount_minor) < 0 THEN ABS(COALESCE(t.base_amount_minor, t.amount_minor)) ELSE 0 END), 0)::text AS expense_minor
           FROM public.transactions AS t
           WHERE t.workspace_id = app_rls.ctx_workspace_id()
             AND t.scope_id = ANY($1::uuid[])
             AND t.status = 'posted'
             AND t.voided_at IS NULL
             AND t.posting_kind = 'ordinary'
             AND t.owner_transfer = false
             AND t.booked_on >= $2::date
             AND t.booked_on <= $3::date
             AND NOT (t.id = ANY($4::uuid[]))
             AND NOT EXISTS (
               SELECT 1
               FROM public.transfer_pairs AS tp
               WHERE tp.workspace_id = t.workspace_id
                 AND tp.scope_id = t.scope_id
                 AND tp.status = 'confirmed'
                 AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
             )
           GROUP BY to_char(t.booked_on, 'YYYY-MM'), UPPER(t.currency), (t.base_amount_minor IS NOT NULL)`,
          [scopeIds, fromDay, today, excludedTxIds],
        );

        const observedMonths = new Set<string>();
        const extraBaselineCurrencies = new Set<SupportedCurrency>();
        for (const r of baselineRes.rows) {
          observedMonths.add(r.ym);
          if (!r.has_base) {
            const c = normalizeCurrency(r.currency);
            if (c !== meta.baseCurrency) extraBaselineCurrencies.add(c);
          }
        }
        const baselineFx =
          extraBaselineCurrencies.size > 0
            ? await loadFxConverter(
                tx,
                scopeIds,
                new Set<SupportedCurrency>([
                  ...fxCurrencies,
                  ...extraBaselineCurrencies,
                ]),
                today,
              )
            : fx;

        const monthsObserved = observedMonths.size;
        let totalIncome = 0n;
        let totalExpense = 0n;
        let baselineIncomplete = false;
        for (const r of baselineRes.rows) {
          const inc = BigInt(r.income_minor);
          const exp = BigInt(r.expense_minor);
          if (r.has_base) {
            totalIncome += inc;
            totalExpense += exp;
          } else {
            const c = normalizeCurrency(r.currency);
            const convInc =
              inc > 0n ? baselineFx.convert(inc, c, meta.baseCurrency) : 0n;
            const convExp =
              exp > 0n ? baselineFx.convert(exp, c, meta.baseCurrency) : 0n;
            if (convInc === null || convExp === null) {
              baselineIncomplete = true;
              missingFxCurrencies.add(`${c}/${meta.baseCurrency}`);
            } else {
              totalIncome += convInc;
              totalExpense += convExp;
            }
          }
        }
        const divisor = monthsObserved > 0 ? BigInt(monthsObserved) : 1n;

        let totalMonthlyDebtService = 0n;
        let debtServiceIncomplete = false;
        const activeLoans = loansRes.rows.map((l) => {
          const loanCcy = normalizeCurrency(l.currency);
          const schedBase = fx.convert(
            BigInt(l.scheduled_payment_minor),
            loanCcy,
            meta.baseCurrency,
          );
          const balBase = fx.convert(
            BigInt(l.current_balance_minor),
            loanCcy,
            meta.baseCurrency,
          );
          if (schedBase !== null) {
            totalMonthlyDebtService += schedBase;
          } else {
            debtServiceIncomplete = true;
            missingFxCurrencies.add(`${loanCcy}/${meta.baseCurrency}`);
          }
          if (balBase === null) {
            missingFxCurrencies.add(`${loanCcy}/${meta.baseCurrency}`);
          }
          return {
            loanId: l.id,
            name: maskText(l.name),
            loanKind: l.loan_kind,
            currency: loanCcy,
            currentBalanceMinor: l.current_balance_minor,
            currentBalanceBaseMinor:
              balBase !== null ? balBase.toString(10) : null,
            annualRateBps: l.annual_rate_bps,
            remainingMonths: l.remaining_months,
            scheduledPaymentMinor: l.scheduled_payment_minor,
            scheduledPaymentBaseMinor:
              schedBase !== null ? schedBase.toString(10) : null,
            visibility: l.visibility,
          };
        });

        const primaryPlanAssumptions =
          plans.length > 0
            ? extractSafeFireAssumptions(plans[0]!.assumptions)
            : {};

        return {
          view,
          asOf: today,
          baseCurrency: meta.baseCurrency,
          ownerOccupiedHomeExcluded: true,
          incompleteValuation:
            missingPrices.length > 0 || missingFxCurrencies.size > 0,
          missingPrices,
          missingFxCurrencies: [...missingFxCurrencies].sort(),
          savedAssumptions: primaryPlanAssumptions,
          fireAccounts,
          activeLoans,
          monthlyBaseline: {
            avgIncomeMinor: (totalIncome / divisor).toString(10),
            avgExpenseMinor: (totalExpense / divisor).toString(10),
            totalMonthlyDebtServiceMinor: totalMonthlyDebtService.toString(10),
            monthsObserved,
            debtServiceIncomplete,
            baselineIncomplete,
          },
        };
      });
      return sanitizeForLlmToolResult(result);
    }
  }
}
