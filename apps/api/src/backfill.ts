import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  type BackfillNetWorthBodyDto,
  BackfillNetWorthBodySchema,
  type BackfillNetWorthResponseDto,
  BackfillNetWorthResponseSchema,
  type GetNetWorthHistoryQueryDto,
  GetNetWorthHistoryQuerySchema,
  type GetNetWorthPerformanceQueryDto,
  GetNetWorthPerformanceQuerySchema,
  type ListNetWorthRunsQueryDto,
  ListNetWorthRunsQuerySchema,
  type ListNetWorthRunsResponseDto,
  ListNetWorthRunsResponseSchema,
  type NetWorthHistoryResponseDto,
  NetWorthHistoryResponseSchema,
  type NetWorthPerformanceResponseDto,
  NetWorthPerformanceResponseSchema,
  type NetWorthRunIdParamsDto,
  NetWorthRunIdParamsSchema,
  type NetWorthRunResponseDto,
  NetWorthRunResponseSchema,
  type ValuationRunDto,
  type ValuationRunStateDto,
  type WealthDayDto,
  type WealthGapDto,
} from "@tresorium/contracts";
import {
  addDaysIsoDay,
  aggregateWealthDaysAcrossScopes,
  applyPersonalLoanAdjustmentsToLines,
  applyPersonalSettlementAdjustmentsToLines,
  assertIsoDay,
  assertPgBigInt,
  type BondDayValuation,
  type BondValuationSeries,
  ConflictError,
  convertMoney,
  countCalendarDays,
  type Ctx,
  type Currency,
  type DailyWealthPoint,
  type Day,
  DomainError,
  evaluateWealthPerformance,
  type Id,
  isRole,
  isUuid,
  normalizeCurrency,
  NotFoundError,
  type Observation,
  type OkiDay,
  type OkiDayComponent,
  type PersonalLoanKind,
  type PersonalLoanLineAdjustmentInput,
  type PersonalSettlementLineAdjustmentInput,
  type PreciousMetalCode,
  type Quote,
  type QuoteBasis,
  type Ratio,
  reconstructDailyNetWorth,
  type Role,
  type Scope,
  splitIntoMonthChunks,
  type SupportedCurrency,
  ValidationError,
  type WealthAccountInput,
  type WealthBrokerTradeInput,
  type WealthExternalCashFlow,
  type WealthFxQuoteInput,
  type WealthGap,
  type WealthInstrumentInput,
  type WealthLoanInput,
  type WealthManualCryptoInput,
  type WealthMarketQuoteInput,
  type WealthMetalLotInput,
  type WealthObservedWalletInput,
  type WealthPersonalClaimInput,
  type WealthPropertyInput,
  type WealthRentalDepositInput,
  type WealthTransactionInput,
} from "@tresorium/core";
import { getPack } from "@tresorium/country-packs";
import "@tresorium/country-packs/pl";
import { plBondValuationEngine } from "@tresorium/country-packs/pl/bonds";
import { assertScope, type ScopeDb, type Tx, withScope } from "@tresorium/db";
import {
  fix,
  type FixOptions,
  MARKET_SCHEDULES_BY_MIC,
  type MarketKind,
  quotesWithMeta,
} from "@tresorium/providers";
import type { Dispatcher } from "undici";
import { getTodayInTimeZone } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import { readMacroSeriesFromDb } from "./macro.js";
import {
  hasWorkspaceMarketCredentialsInTx,
  resolveWorkspaceMarketProvider,
} from "./marketProviders.js";
import {
  type ActiveOkiValuationRunInfo,
  computeOkiDailyValuationForScope,
  loadCarriedPriorOkiForRun,
  loadScopeOkiInputs,
  type ScopeOkiSnapshot,
  stageOkiDayComponents,
  stageOkiDays,
  verifyStagedOkiRunCompleteness,
} from "./okiDays.js";
import {
  assertInvestmentsModuleEnabled,
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { type MarketProvidersMap } from "./quotes.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import type { KekKeyring } from "./vault.js";
import {
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "./visibility.js";

const BASE36_UUID_MAX_GAP_SUMMARY = 250;

interface StoredRunContext {
  readonly ctx: Ctx;
  readonly pool?: ScopeDb;
}

const runContextRegistry = new Map<Id, StoredRunContext>();

export interface BackfillOptions {
  readonly pool?: ScopeDb;
  readonly workerPool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly runScoped?: ScopedRunner;
  readonly baseCurrency?: Currency;
  readonly earliestDirtyDay?: Day;
  readonly bonds?: BondValuationSeries;
  readonly bondsByDay?: ReadonlyMap<Day, bigint>;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly fxOptions?: FixOptions;
  readonly prefetchedQuotes?: readonly WealthMarketQuoteInput[];
  readonly prefetchedFxQuotes?: readonly WealthFxQuoteInput[];
  readonly onBeforeMonthChunk?: (
    yearMonth: string,
    runId: Id,
    chunkIndex: number,
  ) => Promise<void> | void;
  readonly onAfterMonthChunk?: (
    yearMonth: string,
    runId: Id,
    chunkIndex: number,
  ) => Promise<void> | void;
  readonly keepRunningOnError?: boolean;
  readonly now?: () => string;
}

export interface PublishOptions {
  readonly ctx?: Ctx;
  readonly pool?: ScopeDb;
  readonly runScoped?: ScopedRunner;
  readonly now?: () => string;
}

export interface RegisterNetWorthRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly fxOptions?: FixOptions;
  readonly now?: () => string;
}

interface ScopeRowDb {
  readonly workspace_id: Id;
  readonly id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private" | "shared";
}

interface AccountRowDb {
  readonly id: Id;
  readonly currency: string;
  readonly opening_state: "known" | "unknown";
  readonly opening_balance_minor: string;
  readonly opening_balance_on: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface TransactionRowDb {
  readonly id: Id;
  readonly account_id: Id;
  readonly booked_on: string;
  readonly amount_minor: string;
  readonly base_amount_minor: string | null;
  readonly fx_snapshot_id: Id | null;
  readonly status: string;
  readonly posting_kind: "ordinary" | "balance_adjustment";
  readonly revision: string;
}

interface PortfolioRowDb {
  readonly id: Id;
  readonly tax_wrapper: string;
  readonly settlement_account_id: Id | null;
  readonly archived_at: Date | string | null;
}

interface TradeRowDb {
  readonly id: Id;
  readonly portfolio_id: Id;
  readonly instrument_id: Id | null;
  readonly kind: string;
  readonly occurred_at: Date | string;
  readonly sequence: number;
  readonly tax_day: string;
  readonly qty_atoms: string | null;
  readonly qty_scale: number | null;
  readonly split_n: string | null;
  readonly split_d: string | null;
  readonly status: string;
  readonly revision: string;
  readonly portfolio_archived_at: Date | string | null;
  readonly inst_symbol: string | null;
  readonly inst_mic: string | null;
  readonly inst_isin: string | null;
  readonly inst_kind: WealthInstrumentInput["kind"] | null;
  readonly inst_currency: string | null;
  readonly inst_scale: number | null;
}

interface CryptoAddressRowDb {
  readonly id: Id;
  readonly chain: string;
  readonly coingecko_id: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface CryptoObservationRowDb {
  readonly id: Id;
  readonly address_id: Id;
  readonly chain: string;
  readonly coingecko_id: string;
  readonly observed_at: Date | string;
  readonly atoms: string;
  readonly scale: number;
  readonly revision: string;
}

interface CryptoManualRowDb {
  readonly id: Id;
  readonly chain: string;
  readonly coingecko_id: string;
  readonly trade_kind: string;
  readonly acquired_at: Date | string;
  readonly tax_day: string;
  readonly atoms: string;
  readonly scale: number;
  readonly revision: string;
}

interface MetalLotRowDb {
  readonly id: Id;
  readonly metal_code: PreciousMetalCode;
  readonly units: number;
  readonly gross_grams_n: string;
  readonly gross_grams_d: string;
  readonly purity_per_mille_n: string;
  readonly purity_per_mille_d: string;
  readonly acquired_on: string;
  readonly spread_bps: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface PropertyRowDb {
  readonly id: Id;
  readonly currency: string;
  readonly acquired_on: string;
  readonly acquisition_cost_minor: string;
  readonly disposed_on: string | null;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface AppraisalRowDb {
  readonly id: Id;
  readonly property_id: Id;
  readonly valued_on: string;
  readonly value_minor: string;
  readonly currency: string;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface LoanRowDb {
  readonly id: Id;
  readonly currency: string;
  readonly principal_minor: string;
  readonly current_balance_minor: string;
  readonly started_on: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface InstallmentRowDb {
  readonly id: Id;
  readonly loan_id: Id;
  readonly paid_on: string;
  readonly opening_balance_minor: string;
  readonly outstanding_minor: string;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface MarketQuoteRowDb {
  readonly source: string;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: string;
  readonly effective_day: string;
  readonly quoted_at: Date | string;
  readonly basis: QuoteBasis;
  readonly value_n: string;
  readonly value_d: string;
  readonly revision: number;
}

interface FxSnapshotRowDb {
  readonly source: string;
  readonly effective_day: string;
  readonly quoted_at: Date | string;
  readonly basis: QuoteBasis;
  readonly from_currency: string;
  readonly to_currency: string;
  readonly rate_n: string;
  readonly rate_d: string;
}

interface ValuationRunRowDb {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private" | "shared";
  readonly generation: string;
  readonly state: ValuationRunStateDto;
  readonly base_currency: string;
  readonly from_day: string;
  readonly to_day: string;
  readonly earliest_dirty_day: string | null;
  readonly source_revision: string;
  readonly membership_epoch: string;
  readonly missing_count: number;
  readonly missing_summary: unknown;
  readonly is_active: boolean;
  readonly published_at: Date | string | null;
  readonly created_at: Date | string;
}

interface WealthDayRowDb {
  readonly scope_id: Id;
  readonly day: string;
  readonly base_currency: string;
  readonly cash_minor: string;
  readonly broker_minor: string;
  readonly wallet_minor: string | null;
  readonly manual_crypto_minor: string;
  readonly metals_minor: string;
  readonly property_minor: string;
  readonly bonds_minor: string;
  readonly receivables_minor: string;
  readonly loans_minor: string;
  readonly payables_minor: string;
  readonly assets_minor: string;
  readonly liabilities_minor: string;
  readonly total_minor: string;
  readonly is_complete: boolean;
  readonly missing: unknown;
}

export interface ScopeLedgerSnapshot {
  readonly membershipEpoch: bigint;
  readonly workspaceCurrency: SupportedCurrency;
  readonly workspaceCountry: string;
  readonly workspaceTimeZone: string;
  readonly baseCurrency: SupportedCurrency;
  readonly sourceRevision: string;
  readonly accounts: WealthAccountInput[];
  readonly transactions: WealthTransactionInput[];
  readonly instruments: WealthInstrumentInput[];
  readonly brokerTrades: WealthBrokerTradeInput[];
  readonly observedWallets: WealthObservedWalletInput[];
  readonly manualCryptoPositions: WealthManualCryptoInput[];
  readonly metalLots: WealthMetalLotInput[];
  readonly properties: WealthPropertyInput[];
  readonly loans: WealthLoanInput[];
  readonly personalClaims: WealthPersonalClaimInput[];
  readonly rentalDeposits: WealthRentalDepositInput[];
  readonly bondPositions: ReadonlyArray<{
    readonly id: Id;
    readonly portfolioId: Id | null;
    readonly series: string;
    readonly units: number;
    readonly boughtOn: Day;
    readonly redeemedOn: Day | null;
    readonly earlyRedeemed: boolean;
  }>;
  readonly macroObservations: readonly Observation[];
  readonly oki: ScopeOkiSnapshot;
  readonly foreignCurrencies: SupportedCurrency[];
  readonly marketCandidateKeys: string[];
  readonly instrumentMetaForFetch: ReadonlyArray<{
    readonly key: string;
    readonly currency: SupportedCurrency;
    readonly kind: "equity" | "crypto" | "metal" | "goldPL";
    readonly mic: string;
    readonly basis: QuoteBasis;
  }>;
}

function toIsoTimestamp(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toNullableIsoTimestamp(val: Date | string | null): string | null {
  return val === null ? null : toIsoTimestamp(val);
}

export function mapWealthGaps(raw: unknown): WealthGapDto[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WealthGapDto[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const g = item as Record<string, unknown>;
    if (
      typeof g.kind === "string" &&
      typeof g.day === "string" &&
      typeof g.instrument === "string" &&
      typeof g.currency === "string" &&
      typeof g.reason === "string"
    ) {
      out.push({
        kind: g.kind as WealthGapDto["kind"],
        day: g.day,
        instrument: g.instrument,
        currency: g.currency,
        reason: g.reason,
        lastKnownDay: typeof g.lastKnownDay === "string" ? g.lastKnownDay : null,
      });
    }
  }
  return out;
}

function mapValuationRunDto(row: ValuationRunRowDb): ValuationRunDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    generation: row.generation,
    state: row.state,
    baseCurrency: normalizeCurrency(row.base_currency),
    fromDay: row.from_day,
    toDay: row.to_day,
    earliestDirtyDay: row.earliest_dirty_day,
    sourceRevision: row.source_revision,
    membershipEpoch: row.membership_epoch,
    missingCount: row.missing_count,
    missingSummary: mapWealthGaps(row.missing_summary),
    isActive: row.is_active,
    publishedAt: toNullableIsoTimestamp(row.published_at),
    createdAt: toIsoTimestamp(row.created_at),
    revision: Number.parseInt(String((row as { revision?: string }).revision ?? "1"), 10) || 1,
  };
}

function mapDailyPointToDto(pt: DailyWealthPoint): WealthDayDto {
  return {
    day: pt.day,
    baseCurrency: pt.baseCurrency,
    cashMinor: pt.cash.toString(10),
    brokerMinor: pt.broker.toString(10),
    walletMinor: pt.wallet !== null ? pt.wallet.toString(10) : null,
    manualCryptoMinor: pt.manualCrypto.toString(10),
    metalsMinor: pt.metals.toString(10),
    propertyMinor: pt.property.toString(10),
    bondsMinor: pt.bonds.toString(10),
    receivablesMinor: (pt.receivables ?? 0n).toString(10),
    loansMinor: pt.loans.toString(10),
    payablesMinor: (pt.payables ?? 0n).toString(10),
    assetsMinor: pt.assets.toString(10),
    liabilitiesMinor: pt.liabilities.toString(10),
    totalMinor: pt.total.toString(10),
    isComplete: pt.isComplete,
    missing: pt.missing.map((g) => ({
      kind: g.kind,
      day: g.day,
      instrument: g.instrument,
      currency: g.currency,
      reason: g.reason,
      lastKnownDay: g.lastKnownDay,
    })),
    pricedAsOf: { ...pt.pricedAsOf },
  };
}

async function execScoped<T>(
  ctx: Ctx,
  fn: (tx: Tx) => Promise<T>,
  options: { readonly runScoped?: ScopedRunner; readonly pool?: ScopeDb } = {},
): Promise<T> {
  if (options.runScoped) {
    return await options.runScoped(fn);
  }
  return await withScope(
    ctx,
    fn,
    options.pool ? { pool: options.pool } : undefined,
  );
}

export async function loadScopeLedgerSnapshot(
  tx: Tx,
  scope: Scope,
  baseCurrencyOverride: Currency | undefined,
  from: Day,
  to: Day,
): Promise<ScopeLedgerSnapshot> {
  const membershipEpoch = await readActiveMembershipEpoch(tx);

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
  const workspaceCurrency = normalizeCurrency(ws?.base_currency ?? "PLN");
  const workspaceCountry = (ws?.country ?? "PL").trim().toUpperCase();
  const workspaceTimeZone = ws?.timezone ?? "UTC";
  const baseCurrency = normalizeCurrency(
    baseCurrencyOverride ?? workspaceCurrency,
  );

  // Sequential queries on single PgClient (never Promise.all inside one ScopeTx)
  const accountsRes = await tx.client.query<AccountRowDb>(
    `SELECT id, currency, opening_state, opening_balance_minor::text AS opening_balance_minor,
            opening_balance_on::text AS opening_balance_on,
            archived_at, revision::text AS revision
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  const txRes = await tx.client.query<TransactionRowDb>(
    `SELECT id, account_id, booked_on::text AS booked_on,
            amount_minor::text AS amount_minor,
            base_amount_minor::text AS base_amount_minor,
            fx_snapshot_id, status, posting_kind,
            revision::text AS revision
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND booked_on <= $3::date
     ORDER BY booked_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const portfoliosRes = await tx.client.query<PortfolioRowDb>(
    `SELECT id, tax_wrapper, settlement_account_id, archived_at
     FROM public.portfolios
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  const tradesRes = await tx.client.query<TradeRowDb>(
    `SELECT t.id, t.portfolio_id, t.instrument_id, t.kind, t.occurred_at,
            t.sequence, t.tax_day::text AS tax_day,
            t.qty_atoms::text AS qty_atoms, t.qty_scale,
            t.split_n::text AS split_n, t.split_d::text AS split_d,
            t.status, t.revision::text AS revision,
            p.archived_at AS portfolio_archived_at,
            i.symbol AS inst_symbol, i.mic AS inst_mic, i.isin AS inst_isin,
            i.kind AS inst_kind, i.currency AS inst_currency, i.scale AS inst_scale
     FROM public.trades t
     JOIN public.portfolios p
       ON p.workspace_id = t.workspace_id
      AND p.scope_id = t.scope_id
      AND p.id = t.portfolio_id
     LEFT JOIN public.instruments i
       ON i.id = t.instrument_id
     WHERE t.workspace_id = $1::uuid
       AND t.scope_id = $2::uuid
       AND t.tax_day <= $3::date
     ORDER BY t.occurred_at ASC, t.sequence ASC, t.id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const addrRes = await tx.client.query<CryptoAddressRowDb>(
    `SELECT id, chain, coingecko_id, archived_at, revision::text AS revision
     FROM public.crypto_addresses
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  const obsRes = await tx.client.query<CryptoObservationRowDb>(
    `SELECT id, address_id, chain, coingecko_id, observed_at,
            atoms::text AS atoms, scale, revision::text AS revision
     FROM public.crypto_balance_observations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND (observed_at AT TIME ZONE 'UTC')::date <= $3::date
     ORDER BY observed_at ASC, created_at ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const manualCryptoRes = await tx.client.query<CryptoManualRowDb>(
    `SELECT id, chain, coingecko_id, trade_kind, acquired_at,
            tax_day::text AS tax_day, atoms::text AS atoms, scale,
            revision::text AS revision
     FROM public.crypto_manual_positions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND tax_day <= $3::date
     ORDER BY tax_day ASC, acquired_at ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const metalsRes = await tx.client.query<MetalLotRowDb>(
    `SELECT id, metal_code, units,
            gross_grams_n::text AS gross_grams_n,
            gross_grams_d::text AS gross_grams_d,
            purity_per_mille_n::text AS purity_per_mille_n,
            purity_per_mille_d::text AS purity_per_mille_d,
            acquired_on::text AS acquired_on,
            spread_bps::text AS spread_bps,
            archived_at, revision::text AS revision
     FROM public.metal_lots
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND acquired_on <= $3::date
     ORDER BY acquired_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const propsRes = await tx.client.query<PropertyRowDb>(
    `SELECT id, currency, acquired_on::text AS acquired_on,
            acquisition_cost_minor::text AS acquisition_cost_minor,
            disposed_on::text AS disposed_on,
            archived_at, revision::text AS revision
     FROM public.properties
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND acquired_on <= $3::date
     ORDER BY acquired_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const appraisalsRes = await tx.client.query<AppraisalRowDb>(
    `SELECT id, property_id, valued_on::text AS valued_on,
            value_minor::text AS value_minor, currency, created_at,
            revision::text AS revision
     FROM public.appraisals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND valued_on <= $3::date
     ORDER BY valued_on ASC, created_at ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const loansRes = await tx.client.query<LoanRowDb>(
    `SELECT id, currency, principal_minor::text AS principal_minor,
            current_balance_minor::text AS current_balance_minor,
            started_on::text AS started_on,
            archived_at, revision::text AS revision
     FROM public.loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND started_on <= $3::date
     ORDER BY started_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const instRes = await tx.client.query<InstallmentRowDb>(
    `SELECT id, loan_id, paid_on::text AS paid_on,
            opening_balance_minor::text AS opening_balance_minor,
            outstanding_minor::text AS outstanding_minor,
            created_at, revision::text AS revision
     FROM public.installments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND paid_on <= $3::date
     ORDER BY paid_on ASC, created_at ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const bondsRes = await tx.client.query<{
    id: Id;
    portfolio_id: Id | null;
    series: string;
    units: number;
    bought_on: string;
    redeemed_on: string | null;
    early_redeemed: boolean;
    revision: string;
  }>(
    `SELECT id, portfolio_id, series, units, bought_on::text AS bought_on,
            redeemed_on::text AS redeemed_on, early_redeemed,
            revision::text AS revision
     FROM public.bond_positions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND bought_on <= $3::date
     ORDER BY bought_on ASC, created_at ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const macroObservations: Observation[] =
    bondsRes.rows.length > 0
      ? await readMacroSeriesFromDb(tx.client, {
          country: getPack((workspaceCountry || "pl").toLowerCase())?.bondValuationEngines[0]
            ? workspaceCountry.toUpperCase()
            : "PL",
          asOf: to,
        })
      : [];

  const oki = await loadScopeOkiInputs(tx, scope, to);

  const personalLoansRes = await tx.client.query<{
    id: Id;
    kind: PersonalLoanKind;
    currency: string;
    principal_minor: string;
    occurred_on: string;
    due_on: string | null;
    revision: string;
  }>(
    `SELECT id, kind, currency, principal_minor::text AS principal_minor,
            occurred_on::text AS occurred_on, due_on::text AS due_on,
            revision::text AS revision
     FROM public.personal_loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND occurred_on <= $3::date
     ORDER BY occurred_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const personalSettlementsRes = await tx.client.query<{
    id: Id;
    claim_id: Id;
    counter_claim_id: Id | null;
    settled_on: string;
    amount_minor: string;
    settled_claim_minor: string;
    revision: string;
  }>(
    `SELECT id, claim_id, counter_claim_id,
            settled_on::text AS settled_on,
            amount_minor::text AS amount_minor,
            settled_claim_minor::text AS settled_claim_minor,
            revision::text AS revision
     FROM public.personal_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND settled_on <= $3::date
     ORDER BY settled_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const claimValuationsRes = await tx.client.query<{
    id: Id;
    claim_id: Id;
    as_of: string;
    recoverable_minor: string;
    revision: string;
  }>(
    `SELECT id, claim_id, as_of::text AS as_of,
            recoverable_minor::text AS recoverable_minor,
            revision::text AS revision
     FROM public.claim_valuations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND as_of <= $3::date
     ORDER BY as_of ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  const rentalDepositsRes = await tx.client.query<{
    id: Id;
    asset_id: Id;
    day: string;
    kind: "received" | "refunded" | "forfeited";
    minor: string;
    currency: string;
    revision: string;
  }>(
    `SELECT id, asset_id, to_char(day, 'YYYY-MM-DD') AS day,
            kind, minor::text AS minor, currency,
            revision::text AS revision
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND day <= $3::date
     ORDER BY day ASC, created_at ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, to],
  );

  // Build deterministic source revision digest across all scope inputs <= to
  const digestPayload = {
    v: 1,
    scopeId: scope.scope_id,
    baseCurrency,
    from,
    to,
    accounts: accountsRes.rows.map((r) => [
      r.id,
      r.currency,
      r.opening_state,
      r.opening_balance_minor,
      r.opening_balance_on,
      r.archived_at !== null,
      r.revision,
    ]),
    transactions: txRes.rows.map((r) => [
      r.id,
      r.account_id,
      r.booked_on,
      r.amount_minor,
      r.base_amount_minor,
      r.fx_snapshot_id,
      r.status,
      r.posting_kind,
      r.revision,
    ]),
    portfolios: portfoliosRes.rows.map((r) => [
      r.id,
      r.tax_wrapper,
      r.settlement_account_id,
      r.archived_at !== null,
    ]),
    trades: tradesRes.rows.map((r) => [
      r.id,
      r.portfolio_id,
      r.instrument_id,
      r.kind,
      r.status,
      r.tax_day,
      r.qty_atoms,
      r.qty_scale,
      r.split_n,
      r.split_d,
      r.revision,
    ]),
    cryptoAddresses: addrRes.rows.map((r) => [
      r.id,
      r.chain,
      r.coingecko_id,
      r.archived_at !== null,
      r.revision,
    ]),
    cryptoObservations: obsRes.rows.map((r) => [
      r.id,
      r.address_id,
      toIsoTimestamp(r.observed_at),
      r.atoms,
      r.scale,
      r.revision,
    ]),
    manualCrypto: manualCryptoRes.rows.map((r) => [
      r.id,
      r.chain,
      r.coingecko_id,
      r.trade_kind,
      r.tax_day,
      r.atoms,
      r.scale,
      r.revision,
    ]),
    metalLots: metalsRes.rows.map((r) => [
      r.id,
      r.metal_code,
      r.units,
      r.gross_grams_n,
      r.gross_grams_d,
      r.purity_per_mille_n,
      r.purity_per_mille_d,
      r.acquired_on,
      r.spread_bps,
      r.archived_at !== null,
      r.revision,
    ]),
    properties: propsRes.rows.map((r) => [
      r.id,
      r.currency,
      r.acquired_on,
      r.acquisition_cost_minor,
      r.disposed_on,
      r.archived_at !== null,
      r.revision,
    ]),
    appraisals: appraisalsRes.rows.map((r) => [
      r.id,
      r.property_id,
      r.valued_on,
      r.value_minor,
      r.currency,
      r.revision,
    ]),
    loans: loansRes.rows.map((r) => [
      r.id,
      r.currency,
      r.principal_minor,
      r.started_on,
    ]),
    installments: instRes.rows.map((r) => [
      r.id,
      r.loan_id,
      r.paid_on,
      r.opening_balance_minor,
      r.outstanding_minor,
      r.revision,
    ]),
    ...(bondsRes.rows.length > 0
      ? {
          bondPositions: bondsRes.rows.map((r) => [
            r.id,
            r.series,
            r.units,
            r.bought_on,
            r.redeemed_on,
            r.early_redeemed,
            r.revision,
          ]),
          macroObservations: macroObservations.map((m) => [
            m.kind,
            m.period,
            m.publishedAt ?? null,
            m.valueBps?.toString() ?? m.value.n.toString(),
          ]),
        }
      : {}),
    ...(oki.accounts.length > 0
      ? {
          oki: oki.digestPayload,
        }
      : {}),
    ...(personalLoansRes.rows.length > 0 ||
    personalSettlementsRes.rows.length > 0 ||
    claimValuationsRes.rows.length > 0
      ? {
          personalLoans: personalLoansRes.rows.map((r) => [
            r.id,
            r.kind,
            r.currency,
            r.principal_minor,
            r.occurred_on,
            r.due_on,
            r.revision,
          ]),
          personalSettlements: personalSettlementsRes.rows.map((r) => [
            r.id,
            r.claim_id,
            r.counter_claim_id,
            r.settled_on,
            r.amount_minor,
            r.settled_claim_minor,
            r.revision,
          ]),
          claimValuations: claimValuationsRes.rows.map((r) => [
            r.id,
            r.claim_id,
            r.as_of,
            r.recoverable_minor,
            r.revision,
          ]),
        }
      : {}),
    ...(rentalDepositsRes.rows.length > 0
      ? {
          rentalDeposits: rentalDepositsRes.rows.map((r) => [
            r.id,
            r.asset_id,
            r.day,
            r.kind,
            r.minor,
            r.currency,
            r.revision,
          ]),
        }
      : {}),
  };

  const sourceRevision = crypto
    .createHash("sha256")
    .update(JSON.stringify(digestPayload))
    .digest("hex");

  const activeAccountIds = new Set<Id>();
  const accounts: WealthAccountInput[] = [];
  const foreignCurrencies = new Set<SupportedCurrency>();
  for (const r of accountsRes.rows) {
    // Preserve archived accounts in historical wealth reconstruction (closed zero-balance accounts still contribute 0n)
    activeAccountIds.add(r.id);
    const ccy = normalizeCurrency(r.currency);
    if (r.opening_state !== "unknown" && ccy !== baseCurrency) {
      foreignCurrencies.add(ccy);
    }
    accounts.push({
      id: r.id,
      currency: ccy,
      openingBalanceMinor: BigInt(r.opening_balance_minor),
      openingBalanceOn: assertIsoDay(r.opening_balance_on),
      openingState: r.opening_state,
    });
  }

  const transactions: WealthTransactionInput[] = [];
  for (const r of txRes.rows) {
    if (!activeAccountIds.has(r.account_id)) continue;
    if (r.status !== "posted") continue;
    transactions.push({
      id: r.id,
      accountId: r.account_id,
      bookedOn: assertIsoDay(r.booked_on),
      amountMinor: BigInt(r.amount_minor),
      status: "posted",
    });
  }

  const instrumentMap = new Map<Id, WealthInstrumentInput>();
  const brokerTrades: WealthBrokerTradeInput[] = [];
  const marketCandidateKeys = new Set<string>();
  const instrumentMetaMap = new Map<
    string,
    {
      readonly key: string;
      readonly currency: SupportedCurrency;
      readonly kind: "equity" | "crypto" | "metal" | "goldPL";
      readonly mic: string;
      readonly basis: QuoteBasis;
    }
  >();

  for (const r of tradesRes.rows) {
    if (!r.instrument_id || !r.inst_symbol || !r.inst_currency || !r.inst_kind) {
      continue;
    }
    if (r.kind !== "buy" && r.kind !== "sell" && r.kind !== "split") {
      continue;
    }
    const instCcy = normalizeCurrency(r.inst_currency);
    if (instCcy !== baseCurrency) foreignCurrencies.add(instCcy);

    if (!instrumentMap.has(r.instrument_id)) {
      const sym = r.inst_symbol.trim().toUpperCase();
      const mic = r.inst_mic?.trim().toUpperCase() ?? "";
      instrumentMap.set(r.instrument_id, {
        id: r.instrument_id,
        symbol: sym,
        mic: mic || null,
        isin: r.inst_isin,
        kind: r.inst_kind,
        currency: instCcy,
        scale: r.inst_scale ?? 8,
      });

      const primaryKey =
        r.inst_kind === "crypto"
          ? `crypto:${r.inst_symbol.trim().toLowerCase()}`
          : r.inst_kind === "metal"
            ? `metal:${sym}`
            : mic
              ? `equity:${mic}:${sym}`
              : sym;
      marketCandidateKeys.add(primaryKey);
      marketCandidateKeys.add(sym);
      if (mic) {
        marketCandidateKeys.add(`${mic}:${sym}`);
      }
      if (r.inst_isin && r.inst_isin.trim().length > 0) {
        marketCandidateKeys.add(r.inst_isin.trim().toUpperCase());
      }
      if (r.inst_kind === "crypto") {
        marketCandidateKeys.add(r.inst_symbol.trim().toLowerCase());
      }
      instrumentMetaMap.set(primaryKey, {
        key: primaryKey,
        currency: instCcy,
        kind: r.inst_kind === "crypto" ? "crypto" : r.inst_kind === "metal" ? "metal" : "equity",
        mic: r.inst_kind === "metal" ? "" : mic,
        basis: "raw",
      });
    }

    brokerTrades.push({
      id: r.id,
      portfolioId: r.portfolio_id,
      instrumentId: r.instrument_id,
      kind: r.kind,
      occurredAt: toIsoTimestamp(r.occurred_at),
      occurredDay: assertIsoDay(r.tax_day),
      sequence: r.sequence,
      status:
        r.status === "active" || r.status === "superseded" || r.status === "voided"
          ? r.status
          : "active",
      ...(r.qty_atoms !== null && r.qty_scale !== null
        ? { quantity: { atoms: BigInt(r.qty_atoms), scale: r.qty_scale } }
        : {}),
      ...(r.split_n !== null && r.split_d !== null
        ? { splitRatio: { n: BigInt(r.split_n), d: BigInt(r.split_d) } }
        : {}),
    });
  }

  const obsByAddr = new Map<Id, CryptoObservationRowDb[]>();
  for (const r of obsRes.rows) {
    let list = obsByAddr.get(r.address_id);
    if (!list) {
      list = [];
      obsByAddr.set(r.address_id, list);
    }
    list.push(r);
  }

  const observedWallets: WealthObservedWalletInput[] = [];
  for (const addr of addrRes.rows) {
    const addrObs = obsByAddr.get(addr.id) ?? [];
    const cgId = addr.coingecko_id.trim().toLowerCase();
    const cryptoKey = `crypto:${cgId}`;
    marketCandidateKeys.add(cryptoKey);
    marketCandidateKeys.add(cgId);
    if (!instrumentMetaMap.has(cryptoKey)) {
      instrumentMetaMap.set(cryptoKey, {
        key: cryptoKey,
        currency: baseCurrency,
        kind: "crypto",
        mic: "CRYPTO",
        basis: "raw",
      });
    }
    observedWallets.push({
      id: addr.id,
      chain: addr.chain,
      coingeckoId: cgId,
      observations: addrObs.map((o) => {
        const iso = toIsoTimestamp(o.observed_at);
        return {
          observedAt: iso,
          observedOn: assertIsoDay(iso.slice(0, 10)),
          quantity: { atoms: BigInt(o.atoms), scale: o.scale },
        };
      }),
    });
  }

  const manualCryptoPositions: WealthManualCryptoInput[] = [];
  for (const r of manualCryptoRes.rows) {
    if (
      r.trade_kind !== "buy" &&
      r.trade_kind !== "sell" &&
      r.trade_kind !== "deposit" &&
      r.trade_kind !== "withdrawal" &&
      r.trade_kind !== "fee"
    ) {
      continue;
    }
    const cgId = r.coingecko_id.trim().toLowerCase();
    const cryptoKey = `crypto:${cgId}`;
    marketCandidateKeys.add(cryptoKey);
    marketCandidateKeys.add(cgId);
    if (!instrumentMetaMap.has(cryptoKey)) {
      instrumentMetaMap.set(cryptoKey, {
        key: cryptoKey,
        currency: baseCurrency,
        kind: "crypto",
        mic: "CRYPTO",
        basis: "raw",
      });
    }
    manualCryptoPositions.push({
      id: r.id,
      chain: r.chain,
      coingeckoId: cgId,
      tradeKind: r.trade_kind,
      acquiredOn: assertIsoDay(r.tax_day),
      acquiredAt: toIsoTimestamp(r.acquired_at),
      quantity: { atoms: BigInt(r.atoms), scale: r.scale },
    });
  }

  const metalLots: WealthMetalLotInput[] = [];
  for (const r of metalsRes.rows) {
    const metalKey = `metal:${r.metal_code}`;
    marketCandidateKeys.add(metalKey);
    marketCandidateKeys.add(r.metal_code);
    if (!instrumentMetaMap.has(metalKey)) {
      instrumentMetaMap.set(metalKey, {
        key: metalKey,
        currency: baseCurrency,
        kind: "metal",
        mic: "",
        basis: "raw",
      });
    }
    if (r.metal_code === "XAU") {
      marketCandidateKeys.add("goldPL:XAU");
      if (!instrumentMetaMap.has("goldPL:XAU") && (baseCurrency === "PLN" || workspaceCountry === "PL")) {
        instrumentMetaMap.set("goldPL:XAU", {
          key: "goldPL:XAU",
          currency: "PLN",
          kind: "goldPL",
          mic: "",
          basis: "fixing",
        });
      }
    }
    metalLots.push({
      id: r.id,
      metalCode: r.metal_code,
      units: r.units,
      grossGramsPerUnit: {
        n: BigInt(r.gross_grams_n),
        d: BigInt(r.gross_grams_d),
      },
      purityPerMille: {
        n: BigInt(r.purity_per_mille_n),
        d: BigInt(r.purity_per_mille_d),
      },
      acquiredOn: assertIsoDay(r.acquired_on),
      spreadBps: BigInt(r.spread_bps),
    });
  }

  const appraisalsByProp = new Map<Id, AppraisalRowDb[]>();
  for (const a of appraisalsRes.rows) {
    const aCcy = normalizeCurrency(a.currency);
    if (aCcy !== baseCurrency) foreignCurrencies.add(aCcy);
    let list = appraisalsByProp.get(a.property_id);
    if (!list) {
      list = [];
      appraisalsByProp.set(a.property_id, list);
    }
    list.push(a);
  }

  const properties: WealthPropertyInput[] = [];
  for (const r of propsRes.rows) {
    const propCcy = normalizeCurrency(r.currency);
    if (propCcy !== baseCurrency) foreignCurrencies.add(propCcy);
    const propApprs = appraisalsByProp.get(r.id) ?? [];
    properties.push({
      id: r.id,
      currency: propCcy,
      acquiredOn: assertIsoDay(r.acquired_on),
      acquisitionCostMinor: BigInt(r.acquisition_cost_minor),
      disposedOn: r.disposed_on ? assertIsoDay(r.disposed_on) : null,
      appraisals: propApprs.map((a) => ({
        id: a.id,
        valuedOn: assertIsoDay(a.valued_on),
        valueMinor: BigInt(a.value_minor),
        currency: normalizeCurrency(a.currency),
        createdAt: toIsoTimestamp(a.created_at),
      })),
    });
  }

  const installmentsByLoan = new Map<Id, InstallmentRowDb[]>();
  for (const inst of instRes.rows) {
    let list = installmentsByLoan.get(inst.loan_id);
    if (!list) {
      list = [];
      installmentsByLoan.set(inst.loan_id, list);
    }
    list.push(inst);
  }

  const loans: WealthLoanInput[] = [];
  for (const r of loansRes.rows) {
    const loanCcy = normalizeCurrency(r.currency);
    if (loanCcy !== baseCurrency) foreignCurrencies.add(loanCcy);
    const loanInsts = installmentsByLoan.get(r.id) ?? [];
    loans.push({
      id: r.id,
      currency: loanCcy,
      principalMinor: BigInt(r.principal_minor),
      startedOn: assertIsoDay(r.started_on),
      installments: loanInsts.map((i) => ({
        id: i.id,
        paidOn: assertIsoDay(i.paid_on),
        openingBalanceMinor: BigInt(i.opening_balance_minor),
        outstandingMinor: BigInt(i.outstanding_minor),
        createdAt: toIsoTimestamp(i.created_at),
      })),
    });
  }

  const personalSettlementsByClaim = new Map<
    Id,
    Array<{
      readonly id: Id;
      readonly settledOn: Day;
      readonly settledClaimMinor: bigint;
    }>
  >();
  for (const s of personalSettlementsRes.rows) {
    const day = assertIsoDay(s.settled_on);
    let primaryList = personalSettlementsByClaim.get(s.claim_id);
    if (!primaryList) {
      primaryList = [];
      personalSettlementsByClaim.set(s.claim_id, primaryList);
    }
    primaryList.push({
      id: s.id,
      settledOn: day,
      settledClaimMinor: BigInt(s.settled_claim_minor),
    });
    if (s.counter_claim_id !== null) {
      let counterList = personalSettlementsByClaim.get(s.counter_claim_id);
      if (!counterList) {
        counterList = [];
        personalSettlementsByClaim.set(s.counter_claim_id, counterList);
      }
      counterList.push({
        id: s.id,
        settledOn: day,
        settledClaimMinor: BigInt(s.amount_minor),
      });
    }
  }

  const claimValuationsByClaim = new Map<
    Id,
    Array<{
      readonly id: Id;
      readonly asOf: Day;
      readonly recoverableMinor: bigint;
    }>
  >();
  for (const v of claimValuationsRes.rows) {
    let list = claimValuationsByClaim.get(v.claim_id);
    if (!list) {
      list = [];
      claimValuationsByClaim.set(v.claim_id, list);
    }
    list.push({
      id: v.id,
      asOf: assertIsoDay(v.as_of),
      recoverableMinor: BigInt(v.recoverable_minor),
    });
  }

  const personalClaims: WealthPersonalClaimInput[] = [];
  for (const r of personalLoansRes.rows) {
    const claimCcy = normalizeCurrency(r.currency);
    if (claimCcy !== baseCurrency) foreignCurrencies.add(claimCcy);
    personalClaims.push({
      id: r.id,
      kind: r.kind,
      currency: claimCcy,
      principalMinor: BigInt(r.principal_minor),
      occurredOn: assertIsoDay(r.occurred_on),
      dueOn: r.due_on ? assertIsoDay(r.due_on) : null,
      settlements: personalSettlementsByClaim.get(r.id) ?? [],
      valuations: claimValuationsByClaim.get(r.id) ?? [],
    });
  }

  const rentalDeposits: WealthRentalDepositInput[] = [];
  for (const r of rentalDepositsRes.rows) {
    const depCcy = normalizeCurrency(r.currency);
    if (depCcy !== baseCurrency) foreignCurrencies.add(depCcy);
    rentalDeposits.push({
      id: r.id,
      assetId: r.asset_id,
      day: assertIsoDay(r.day),
      kind: r.kind,
      minor: BigInt(r.minor),
      currency: depCcy,
    });
  }

  return {
    membershipEpoch,
    workspaceCurrency,
    workspaceCountry,
    workspaceTimeZone,
    baseCurrency,
    sourceRevision,
    accounts,
    transactions,
    instruments: [...instrumentMap.values()],
    brokerTrades,
    observedWallets,
    manualCryptoPositions,
    metalLots,
    properties,
    loans,
    personalClaims,
    rentalDeposits,
    bondPositions: bondsRes.rows.map((r) => ({
      id: r.id,
      portfolioId: r.portfolio_id,
      series: r.series,
      units: Number(r.units),
      boughtOn: assertIsoDay(r.bought_on),
      redeemedOn: r.redeemed_on ? assertIsoDay(r.redeemed_on) : null,
      earlyRedeemed: Boolean(r.early_redeemed),
    })),
    macroObservations,
    oki,
    foreignCurrencies:
      bondsRes.rows.length > 0 && baseCurrency !== "PLN"
        ? Array.from(new Set<SupportedCurrency>([...foreignCurrencies, "PLN"])).sort()
        : [...foreignCurrencies].sort(),
    marketCandidateKeys: [...marketCandidateKeys].sort(),
    instrumentMetaForFetch: [...instrumentMetaMap.values()],
  };
}

export function inferMarketQuoteUnit(row: {
  readonly instrument: string;
  readonly source: string;
  readonly mic: string;
}): "g" | "oz" | undefined {
  if (
    row.instrument.startsWith("goldPL:") ||
    row.source === "nbp:gold" ||
    row.source === "nbp_gold" ||
    row.source === "nbp_gold_fixing"
  ) {
    return "g";
  }
  if (
    row.instrument.startsWith("metal:") ||
    row.mic === "METAL" ||
    row.source === "metalpriceapi"
  ) {
    return "oz";
  }
  return undefined;
}

async function loadFxQuotesFromDb(
  tx: Tx,
  workspaceId: Id,
  scopeIds: readonly Id[],
  foreignCurrencies: readonly SupportedCurrency[],
  baseCurrency: SupportedCurrency,
  maxEffectiveDay: Day,
): Promise<WealthFxQuoteInput[]> {
  const foreignList = [...new Set(foreignCurrencies)].filter(
    (c) => c !== baseCurrency,
  );
  if (foreignList.length === 0) {
    return [];
  }

  const foreignSet = new Set(foreignList);
  const directInstruments = foreignList.flatMap((ccy) => [
    ccy,
    `${ccy}/${baseCurrency}`,
  ]);
  const inverseInstruments = [
    baseCurrency,
    ...foreignList.map((ccy) => `${baseCurrency}/${ccy}`),
  ];

  const fxQuotes: WealthFxQuoteInput[] = [];
  const fxMarketRes = await tx.client.query<
    MarketQuoteRowDb & {
      readonly from_currency: string;
      readonly to_currency: string;
    }
  >(
    `SELECT source, instrument, mic, currency, effective_day::text AS effective_day,
            quoted_at, basis, value_n::text AS value_n, value_d::text AS value_d, revision,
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
         (upper(instrument) = ANY($2::text[]) AND currency = $3::text)
         OR (upper(instrument) = ANY($4::text[]) AND currency = ANY($5::text[]))
       )
     ORDER BY effective_day ASC, (basis = 'fixing') DESC, revision ASC, quoted_at ASC`,
    [
      maxEffectiveDay,
      directInstruments,
      baseCurrency,
      inverseInstruments,
      foreignList,
    ],
  );

  for (const r of fxMarketRes.rows) {
    const fromCcy = normalizeCurrency(r.from_currency);
    const toCcy = normalizeCurrency(r.to_currency);
    const vn = BigInt(r.value_n);
    const vd = BigInt(r.value_d);
    if (vn <= 0n || vd <= 0n || fromCcy === toCcy) continue;
    if (toCcy === baseCurrency && foreignSet.has(fromCcy)) {
      fxQuotes.push({
        from: fromCcy,
        to: toCcy,
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: vn, d: vd },
        basis: r.basis,
        source: r.source,
        at: toIsoTimestamp(r.quoted_at),
      });
    } else if (fromCcy === baseCurrency && foreignSet.has(toCcy)) {
      fxQuotes.push({
        from: toCcy,
        to: baseCurrency,
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: vd, d: vn },
        basis: r.basis,
        source: r.source,
        at: toIsoTimestamp(r.quoted_at),
      });
    }
  }

  const fxSnapRes = await tx.client.query<FxSnapshotRowDb>(
    `SELECT source, effective_day::text AS effective_day, quoted_at, basis,
            from_currency, to_currency, rate_n::text AS rate_n, rate_d::text AS rate_d
     FROM public.fx_snapshots
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND effective_day <= $3::date
       AND (
         (from_currency = ANY($4::text[]) AND to_currency = $5::text)
         OR (from_currency = $5::text AND to_currency = ANY($4::text[]))
       )
     ORDER BY effective_day ASC, quoted_at ASC, id ASC`,
    [workspaceId, scopeIds, maxEffectiveDay, foreignList, baseCurrency],
  );

  for (const r of fxSnapRes.rows) {
    const fromCcy = normalizeCurrency(r.from_currency);
    const toCcy = normalizeCurrency(r.to_currency);
    const rn = BigInt(r.rate_n);
    const rd = BigInt(r.rate_d);
    if (rn <= 0n || rd <= 0n) continue;
    if (toCcy === baseCurrency) {
      fxQuotes.push({
        from: fromCcy,
        to: toCcy,
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: rn, d: rd },
        basis: r.basis,
        source: r.source,
        at: toIsoTimestamp(r.quoted_at),
      });
    } else if (fromCcy === baseCurrency) {
      fxQuotes.push({
        from: toCcy,
        to: baseCurrency,
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: rd, d: rn },
        basis: r.basis,
        source: r.source,
        at: toIsoTimestamp(r.quoted_at),
      });
    }
  }

  return fxQuotes;
}

async function loadCachedQuotesAndFxFromDb(
  tx: Tx,
  scope: Scope,
  snapshot: ScopeLedgerSnapshot,
  to: Day,
): Promise<{
  readonly quotes: WealthMarketQuoteInput[];
  readonly fxQuotes: WealthFxQuoteInput[];
}> {
  const quotes: WealthMarketQuoteInput[] = [];

  if (snapshot.marketCandidateKeys.length > 0) {
    const publicQuotesRes = await tx.client.query<MarketQuoteRowDb>(
      `SELECT source, instrument, mic, currency, effective_day::text AS effective_day,
              quoted_at, basis, value_n::text AS value_n, value_d::text AS value_d, revision
       FROM public.market_quotes
       WHERE interval = '1day'
         AND is_current = true
         AND effective_day <= $1::date
         AND instrument = ANY($2::text[])
         AND (
           basis = 'raw'
           OR (basis = 'fixing' AND (instrument LIKE 'goldPL:%' OR source = 'nbp:gold'))
         )
       ORDER BY effective_day ASC, (currency = $3::text) DESC, revision ASC, quoted_at ASC`,
      [to, snapshot.marketCandidateKeys, snapshot.baseCurrency],
    );

    for (const r of publicQuotesRes.rows) {
      const qCcy = normalizeCurrency(r.currency);
      if (qCcy !== snapshot.baseCurrency && !snapshot.foreignCurrencies.includes(qCcy)) {
        snapshot.foreignCurrencies.push(qCcy);
      }
      const unit = inferMarketQuoteUnit(r);
      quotes.push({
        instrument: r.instrument,
        currency: qCcy,
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: BigInt(r.value_n), d: BigInt(r.value_d) },
        basis: r.basis,
        mic: r.mic || null,
        ...(unit ? { unit } : {}),
        quotedAt: toIsoTimestamp(r.quoted_at),
        revision: r.revision,
        source: r.source,
      });
    }

    const byokRes = await tx.client.query<MarketQuoteRowDb>(
      `SELECT source, instrument, mic, currency, effective_day::text AS effective_day,
              quoted_at, basis, value_n::text AS value_n, value_d::text AS value_d,
              quote_revision AS revision
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND interval = '1day'
         AND is_current = true
         AND effective_day <= $3::date
         AND instrument = ANY($4::text[])
         AND (
           basis = 'raw'
           OR (basis = 'fixing' AND (instrument LIKE 'goldPL:%' OR source = 'nbp:gold'))
         )
       ORDER BY effective_day ASC, (currency = $5::text) DESC, quote_revision ASC, quoted_at ASC`,
      [
        scope.workspace_id,
        scope.scope_id,
        to,
        snapshot.marketCandidateKeys,
        snapshot.baseCurrency,
      ],
    );

    for (const r of byokRes.rows) {
      const qCcy = normalizeCurrency(r.currency);
      if (qCcy !== snapshot.baseCurrency && !snapshot.foreignCurrencies.includes(qCcy)) {
        snapshot.foreignCurrencies.push(qCcy);
      }
      const unit = inferMarketQuoteUnit(r);
      quotes.push({
        instrument: r.instrument,
        currency: qCcy,
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: BigInt(r.value_n), d: BigInt(r.value_d) },
        basis: r.basis,
        mic: r.mic || null,
        ...(unit ? { unit } : {}),
        quotedAt: toIsoTimestamp(r.quoted_at),
        revision: r.revision,
        source: r.source,
      });
    }
  }

  const fxQuotes = await loadFxQuotesFromDb(
    tx,
    scope.workspace_id,
    [scope.scope_id],
    snapshot.foreignCurrencies,
    snapshot.baseCurrency,
    to,
  );

  return { quotes, fxQuotes };
}

function hasUncoveredWeekdays(
  coveredDays: ReadonlySet<Day>,
  from: Day,
  to: Day,
): boolean {
  let cur = from;
  while (cur <= to) {
    const utcDow = new Date(`${cur}T12:00:00Z`).getUTCDay();
    if (utcDow >= 1 && utcDow <= 5 && !coveredDays.has(cur)) {
      return true;
    }
    cur = addDaysIsoDay(cur, 1);
  }
  return false;
}

export function isTradingCalendarDay(mic: string, day: Day): boolean {
  const normMic = mic.trim().toUpperCase();
  const schedule = MARKET_SCHEDULES_BY_MIC[normMic];
  if (schedule?.alwaysOpen) {
    return true;
  }
  const utcDow = new Date(`${day}T12:00:00Z`).getUTCDay();
  const isoDow = utcDow === 0 ? 7 : utcDow;
  const tradingDays = schedule?.tradingDays ?? [1, 2, 3, 4, 5];
  return tradingDays.includes(isoDow);
}

/**
 * Resolves the latest expected trading session day on or before `asOfDay` using
 * `MARKET_SCHEDULES_BY_MIC` (and optional exchange holiday set).
 */
export function resolveExpectedTradingSessionDay(
  asOfDay: Day,
  mic?: string | null,
  closedDays?: ReadonlySet<Day>,
): Day {
  const start = assertIsoDay(asOfDay);
  const normMic = (mic ?? "").trim().toUpperCase();
  let cur = start;
  for (let i = 0; i <= 14; i += 1) {
    if (
      isTradingCalendarDay(normMic, cur) &&
      !(closedDays?.has(cur) ?? false)
    ) {
      return cur;
    }
    cur = addDaysIsoDay(cur, -1);
  }
  return start;
}

/**
 * Fetches missing EOD quotes and FX rates strictly OUTSIDE any database transaction.
 */
async function prefetchMissingQuotesOutsideLocks(params: {
  readonly ctx?: Ctx;
  readonly scope?: Scope;
  readonly runScoped?: ScopedRunner;
  readonly keyring?: KekKeyring;
  readonly snapshot: ScopeLedgerSnapshot;
  readonly existingQuotes: readonly WealthMarketQuoteInput[];
  readonly existingFxQuotes: readonly WealthFxQuoteInput[];
  readonly from: Day;
  readonly to: Day;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly fxOptions?: FixOptions;
  readonly workerPool?: ScopeDb;
}): Promise<{
  readonly quotes: WealthMarketQuoteInput[];
  readonly fxQuotes: WealthFxQuoteInput[];
}> {
  const quotes: WealthMarketQuoteInput[] = [];
  const fxQuotes: WealthFxQuoteInput[] = [];

  if (
    (params.quoteProviders || (params.ctx && params.scope && params.runScoped)) &&
    params.snapshot.instrumentMetaForFetch.length > 0
  ) {
    const resolvedByKind = new Map<
      MarketKind,
      Awaited<ReturnType<typeof resolveWorkspaceMarketProvider>> | null
    >();

    for (const meta of params.snapshot.instrumentMetaForFetch) {
      let resolved = resolvedByKind.get(meta.kind);
      if (resolved === undefined) {
        if (params.ctx && params.scope && params.runScoped) {
          const res = await resolveWorkspaceMarketProvider({
            kind: meta.kind,
            runScoped: params.runScoped,
            ctx: params.ctx,
            quoteScope: params.scope,
            keyring: params.keyring,
            injectedProviders: params.quoteProviders,
            dispatcher: params.marketDispatcher,
          });
          resolved =
            res.source === "default" && meta.kind !== "goldPL" ? null : res;
        } else {
          const injected = params.quoteProviders?.[meta.kind];
          resolved = injected ? { provider: injected, source: "injected" } : null;
        }
        resolvedByKind.set(meta.kind, resolved);
      }
      if (!resolved) continue;

      const currenciesToTry: SupportedCurrency[] =
        meta.kind === "metal" && meta.currency !== "USD"
          ? [meta.currency, "USD"]
          : [meta.currency];
      for (const reqCurrency of currenciesToTry) {
        try {
          const res = await quotesWithMeta(
            resolved.provider,
            meta.key,
            reqCurrency,
            params.from,
            params.to,
            {
              basis: meta.basis,
              mic: meta.mic,
              interval: "1day",
              onEntitlementDenied: "return",
              ...(resolved.byok
                ? {
                    byok: resolved.byok,
                    licenseTier: resolved.byok.licenseTier ?? "byok",
                  }
                : params.workerPool
                  ? { db: params.workerPool }
                  : {}),
            },
          );
          if (res.quotes.length > 0) {
            if (
              reqCurrency !== params.snapshot.baseCurrency &&
              !params.snapshot.foreignCurrencies.includes(reqCurrency)
            ) {
              params.snapshot.foreignCurrencies.push(reqCurrency);
            }
            for (const item of res.quotes) {
              const day = assertIsoDay(item.effectiveDay ?? item.at.slice(0, 10));
              const unit =
                meta.kind === "goldPL" ||
                item.instrument.startsWith("goldPL:") ||
                item.source === "nbp:gold"
                  ? ("g" as const)
                  : meta.kind === "metal" || item.instrument.startsWith("metal:")
                    ? ("oz" as const)
                    : undefined;
              quotes.push({
                instrument: meta.key,
                currency: normalizeCurrency(item.currency),
                effectiveDay: day,
                value: item.value,
                basis: item.basis,
                mic: meta.mic,
                ...(unit ? { unit } : {}),
                quotedAt: item.at,
                source: item.source,
              });
            }
            break;
          }
        } catch {
          // Try fallback currency if applicable; missing quotes become structured WealthGap records
        }
      }
    }
  }

  if (params.fxOptions && params.snapshot.foreignCurrencies.length > 0) {
    const coveredByPair = new Map<string, Set<Day>>();
    for (const f of params.existingFxQuotes) {
      let set = coveredByPair.get(f.from);
      if (!set) {
        set = new Set();
        coveredByPair.set(f.from, set);
      }
      set.add(f.effectiveDay);
    }

    const preferNbp =
      params.snapshot.workspaceCountry === "PL" ||
      params.snapshot.baseCurrency === "PLN";
    const fxProviders = preferNbp
      ? [
          params.fxOptions.nbpProvider,
          params.fxOptions.ecbProvider,
          params.fxOptions.liveProvider,
        ]
      : [
          params.fxOptions.ecbProvider,
          params.fxOptions.nbpProvider,
          params.fxOptions.liveProvider,
        ];

    for (const fromCcy of params.snapshot.foreignCurrencies) {
      if (fromCcy === params.snapshot.baseCurrency) continue;
      const covered = coveredByPair.get(fromCcy) ?? new Set<Day>();
      if (!hasUncoveredWeekdays(covered, params.from, params.to)) {
        continue;
      }

      const historyStart = addDaysIsoDay(params.from, -7);
      let fetchedAny = false;
      for (const fxProv of fxProviders) {
        if (!fxProv) continue;
        try {
          const hist = await fxProv.history(
            fromCcy,
            params.snapshot.baseCurrency,
            historyStart,
            params.to,
          );
          for (const q of hist) {
            const d = assertIsoDay(
              (q as { readonly effectiveDay?: Day }).effectiveDay ??
                q.at.slice(0, 10),
            );
            fxQuotes.push({
              from: fromCcy,
              to: params.snapshot.baseCurrency,
              effectiveDay: d,
              value: q.value,
              basis: q.basis,
              source: q.source,
              at: q.at,
            });
            covered.add(d);
            fetchedAny = true;
          }
          if (fetchedAny && !hasUncoveredWeekdays(covered, params.from, params.to)) {
            break;
          }
        } catch {
          // Try next provider or fallback fix() on params.to
        }
      }

      if (!covered.has(params.to)) {
        try {
          const fx = await fix(
            params.to,
            fromCcy,
            params.snapshot.baseCurrency,
            "tax",
            {
              ...params.fxOptions,
              country: params.snapshot.workspaceCountry,
            },
          );
          fxQuotes.push({
            from: fromCcy,
            to: params.snapshot.baseCurrency,
            effectiveDay: assertIsoDay(fx.effectiveDay ?? fx.at.slice(0, 10)),
            value: fx.value,
            basis: fx.basis,
            source: fx.source,
            at: fx.at,
          });
        } catch {
          // Missing FX remains a structured gap rather than fabricated zero
        }
      }
    }
  }

  if (
    params.fxOptions?.nbpProvider &&
    params.snapshot.oki.foreignCurrencies.length > 0
  ) {
    const nbpCoveredByCcy = new Map<string, Set<Day>>();
    for (const q of [...params.snapshot.oki.taxFxQuotes, ...fxQuotes]) {
      if (q.source !== "nbp:table_a" || normalizeCurrency(q.to) !== "PLN") continue;
      const fromKey = normalizeCurrency(q.from);
      let set = nbpCoveredByCcy.get(fromKey);
      if (!set) {
        set = new Set<Day>();
        nbpCoveredByCcy.set(fromKey, set);
      }
      set.add(q.effectiveDay);
    }

    const historyStart = addDaysIsoDay(params.from, -14);
    for (const fromCcy of params.snapshot.oki.foreignCurrencies) {
      if (fromCcy === "PLN") continue;
      const covered = nbpCoveredByCcy.get(fromCcy) ?? new Set<Day>();
      if (!hasUncoveredWeekdays(covered, params.from, params.to)) {
        continue;
      }
      try {
        const hist = await params.fxOptions.nbpProvider.history(
          fromCcy,
          "PLN",
          historyStart,
          params.to,
        );
        for (const q of hist) {
          const d = assertIsoDay(
            (q as { readonly effectiveDay?: Day }).effectiveDay ??
              q.at.slice(0, 10),
          );
          fxQuotes.push({
            from: fromCcy,
            to: "PLN",
            effectiveDay: d,
            value: q.value,
            basis: q.basis,
            source: q.source,
            at: q.at,
          });
          covered.add(d);
        }
      } catch {
        // Fallback single D-1 tax fix below
      }
      if (!covered.has(addDaysIsoDay(params.to, -1))) {
        try {
          const fx = await fix(params.to, fromCcy, "PLN", "tax", {
            ...params.fxOptions,
            country: "PL",
          });
          fxQuotes.push({
            from: fromCcy,
            to: "PLN",
            effectiveDay: assertIsoDay(fx.effectiveDay ?? fx.at.slice(0, 10)),
            value: fx.value,
            basis: fx.basis,
            source: fx.source,
            at: fx.at,
          });
        } catch {
          // Explicit MISSING_TAX_FX recorded on OKI days
        }
      }
    }
  }

  return { quotes, fxQuotes };
}

export function buildClosedDaysByInstrument(
  snapshot: ScopeLedgerSnapshot,
  from: Day,
  to: Day,
): Map<string, Set<Day>> {
  const out = new Map<string, Set<Day>>();
  for (const inst of snapshot.instruments) {
    const mic = inst.mic?.trim().toUpperCase() ?? "";
    if (!mic || inst.kind === "crypto" || inst.kind === "metal") continue;
    if (MARKET_SCHEDULES_BY_MIC[mic]?.alwaysOpen) continue;
    const primaryKey = `equity:${mic}:${inst.symbol.trim().toUpperCase()}`;
    const closedSet = new Set<Day>();
    let cur = from;
    while (cur <= to) {
      if (!isTradingCalendarDay(mic, cur)) {
        closedSet.add(cur);
      }
      cur = addDaysIsoDay(cur, 1);
    }
    if (closedSet.size > 0) {
      out.set(primaryKey, closedSet);
      out.set(inst.symbol.trim().toUpperCase(), closedSet);
    }
  }
  return out;
}

function summarizeWealthGaps(points: readonly DailyWealthPoint[]): {
  readonly missingCount: number;
  readonly missingSummary: WealthGap[];
} {
  let missingCount = 0;
  const deduped = new Map<string, WealthGap>();
  for (const pt of points) {
    missingCount += pt.missing.length;
    for (const g of pt.missing) {
      if (deduped.size >= BASE36_UUID_MAX_GAP_SUMMARY) continue;
      const key = `${g.kind}|${g.instrument}|${g.currency}|${g.reason}`;
      if (!deduped.has(key)) {
        deduped.set(key, g);
      }
    }
  }
  return {
    missingCount,
    missingSummary: [...deduped.values()],
  };
}

function isPreferredFxCandidate(
  candidate: WealthFxQuoteInput,
  currentBest: WealthFxQuoteInput | null,
): boolean {
  if (!currentBest) return true;
  if (candidate.effectiveDay !== currentBest.effectiveDay) {
    return candidate.effectiveDay > currentBest.effectiveDay;
  }
  const candBasisScore = (candidate.basis ?? "fixing") === "fixing" ? 1 : 0;
  const bestBasisScore = (currentBest.basis ?? "fixing") === "fixing" ? 1 : 0;
  if (candBasisScore !== bestBasisScore) {
    return candBasisScore > bestBasisScore;
  }
  const candAt = candidate.at ?? `${candidate.effectiveDay}T15:00:00.000Z`;
  const bestAt = currentBest.at ?? `${currentBest.effectiveDay}T15:00:00.000Z`;
  return candAt >= bestAt;
}

function resolvePlnToBaseFxForDay(
  day: Day,
  baseCurrency: SupportedCurrency,
  fxQuotes: readonly WealthFxQuoteInput[],
): Quote | null {
  if (baseCurrency === "PLN") {
    return {
      instrument: "PLN/PLN",
      currency: "PLN",
      value: { n: 1n, d: 1n },
      at: `${day}T00:00:00.000Z`,
      source: "identity",
      basis: "fixing",
    };
  }
  let bestDirect: WealthFxQuoteInput | null = null;
  let bestInverse: WealthFxQuoteInput | null = null;
  for (const q of fxQuotes) {
    if (q.effectiveDay > day) continue;
    if (q.from === "PLN" && q.to === baseCurrency) {
      if (isPreferredFxCandidate(q, bestDirect)) {
        bestDirect = q;
      }
    } else if (q.from === baseCurrency && q.to === "PLN" && q.value.n > 0n) {
      if (isPreferredFxCandidate(q, bestInverse)) {
        bestInverse = q;
      }
    }
  }
  if (bestDirect && (!bestInverse || isPreferredFxCandidate(bestDirect, bestInverse))) {
    return {
      instrument: `PLN/${baseCurrency}`,
      currency: baseCurrency,
      value: bestDirect.value,
      at: bestDirect.at ?? `${bestDirect.effectiveDay}T15:00:00.000Z`,
      source: bestDirect.source ?? "fx_fixing",
      basis: bestDirect.basis ?? "fixing",
    };
  }
  if (bestInverse && bestInverse.value.n > 0n) {
    return {
      instrument: `PLN/${baseCurrency}`,
      currency: baseCurrency,
      value: { n: bestInverse.value.d, d: bestInverse.value.n },
      at: bestInverse.at ?? `${bestInverse.effectiveDay}T15:00:00.000Z`,
      source: bestInverse.source ?? "fx_fixing",
      basis: bestInverse.basis ?? "fixing",
    };
  }
  return null;
}

export function buildBondsByDaySeries(params: {
  readonly from: Day;
  readonly to: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly workspaceCountry: string;
  readonly bondPositions: ScopeLedgerSnapshot["bondPositions"];
  readonly macroObservations: readonly Observation[];
  readonly fxQuotes: readonly WealthFxQuoteInput[];
  readonly manualBonds?: BondValuationSeries;
  readonly manualBondsByDay?: ReadonlyMap<Day, bigint>;
}): BondValuationSeries | undefined {
  const {
    from,
    to,
    baseCurrency,
    workspaceCountry,
    bondPositions,
    macroObservations,
    fxQuotes,
    manualBonds,
    manualBondsByDay,
  } = params;

  if (bondPositions.length === 0) {
    return manualBonds;
  }

  const pack = getPack((workspaceCountry || "pl").toLowerCase());
  const engine = pack?.bondValuationEngines[0] ?? plBondValuationEngine;
  const map = new Map<Day, BondDayValuation>();

  for (let day = from; day <= to; day = addDaysIsoDay(day, 1)) {
    let manualMinor = 0n;
    const missing: WealthGap[] = [];

    if (manualBonds) {
      const m = typeof manualBonds === "function" ? manualBonds(day) : manualBonds.get(day);
      if (m !== undefined && m !== null) {
        if (typeof m === "bigint") {
          manualMinor += m;
        } else {
          manualMinor += m.valueMinor;
          if (m.missing) {
            missing.push(...m.missing);
          }
        }
      }
    } else if (manualBondsByDay) {
      const m = manualBondsByDay.get(day);
      if (m !== undefined) {
        manualMinor += m;
      }
    }

    let dayPlnMinor = 0n;
    for (const pos of bondPositions) {
      // Strictly active on days [boughtOn .. redeemedOn); redeemed bonds drop to 0 on redeemedOn.
      if (day < pos.boughtOn) continue;
      if (pos.redeemedOn !== null && day >= pos.redeemedOn) continue;

      try {
        const valued = engine.run({
          series: pos.series,
          units: pos.units,
          boughtOn: pos.boughtOn,
          asOf: day,
          macroObservations,
        });
        // Principal + capitalized + accrued ONLY — NEVER add paid coupons (they enter cash accounts).
        dayPlnMinor += valued.principal + valued.capitalized + valued.accrued;
      } catch (err) {
        const reason =
          err instanceof DomainError
            ? err.code
            : "BOND_VALUATION_FAILED";
        missing.push({
          kind: "bond",
          day,
          instrument: pos.series,
          currency: "PLN",
          reason,
          lastKnownDay: null,
        });
      }
    }

    let convertedMinor = manualMinor;
    if (dayPlnMinor > 0n) {
      if (baseCurrency === "PLN") {
        convertedMinor += dayPlnMinor;
      } else {
        const fxQuote = resolvePlnToBaseFxForDay(day, baseCurrency, fxQuotes);
        if (!fxQuote) {
          missing.push({
            kind: "fx",
            day,
            instrument: `PLN/${baseCurrency}`,
            currency: "PLN",
            reason: "MISSING_FX",
            lastKnownDay: null,
          });
        } else {
          convertedMinor += convertMoney(
            { minor: dayPlnMinor, currency: "PLN" },
            fxQuote,
          ).minor;
        }
      }
    }

    map.set(day, {
      day,
      valueMinor: convertedMinor,
      ...(missing.length > 0 ? { missing } : {}),
    });
  }

  return map;
}

/**
 * Reconstructs daily net-worth rows `[from..to]` for `scope` in idempotent monthly
 * chunks (`YYYY-MM`) staged into a non-active `valuation_runs` generation.
 *
 * Crash-safe & idempotent:
 * - Never alters or removes the active `published` generation until `publish(runId)` succeeds.
 * - Re-running after an interruption resumes the matching `running` generation and skips
 *   already-committed complete month chunks, producing byte-identical `wealth_days`.
 */
export async function backfill(
  ctx: Ctx,
  scope: Scope,
  from: Day,
  to: Day,
  options: BackfillOptions = {},
): Promise<Id> {
  if (!isUuid(ctx.workspace_id) || !isUuid(ctx.user_id)) {
    throw new ValidationError("ctx.workspace_id and ctx.user_id must be UUIDs", {
      code: "INVALID_CTX",
    });
  }
  if (
    !isUuid(scope.workspace_id) ||
    !isUuid(scope.scope_id) ||
    !isUuid(scope.owner_user_id) ||
    scope.workspace_id !== ctx.workspace_id
  ) {
    throw new ValidationError("scope does not match ctx.workspace_id", {
      code: "INVALID_SCOPE",
    });
  }

  const fromDay = assertIsoDay(from);
  const toDay = assertIsoDay(to);
  countCalendarDays(fromDay, toDay);

  const earliestDirtyDay = options.earliestDirtyDay
    ? assertIsoDay(options.earliestDirtyDay)
    : undefined;
  if (earliestDirtyDay && (earliestDirtyDay < fromDay || earliestDirtyDay > toDay)) {
    throw new ValidationError(
      `earliestDirtyDay (${earliestDirtyDay}) must fall within [${fromDay}..${toDay}]`,
      { code: "INVALID_DIRTY_DAY" },
    );
  }

  const nowIso = (options.now ?? (() => new Date().toISOString()))();

  // 1. Read deterministic scope snapshot & DB cached quotes inside scoped tx
  const initialRead = await execScoped(
    ctx,
    async (tx) => {
      await assertScope(tx, scope);
      const snapshot = await loadScopeLedgerSnapshot(
        tx,
        scope,
        options.baseCurrency,
        fromDay,
        toDay,
      );
      const cached = await loadCachedQuotesAndFxFromDb(tx, scope, snapshot, toDay);

      let carriedPriorDays: DailyWealthPoint[] | null = null;
      let carriedPriorOki: {
        readonly days: OkiDay[];
        readonly components: OkiDayComponent[];
      } | null = null;
      if (earliestDirtyDay && earliestDirtyDay > fromDay) {
        const prevDay = addDaysIsoDay(earliestDirtyDay, -1);
        const expectedPriorCount = countCalendarDays(fromDay, prevDay);
        const activeRunRes = await tx.client.query<{
          id: Id;
          from_day: string;
          to_day: string;
          source_revision: string;
          created_at: Date | string;
        }>(
          `SELECT id, from_day::text AS from_day, to_day::text AS to_day,
                  source_revision, created_at
           FROM public.valuation_runs
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND base_currency = $3::text
             AND is_active = true
             AND state = 'published'
           LIMIT 1`,
          [scope.workspace_id, scope.scope_id, snapshot.baseCurrency],
        );
        const activeRun = activeRunRes.rows[0];
        // NEVER carry prior [fromDay..prevDay] from a stale or shifted prior run!
        // Only carry when activeRun covers the exact same window with an identical
        // source_revision AND no market quotes, BYOK quotes, or FX snapshots for
        // <= prevDay were written or superseded at or after activeRun.created_at.
        let priorRunCleanForCarry =
          activeRun !== undefined &&
          activeRun.from_day === fromDay &&
          activeRun.to_day === toDay &&
          activeRun.source_revision === snapshot.sourceRevision;
        if (priorRunCleanForCarry && activeRun) {
          const activeRunCreatedAt = toIsoTimestamp(activeRun.created_at);
          const newerQuoteOrFxRes = await tx.client.query<{ exists: number }>(
            `SELECT 1 AS exists
             FROM (
               SELECT 1
               FROM public.market_quotes
               WHERE effective_day <= $1::date
                 AND GREATEST(
                       created_at,
                       fetched_at,
                       COALESCE(superseded_at, created_at)
                     ) >= $2::timestamptz
               UNION ALL
               SELECT 1
               FROM public.byok_market_quotes
               WHERE workspace_id = $3::uuid
                 AND scope_id = $4::uuid
                 AND effective_day <= $1::date
                 AND GREATEST(
                       created_at,
                       fetched_at,
                       COALESCE(superseded_at, created_at)
                     ) >= $2::timestamptz
               UNION ALL
               SELECT 1
               FROM public.fx_snapshots
               WHERE workspace_id = $3::uuid
                 AND scope_id = $4::uuid
                 AND effective_day <= $1::date
                 AND created_at >= $2::timestamptz
             ) AS changed_inputs
             LIMIT 1`,
            [prevDay, activeRunCreatedAt, scope.workspace_id, scope.scope_id],
          );
          if (newerQuoteOrFxRes.rows.length > 0) {
            priorRunCleanForCarry = false;
          }
        }
        if (activeRun && priorRunCleanForCarry) {
          const priorRes = await tx.client.query<WealthDayRowDb>(
            `SELECT scope_id, day::text AS day, base_currency,
                    cash_minor::text AS cash_minor,
                    broker_minor::text AS broker_minor,
                    wallet_minor::text AS wallet_minor,
                    manual_crypto_minor::text AS manual_crypto_minor,
                    metals_minor::text AS metals_minor,
                    property_minor::text AS property_minor,
                    bonds_minor::text AS bonds_minor,
                    receivables_minor::text AS receivables_minor,
                    loans_minor::text AS loans_minor,
                    payables_minor::text AS payables_minor,
                    assets_minor::text AS assets_minor,
                    liabilities_minor::text AS liabilities_minor,
                    total_minor::text AS total_minor,
                    is_complete, missing
             FROM public.wealth_days
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND run_id = $3::uuid
               AND day >= $4::date
               AND day <= $5::date
             ORDER BY day ASC`,
            [
              scope.workspace_id,
              scope.scope_id,
              activeRun.id,
              fromDay,
              prevDay,
            ],
          );
          if (priorRes.rows.length === expectedPriorCount) {
            carriedPriorDays = priorRes.rows.map((r) => ({
              day: assertIsoDay(r.day),
              baseCurrency: normalizeCurrency(r.base_currency),
              cash: BigInt(r.cash_minor),
              broker: BigInt(r.broker_minor),
              wallet: r.wallet_minor !== null ? BigInt(r.wallet_minor) : null,
              manualCrypto: BigInt(r.manual_crypto_minor),
              metals: BigInt(r.metals_minor),
              property: BigInt(r.property_minor),
              bonds: BigInt(r.bonds_minor),
              receivables: BigInt(r.receivables_minor),
              loans: BigInt(r.loans_minor),
              payables: BigInt(r.payables_minor),
              assets: BigInt(r.assets_minor),
              liabilities: BigInt(r.liabilities_minor),
              total: BigInt(r.total_minor),
              isComplete: r.is_complete,
              missing: mapWealthGaps(r.missing),
              pricedAsOf: {},
            }));
            if (snapshot.oki.accounts.length > 0) {
              carriedPriorOki = await loadCarriedPriorOkiForRun(
                tx,
                scope,
                activeRun.id,
                fromDay,
                prevDay,
                snapshot.oki.accounts,
              );
            }
          }
        }
      }

      const hasWorkspaceMarketCredentials =
        ctx.role !== "viewer"
          ? await hasWorkspaceMarketCredentialsInTx(tx)
          : false;

      return {
        snapshot,
        cached,
        carriedPriorDays,
        carriedPriorOki,
        hasWorkspaceMarketCredentials,
      };
    },
    options,
  );

  // 2. Fetch any missing external quotes/FX strictly OUTSIDE DB transactions
  // (Skipped when run inside an idempotent outer handler tx because prepare() prefetched them)
  let fetchedExternal: {
    readonly quotes: WealthMarketQuoteInput[];
    readonly fxQuotes: WealthFxQuoteInput[];
  } = { quotes: [], fxQuotes: [] };

  if (
    !options.runScoped &&
    (options.quoteProviders ||
      options.fxOptions ||
      initialRead.hasWorkspaceMarketCredentials)
  ) {
    const backfillRunScoped: ScopedRunner = (fn) => execScoped(ctx, fn, options);
    fetchedExternal = await prefetchMissingQuotesOutsideLocks({
      ctx,
      scope,
      runScoped: backfillRunScoped,
      keyring: options.keyring,
      snapshot: initialRead.snapshot,
      existingQuotes: initialRead.cached.quotes,
      existingFxQuotes: initialRead.cached.fxQuotes,
      from: fromDay,
      to: toDay,
      quoteProviders: options.quoteProviders,
      marketDispatcher: options.marketDispatcher,
      fxOptions: options.fxOptions,
      workerPool: options.workerPool,
    });
  }

  const allQuotes: WealthMarketQuoteInput[] = [
    ...initialRead.cached.quotes,
    ...(options.prefetchedQuotes ?? []),
    ...fetchedExternal.quotes,
  ];
  const allFxQuotes: WealthFxQuoteInput[] = [
    ...initialRead.cached.fxQuotes,
    ...(options.prefetchedFxQuotes ?? []),
    ...fetchedExternal.fxQuotes,
  ];

  // 3. Pure daily wealth reconstruction (using incremental tail if carriedPriorDays matched)
  const reconstructFrom =
    initialRead.carriedPriorDays && earliestDirtyDay && earliestDirtyDay > fromDay
      ? earliestDirtyDay
      : fromDay;
  const closedDaysByInstrument = buildClosedDaysByInstrument(
    initialRead.snapshot,
    reconstructFrom,
    toDay,
  );

  const resolvedBondsSeries = buildBondsByDaySeries({
    from: reconstructFrom,
    to: toDay,
    baseCurrency: initialRead.snapshot.baseCurrency,
    workspaceCountry: initialRead.snapshot.workspaceCountry,
    bondPositions: initialRead.snapshot.bondPositions,
    macroObservations: initialRead.snapshot.macroObservations,
    fxQuotes: allFxQuotes,
    manualBonds: options.bonds,
    manualBondsByDay: options.bondsByDay,
  });

  const recomputedTail = reconstructDailyNetWorth({
    from: reconstructFrom,
    to: toDay,
    baseCurrency: initialRead.snapshot.baseCurrency,
    accounts: initialRead.snapshot.accounts,
    transactions: initialRead.snapshot.transactions,
    instruments: initialRead.snapshot.instruments,
    brokerTrades: initialRead.snapshot.brokerTrades,
    observedWallets: initialRead.snapshot.observedWallets,
    manualCryptoPositions: initialRead.snapshot.manualCryptoPositions,
    metalLots: initialRead.snapshot.metalLots,
    properties: initialRead.snapshot.properties,
    loans: initialRead.snapshot.loans,
    personalClaims: initialRead.snapshot.personalClaims,
    rentalDeposits: initialRead.snapshot.rentalDeposits,
    bonds: resolvedBondsSeries,
    bondsByDay:
      initialRead.snapshot.bondPositions.length > 0 ? undefined : options.bondsByDay,
    quotes: allQuotes,
    fxQuotes: allFxQuotes,
    closedDaysByInstrument,
  });

  const allDays: DailyWealthPoint[] = initialRead.carriedPriorDays
    ? [...initialRead.carriedPriorDays, ...recomputedTail]
    : recomputedTail;

  const expectedTotalDays = countCalendarDays(fromDay, toDay);
  if (allDays.length !== expectedTotalDays) {
    throw new ValidationError(
      `Reconstructed day count mismatch: expected ${expectedTotalDays}, got ${allDays.length}`,
      { code: "RECONSTRUCTION_LENGTH_MISMATCH" },
    );
  }

  const dayMap = new Map<Day, DailyWealthPoint>();
  for (const pt of allDays) {
    dayMap.set(pt.day, pt);
  }
  const { missingCount, missingSummary } = summarizeWealthGaps(allDays);

  let allOkiDays: OkiDay[] = [];
  let allOkiComponents: OkiDayComponent[] = [];
  if (initialRead.snapshot.oki.accounts.length > 0) {
    const okiReconstructFrom =
      initialRead.carriedPriorOki &&
      earliestDirtyDay &&
      earliestDirtyDay > fromDay
        ? earliestDirtyDay
        : fromDay;
    const recomputedOki = computeOkiDailyValuationForScope({
      from: okiReconstructFrom,
      to: toDay,
      oki: initialRead.snapshot.oki,
      cashAccounts: initialRead.snapshot.accounts,
      transactions: initialRead.snapshot.transactions,
      instruments: initialRead.snapshot.instruments,
      brokerTrades: initialRead.snapshot.brokerTrades,
      bondPositions: initialRead.snapshot.bondPositions,
      macroObservations: initialRead.snapshot.macroObservations,
      quotes: allQuotes,
      extraTaxFxQuotes: allFxQuotes,
    });
    allOkiDays = initialRead.carriedPriorOki
      ? [...initialRead.carriedPriorOki.days, ...recomputedOki.days]
      : recomputedOki.days;
    allOkiComponents = initialRead.carriedPriorOki
      ? [...initialRead.carriedPriorOki.components, ...recomputedOki.components]
      : recomputedOki.components;
  }

  const okiDaysByYm = new Map<string, OkiDay[]>();
  for (const row of allOkiDays) {
    const ym = row.day.slice(0, 7);
    const list = okiDaysByYm.get(ym) ?? [];
    list.push(row);
    okiDaysByYm.set(ym, list);
  }
  const okiComponentsByYm = new Map<string, OkiDayComponent[]>();
  for (const comp of allOkiComponents) {
    const ym = comp.day.slice(0, 7);
    const list = okiComponentsByYm.get(ym) ?? [];
    list.push(comp);
    okiComponentsByYm.set(ym, list);
  }

  // 4. Create or resume staged generation row (state = 'running', is_active = false)
  const runMeta = await execScoped(
    ctx,
    async (tx) => {
      await assertScope(tx, scope);

      // Serialize valuation_runs generation allocation per (scope_id, base_currency)
      // to eliminate concurrent MAX(generation) + 1 unique constraint collisions.
      await tx.client.query(
        `SELECT pg_advisory_xact_lock(
           hashtextextended('tresorium:wealth_gen:' || $1::text || ':' || $2::text, 0)
         )`,
        [scope.scope_id, initialRead.snapshot.baseCurrency],
      );

      const runningRes = await tx.client.query<{
        id: Id;
        generation: string;
        from_day: string;
        to_day: string;
        source_revision: string;
        membership_epoch: string;
      }>(
        `SELECT id, generation::text AS generation, from_day::text AS from_day,
                to_day::text AS to_day, source_revision,
                membership_epoch::text AS membership_epoch
         FROM public.valuation_runs
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND base_currency = $3::text
           AND state = 'running'
         ORDER BY generation DESC
         LIMIT 1
         FOR UPDATE`,
        [scope.workspace_id, scope.scope_id, initialRead.snapshot.baseCurrency],
      );

      const existingRunning = runningRes.rows[0];
      if (
        existingRunning &&
        existingRunning.from_day === fromDay &&
        existingRunning.to_day === toDay &&
        existingRunning.source_revision === initialRead.snapshot.sourceRevision &&
        BigInt(existingRunning.membership_epoch) ===
          initialRead.snapshot.membershipEpoch
      ) {
        return {
          runId: existingRunning.id,
          generation: BigInt(existingRunning.generation),
        };
      }

      // Abort any mismatched/stale pending or running runs before starting a new generation
      await tx.client.query(
        `UPDATE public.valuation_runs
         SET state = 'aborted', updated_at = $4::timestamptz, revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND base_currency = $3::text
           AND state IN ('pending', 'running')`,
        [
          scope.workspace_id,
          scope.scope_id,
          initialRead.snapshot.baseCurrency,
          nowIso,
        ],
      );

      const maxGenRes = await tx.client.query<{ max_gen: string }>(
        `SELECT COALESCE(MAX(generation), 0)::text AS max_gen
         FROM public.valuation_runs
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND base_currency = $3::text`,
        [scope.workspace_id, scope.scope_id, initialRead.snapshot.baseCurrency],
      );
      const nextGeneration = BigInt(maxGenRes.rows[0]?.max_gen ?? "0") + 1n;
      const newRunId = crypto.randomUUID();

      await tx.client.query(
        `INSERT INTO public.valuation_runs (
           id, workspace_id, scope_id, owner_user_id, visibility,
           generation, state, base_currency, from_day, to_day,
           earliest_dirty_day, source_revision, membership_epoch,
           missing_count, missing_summary, is_active, created_at, updated_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
           $6::bigint, 'running', $7::text, $8::date, $9::date,
           $10::date, $11::text, $12::bigint,
           $13::integer, $14::jsonb, false, $15::timestamptz, $15::timestamptz
         )`,
        [
          newRunId,
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          nextGeneration.toString(10),
          initialRead.snapshot.baseCurrency,
          fromDay,
          toDay,
          earliestDirtyDay ?? null,
          initialRead.snapshot.sourceRevision,
          initialRead.snapshot.membershipEpoch.toString(10),
          missingCount,
          JSON.stringify(missingSummary),
          nowIso,
        ],
      );

      return { runId: newRunId, generation: nextGeneration };
    },
    options,
  );

  runContextRegistry.set(runMeta.runId, {
    ctx,
    ...(options.pool ? { pool: options.pool } : {}),
  });

  // 5. Commit idempotent monthly chunks (YYYY-MM)
  const chunks = splitIntoMonthChunks(fromDay, toDay);
  try {
    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx]!;
      if (options.onBeforeMonthChunk) {
        await options.onBeforeMonthChunk(chunk.yearMonth, runMeta.runId, idx);
      }

      const expectedChunkDays = countCalendarDays(chunk.from, chunk.to);
      const chunkOkiDays = okiDaysByYm.get(chunk.yearMonth) ?? [];
      const chunkOkiComponents = okiComponentsByYm.get(chunk.yearMonth) ?? [];
      await execScoped(
        ctx,
        async (tx) => {
          const existingChunkRes = await tx.client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM public.wealth_days
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND run_id = $3::uuid
               AND day >= $4::date
               AND day <= $5::date`,
            [
              scope.workspace_id,
              scope.scope_id,
              runMeta.runId,
              chunk.from,
              chunk.to,
            ],
          );
          let okiChunkComplete = true;
          if (chunkOkiDays.length > 0) {
            const existingOkiRes = await tx.client.query<{ cnt: number }>(
              `SELECT COUNT(*)::int AS cnt
               FROM public.oki_days
               WHERE workspace_id = $1::uuid
                 AND scope_id = $2::uuid
                 AND run_id = $3::uuid
                 AND day >= $4::date
                 AND day <= $5::date`,
              [
                scope.workspace_id,
                scope.scope_id,
                runMeta.runId,
                chunk.from,
                chunk.to,
              ],
            );
            if ((existingOkiRes.rows[0]?.cnt ?? 0) < chunkOkiDays.length) {
              okiChunkComplete = false;
            }
          }
          if (okiChunkComplete && chunkOkiComponents.length > 0) {
            const existingCompRes = await tx.client.query<{ cnt: number }>(
              `SELECT COUNT(*)::int AS cnt
               FROM public.oki_day_components
               WHERE workspace_id = $1::uuid
                 AND scope_id = $2::uuid
                 AND run_id = $3::uuid
                 AND day >= $4::date
                 AND day <= $5::date`,
              [
                scope.workspace_id,
                scope.scope_id,
                runMeta.runId,
                chunk.from,
                chunk.to,
              ],
            );
            if ((existingCompRes.rows[0]?.cnt ?? 0) < chunkOkiComponents.length) {
              okiChunkComplete = false;
            }
          }
          if (
            (existingChunkRes.rows[0]?.cnt ?? 0) === expectedChunkDays &&
            okiChunkComplete
          ) {
            return;
          }

          const daysArr: string[] = [];
          const cashArr: string[] = [];
          const brokerArr: string[] = [];
          const walletArr: (string | null)[] = [];
          const manualCryptoArr: string[] = [];
          const metalsArr: string[] = [];
          const propertyArr: string[] = [];
          const bondsArr: string[] = [];
          const receivablesArr: string[] = [];
          const loansArr: string[] = [];
          const payablesArr: string[] = [];
          const assetsArr: string[] = [];
          const liabilitiesArr: string[] = [];
          const totalArr: string[] = [];
          const completeArr: boolean[] = [];
          const missingArr: string[] = [];

          let cur = chunk.from;
          while (cur <= chunk.to) {
            const pt = dayMap.get(cur)!;
            daysArr.push(pt.day);
            cashArr.push(pt.cash.toString(10));
            brokerArr.push(pt.broker.toString(10));
            walletArr.push(pt.wallet !== null ? pt.wallet.toString(10) : null);
            manualCryptoArr.push(pt.manualCrypto.toString(10));
            metalsArr.push(pt.metals.toString(10));
            propertyArr.push(pt.property.toString(10));
            bondsArr.push(pt.bonds.toString(10));
            receivablesArr.push((pt.receivables ?? 0n).toString(10));
            loansArr.push(pt.loans.toString(10));
            payablesArr.push((pt.payables ?? 0n).toString(10));
            assetsArr.push(pt.assets.toString(10));
            liabilitiesArr.push(pt.liabilities.toString(10));
            totalArr.push(pt.total.toString(10));
            completeArr.push(pt.isComplete);
            missingArr.push(JSON.stringify(pt.missing));
            cur = addDaysIsoDay(cur, 1);
          }

          await tx.client.query(
            `INSERT INTO public.wealth_days (
               workspace_id, scope_id, owner_user_id, visibility,
               run_id, generation, day, base_currency,
               cash_minor, broker_minor, wallet_minor, manual_crypto_minor,
               metals_minor, property_minor, bonds_minor, receivables_minor,
               loans_minor, payables_minor,
               assets_minor, liabilities_minor, total_minor,
               is_complete, missing, source_revision, created_at
             )
             SELECT
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, $6::bigint, u.day, $7::text,
               u.cash_minor, u.broker_minor, u.wallet_minor, u.manual_crypto_minor,
               u.metals_minor, u.property_minor, u.bonds_minor, u.receivables_minor,
               u.loans_minor, u.payables_minor,
               u.assets_minor, u.liabilities_minor, u.total_minor,
               u.is_complete, u.missing, $8::text, $9::timestamptz
             FROM UNNEST(
               $10::date[],
               $11::bigint[],
               $12::bigint[],
               $13::bigint[],
               $14::bigint[],
               $15::bigint[],
               $16::bigint[],
               $17::bigint[],
               $18::bigint[],
               $19::bigint[],
               $20::bigint[],
               $21::bigint[],
               $22::bigint[],
               $23::bigint[],
               $24::boolean[],
               $25::jsonb[]
             ) AS u(
               day,
               cash_minor,
               broker_minor,
               wallet_minor,
               manual_crypto_minor,
               metals_minor,
               property_minor,
               bonds_minor,
               receivables_minor,
               loans_minor,
               payables_minor,
               assets_minor,
               liabilities_minor,
               total_minor,
               is_complete,
               missing
             )
             ON CONFLICT (workspace_id, scope_id, base_currency, generation, day)
             DO NOTHING`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              runMeta.runId,
              runMeta.generation.toString(10),
              initialRead.snapshot.baseCurrency,
              initialRead.snapshot.sourceRevision,
              nowIso,
              daysArr,
              cashArr,
              brokerArr,
              walletArr,
              manualCryptoArr,
              metalsArr,
              propertyArr,
              bondsArr,
              receivablesArr,
              loansArr,
              payablesArr,
              assetsArr,
              liabilitiesArr,
              totalArr,
              completeArr,
              missingArr,
            ],
          );

          if (chunkOkiComponents.length > 0) {
            await stageOkiDayComponents(tx, runMeta.runId, chunkOkiComponents);
          }
          if (chunkOkiDays.length > 0) {
            await stageOkiDays(tx, runMeta.runId, chunkOkiDays);
          }
        },
        options,
      );

      if (options.onAfterMonthChunk) {
        await options.onAfterMonthChunk(chunk.yearMonth, runMeta.runId, idx);
      }
    }
  } catch (err) {
    if (!options.keepRunningOnError && !options.runScoped) {
      try {
        await execScoped(
          ctx,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.valuation_runs
               SET state = 'failed', updated_at = $3::timestamptz, revision = revision + 1
               WHERE workspace_id = $1::uuid
                 AND id = $2::uuid
                 AND state = 'running'`,
              [
                scope.workspace_id,
                runMeta.runId,
                (options.now ?? (() => new Date().toISOString()))(),
              ],
            );
          },
          options,
        );
      } catch {
        // Best-effort status transition; surface original error
      }
    }
    throw err;
  }

  // 6. Transition staged run 'running' -> 'ready'
  await execScoped(
    ctx,
    async (tx) => {
      const cntRes = await tx.client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM public.wealth_days
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND run_id = $3::uuid`,
        [scope.workspace_id, scope.scope_id, runMeta.runId],
      );
      if ((cntRes.rows[0]?.cnt ?? 0) !== expectedTotalDays) {
        throw new ConflictError(
          `Expected ${expectedTotalDays} wealth_days rows for run ${runMeta.runId}, found ${cntRes.rows[0]?.cnt ?? 0}`,
          { code: "INCOMPLETE_VALUATION_RUN" },
        );
      }

      if (initialRead.snapshot.oki.accounts.length > 0) {
        await verifyStagedOkiRunCompleteness(
          tx,
          scope,
          runMeta.runId,
          fromDay,
          toDay,
          initialRead.snapshot.oki.accounts,
        );
      }

      await tx.client.query(
        `UPDATE public.valuation_runs
         SET state = 'ready',
             missing_count = $4::integer,
             missing_summary = $5::jsonb,
             updated_at = $6::timestamptz,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [
          scope.workspace_id,
          scope.scope_id,
          runMeta.runId,
          missingCount,
          JSON.stringify(missingSummary),
          (options.now ?? (() => new Date().toISOString()))(),
        ],
      );
    },
    options,
  );

  return runMeta.runId;
}

/**
 * Atomically verifies completeness, membership epoch, and source revision for `runId`
 * inside a single `withScope` transaction, then demotes any previously active generation
 * (`superseded`) and promotes `runId` to `published` (`is_active = true`).
 */
export async function publish(
  runId: Id,
  options: PublishOptions = {},
): Promise<void> {
  if (!isUuid(runId)) {
    throw new ValidationError("runId must be a valid UUID", {
      code: "INVALID_RUN_ID",
    });
  }

  const remembered = runContextRegistry.get(runId);
  const ctx = options.ctx ?? remembered?.ctx;
  const pool = options.pool ?? remembered?.pool;
  if (!ctx) {
    throw new ValidationError(
      "publish(runId) requires options.ctx when runId was not staged in this process",
      { code: "MISSING_CONTEXT" },
    );
  }

  const publishedAtIso = (options.now ?? (() => new Date().toISOString()))();

  await execScoped(
    ctx,
    async (tx) => {
      const runRes = await tx.client.query<ValuationRunRowDb>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                generation::text AS generation, state, base_currency,
                from_day::text AS from_day, to_day::text AS to_day,
                earliest_dirty_day::text AS earliest_dirty_day,
                source_revision, membership_epoch::text AS membership_epoch,
                missing_count, missing_summary, is_active, published_at, created_at
         FROM public.valuation_runs
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND id = $1::uuid
         LIMIT 1
         FOR UPDATE`,
        [runId],
      );
      const runRow = runRes.rows[0];
      if (!runRow) {
        throw new NotFoundError(`Valuation run ${runId} not found`, {
          code: "VALUATION_RUN_NOT_FOUND",
        });
      }

      if (runRow.state !== "ready") {
        throw new ConflictError(
          `Valuation run ${runId} is in state '${runRow.state}' and cannot be published`,
          { code: "RUN_NOT_READY" },
        );
      }

      const liveEpoch = await readActiveMembershipEpoch(tx);
      if (liveEpoch !== BigInt(runRow.membership_epoch)) {
        throw new ConflictError(
          `Membership epoch changed from ${runRow.membership_epoch} to ${liveEpoch.toString(10)} during backfill`,
          { code: "STALE_MEMBERSHIP_EPOCH" },
        );
      }

      const fromDay = assertIsoDay(runRow.from_day);
      const toDay = assertIsoDay(runRow.to_day);
      const expectedDays = countCalendarDays(fromDay, toDay);

      const dayStatsRes = await tx.client.query<{
        cnt: number;
        min_day: string | null;
        max_day: string | null;
      }>(
        `SELECT COUNT(*)::int AS cnt,
                MIN(day)::text AS min_day,
                MAX(day)::text AS max_day
         FROM public.wealth_days
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND run_id = $3::uuid`,
        [runRow.workspace_id, runRow.scope_id, runRow.id],
      );
      const stats = dayStatsRes.rows[0];
      if (
        !stats ||
        stats.cnt !== expectedDays ||
        stats.min_day !== fromDay ||
        stats.max_day !== toDay
      ) {
        throw new ConflictError(
          `Valuation run ${runId} is incomplete (${stats?.cnt ?? 0}/${expectedDays} days)`,
          { code: "INCOMPLETE_VALUATION_RUN" },
        );
      }

      const scope: Scope = {
        workspace_id: runRow.workspace_id,
        scope_id: runRow.scope_id,
        owner_user_id: runRow.owner_user_id,
        visibility: runRow.visibility,
      };
      const liveSnapshot = await loadScopeLedgerSnapshot(
        tx,
        scope,
        normalizeCurrency(runRow.base_currency),
        fromDay,
        toDay,
      );
      if (liveSnapshot.sourceRevision !== runRow.source_revision) {
        throw new ConflictError(
          "Source financial records changed while valuation run was staged",
          { code: "STALE_SOURCE_REVISION" },
        );
      }

      if (liveSnapshot.oki.accounts.length > 0) {
        await verifyStagedOkiRunCompleteness(
          tx,
          scope,
          runRow.id,
          fromDay,
          toDay,
          liveSnapshot.oki.accounts,
        );
      }

      // Lock & demote prior active generation first so partial unique index stays valid
      await tx.client.query(
        `UPDATE public.valuation_runs
         SET is_active = false,
             state = 'superseded',
             updated_at = $4::timestamptz,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND base_currency = $3::text
           AND is_active = true
           AND id <> $5::uuid`,
        [
          runRow.workspace_id,
          runRow.scope_id,
          runRow.base_currency,
          publishedAtIso,
          runRow.id,
        ],
      );

      await tx.client.query(
        `UPDATE public.valuation_runs
         SET is_active = true,
             state = 'published',
             published_at = $4::timestamptz,
             updated_at = $4::timestamptz,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [runRow.workspace_id, runRow.scope_id, runRow.id, publishedAtIso],
      );
    },
    { runScoped: options.runScoped, pool },
  );

  runContextRegistry.delete(runId);
}

export async function resolveCallerCtxFromTx(
  tx: Tx,
  fallbackCtx?: Ctx,
): Promise<Ctx | null> {
  if (fallbackCtx) {
    return fallbackCtx;
  }
  const res = await tx.client.query<{
    workspace_id: string | null;
    user_id: string | null;
    role: string | null;
  }>(
    `SELECT
       app_rls.ctx_workspace_id()::text AS workspace_id,
       app_rls.ctx_user_id()::text AS user_id,
       app_rls.ctx_role()::text AS role`,
  );
  const row = res.rows[0];
  if (
    !row ||
    !row.workspace_id ||
    !row.user_id ||
    !row.role ||
    !isRole(row.role)
  ) {
    return null;
  }
  return {
    workspace_id: row.workspace_id,
    user_id: row.user_id,
    role: row.role as Role,
  };
}

/**
 * Incrementally recalculates and atomically republishes every active published
 * wealth valuation run for `scope` whose window includes or follows `dirtyDay`.
 * Runs completely inside the caller's active scoped transaction `tx`.
 */
export async function recalculateScopeWealthFromDay(
  tx: Tx,
  ctx: Ctx,
  scope: Scope,
  dirtyDay: Day,
  options: { readonly now?: () => string } = {},
): Promise<Id[]> {
  const effectiveDirtyDayInput = assertIsoDay(dirtyDay);
  const activeRunsRes = await tx.client.query<{
    id: Id;
    base_currency: string;
    from_day: string;
    to_day: string;
  }>(
    `SELECT id, base_currency, from_day::text AS from_day, to_day::text AS to_day
     FROM public.valuation_runs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND state = 'published'
       AND is_active = true
       AND to_day >= $3::date
     ORDER BY base_currency ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, effectiveDirtyDayInput],
  );

  const publishedRunIds: Id[] = [];
  for (const run of activeRunsRes.rows) {
    const fromDay = assertIsoDay(run.from_day);
    const toDay = assertIsoDay(run.to_day);
    const clampedDirtyDay =
      effectiveDirtyDayInput > fromDay ? effectiveDirtyDayInput : fromDay;
    const baseCurrency = normalizeCurrency(run.base_currency);

    const newRunId = await backfill(ctx, scope, fromDay, toDay, {
      baseCurrency,
      earliestDirtyDay: clampedDirtyDay,
      runScoped: (fn) => fn(tx),
      ...(options.now ? { now: options.now } : {}),
    });
    await publish(newRunId, {
      ctx,
      runScoped: (fn) => fn(tx),
      ...(options.now ? { now: options.now } : {}),
    });
    publishedRunIds.push(newRunId);
  }

  return publishedRunIds;
}

async function findEarliestScopeActivityDayInTx(
  tx: Tx,
  scope: Scope,
  maxDay: Day,
): Promise<Day | null> {
  const res = await tx.client.query<{ earliest_day: string | null }>(
    `SELECT MIN(d)::text AS earliest_day
     FROM (
       SELECT MIN(opening_balance_on) AS d
       FROM public.accounts
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND opening_balance_on <= $3::date
       UNION ALL
       SELECT MIN(booked_on) AS d
       FROM public.transactions
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'posted' AND booked_on <= $3::date
       UNION ALL
       SELECT MIN(tax_day) AS d
       FROM public.trades
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active' AND tax_day <= $3::date
       UNION ALL
       SELECT MIN((observed_at AT TIME ZONE 'UTC')::date) AS d
       FROM public.crypto_balance_observations
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND (observed_at AT TIME ZONE 'UTC')::date <= $3::date
       UNION ALL
       SELECT MIN(tax_day) AS d
       FROM public.crypto_manual_positions
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND tax_day <= $3::date
       UNION ALL
       SELECT MIN(acquired_on) AS d
       FROM public.metal_lots
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND acquired_on <= $3::date
       UNION ALL
       SELECT MIN(acquired_on) AS d
       FROM public.properties
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND acquired_on <= $3::date
       UNION ALL
       SELECT MIN(started_on) AS d
       FROM public.loans
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND started_on <= $3::date
       UNION ALL
       SELECT MIN(bought_on) AS d
       FROM public.bond_positions
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND bought_on <= $3::date
       UNION ALL
       SELECT MIN(occurred_on) AS d
       FROM public.personal_loans
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND occurred_on <= $3::date
     ) AS scope_dates
     WHERE d IS NOT NULL`,
    [scope.workspace_id, scope.scope_id, maxDay],
  );
  const raw = res.rows[0]?.earliest_day;
  return raw ? assertIsoDay(raw.slice(0, 10)) : null;
}

/**
 * Ensures `scope` has an active published `valuation_runs` generation covering
 * through `max(dirtyDay, todayDay)` and recomputes `wealth_days` from `dirtyDay`:
 * - If active published runs already cover `[dirtyDay .. max(dirtyDay, todayDay)]`,
 *   delegates directly to `recalculateScopeWealthFromDay`.
 * - If an active published run exists with `to_day < max(dirtyDay, todayDay)` (or
 *   `from_day > dirtyDay`), extends and republishes through `max(dirtyDay, todayDay)`.
 * - If no active published run exists yet, creates and publishes an initial run
 *   covering `[earliestActivityOrDirtyDay, max(dirtyDay, todayDay)]`.
 */
export async function ensureAndPublishScopeWealth(
  tx: Tx,
  ctx: Ctx,
  scope: Scope,
  dirtyDay: Day,
  todayDay: Day,
  options: { readonly now?: () => string } = {},
): Promise<Id[]> {
  const effectiveDirtyDay = assertIsoDay(dirtyDay);
  const effectiveTodayDay = assertIsoDay(todayDay);
  const targetToDay: Day =
    effectiveDirtyDay > effectiveTodayDay ? effectiveDirtyDay : effectiveTodayDay;

  const activeRunsRes = await tx.client.query<{
    id: Id;
    base_currency: string;
    from_day: string;
    to_day: string;
  }>(
    `SELECT id, base_currency, from_day::text AS from_day, to_day::text AS to_day
     FROM public.valuation_runs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND state = 'published'
       AND is_active = true
     ORDER BY base_currency ASC, id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  if (activeRunsRes.rows.length === 0) {
    const wsRes = await tx.client.query<{ base_currency: string }>(
      `SELECT base_currency
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const baseCurrency = normalizeCurrency(wsRes.rows[0]?.base_currency ?? "PLN");
    const earliestActivity = await findEarliestScopeActivityDayInTx(
      tx,
      scope,
      targetToDay,
    );
    const initialFromDay: Day =
      earliestActivity !== null && earliestActivity < effectiveDirtyDay
        ? earliestActivity
        : effectiveDirtyDay;

    const runId = await backfill(ctx, scope, initialFromDay, targetToDay, {
      baseCurrency,
      runScoped: (fn) => fn(tx),
      ...(options.now ? { now: options.now } : {}),
    });
    await publish(runId, {
      ctx,
      runScoped: (fn) => fn(tx),
      ...(options.now ? { now: options.now } : {}),
    });
    return [runId];
  }

  const allRunsCoverWindow = activeRunsRes.rows.every((run) => {
    const runFrom = assertIsoDay(run.from_day);
    const runTo = assertIsoDay(run.to_day);
    return runFrom <= effectiveDirtyDay && runTo >= targetToDay;
  });
  if (allRunsCoverWindow) {
    return await recalculateScopeWealthFromDay(
      tx,
      ctx,
      scope,
      effectiveDirtyDay,
      options,
    );
  }

  const publishedRunIds: Id[] = [];
  for (const run of activeRunsRes.rows) {
    const runFrom = assertIsoDay(run.from_day);
    const runTo = assertIsoDay(run.to_day);
    const fromDay: Day = effectiveDirtyDay < runFrom ? effectiveDirtyDay : runFrom;
    const toDay: Day = targetToDay > runTo ? targetToDay : runTo;
    const clampedDirtyDay: Day =
      effectiveDirtyDay > fromDay ? effectiveDirtyDay : fromDay;
    const baseCurrency = normalizeCurrency(run.base_currency);

    const newRunId = await backfill(ctx, scope, fromDay, toDay, {
      baseCurrency,
      earliestDirtyDay: clampedDirtyDay,
      runScoped: (fn) => fn(tx),
      ...(options.now ? { now: options.now } : {}),
    });
    await publish(newRunId, {
      ctx,
      runScoped: (fn) => fn(tx),
      ...(options.now ? { now: options.now } : {}),
    });
    publishedRunIds.push(newRunId);
  }

  return publishedRunIds;
}

/**
 * Finds the earliest ISO day in `dirtyDays` and incrementally recalculates
 * every active published wealth valuation run in `scope` from that day onward.
 */
export async function recalculateScopeWealthFromDays(
  tx: Tx,
  ctx: Ctx,
  scope: Scope,
  dirtyDays: readonly Day[],
): Promise<Id[]> {
  let earliest: Day | null = null;
  for (const raw of dirtyDays) {
    const day = assertIsoDay(raw);
    if (earliest === null || day < earliest) {
      earliest = day;
    }
  }
  if (earliest === null) {
    return [];
  }
  return recalculateScopeWealthFromDay(tx, ctx, scope, earliest);
}

/**
 * Checks whether an active published valuation run's `source_revision` no longer
 * matches the live scope ledger/OKI snapshot over `[run.fromDay .. run.toDay]`.
 */
export async function isValuationRunStaleInTx(
  tx: Tx,
  run: ActiveOkiValuationRunInfo,
): Promise<boolean> {
  const scope: Scope = {
    workspace_id: run.workspaceId,
    scope_id: run.scopeId,
    owner_user_id: run.ownerUserId,
    visibility: run.visibility,
  };
  const liveSnapshot = await loadScopeLedgerSnapshot(
    tx,
    scope,
    run.baseCurrency,
    run.fromDay,
    run.toDay,
  );
  return liveSnapshot.sourceRevision !== run.sourceRevision;
}

function groupAndAggregateWealthRows(dayRows: readonly WealthDayRowDb[]): DailyWealthPoint[] {
  const byScope = new Map<Id, DailyWealthPoint[]>();
  for (const r of dayRows) {
    let series = byScope.get(r.scope_id);
    if (!series) {
      series = [];
      byScope.set(r.scope_id, series);
    }
    series.push({
      day: assertIsoDay(r.day),
      baseCurrency: normalizeCurrency(r.base_currency),
      cash: BigInt(r.cash_minor),
      broker: BigInt(r.broker_minor),
      wallet: r.wallet_minor !== null ? BigInt(r.wallet_minor) : null,
      manualCrypto: BigInt(r.manual_crypto_minor),
      metals: BigInt(r.metals_minor),
      property: BigInt(r.property_minor),
      bonds: BigInt(r.bonds_minor),
      receivables: BigInt(r.receivables_minor),
      loans: BigInt(r.loans_minor),
      payables: BigInt(r.payables_minor),
      assets: BigInt(r.assets_minor),
      liabilities: BigInt(r.liabilities_minor),
      total: BigInt(r.total_minor),
      isComplete: r.is_complete,
      missing: mapWealthGaps(r.missing),
      pricedAsOf: {},
    });
  }
  return aggregateWealthDaysAcrossScopes([...byScope.values()]);
}

function mapRatioDto(ratio: Ratio | null): { readonly n: string; readonly d: string } | null {
  return ratio ? { n: ratio.n.toString(10), d: ratio.d.toString(10) } : null;
}

function resolveFxQuoteOnOrBeforeFromList(
  fxQuotes: readonly WealthFxQuoteInput[],
  fromCcy: SupportedCurrency,
  toCcy: SupportedCurrency,
  day: Day,
): Quote | null {
  if (fromCcy === toCcy) {
    return {
      instrument: `${fromCcy}/${toCcy}`,
      currency: toCcy,
      value: { n: 1n, d: 1n },
      at: `${day}T00:00:00.000Z`,
      source: "identity",
      basis: "fixing",
    };
  }
  let best: WealthFxQuoteInput | null = null;
  for (const q of fxQuotes) {
    if (q.from !== fromCcy || q.to !== toCcy) continue;
    if (q.effectiveDay > day) continue;
    if (isPreferredFxCandidate(q, best)) {
      best = q;
    }
  }
  if (!best) return null;
  return {
    instrument: `${fromCcy}/${toCcy}`,
    currency: toCcy,
    value: best.value,
    at: best.at ?? `${best.effectiveDay}T15:00:00.000Z`,
    source: best.source ?? "fx_fixing",
    basis: best.basis ?? "fixing",
  };
}

export function registerNetWorthRoutes(
  app: FastifyInstance,
  options: RegisterNetWorthRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  const now = options.now ?? (() => new Date().toISOString());

  registerV1Route<
    unknown,
    GetNetWorthHistoryQueryDto,
    unknown,
    NetWorthHistoryResponseDto
  >(app, {
    method: "GET",
    path: "/net-worth/history",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Fetch published daily multi-asset net worth history and component breakdown across RLS-visible scopes",
    tags: ["investments"],
    querySchema: GetNetWorthHistoryQuerySchema,
    responseSchema: NetWorthHistoryResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view = parseViewParam(query.view ?? "all");
      const fromFilter = query.from ? assertIsoDay(query.from) : null;
      const toFilter = query.to ? assertIsoDay(query.to) : null;
      if (fromFilter && toFilter && fromFilter > toFilter) {
        throw new ValidationError(
          `Invalid date range: from (${fromFilter}) must be <= to (${toFilter})`,
          { code: "INVALID_DATE_RANGE" },
        );
      }

      const dbRes = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const scopeIds = await visibleScopes(tx, view);

        const wsRes = await tx.client.query<{ id: Id; base_currency: string }>(
          `SELECT id, base_currency
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const workspaceId = wsRes.rows[0]?.id ?? "";
        const baseCurrency = normalizeCurrency(
          query.baseCurrency ?? wsRes.rows[0]?.base_currency ?? "PLN",
        );

        const runsRes = await tx.client.query<ValuationRunRowDb>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  generation::text AS generation, state, base_currency,
                  from_day::text AS from_day, to_day::text AS to_day,
                  earliest_dirty_day::text AS earliest_dirty_day,
                  source_revision, membership_epoch::text AS membership_epoch,
                  missing_count, missing_summary, is_active, published_at,
                  created_at, revision::text AS revision
           FROM public.valuation_runs
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND base_currency = $2::text
           ORDER BY created_at DESC, generation DESC
           LIMIT 50`,
          [scopeIds, baseCurrency],
        );

        const daysRes = await tx.client.query<WealthDayRowDb>(
          `SELECT d.scope_id, d.day::text AS day, d.base_currency,
                  d.cash_minor::text AS cash_minor,
                  d.broker_minor::text AS broker_minor,
                  d.wallet_minor::text AS wallet_minor,
                  d.manual_crypto_minor::text AS manual_crypto_minor,
                  d.metals_minor::text AS metals_minor,
                  d.property_minor::text AS property_minor,
                  d.bonds_minor::text AS bonds_minor,
                  d.receivables_minor::text AS receivables_minor,
                  d.loans_minor::text AS loans_minor,
                  d.payables_minor::text AS payables_minor,
                  d.assets_minor::text AS assets_minor,
                  d.liabilities_minor::text AS liabilities_minor,
                  d.total_minor::text AS total_minor,
                  d.is_complete, d.missing
           FROM public.wealth_days d
           JOIN public.valuation_runs r
             ON r.workspace_id = d.workspace_id
            AND r.scope_id = d.scope_id
            AND r.id = d.run_id
           WHERE d.workspace_id = app_rls.ctx_workspace_id()
             AND d.scope_id = ANY($1::uuid[])
             AND d.base_currency = $2::text
             AND r.is_active = true
             AND r.state = 'published'
             AND ($3::date IS NULL OR d.day >= $3::date)
             AND ($4::date IS NULL OR d.day <= $4::date)
           ORDER BY d.scope_id ASC, d.day ASC`,
          [scopeIds, baseCurrency, fromFilter, toFilter],
        );

        return {
          baseCurrency,
          runs: runsRes.rows,
          dayRows: daysRes.rows,
        };
      });

      // Strictly AFTER PostgreSQL RLS filtering: group per visible scope and aggregate
      const aggregated = groupAndAggregateWealthRows(dbRes.dayRows);
      const days = aggregated.map(mapDailyPointToDto);
      const missingCount = days.reduce((sum, d) => sum + d.missing.length, 0);

      return {
        statusCode: 200,
        body: {
          view,
          baseCurrency: dbRes.baseCurrency,
          from: fromFilter ?? days[0]?.day ?? null,
          to: toFilter ?? days.at(-1)?.day ?? null,
          days,
          runs: dbRes.runs.map(mapValuationRunDto),
          missingCount,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    GetNetWorthPerformanceQueryDto,
    unknown,
    NetWorthPerformanceResponseDto
  >(app, {
    method: "GET",
    path: "/net-worth/performance",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Compute fixed-point TWR and 10^24 XIRR across published net-worth history excluding internal transfers",
    tags: ["investments"],
    querySchema: GetNetWorthPerformanceQuerySchema,
    responseSchema: NetWorthPerformanceResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view = parseViewParam(query.view ?? "all");
      const fromFilter = query.from ? assertIsoDay(query.from) : null;
      const toFilter = query.to ? assertIsoDay(query.to) : null;
      if (fromFilter && toFilter && fromFilter > toFilter) {
        throw new ValidationError(
          `Invalid date range: from (${fromFilter}) must be <= to (${toFilter})`,
          { code: "INVALID_DATE_RANGE" },
        );
      }

      const dbRes = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const scopeIds = await visibleScopes(tx, view);

        const wsRes = await tx.client.query<{ id: Id; base_currency: string }>(
          `SELECT id, base_currency
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const workspaceId = wsRes.rows[0]?.id ?? "";
        const baseCurrency = normalizeCurrency(
          query.baseCurrency ?? wsRes.rows[0]?.base_currency ?? "PLN",
        );

        const daysRes = await tx.client.query<WealthDayRowDb>(
          `SELECT d.scope_id, d.day::text AS day, d.base_currency,
                  d.cash_minor::text AS cash_minor,
                  d.broker_minor::text AS broker_minor,
                  d.wallet_minor::text AS wallet_minor,
                  d.manual_crypto_minor::text AS manual_crypto_minor,
                  d.metals_minor::text AS metals_minor,
                  d.property_minor::text AS property_minor,
                  d.bonds_minor::text AS bonds_minor,
                  d.receivables_minor::text AS receivables_minor,
                  d.loans_minor::text AS loans_minor,
                  d.payables_minor::text AS payables_minor,
                  d.assets_minor::text AS assets_minor,
                  d.liabilities_minor::text AS liabilities_minor,
                  d.total_minor::text AS total_minor,
                  d.is_complete, d.missing
           FROM public.wealth_days d
           JOIN public.valuation_runs r
             ON r.workspace_id = d.workspace_id
            AND r.scope_id = d.scope_id
            AND r.id = d.run_id
           WHERE d.workspace_id = app_rls.ctx_workspace_id()
             AND d.scope_id = ANY($1::uuid[])
             AND d.base_currency = $2::text
             AND r.is_active = true
             AND r.state = 'published'
             AND ($3::date IS NULL OR d.day >= $3::date)
             AND ($4::date IS NULL OR d.day <= $4::date)
           ORDER BY d.scope_id ASC, d.day ASC`,
          [scopeIds, baseCurrency, fromFilter, toFilter],
        );

        const aggregated = groupAndAggregateWealthRows(daysRes.rows);
        if (aggregated.length === 0) {
          return {
            baseCurrency,
            aggregated,
            effectiveFrom: fromFilter,
            effectiveTo: toFilter,
            hasPartialScopeCoverage: false,
            txFlows: [] as Array<{
              readonly transactionId: Id;
              readonly splitId: Id | null;
              readonly day: Day;
              readonly currency: SupportedCurrency;
              readonly origAmountMinor: bigint;
              readonly baseAmountMinor: bigint | null;
              readonly isTransfer: boolean;
              readonly postingKind: "ordinary" | "balance_adjustment";
            }>,
            personalLoanFlowInputs: [] as PersonalLoanLineAdjustmentInput[],
            personalSettlementFlowInputs:
              [] as PersonalSettlementLineAdjustmentInput[],
            unlinkedTrades: [] as Array<{
              readonly day: Day;
              readonly kind: "buy" | "sell";
              readonly grossMinor: bigint;
              readonly grossCurrency: SupportedCurrency;
              readonly feeMinor: bigint;
              readonly feeCurrency: SupportedCurrency | null;
            }>,
            fxQuotes: [] as WealthFxQuoteInput[],
          };
        }

        let effectiveFrom = fromFilter;
        if (!effectiveFrom) {
          const firstActiveIdx = aggregated.findIndex(
            (d) => d.total !== 0n || d.assets !== 0n || d.liabilities !== 0n,
          );
          effectiveFrom =
            firstActiveIdx >= 0
              ? aggregated[firstActiveIdx]!.day
              : aggregated[0]!.day;
        }
        const effectiveTo = toFilter ?? aggregated[aggregated.length - 1]!.day;

        const windowScopeIds = new Set<Id>();
        const scopesByDay = new Map<Day, Set<Id>>();
        for (const row of daysRes.rows) {
          const day = assertIsoDay(row.day);
          if (day < effectiveFrom || day > effectiveTo) continue;
          windowScopeIds.add(row.scope_id);
          let dayScopes = scopesByDay.get(day);
          if (!dayScopes) {
            dayScopes = new Set<Id>();
            scopesByDay.set(day, dayScopes);
          }
          dayScopes.add(row.scope_id);
        }
        const hasPartialScopeCoverage =
          windowScopeIds.size > 1 &&
          aggregated.some(
            (d) =>
              d.day >= effectiveFrom &&
              d.day <= effectiveTo &&
              (scopesByDay.get(d.day)?.size ?? 0) !== windowScopeIds.size,
          );

        // External cash flows are derived strictly from posted transactions/splits
        // (excluding confirmed transfer_pairs, categories.kind = 'transfer', and
        // trade/installment-linked cash movements) plus unlinked active buy/sell
        // broker trades (excluding DRIP reinvestments). Non-broker asset tables
        // (metal_lots, properties, bond_positions, crypto_manual_positions) have no
        // linked_transaction_id column in migrations 024-028; internal funding from
        // tracked cash accounts for those assets relies on transfer categorization.
        // Strictly sequential queries on single ScopeClient (zero Promise.all!)
        const txFlowRes = await tx.client.query<{
          transaction_id: string;
          split_id: string | null;
          day: string;
          currency: string;
          orig_amount_minor: string;
          effective_base_minor: string | null;
          is_transfer: boolean;
          posting_kind: "ordinary" | "balance_adjustment";
        }>(
          `WITH base_tx AS (
             SELECT
               t.id,
               t.workspace_id,
               t.scope_id,
               t.booked_on,
               t.currency,
               t.base_currency,
               t.posting_kind,
               t.amount_minor AS orig_amount_minor,
               CASE
                 WHEN t.currency = $4::text THEN t.amount_minor
                 WHEN t.base_currency = $4::text AND t.base_amount_minor IS NOT NULL THEN t.base_amount_minor
                 ELSE NULL
               END AS effective_base_minor,
               t.category_id,
               (
                 t.posting_kind = 'ordinary'
                 AND (
                   EXISTS (
                     SELECT 1
                     FROM public.transfer_pairs AS tp
                     JOIN public.transactions AS lt
                       ON lt.workspace_id = tp.workspace_id
                      AND lt.scope_id = tp.scope_id
                      AND lt.id = tp.left_transaction_id
                      AND lt.status = 'posted'
                      AND lt.voided_at IS NULL
                     JOIN public.transactions AS rt
                       ON rt.workspace_id = tp.workspace_id
                      AND rt.scope_id = tp.scope_id
                      AND rt.id = tp.right_transaction_id
                      AND rt.status = 'posted'
                      AND rt.voided_at IS NULL
                     WHERE tp.workspace_id = t.workspace_id
                       AND tp.scope_id = t.scope_id
                       AND tp.status = 'confirmed'
                       AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM public.trades AS tr
                     WHERE tr.workspace_id = t.workspace_id
                       AND tr.scope_id = t.scope_id
                       AND tr.linked_transaction_id = t.id
                       AND tr.status = 'active'
                       AND tr.kind IN ('buy', 'sell', 'dividend', 'fee')
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM public.installments AS inst
                     WHERE inst.workspace_id = t.workspace_id
                       AND inst.scope_id = t.scope_id
                       AND inst.linked_transaction_id = t.id
                   )
                 )
               ) AS is_internal_linked
             FROM public.transactions AS t
             JOIN public.accounts AS a
               ON a.workspace_id = t.workspace_id
              AND a.scope_id = t.scope_id
              AND a.id = t.account_id
             WHERE t.workspace_id = app_rls.ctx_workspace_id()
               AND t.scope_id = ANY($1::uuid[])
               AND a.opening_state = 'known'
               AND t.status = 'posted'
               AND t.voided_at IS NULL
               AND t.booked_on >= a.opening_balance_on
               AND t.booked_on > $2::date
               AND t.booked_on <= $3::date
           ),
           expanded AS (
             SELECT
               bt.id::text AS transaction_id,
               NULL::text AS split_id,
               bt.booked_on::text AS day,
               bt.currency,
               bt.orig_amount_minor::text AS orig_amount_minor,
               bt.effective_base_minor::text AS effective_base_minor,
               CASE
                 WHEN bt.posting_kind = 'balance_adjustment' THEN false
                 ELSE (bt.is_internal_linked OR COALESCE(c.kind = 'transfer', false))
               END AS is_transfer,
               bt.posting_kind
             FROM base_tx AS bt
             LEFT JOIN public.categories AS c
               ON c.workspace_id = bt.workspace_id
              AND c.scope_id = bt.scope_id
              AND c.id = bt.category_id
             WHERE NOT EXISTS (
               SELECT 1
               FROM public.splits AS s
               WHERE s.workspace_id = bt.workspace_id
                 AND s.scope_id = bt.scope_id
                 AND s.transaction_id = bt.id
             )
             UNION ALL
             SELECT
               bt.id::text AS transaction_id,
               s.id::text AS split_id,
               bt.booked_on::text AS day,
               bt.currency,
               s.amount_minor::text AS orig_amount_minor,
               CASE
                 WHEN bt.currency = $4::text THEN s.amount_minor::text
                 WHEN bt.base_currency = $4::text AND bt.effective_base_minor IS NOT NULL THEN s.base_amount_minor::text
                 ELSE NULL
               END AS effective_base_minor,
               (bt.is_internal_linked OR COALESCE(sc.kind = 'transfer', false)) AS is_transfer,
               bt.posting_kind
             FROM base_tx AS bt
             JOIN public.splits AS s
               ON s.workspace_id = bt.workspace_id
              AND s.scope_id = bt.scope_id
              AND s.transaction_id = bt.id
             LEFT JOIN public.categories AS sc
               ON sc.workspace_id = s.workspace_id
              AND sc.scope_id = s.scope_id
              AND sc.id = s.category_id
           )
           SELECT transaction_id, split_id, day, currency, orig_amount_minor, effective_base_minor, is_transfer, posting_kind
           FROM expanded
           ORDER BY day ASC, transaction_id ASC, split_id ASC NULLS FIRST`,
          [scopeIds, effectiveFrom, effectiveTo, baseCurrency],
        );

        const candidateFlowTxIds = [
          ...new Set(
            txFlowRes.rows
              .filter(
                (r) => r.posting_kind === "ordinary" && !r.is_transfer,
              )
              .map((r) => r.transaction_id),
          ),
        ].sort();

        const personalLoanFlowInputs: PersonalLoanLineAdjustmentInput[] = [];
        const personalSettlementFlowInputs: PersonalSettlementLineAdjustmentInput[] =
          [];

        if (candidateFlowTxIds.length > 0) {
          const plFlowRes = await tx.client.query<{
            transaction_id: string;
            split_id: string | null;
            kind: PersonalLoanKind;
            principal_minor: string;
          }>(
            `SELECT
               transaction_id::text AS transaction_id,
               split_id::text AS split_id,
               kind,
               principal_minor::text AS principal_minor
             FROM public.personal_loans
             WHERE scope_id = ANY($1::uuid[])
               AND transaction_id = ANY($2::uuid[])
             ORDER BY id ASC`,
            [scopeIds, candidateFlowTxIds],
          );
          for (const r of plFlowRes.rows) {
            personalLoanFlowInputs.push({
              transactionId: r.transaction_id,
              splitId: r.split_id,
              kind: r.kind,
              principalMinor: assertPgBigInt(
                BigInt(r.principal_minor),
                "performance personal loan principal_minor",
              ),
            });
          }

          const psFlowRes = await tx.client.query<{
            transaction_id: string;
            claim_kind: PersonalLoanKind;
            amount_minor: string;
          }>(
            `SELECT
               ps.transaction_id::text AS transaction_id,
               pl.kind AS claim_kind,
               ps.amount_minor::text AS amount_minor
             FROM public.personal_settlements AS ps
             JOIN public.personal_loans AS pl
               ON pl.workspace_id = ps.workspace_id
              AND pl.scope_id = ps.scope_id
              AND pl.id = ps.claim_id
             WHERE ps.scope_id = ANY($1::uuid[])
               AND ps.transaction_id = ANY($2::uuid[])
             ORDER BY ps.id ASC`,
            [scopeIds, candidateFlowTxIds],
          );
          for (const r of psFlowRes.rows) {
            personalSettlementFlowInputs.push({
              transactionId: r.transaction_id,
              claimKind: r.claim_kind,
              amountMinor: assertPgBigInt(
                BigInt(r.amount_minor),
                "performance personal settlement amount_minor",
              ),
            });
          }

          // Exclude refundable rental deposit inflows/outflows from TWR/XIRR external cashflows
          const rdFlowRes = await tx.client.query<{
            transaction_id: string;
            kind: "received" | "refunded";
            minor: string;
          }>(
            `SELECT
               rd.transaction_id::text AS transaction_id,
               rd.kind,
               rd.minor::text AS minor
             FROM public.rental_deposits AS rd
             WHERE rd.scope_id = ANY($1::uuid[])
               AND rd.transaction_id = ANY($2::uuid[])
               AND rd.kind IN ('received', 'refunded')
             ORDER BY rd.id ASC`,
            [scopeIds, candidateFlowTxIds],
          );
          for (const r of rdFlowRes.rows) {
            personalSettlementFlowInputs.push({
              transactionId: r.transaction_id,
              claimKind: r.kind === "refunded" ? "borrowed" : "lent",
              amountMinor: assertPgBigInt(
                BigInt(r.minor),
                "performance rental deposit minor",
              ),
            });
          }
        }

        const unlinkedRes = await tx.client.query<{
          day: string;
          kind: "buy" | "sell";
          gross_minor: string;
          gross_currency: string;
          fee_minor: string;
          fee_currency: string | null;
        }>(
          `SELECT
             tr.tax_day::text AS day,
             tr.kind,
             tr.gross_minor::text AS gross_minor,
             tr.gross_currency,
             tr.fee_minor::text AS fee_minor,
             tr.fee_currency
           FROM public.trades AS tr
           WHERE tr.workspace_id = app_rls.ctx_workspace_id()
             AND tr.scope_id = ANY($1::uuid[])
             AND tr.status = 'active'
             AND tr.linked_transaction_id IS NULL
             AND tr.kind IN ('buy', 'sell')
             AND tr.tax_day > $2::date
             AND tr.tax_day <= $3::date
             AND NOT EXISTS (
               SELECT 1
               FROM public.dividends AS d
               WHERE d.workspace_id = tr.workspace_id
                 AND d.scope_id = tr.scope_id
                 AND d.reinvest_trade_id = tr.id
             )
           ORDER BY tr.tax_day ASC, tr.occurred_at ASC, tr.sequence ASC, tr.id ASC`,
          [scopeIds, effectiveFrom, effectiveTo],
        );

        const neededForeign = new Set<SupportedCurrency>();
        const txFlows = txFlowRes.rows.map((r) => {
          const ccy = normalizeCurrency(r.currency);
          const baseMinor =
            r.effective_base_minor !== null ? BigInt(r.effective_base_minor) : null;
          const isBalanceAdjustment = r.posting_kind === "balance_adjustment";
          if (
            (!r.is_transfer && baseMinor === null && ccy !== baseCurrency) ||
            (isBalanceAdjustment && ccy !== baseCurrency)
          ) {
            neededForeign.add(ccy);
          }
          return {
            transactionId: r.transaction_id,
            splitId: r.split_id,
            day: assertIsoDay(r.day),
            currency: ccy,
            origAmountMinor: BigInt(r.orig_amount_minor),
            baseAmountMinor: baseMinor,
            isTransfer: isBalanceAdjustment ? false : Boolean(r.is_transfer),
            postingKind: r.posting_kind,
          };
        });

        const unlinkedTrades = unlinkedRes.rows.map((r) => {
          const grossCcy = normalizeCurrency(r.gross_currency);
          const feeCcy = r.fee_currency ? normalizeCurrency(r.fee_currency) : null;
          if (grossCcy !== baseCurrency) neededForeign.add(grossCcy);
          if (feeCcy && feeCcy !== baseCurrency) neededForeign.add(feeCcy);
          return {
            day: assertIsoDay(r.day),
            kind: r.kind,
            grossMinor: BigInt(r.gross_minor),
            grossCurrency: grossCcy,
            feeMinor: BigInt(r.fee_minor),
            feeCurrency: feeCcy,
          };
        });

        const fxQuotes =
          neededForeign.size > 0 && workspaceId
            ? await loadFxQuotesFromDb(
                tx,
                workspaceId,
                scopeIds,
                [...neededForeign],
                baseCurrency,
                effectiveTo,
              )
            : [];

        return {
          baseCurrency,
          aggregated,
          effectiveFrom,
          effectiveTo,
          hasPartialScopeCoverage,
          txFlows,
          personalLoanFlowInputs,
          personalSettlementFlowInputs,
          unlinkedTrades,
          fxQuotes,
        };
      });

      if (dbRes.aggregated.length === 0 || !dbRes.effectiveFrom || !dbRes.effectiveTo) {
        return {
          statusCode: 200,
          body: {
            view,
            baseCurrency: dbRes.baseCurrency,
            from: dbRes.effectiveFrom,
            to: dbRes.effectiveTo,
            twr: {
              ratio: null,
              bps: null,
              warning: "EMPTY_PERIODS",
              periodsCount: 0,
            },
            xirr: {
              ratio: null,
              bps: null,
              warning: "INSUFFICIENT_FLOWS",
              iterations: 0,
              signChanges: 0,
              mergedFlowCount: 0,
            },
            externalFlowsCount: 0,
            excludedTransfersCount: 0,
            incompleteDaysCount: 0,
          },
        };
      }

      const windowDays = dbRes.aggregated.filter(
        (d) => d.day >= dbRes.effectiveFrom! && d.day <= dbRes.effectiveTo!,
      );
      const incompleteDaysCount = windowDays.filter((d) => !d.isComplete).length;
      const expectedDays = countCalendarDays(dbRes.effectiveFrom, dbRes.effectiveTo);
      let hasMissingValuation =
        windowDays.length !== expectedDays || dbRes.hasPartialScopeCoverage;

      const cashFlows: WealthExternalCashFlow[] = [];
      const adjustableOrdinaryFlows: Array<{
        readonly transactionId: Id;
        readonly splitId: Id | null;
        readonly day: Day;
        readonly hadNonZeroOriginal: boolean;
        sourceMinor: bigint;
        signedBaseMinor: bigint;
      }> = [];

      for (const f of dbRes.txFlows) {
        const flowKind =
          f.postingKind === "balance_adjustment"
            ? ("balance_adjustment" as const)
            : ("external" as const);
        if (flowKind !== "balance_adjustment" && f.isTransfer) {
          cashFlows.push({ day: f.day, minor: 0n, isTransfer: true });
          continue;
        }
        if (flowKind === "balance_adjustment" && f.currency !== dbRes.baseCurrency) {
          const fx = resolveFxQuoteOnOrBeforeFromList(
            dbRes.fxQuotes,
            f.currency,
            dbRes.baseCurrency,
            f.day,
          );
          if (!fx) {
            hasMissingValuation = true;
            continue;
          }
          const conv = convertMoney(
            { minor: f.origAmountMinor, currency: f.currency },
            fx,
          );
          cashFlows.push({
            day: f.day,
            minor: conv.minor,
            isTransfer: false,
            kind: flowKind,
          });
          continue;
        }
        if (flowKind === "balance_adjustment") {
          cashFlows.push({
            day: f.day,
            minor: f.baseAmountMinor ?? f.origAmountMinor,
            isTransfer: false,
            kind: flowKind,
          });
          continue;
        }

        let resolvedBaseMinor: bigint;
        if (f.baseAmountMinor !== null) {
          resolvedBaseMinor = f.baseAmountMinor;
        } else {
          const fx = resolveFxQuoteOnOrBeforeFromList(
            dbRes.fxQuotes,
            f.currency,
            dbRes.baseCurrency,
            f.day,
          );
          if (!fx) {
            hasMissingValuation = true;
            continue;
          }
          resolvedBaseMinor = convertMoney(
            { minor: f.origAmountMinor, currency: f.currency },
            fx,
          ).minor;
        }

        adjustableOrdinaryFlows.push({
          transactionId: f.transactionId,
          splitId: f.splitId,
          day: f.day,
          hadNonZeroOriginal: resolvedBaseMinor !== 0n,
          sourceMinor: f.origAmountMinor,
          signedBaseMinor: resolvedBaseMinor,
        });
      }

      // Subtract internally financed personal_loans (lent/borrowed/expense receivable principal)
      // and bank/cash personal_settlements repayments from external cashflows while preserving
      // any unrelated consumption/income portion on partially allocated transactions!
      if (dbRes.personalLoanFlowInputs.length > 0) {
        applyPersonalLoanAdjustmentsToLines(
          adjustableOrdinaryFlows,
          dbRes.personalLoanFlowInputs,
          { cautious: false },
        );
      }
      if (dbRes.personalSettlementFlowInputs.length > 0) {
        applyPersonalSettlementAdjustmentsToLines(
          adjustableOrdinaryFlows,
          dbRes.personalSettlementFlowInputs,
        );
      }

      for (const adj of adjustableOrdinaryFlows) {
        if (adj.signedBaseMinor === 0n && adj.hadNonZeroOriginal) {
          cashFlows.push({ day: adj.day, minor: 0n, isTransfer: true });
        } else if (adj.signedBaseMinor !== 0n) {
          cashFlows.push({
            day: adj.day,
            minor: adj.signedBaseMinor,
            isTransfer: false,
            kind: "external",
          });
        }
      }

      for (const tr of dbRes.unlinkedTrades) {
        let grossBase = tr.grossMinor;
        if (tr.grossCurrency !== dbRes.baseCurrency && grossBase !== 0n) {
          const fx = resolveFxQuoteOnOrBeforeFromList(
            dbRes.fxQuotes,
            tr.grossCurrency,
            dbRes.baseCurrency,
            tr.day,
          );
          if (!fx) {
            hasMissingValuation = true;
            continue;
          }
          grossBase = convertMoney(
            { minor: grossBase, currency: tr.grossCurrency },
            fx,
          ).minor;
        }
        let feeBase = tr.feeMinor;
        if (tr.feeMinor !== 0n && tr.feeCurrency && tr.feeCurrency !== dbRes.baseCurrency) {
          const fx = resolveFxQuoteOnOrBeforeFromList(
            dbRes.fxQuotes,
            tr.feeCurrency,
            dbRes.baseCurrency,
            tr.day,
          );
          if (!fx) {
            hasMissingValuation = true;
            continue;
          }
          feeBase = convertMoney(
            { minor: feeBase, currency: tr.feeCurrency },
            fx,
          ).minor;
        }
        const netFlowMinor =
          tr.kind === "buy" ? grossBase + feeBase : -(grossBase - feeBase);
        cashFlows.push({ day: tr.day, minor: netFlowMinor, isTransfer: false });
      }

      if (hasMissingValuation) {
        const excludedCount = cashFlows.filter((c) => c.isTransfer === true).length;
        const externalCount = cashFlows.filter(
          (c) => c.isTransfer !== true && c.minor !== 0n,
        ).length;
        return {
          statusCode: 200,
          body: {
            view,
            baseCurrency: dbRes.baseCurrency,
            from: dbRes.effectiveFrom,
            to: dbRes.effectiveTo,
            twr: {
              ratio: null,
              bps: null,
              warning: "MISSING_BOUNDARY_VALUATION",
              periodsCount: 0,
            },
            xirr: {
              ratio: null,
              bps: null,
              warning: "MISSING_BOUNDARY_VALUATION",
              iterations: 0,
              signChanges: 0,
              mergedFlowCount: 0,
            },
            externalFlowsCount: externalCount,
            excludedTransfersCount: excludedCount,
            incompleteDaysCount,
          },
        };
      }

      const perf = evaluateWealthPerformance({
        days: windowDays.map((d) => ({
          day: d.day,
          totalMinor: d.total,
          isComplete: d.isComplete,
        })),
        cashFlows,
        from: dbRes.effectiveFrom,
        to: dbRes.effectiveTo,
      });

      return {
        statusCode: 200,
        body: {
          view,
          baseCurrency: dbRes.baseCurrency,
          from: perf.from,
          to: perf.to,
          twr: {
            ratio: mapRatioDto(perf.twr.ratio),
            bps: perf.twr.bps !== null ? perf.twr.bps.toString(10) : null,
            warning: perf.twr.warning,
            periodsCount: perf.twr.periodsCount,
          },
          xirr: {
            ratio: mapRatioDto(perf.xirr.ratio),
            bps: perf.xirr.bps !== null ? perf.xirr.bps.toString(10) : null,
            warning: perf.xirr.warning,
            iterations: perf.xirr.iterations,
            signChanges: perf.xirr.signChanges,
            mergedFlowCount: perf.xirr.mergedFlowCount,
          },
          externalFlowsCount: perf.externalFlowsCount,
          excludedTransfersCount: perf.excludedTransfersCount,
          incompleteDaysCount,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    BackfillNetWorthBodyDto,
    BackfillNetWorthResponseDto,
    {
      readonly fromDay: Day;
      readonly toDay: Day;
      readonly baseCurrency: SupportedCurrency;
      readonly targetScopes: readonly Scope[];
      readonly prefetchedByScope: ReadonlyMap<
        Id,
        {
          readonly quotes: WealthMarketQuoteInput[];
          readonly fxQuotes: WealthFxQuoteInput[];
        }
      >;
    }
  >(app, {
    method: "POST",
    path: "/net-worth/backfill",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Reconstruct monthly idempotent daily wealth generations and atomically publish active net-worth history",
    tags: ["investments"],
    bodySchema: BackfillNetWorthBodySchema,
    responseSchema: BackfillNetWorthResponseSchema,
    prepare: async ({ ctx, body, withScope: runScoped }) => {
      const preRead = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        await assertWriterRole(tx);
        const wsRes = await tx.client.query<{
          base_currency: string;
          timezone: string;
        }>(
          `SELECT base_currency, timezone
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const ws = wsRes.rows[0];
        const baseCurrency = normalizeCurrency(
          body.baseCurrency ?? ws?.base_currency ?? "PLN",
        );
        const todayDay = getTodayInTimeZone(
          ws?.timezone ?? "UTC",
          new Date(now()),
        );
        const toDay = body.to ? assertIsoDay(body.to) : todayDay;
        const fromDay = body.from
          ? assertIsoDay(body.from)
          : (Temporal.PlainDate.from(toDay)
              .subtract({ years: 3 })
              .toString() as Day);
        if (fromDay > toDay) {
          throw new ValidationError(
            `Invalid date range: from (${fromDay}) must be <= to (${toDay})`,
            { code: "INVALID_DATE_RANGE" },
          );
        }

        const view = parseViewParam(body.view ?? "all");
        const scopeIds = await visibleScopes(tx, view);
        const listRes = await tx.client.query<ScopeRowDb>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND id = ANY($1::uuid[])
           ORDER BY visibility DESC, id ASC`,
          [scopeIds],
        );
        const scopeRows = listRes.rows;

        const targetScopes: Scope[] = scopeRows.map((s) => ({
          workspace_id: s.workspace_id,
          scope_id: s.id,
          owner_user_id: s.owner_user_id,
          visibility: s.visibility,
        }));

        const hasWorkspaceMarketCredentials =
          ctx.role !== "viewer"
            ? await hasWorkspaceMarketCredentialsInTx(tx)
            : false;

        const snapshots: Array<{
          readonly scope: Scope;
          readonly snapshot: ScopeLedgerSnapshot;
          readonly existingQuotes: WealthMarketQuoteInput[];
          readonly existingFxQuotes: WealthFxQuoteInput[];
        }> = [];
        if (
          options.quoteProviders ||
          options.fxOptions ||
          hasWorkspaceMarketCredentials
        ) {
          for (const sc of targetScopes) {
            const snap = await loadScopeLedgerSnapshot(
              tx,
              sc,
              baseCurrency,
              fromDay,
              toDay,
            );
            const cached = await loadCachedQuotesAndFxFromDb(tx, sc, snap, toDay);
            snapshots.push({
              scope: sc,
              snapshot: snap,
              existingQuotes: cached.quotes,
              existingFxQuotes: cached.fxQuotes,
            });
          }
        }

        return {
          fromDay,
          toDay,
          baseCurrency,
          targetScopes,
          snapshots,
        };
      });

      const prefetchedByScope = new Map<
        Id,
        {
          readonly quotes: WealthMarketQuoteInput[];
          readonly fxQuotes: WealthFxQuoteInput[];
        }
      >();
      for (const entry of preRead.snapshots) {
        const fetched = await prefetchMissingQuotesOutsideLocks({
          ctx,
          scope: entry.scope,
          runScoped,
          keyring: options.keyring,
          snapshot: entry.snapshot,
          existingQuotes: entry.existingQuotes,
          existingFxQuotes: entry.existingFxQuotes,
          from: preRead.fromDay,
          to: preRead.toDay,
          quoteProviders: options.quoteProviders,
          marketDispatcher: options.marketDispatcher,
          fxOptions: options.fxOptions,
          workerPool: options.workerPool,
        });
        prefetchedByScope.set(entry.scope.scope_id, fetched);
      }

      return {
        fromDay: preRead.fromDay,
        toDay: preRead.toDay,
        baseCurrency: preRead.baseCurrency,
        targetScopes: preRead.targetScopes,
        prefetchedByScope,
      };
    },
    handler: async ({ request, ctx, body, tx, prepared }) => {
      await assertInvestmentsModuleEnabled(tx!);
      await assertWriterRole(tx!);

      const runScopedInTx: ScopedRunner = async (fn) => await fn(tx!);
      const shouldPublish = body.publish !== false;
      const requestMeta = getRequestAuditMeta(request);
      const auditOpts = {
        auditDb: options.auditDb,
        auditEnabled,
        auditIp: requestMeta.auditIp,
        auditUserAgent: requestMeta.auditUserAgent,
      };

      const results: BackfillNetWorthResponseDto["runs"][number][] = [];
      for (const targetScope of prepared.targetScopes) {
        const prefetched = prepared.prefetchedByScope.get(targetScope.scope_id);
        const runId = await backfill(
          ctx,
          targetScope,
          prepared.fromDay,
          prepared.toDay,
          {
            baseCurrency: prepared.baseCurrency,
            ...(body.earliestDirtyDay
              ? { earliestDirtyDay: body.earliestDirtyDay }
              : {}),
            runScoped: runScopedInTx,
            prefetchedQuotes: prefetched?.quotes,
            prefetchedFxQuotes: prefetched?.fxQuotes,
            now,
          },
        );

        schedulePortfolioAudit(tx!, auditOpts, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.NET_WORTH_BACKFILL,
          result: "success",
          scope: targetScope,
        });

        if (shouldPublish) {
          await publish(runId, { ctx, runScoped: runScopedInTx, now });
          schedulePortfolioAudit(tx!, auditOpts, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.NET_WORTH_PUBLISH,
            result: "success",
            scope: targetScope,
          });
        }

        const runRes = await tx!.client.query<ValuationRunRowDb>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  generation::text AS generation, state, base_currency,
                  from_day::text AS from_day, to_day::text AS to_day,
                  earliest_dirty_day::text AS earliest_dirty_day,
                  source_revision, membership_epoch::text AS membership_epoch,
                  missing_count, missing_summary, is_active, published_at,
                  created_at, revision::text AS revision
           FROM public.valuation_runs
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           LIMIT 1`,
          [targetScope.workspace_id, targetScope.scope_id, runId],
        );
        results.push({
          scopeId: targetScope.scope_id,
          visibility: targetScope.visibility,
          run: mapValuationRunDto(runRes.rows[0]!),
        });
      }

      return {
        statusCode: 200,
        body: {
          runs: results,
          published: shouldPublish,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    ListNetWorthRunsQueryDto,
    unknown,
    ListNetWorthRunsResponseDto
  >(app, {
    method: "GET",
    path: "/net-worth/runs",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "List net-worth valuation run generations and missing-quote summaries across RLS-visible scopes",
    tags: ["investments"],
    querySchema: ListNetWorthRunsQuerySchema,
    responseSchema: ListNetWorthRunsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view = parseViewParam(query.view ?? "all");
      const limit = query.limit ?? 50;

      const rows = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const scopeIds = await visibleScopes(tx, view);
        const res = await tx.client.query<ValuationRunRowDb>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  generation::text AS generation, state, base_currency,
                  from_day::text AS from_day, to_day::text AS to_day,
                  earliest_dirty_day::text AS earliest_dirty_day,
                  source_revision, membership_epoch::text AS membership_epoch,
                  missing_count, missing_summary, is_active, published_at,
                  created_at, revision::text AS revision
           FROM public.valuation_runs
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
           ORDER BY created_at DESC, generation DESC
           LIMIT $2::integer`,
          [scopeIds, limit],
        );
        return res.rows;
      });

      return {
        statusCode: 200,
        body: {
          runs: rows.map(mapValuationRunDto),
        },
      };
    },
  });

  registerV1Route<
    NetWorthRunIdParamsDto,
    unknown,
    unknown,
    NetWorthRunResponseDto
  >(app, {
    method: "GET",
    path: "/net-worth/runs/:id",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary: "Fetch a single RLS-visible valuation run generation by ID",
    tags: ["investments"],
    paramsSchema: NetWorthRunIdParamsSchema,
    responseSchema: NetWorthRunResponseSchema,
    handler: async ({ params, withScope: runScoped }) => {
      const row = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const res = await tx.client.query<ValuationRunRowDb>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  generation::text AS generation, state, base_currency,
                  from_day::text AS from_day, to_day::text AS to_day,
                  earliest_dirty_day::text AS earliest_dirty_day,
                  source_revision, membership_epoch::text AS membership_epoch,
                  missing_count, missing_summary, is_active, published_at,
                  created_at, revision::text AS revision
           FROM public.valuation_runs
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND id = $1::uuid
           LIMIT 1`,
          [params.id],
        );
        return res.rows[0] ?? null;
      });
      if (!row) {
        throw new NotFoundError(`Valuation run ${params.id} not found`, {
          code: "VALUATION_RUN_NOT_FOUND",
        });
      }
      return {
        statusCode: 200,
        body: {
          run: mapValuationRunDto(row),
        },
      };
    },
  });
}
