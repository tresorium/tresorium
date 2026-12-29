import type {
  CreateOkiCashEventBodyDto,
  GetOkiDaysResponseDto,
  OkiCashEventDto,
  OkiDayComponentDto,
  OkiDayDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  type CalculationReport,
  ConflictError,
  convertMoney,
  countCalendarDays,
  type Currency,
  type Day,
  expectedNbpFixingDay,
  type Id,
  isOkiCashEventKind,
  isOkiCashKind,
  isOkiGroup,
  isOkiValuationBasis,
  isUuid,
  normalizeCurrency,
  NotFoundError,
  type Observation,
  type OkiAccount,
  type OkiAccountValuationInput,
  type OkiAverageResult,
  type OkiBondPositionInput,
  type OkiCashEventInput,
  type OkiCashEventKind,
  type OkiCashKind,
  type OkiClassificationInput,
  type OkiDay,
  type OkiDayComponent,
  type OkiDailyReconstructionResult,
  type OkiEvidence,
  type OkiGroup,
  type OkiInstrumentValuationSpec,
  type OkiMovement,
  type OkiValuationBasis,
  type OpeningState,
  reconstructOkiDays,
  reducePositiveRatio,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type WealthAccountInput,
  type WealthBrokerTradeInput,
  type WealthFxQuoteInput,
  type WealthInstrumentInput,
  type WealthMarketQuoteInput,
  type WealthTransactionInput,
} from "@tresorium/core";
import { plBondValuationEngine } from "@tresorium/country-packs/pl/bonds";
import {
  classifyOki,
  inclusiveDatesToOkiPeriod,
  okiAverage,
  polishMarketClosedDays,
} from "@tresorium/country-packs/pl/oki";
import type { Tx } from "@tresorium/db";
import { fix, type FixOptions, type FxQuote } from "@tresorium/providers";

const NBP_TABLE_A_SOURCE = "nbp:table_a";

export interface ScopeOkiSnapshot {
  readonly accounts: OkiAccountValuationInput[];
  readonly classifications: OkiClassificationInput[];
  readonly instrumentSpecs: OkiInstrumentValuationSpec[];
  readonly cashEvents: OkiCashEventInput[];
  readonly foreignCurrencies: SupportedCurrency[];
  readonly taxFxQuotes: WealthFxQuoteInput[];
  readonly digestPayload: {
    readonly accounts: ReadonlyArray<readonly unknown[]>;
    readonly classifications: ReadonlyArray<readonly unknown[]>;
    readonly cashEvents: ReadonlyArray<readonly unknown[]>;
    readonly taxFxQuotes: ReadonlyArray<readonly unknown[]>;
    readonly byokMarketQuotes: ReadonlyArray<readonly unknown[]>;
  };
}

export interface ActiveOkiValuationRunInfo {
  readonly id: Id;
  readonly generation: number;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: "private" | "shared";
  readonly baseCurrency: SupportedCurrency;
  readonly fromDay: Day;
  readonly toDay: Day;
  readonly sourceRevision: string;
}

interface ValuationRunScopeRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private" | "shared";
}

interface OkiAccountDbRow {
  readonly id: Id;
  readonly portfolio_id: Id;
  readonly taxpayer_user_id: Id;
  readonly opened_on: string;
  readonly closed_on: string | null;
  readonly fund_exception: boolean;
  readonly settlement_account_id: Id | null;
  readonly settlement_account_currency: string | null;
  readonly settlement_account_opening_state: OpeningState | null;
  readonly revision: string;
}

interface OkiClassificationDbRow {
  readonly id: Id;
  readonly oki_account_id: Id;
  readonly instrument_id: Id | null;
  readonly bond_position_id: Id | null;
  readonly cash_kind: OkiCashKind | null;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly oki_group: OkiGroup;
  readonly legal_article: string | null;
  readonly source: string;
  readonly confirmed: boolean;
  readonly valuation_basis: "issue_price" | "linear_discount" | null;
  readonly issue_price_minor: string | null;
  readonly nominal_minor: string | null;
  readonly issue_on: string | null;
  readonly maturity_on: string | null;
  readonly instrument_currency: string | null;
  readonly revision: string;
}

interface OkiCashEventDbRow {
  readonly id: Id;
  readonly oki_account_id: Id;
  readonly portfolio_id: Id;
  readonly transaction_id: Id | null;
  readonly event_kind: OkiCashEventKind;
  readonly event_day: string;
  readonly last_valuation_day: string | null;
  readonly settled_on: string | null;
  readonly cash_kind: OkiCashKind;
  readonly currency: string;
  readonly amount_minor: string;
  readonly pln_minor: string | null;
  readonly fx_rate_day: string | null;
  readonly confirmed: boolean;
  readonly source: string;
  readonly external_ref: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
  readonly tx_account_id?: Id | null;
  readonly tx_booked_on?: string | null;
}

interface OkiDayDbRow {
  readonly portfolio_id: Id;
  readonly day: string;
  readonly oki_group: OkiGroup;
  readonly minor: string | null;
  readonly source_day: string | null;
  readonly missing_codes: string[] | null;
}

interface OkiDayComponentDbRow {
  readonly oki_account_id: Id;
  readonly portfolio_id: Id;
  readonly day: string;
  readonly component_key: string;
  readonly instrument_id: Id | null;
  readonly bond_position_id: Id | null;
  readonly account_id: Id | null;
  readonly cash_event_id: Id | null;
  readonly quantity_atoms: string | null;
  readonly quantity_scale: number | null;
  readonly minor: string | null;
  readonly valuation_basis: OkiValuationBasis;
  readonly source_day: string | null;
  readonly oki_group: OkiGroup;
  readonly fx_rate_day: string | null;
  readonly missing_codes: string[] | null;
}

function toIsoTimestamp(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export function mapOkiCashEventDto(row: OkiCashEventDbRow): OkiCashEventDto {
  return {
    id: row.id,
    okiAccountId: row.oki_account_id,
    portfolioId: row.portfolio_id,
    transactionId: row.transaction_id,
    eventKind: row.event_kind,
    eventDay: assertIsoDay(row.event_day),
    lastValuationDay: row.last_valuation_day
      ? assertIsoDay(row.last_valuation_day)
      : null,
    settledOn: row.settled_on ? assertIsoDay(row.settled_on) : null,
    cashKind: row.cash_kind,
    currency: normalizeCurrency(row.currency),
    amountMinor: BigInt(row.amount_minor).toString(10),
    plnMinor: row.pln_minor !== null ? BigInt(row.pln_minor).toString(10) : null,
    fxRateDay: row.fx_rate_day ? assertIsoDay(row.fx_rate_day) : null,
    confirmed: Boolean(row.confirmed),
    source: row.source,
    externalRef: row.external_ref,
    notes: row.notes,
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

export function mapOkiDayDto(row: OkiDay): OkiDayDto {
  return {
    portfolioId: row.portfolioId,
    day: row.day,
    group: row.group,
    minor: row.minor !== null ? row.minor.toString(10) : null,
    sourceDay: row.sourceDay,
    missing: [...row.missing],
  };
}

export function mapOkiDayComponentDto(
  row: OkiDayComponent,
): OkiDayComponentDto {
  return {
    okiAccountId: row.okiAccountId,
    portfolioId: row.portfolioId,
    day: row.day,
    componentKey: row.componentKey,
    instrumentId: row.instrumentId,
    bondPositionId: row.bondPositionId,
    accountId: row.accountId,
    cashEventId: row.cashEventId,
    quantityAtoms:
      row.quantityAtoms !== null ? row.quantityAtoms.toString(10) : null,
    quantityScale: row.quantityScale,
    minor: row.minor !== null ? row.minor.toString(10) : null,
    valuationBasis: row.valuationBasis,
    sourceDay: row.sourceDay,
    group: row.group,
    fxRateDay: row.fxRateDay,
    missing: [...row.missing],
  };
}

function mapOkiDayRow(row: OkiDayDbRow): OkiDay {
  return {
    portfolioId: row.portfolio_id,
    day: assertIsoDay(row.day),
    group: row.oki_group,
    minor: row.minor !== null ? BigInt(row.minor) : null,
    sourceDay: row.source_day !== null ? assertIsoDay(row.source_day) : null,
    missing: Array.isArray(row.missing_codes) ? [...row.missing_codes] : [],
  };
}

function mapOkiDayComponentRow(row: OkiDayComponentDbRow): OkiDayComponent {
  return {
    okiAccountId: row.oki_account_id,
    portfolioId: row.portfolio_id,
    day: assertIsoDay(row.day),
    componentKey: row.component_key,
    instrumentId: row.instrument_id,
    bondPositionId: row.bond_position_id,
    accountId: row.account_id,
    cashEventId: row.cash_event_id,
    quantityAtoms:
      row.quantity_atoms !== null ? BigInt(row.quantity_atoms) : null,
    quantityScale: row.quantity_scale,
    minor: row.minor !== null ? BigInt(row.minor) : null,
    valuationBasis: row.valuation_basis,
    sourceDay: row.source_day !== null ? assertIsoDay(row.source_day) : null,
    group: row.oki_group,
    fxRateDay: row.fx_rate_day !== null ? assertIsoDay(row.fx_rate_day) : null,
    missing: Array.isArray(row.missing_codes) ? [...row.missing_codes] : [],
  };
}

async function loadValuationRunScope(
  tx: Tx,
  runId: Id,
): Promise<ValuationRunScopeRow> {
  if (!isUuid(runId)) {
    throw new ValidationError("runId must be a valid UUID", {
      code: "INVALID_RUN_ID",
    });
  }
  const runRes = await tx.client.query<ValuationRunScopeRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.valuation_runs
     WHERE id = $1::uuid
     LIMIT 1`,
    [runId],
  );
  const run = runRes.rows[0];
  if (!run) {
    throw new NotFoundError(`Valuation run ${runId} not found`, {
      code: "VALUATION_RUN_NOT_FOUND",
    });
  }
  return run;
}

/**
 * Stages daily OKI group rollup rows into `public.oki_days` for a valuation run.
 * Idempotent via `ON CONFLICT (workspace_id, scope_id, run_id, portfolio_id, day, oki_group) DO NOTHING`.
 */
export async function stageOkiDays(
  tx: Tx,
  runId: Id,
  rows: OkiDay[],
): Promise<void> {
  const run = await loadValuationRunScope(tx, runId);
  if (rows.length === 0) {
    return;
  }

  const portfolioIds: string[] = [];
  const days: string[] = [];
  const groups: string[] = [];
  const minors: (string | null)[] = [];
  const sourceDays: (string | null)[] = [];
  const missingJsons: string[] = [];

  for (const row of rows) {
    if (!isUuid(row.portfolioId)) {
      throw new ValidationError("OkiDay.portfolioId must be a valid UUID", {
        code: "INVALID_UUID",
      });
    }
    const day = assertIsoDay(row.day);
    if (!isOkiGroup(row.group)) {
      throw new ValidationError(`Invalid OkiGroup '${String(row.group)}'`, {
        code: "INVALID_OKI_GROUP",
      });
    }
    const sourceDay =
      row.sourceDay !== null ? assertIsoDay(row.sourceDay) : null;
    if (sourceDay !== null && sourceDay > day) {
      throw new ValidationError(
        `OkiDay.sourceDay (${sourceDay}) cannot follow day (${day})`,
        { code: "INVALID_SOURCE_DAY" },
      );
    }
    const minor =
      row.minor !== null ? assertPgBigInt(row.minor, "okiDay.minor") : null;
    const missing = Array.isArray(row.missing)
      ? row.missing.filter((m) => typeof m === "string" && m.trim().length > 0)
      : [];
    if (minor === null && missing.length === 0) {
      throw new ValidationError(
        "OkiDay outage row (minor === null) must include at least one missing code",
        { code: "INVALID_OKI_OUTAGE" },
      );
    }

    portfolioIds.push(row.portfolioId);
    days.push(day);
    groups.push(row.group);
    minors.push(minor !== null ? minor.toString(10) : null);
    sourceDays.push(sourceDay);
    missingJsons.push(JSON.stringify(missing));
  }

  await tx.client.query(
    `INSERT INTO public.oki_days (
       workspace_id, scope_id, owner_user_id, visibility,
       run_id, portfolio_id, day, oki_group,
       minor, source_day, missing_codes
     )
     SELECT
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, u.portfolio_id, u.day, u.oki_group,
       u.minor, u.source_day,
       COALESCE(
         ARRAY(SELECT jsonb_array_elements_text(u.missing_json)),
         '{}'::text[]
       )
     FROM UNNEST(
       $6::uuid[],
       $7::date[],
       $8::text[],
       $9::bigint[],
       $10::date[],
       $11::jsonb[]
     ) AS u(
       portfolio_id,
       day,
       oki_group,
       minor,
       source_day,
       missing_json
     )
     ON CONFLICT (workspace_id, scope_id, run_id, portfolio_id, day, oki_group)
     DO NOTHING`,
    [
      run.workspace_id,
      run.scope_id,
      run.owner_user_id,
      run.visibility,
      run.id,
      portfolioIds,
      days,
      groups,
      minors,
      sourceDays,
      missingJsons,
    ],
  );
}

/**
 * Stages per-component art. 24 OKI valuation rows into `public.oki_day_components`
 * for a valuation run. Idempotent on `(workspace_id, scope_id, run_id, portfolio_id, day, component_key)`.
 */
export async function stageOkiDayComponents(
  tx: Tx,
  runId: Id,
  rows: readonly OkiDayComponent[],
): Promise<void> {
  const run = await loadValuationRunScope(tx, runId);
  if (rows.length === 0) {
    return;
  }

  const okiAccountIds: string[] = [];
  const portfolioIds: string[] = [];
  const days: string[] = [];
  const componentKeys: string[] = [];
  const instrumentIds: (string | null)[] = [];
  const bondPositionIds: (string | null)[] = [];
  const accountIds: (string | null)[] = [];
  const cashEventIds: (string | null)[] = [];
  const quantityAtoms: (string | null)[] = [];
  const quantityScales: (number | null)[] = [];
  const minors: (string | null)[] = [];
  const valuationBases: string[] = [];
  const sourceDays: (string | null)[] = [];
  const groups: string[] = [];
  const fxRateDays: (string | null)[] = [];
  const missingJsons: string[] = [];

  for (const row of rows) {
    if (!isUuid(row.okiAccountId) || !isUuid(row.portfolioId)) {
      throw new ValidationError(
        "OkiDayComponent account/portfolio IDs must be valid UUIDs",
        { code: "INVALID_UUID" },
      );
    }
    const day = assertIsoDay(row.day);
    if (!isOkiGroup(row.group)) {
      throw new ValidationError(`Invalid OkiGroup '${String(row.group)}'`, {
        code: "INVALID_OKI_GROUP",
      });
    }
    if (!isOkiValuationBasis(row.valuationBasis)) {
      throw new ValidationError(
        `Invalid OkiValuationBasis '${String(row.valuationBasis)}'`,
        { code: "INVALID_OKI_VALUATION_BASIS" },
      );
    }
    const sourceDay =
      row.sourceDay !== null ? assertIsoDay(row.sourceDay) : null;
    const fxRateDay =
      row.fxRateDay !== null ? assertIsoDay(row.fxRateDay) : null;
    const minor =
      row.minor !== null
        ? assertPgBigInt(row.minor, "okiDayComponent.minor")
        : null;
    const missing = Array.isArray(row.missing)
      ? row.missing.filter((m) => typeof m === "string" && m.trim().length > 0)
      : [];
    if (minor === null && missing.length === 0) {
      throw new ValidationError(
        "OkiDayComponent outage row (minor === null) must include at least one missing code",
        { code: "INVALID_OKI_OUTAGE" },
      );
    }

    okiAccountIds.push(row.okiAccountId);
    portfolioIds.push(row.portfolioId);
    days.push(day);
    componentKeys.push(row.componentKey);
    instrumentIds.push(row.instrumentId);
    bondPositionIds.push(row.bondPositionId);
    accountIds.push(row.accountId);
    cashEventIds.push(row.cashEventId);
    quantityAtoms.push(
      row.quantityAtoms !== null ? row.quantityAtoms.toString(10) : null,
    );
    quantityScales.push(row.quantityScale);
    minors.push(minor !== null ? minor.toString(10) : null);
    valuationBases.push(row.valuationBasis);
    sourceDays.push(sourceDay);
    groups.push(row.group);
    fxRateDays.push(fxRateDay);
    missingJsons.push(JSON.stringify(missing));
  }

  await tx.client.query(
    `INSERT INTO public.oki_day_components (
       workspace_id, scope_id, owner_user_id, visibility,
       run_id, oki_account_id, portfolio_id, day, component_key,
       instrument_id, bond_position_id, account_id, cash_event_id,
       quantity_atoms, quantity_scale, minor, valuation_basis,
       source_day, oki_group, fx_rate_day, missing_codes
     )
     SELECT
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, u.oki_account_id, u.portfolio_id, u.day, u.component_key,
       u.instrument_id, u.bond_position_id, u.account_id, u.cash_event_id,
       u.quantity_atoms, u.quantity_scale, u.minor, u.valuation_basis,
       u.source_day, u.oki_group, u.fx_rate_day,
       COALESCE(
         ARRAY(SELECT jsonb_array_elements_text(u.missing_json)),
         '{}'::text[]
       )
     FROM UNNEST(
       $6::uuid[],
       $7::uuid[],
       $8::date[],
       $9::text[],
       $10::uuid[],
       $11::uuid[],
       $12::uuid[],
       $13::uuid[],
       $14::numeric(78,0)[],
       $15::smallint[],
       $16::bigint[],
       $17::text[],
       $18::date[],
       $19::text[],
       $20::date[],
       $21::jsonb[]
     ) AS u(
       oki_account_id,
       portfolio_id,
       day,
       component_key,
       instrument_id,
       bond_position_id,
       account_id,
       cash_event_id,
       quantity_atoms,
       quantity_scale,
       minor,
       valuation_basis,
       source_day,
       oki_group,
       fx_rate_day,
       missing_json
     )
     ON CONFLICT (workspace_id, scope_id, run_id, portfolio_id, day, component_key)
     DO NOTHING`,
    [
      run.workspace_id,
      run.scope_id,
      run.owner_user_id,
      run.visibility,
      run.id,
      okiAccountIds,
      portfolioIds,
      days,
      componentKeys,
      instrumentIds,
      bondPositionIds,
      accountIds,
      cashEventIds,
      quantityAtoms,
      quantityScales,
      minors,
      valuationBases,
      sourceDays,
      groups,
      fxRateDays,
      missingJsons,
    ],
  );
}

export async function resolveActiveRunForPortfolio(
  tx: Tx,
  portfolioId: Id,
): Promise<ActiveOkiValuationRunInfo | null> {
  const res = await tx.client.query<{
    id: Id;
    generation: string;
    workspace_id: Id;
    scope_id: Id;
    owner_user_id: Id;
    visibility: "private" | "shared";
    base_currency: string;
    from_day: string;
    to_day: string;
    source_revision: string;
  }>(
    `SELECT vr.id,
            vr.generation::text AS generation,
            vr.workspace_id,
            vr.scope_id,
            vr.owner_user_id,
            vr.visibility,
            vr.base_currency,
            vr.from_day::text AS from_day,
            vr.to_day::text AS to_day,
            vr.source_revision
     FROM public.oki_accounts AS oa
     JOIN public.valuation_runs AS vr
       ON vr.workspace_id = oa.workspace_id
      AND vr.scope_id = oa.scope_id
      AND vr.is_active = true
      AND vr.state = 'published'
     WHERE oa.portfolio_id = $1::uuid
     ORDER BY (vr.base_currency = 'PLN') DESC,
              vr.published_at DESC NULLS LAST,
              vr.generation DESC
     LIMIT 1`,
    [portfolioId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    generation: Number(row.generation),
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    baseCurrency: normalizeCurrency(row.base_currency),
    fromDay: assertIsoDay(row.from_day),
    toDay: assertIsoDay(row.to_day),
    sourceRevision: row.source_revision,
  };
}

/**
 * Reads published active-generation OKI daily group rows for `portfolioId` in
 * calendar year `year` (ordered by `day ASC, oki_group ASC`).
 */
export async function readOkiDays(
  tx: Tx,
  portfolioId: Id,
  year: number,
): Promise<OkiDay[]> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("portfolioId must be a valid UUID", {
      code: "INVALID_UUID",
    });
  }
  if (!Number.isInteger(year) || year < 1999 || year > 2100) {
    throw new ValidationError(`Invalid OKI year '${String(year)}'`, {
      code: "INVALID_YEAR",
    });
  }

  const activeRun = await resolveActiveRunForPortfolio(tx, portfolioId);
  if (!activeRun) {
    return [];
  }

  const fromDay = `${String(year).padStart(4, "0")}-01-01` as Day;
  const toDay = `${String(year).padStart(4, "0")}-12-31` as Day;

  const res = await tx.client.query<OkiDayDbRow>(
    `SELECT portfolio_id, day::text AS day, oki_group,
            minor::text AS minor, source_day::text AS source_day, missing_codes
     FROM public.oki_days
     WHERE run_id = $1::uuid
       AND portfolio_id = $2::uuid
       AND day >= $3::date
       AND day <= $4::date
     ORDER BY day ASC, oki_group ASC`,
    [activeRun.id, portfolioId, fromDay, toDay],
  );

  return res.rows.map(mapOkiDayRow);
}

/**
 * Loads all OKI accounts, art. 26 classifications, confirmed institution cash
 * events, and NBP Table A tax FX quotes for `scope` through `toDay`, along with
 * a deterministic digest slice included in `valuation_runs.source_revision`.
 */
export async function loadScopeOkiInputs(
  tx: Tx,
  scope: Scope,
  toDay: Day,
  scopeForeignCurrencies: readonly SupportedCurrency[] = [],
): Promise<ScopeOkiSnapshot> {
  const okiAccRes = await tx.client.query<OkiAccountDbRow>(
    `SELECT oa.id, oa.portfolio_id, oa.taxpayer_user_id,
            oa.opened_on::text AS opened_on,
            oa.closed_on::text AS closed_on,
            oa.fund_exception,
            p.settlement_account_id,
            a.currency AS settlement_account_currency,
            a.opening_state AS settlement_account_opening_state,
            oa.revision::text AS revision
     FROM public.oki_accounts AS oa
     JOIN public.portfolios AS p
       ON p.workspace_id = oa.workspace_id
      AND p.scope_id = oa.scope_id
      AND p.id = oa.portfolio_id
     LEFT JOIN public.accounts AS a
       ON a.workspace_id = p.workspace_id
      AND a.scope_id = p.scope_id
      AND a.id = p.settlement_account_id
     WHERE oa.workspace_id = $1::uuid
       AND oa.scope_id = $2::uuid
       AND oa.opened_on <= $3::date
     ORDER BY oa.id ASC`,
    [scope.workspace_id, scope.scope_id, toDay],
  );

  if (okiAccRes.rows.length === 0) {
    return {
      accounts: [],
      classifications: [],
      instrumentSpecs: [],
      cashEvents: [],
      foreignCurrencies: [],
      taxFxQuotes: [],
      digestPayload: {
        accounts: [],
        classifications: [],
        cashEvents: [],
        taxFxQuotes: [],
        byokMarketQuotes: [],
      },
    };
  }

  const okiAccountIds = okiAccRes.rows.map((r) => r.id);
  const okiPortfolioIds = new Set(okiAccRes.rows.map((r) => r.portfolio_id));

  const clsRes = await tx.client.query<OkiClassificationDbRow>(
    `SELECT oc.id, oc.oki_account_id, oc.instrument_id, oc.bond_position_id, oc.cash_kind,
            oc.valid_from::text AS valid_from,
            oc.valid_to::text AS valid_to,
            oc.oki_group, oc.legal_article, oc.source, oc.confirmed,
            oc.valuation_basis,
            oc.issue_price_minor::text AS issue_price_minor,
            oc.nominal_minor::text AS nominal_minor,
            oc.issue_on::text AS issue_on,
            oc.maturity_on::text AS maturity_on,
            i.currency AS instrument_currency,
            oc.revision::text AS revision
     FROM public.oki_classifications AS oc
     LEFT JOIN public.instruments AS i
       ON i.id = oc.instrument_id
     WHERE oc.workspace_id = $1::uuid
       AND oc.scope_id = $2::uuid
       AND oc.oki_account_id = ANY($3::uuid[])
       AND oc.valid_from <= $4::date
     ORDER BY oc.oki_account_id ASC, oc.valid_from ASC, oc.id ASC`,
    [scope.workspace_id, scope.scope_id, okiAccountIds, toDay],
  );

  const evRes = await tx.client.query<OkiCashEventDbRow>(
    `SELECT e.id, e.oki_account_id, e.portfolio_id, e.transaction_id,
            e.event_kind, e.event_day::text AS event_day,
            e.last_valuation_day::text AS last_valuation_day,
            e.settled_on::text AS settled_on,
            e.cash_kind, e.currency,
            e.amount_minor::text AS amount_minor,
            e.pln_minor::text AS pln_minor,
            e.fx_rate_day::text AS fx_rate_day,
            e.confirmed, e.source, e.external_ref, e.notes,
            e.created_at, e.updated_at, e.revision::text AS revision,
            t.account_id AS tx_account_id,
            t.booked_on::text AS tx_booked_on
     FROM public.oki_cash_events AS e
     LEFT JOIN public.transactions AS t
       ON t.workspace_id = e.workspace_id
      AND t.scope_id = e.scope_id
      AND t.id = e.transaction_id
     WHERE e.workspace_id = $1::uuid
       AND e.scope_id = $2::uuid
       AND e.oki_account_id = ANY($3::uuid[])
       AND LEAST(
             e.event_day,
             COALESCE(e.last_valuation_day, e.event_day),
             COALESCE(t.booked_on, e.event_day)
           ) <= $4::date
     ORDER BY e.event_day ASC, e.id ASC`,
    [scope.workspace_id, scope.scope_id, okiAccountIds, toDay],
  );

  // Gather all non-PLN currencies used by OKI accounts, cash events, or scope instruments
  const foreignSet = new Set<SupportedCurrency>();
  for (const ccy of scopeForeignCurrencies) {
    if (ccy !== "PLN") foreignSet.add(ccy);
  }
  for (const acc of okiAccRes.rows) {
    if (acc.settlement_account_currency) {
      const ccy = normalizeCurrency(acc.settlement_account_currency);
      if (ccy !== "PLN") foreignSet.add(ccy);
    }
  }
  for (const ev of evRes.rows) {
    const ccy = normalizeCurrency(ev.currency);
    if (ccy !== "PLN") foreignSet.add(ccy);
  }
  for (const row of clsRes.rows) {
    if (row.instrument_currency) {
      const ccy = normalizeCurrency(row.instrument_currency);
      if (ccy !== "PLN") foreignSet.add(ccy);
    }
  }

  // Also check instruments traded inside OKI portfolios (in case workspace base_currency !== PLN)
  const instCcyRes = await tx.client.query<{ currency: string }>(
    `SELECT DISTINCT i.currency
     FROM public.trades AS t
     JOIN public.instruments AS i ON i.id = t.instrument_id
     WHERE t.workspace_id = $1::uuid
       AND t.scope_id = $2::uuid
       AND t.portfolio_id = ANY($3::uuid[])
       AND t.status = 'active'
       AND t.tax_day <= $4::date`,
    [scope.workspace_id, scope.scope_id, [...okiPortfolioIds], toDay],
  );
  for (const row of instCcyRes.rows) {
    const ccy = normalizeCurrency(row.currency);
    if (ccy !== "PLN") foreignSet.add(ccy);
  }

  const foreignCurrencies = [...foreignSet].sort();
  const taxFxQuotes: WealthFxQuoteInput[] = [];

  if (foreignCurrencies.length > 0) {
    const directInstruments = foreignCurrencies.flatMap((ccy) => [
      ccy,
      `${ccy}/PLN`,
    ]);

    const mqRes = await tx.client.query<{
      source: string;
      instrument: string;
      currency: string;
      effective_day: string;
      quoted_at: Date | string;
      basis: "fixing";
      value_n: string;
      value_d: string;
      revision: number;
    }>(
      `SELECT source, instrument, currency, effective_day::text AS effective_day,
              quoted_at, basis, value_n::text AS value_n, value_d::text AS value_d,
              revision
       FROM public.market_quotes
       WHERE source = $1::text
         AND interval = '1day'
         AND is_current = true
         AND basis = 'fixing'
         AND currency = 'PLN'
         AND effective_day <= $2::date
         AND upper(instrument) = ANY($3::text[])
       ORDER BY effective_day ASC, instrument ASC, revision ASC, quoted_at ASC`,
      [NBP_TABLE_A_SOURCE, toDay, directInstruments],
    );

    for (const r of mqRes.rows) {
      const upperInst = r.instrument.trim().toUpperCase();
      const fromRaw = upperInst.includes("/")
        ? upperInst.split("/")[0]!
        : upperInst;
      const fromCcy = normalizeCurrency(fromRaw);
      const vn = BigInt(r.value_n);
      const vd = BigInt(r.value_d);
      if (vn <= 0n || vd <= 0n || fromCcy === "PLN") continue;
      taxFxQuotes.push({
        from: fromCcy,
        to: "PLN",
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: vn, d: vd },
        basis: "fixing",
        source: NBP_TABLE_A_SOURCE,
        at: toIsoTimestamp(r.quoted_at),
      });
    }

    const snapRes = await tx.client.query<{
      source: string;
      effective_day: string;
      quoted_at: Date | string;
      from_currency: string;
      to_currency: string;
      rate_n: string;
      rate_d: string;
    }>(
      `SELECT source, effective_day::text AS effective_day, quoted_at,
              from_currency, to_currency,
              rate_n::text AS rate_n, rate_d::text AS rate_d
       FROM public.fx_snapshots
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND source = $3::text
         AND basis = 'fixing'
         AND to_currency = 'PLN'
         AND from_currency = ANY($4::text[])
         AND effective_day <= $5::date
       ORDER BY effective_day ASC, from_currency ASC, quoted_at ASC, id ASC`,
      [
        scope.workspace_id,
        scope.scope_id,
        NBP_TABLE_A_SOURCE,
        foreignCurrencies,
        toDay,
      ],
    );

    for (const r of snapRes.rows) {
      const fromCcy = normalizeCurrency(r.from_currency);
      const rn = BigInt(r.rate_n);
      const rd = BigInt(r.rate_d);
      if (rn <= 0n || rd <= 0n || fromCcy === "PLN") continue;
      taxFxQuotes.push({
        from: fromCcy,
        to: "PLN",
        effectiveDay: assertIsoDay(r.effective_day),
        value: { n: rn, d: rd },
        basis: "fixing",
        source: NBP_TABLE_A_SOURCE,
        at: toIsoTimestamp(r.quoted_at),
      });
    }
  }

  const byokQuotesRes = await tx.client.query<{
    source: string;
    byok_key_fingerprint: string;
    license_tier: string;
    instrument: string;
    mic: string;
    currency: string;
    basis: string;
    effective_day: string;
    quoted_at: Date | string;
    value_n: string;
    value_d: string;
    quote_revision: number;
    revision: string;
  }>(
    `SELECT source, byok_key_fingerprint, license_tier, instrument, mic,
            currency, basis, effective_day::text AS effective_day,
            quoted_at, value_n::text AS value_n, value_d::text AS value_d,
            quote_revision, revision::text AS revision
     FROM public.byok_market_quotes
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND interval = '1day'
       AND is_current = true
       AND effective_day <= $3::date
       AND (
         basis = 'raw'
         OR (basis = 'fixing' AND (instrument LIKE 'goldPL:%' OR source = 'nbp:gold'))
       )
     ORDER BY effective_day ASC, instrument ASC, mic ASC, currency ASC, basis ASC,
              source ASC, byok_key_fingerprint ASC, license_tier ASC,
              quote_revision ASC, quoted_at ASC`,
    [scope.workspace_id, scope.scope_id, toDay],
  );

  // Group classifications by (okiAccountId, targetKey) and collect persisted art. 24 instrument specs
  const clsMap = new Map<
    string,
    {
      readonly okiAccountId: Id;
      readonly instrumentId: Id | null;
      readonly bondPositionId: Id | null;
      readonly cashKind: OkiCashKind | null;
      readonly evidence: OkiEvidence[];
    }
  >();
  const instrumentSpecs: OkiInstrumentValuationSpec[] = [];
  for (const row of clsRes.rows) {
    const targetKey =
      row.instrument_id !== null
        ? `instrument:${row.instrument_id}`
        : row.bond_position_id !== null
          ? `bond:${row.bond_position_id}`
          : row.cash_kind !== null
            ? `cash:${row.cash_kind}`
            : null;
    if (!targetKey) continue;
    const mapKey = `${row.oki_account_id}|${targetKey}`;
    let entry = clsMap.get(mapKey);
    if (!entry) {
      entry = {
        okiAccountId: row.oki_account_id,
        instrumentId: row.instrument_id,
        bondPositionId: row.bond_position_id,
        cashKind: row.cash_kind,
        evidence: [],
      };
      clsMap.set(mapKey, entry);
    }
    entry.evidence.push({
      group: row.oki_group,
      article: row.legal_article ?? "",
      source: row.source,
      valid: inclusiveDatesToOkiPeriod(
        assertIsoDay(row.valid_from),
        row.valid_to ? assertIsoDay(row.valid_to) : null,
      ),
      confirmed: Boolean(row.confirmed),
    });

    if (
      row.confirmed &&
      row.instrument_id !== null &&
      row.valuation_basis !== null &&
      row.issue_price_minor !== null &&
      row.issue_on !== null &&
      row.instrument_currency !== null
    ) {
      const ccy = normalizeCurrency(row.instrument_currency);
      const validFrom = assertIsoDay(row.valid_from);
      const validTo = row.valid_to ? assertIsoDay(row.valid_to) : null;
      if (row.valuation_basis === "issue_price") {
        instrumentSpecs.push({
          okiAccountId: row.oki_account_id,
          instrumentId: row.instrument_id,
          basis: "issue_price",
          currency: ccy,
          issuePriceMinor: BigInt(row.issue_price_minor),
          issueOn: assertIsoDay(row.issue_on),
          validFrom,
          validTo,
        });
      } else if (
        row.valuation_basis === "linear_discount" &&
        row.nominal_minor !== null &&
        row.maturity_on !== null
      ) {
        instrumentSpecs.push({
          okiAccountId: row.oki_account_id,
          instrumentId: row.instrument_id,
          basis: "linear_discount",
          currency: ccy,
          issuePriceMinor: BigInt(row.issue_price_minor),
          nominalMinor: BigInt(row.nominal_minor),
          issueOn: assertIsoDay(row.issue_on),
          maturityOn: assertIsoDay(row.maturity_on),
          validFrom,
          validTo,
        });
      }
    }
  }

  const accounts: OkiAccountValuationInput[] = okiAccRes.rows.map((r) => ({
    okiAccountId: r.id,
    portfolioId: r.portfolio_id,
    taxpayerId: r.taxpayer_user_id,
    opened: assertIsoDay(r.opened_on),
    closed: r.closed_on ? assertIsoDay(r.closed_on) : null,
    fundException: Boolean(r.fund_exception),
    settlementAccountId: r.settlement_account_id,
    ...(r.settlement_account_opening_state
      ? { settlementOpeningState: r.settlement_account_opening_state }
      : {}),
  }));

  const cashEvents: OkiCashEventInput[] = evRes.rows.map((r) => ({
    id: r.id,
    okiAccountId: r.oki_account_id,
    portfolioId: r.portfolio_id,
    eventKind: r.event_kind,
    eventDay: assertIsoDay(r.event_day),
    lastValuationDay: r.last_valuation_day
      ? assertIsoDay(r.last_valuation_day)
      : null,
    settledOn: r.settled_on ? assertIsoDay(r.settled_on) : null,
    cashKind: r.cash_kind,
    currency: normalizeCurrency(r.currency),
    amountMinor: BigInt(r.amount_minor),
    plnMinor: r.pln_minor !== null ? BigInt(r.pln_minor) : null,
    fxRateDay: r.fx_rate_day ? assertIsoDay(r.fx_rate_day) : null,
    confirmed: Boolean(r.confirmed),
    transactionId: r.transaction_id ?? null,
    transactionAccountId: r.tx_account_id ?? null,
    transactionBookedOn: r.tx_booked_on ? assertIsoDay(r.tx_booked_on) : null,
  }));

  return {
    accounts,
    classifications: [...clsMap.values()],
    instrumentSpecs,
    cashEvents,
    foreignCurrencies,
    taxFxQuotes,
    digestPayload: {
      accounts: okiAccRes.rows.map((r) => [
        r.id,
        r.portfolio_id,
        r.opened_on,
        r.closed_on !== null && r.closed_on <= toDay ? r.closed_on : null,
        r.fund_exception,
        r.settlement_account_id,
        r.settlement_account_opening_state,
      ]),
      classifications: clsRes.rows.map((r) => [
        r.id,
        r.oki_account_id,
        r.instrument_id,
        r.bond_position_id,
        r.cash_kind,
        r.valid_from,
        r.valid_to,
        r.oki_group,
        r.legal_article,
        r.source,
        r.confirmed,
        r.valuation_basis,
        r.issue_price_minor,
        r.nominal_minor,
        r.issue_on,
        r.maturity_on,
        r.revision,
      ]),
      cashEvents: evRes.rows.map((r) => [
        r.id,
        r.oki_account_id,
        r.portfolio_id,
        r.transaction_id,
        r.event_kind,
        r.event_day,
        r.last_valuation_day,
        r.settled_on,
        r.cash_kind,
        r.currency,
        r.amount_minor,
        r.pln_minor,
        r.fx_rate_day,
        r.confirmed,
        r.revision,
      ]),
      taxFxQuotes: taxFxQuotes.map((q) => [
        q.from,
        q.to,
        q.effectiveDay,
        q.value.n.toString(10),
        q.value.d.toString(10),
      ]),
      byokMarketQuotes: byokQuotesRes.rows.map((r) => [
        r.source,
        r.byok_key_fingerprint,
        r.license_tier,
        r.instrument,
        r.mic,
        normalizeCurrency(r.currency),
        r.basis,
        assertIsoDay(r.effective_day),
        toIsoTimestamp(r.quoted_at),
        r.value_n,
        r.value_d,
        r.quote_revision,
        r.revision,
      ]),
    },
  };
}

function easterSundayUtcEpochDays(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function utcEpochDaysToIsoDay(epochDays: number): Day {
  const dt = new Date(epochDays * 86_400_000);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}` as Day;
}

function formatYmd(year: number, month: number, day: number): Day {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` as Day;
}

function nthIsoWeekdayOfMonth(
  year: number,
  month: number,
  targetIsoWeekday: number,
  nth: number,
): Day {
  const firstDowUtc = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstIso = firstDowUtc === 0 ? 7 : firstDowUtc;
  const offset = (targetIsoWeekday - firstIso + 7) % 7;
  const dom = 1 + offset + (nth - 1) * 7;
  return formatYmd(year, month, dom);
}

function lastIsoWeekdayOfMonth(
  year: number,
  month: number,
  targetIsoWeekday: number,
): Day {
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0));
  const lastDom = lastDayOfMonth.getUTCDate();
  const lastDowUtc = lastDayOfMonth.getUTCDay();
  const lastIso = lastDowUtc === 0 ? 7 : lastDowUtc;
  const back = (lastIso - targetIsoWeekday + 7) % 7;
  return formatYmd(year, month, lastDom - back);
}

function observedUsHoliday(year: number, month: number, dom: number): Day {
  const dt = new Date(Date.UTC(year, month - 1, dom));
  const dow = dt.getUTCDay();
  const epoch = Math.floor(dt.getTime() / 86_400_000);
  if (dow === 6) return utcEpochDaysToIsoDay(epoch - 1);
  if (dow === 0) return utcEpochDaysToIsoDay(epoch + 1);
  return formatYmd(year, month, dom);
}

function addXetraHolidays(year: number, out: Set<Day>): void {
  const easter = easterSundayUtcEpochDays(year);
  for (const d of [
    formatYmd(year, 1, 1),
    utcEpochDaysToIsoDay(easter - 2), // Good Friday
    utcEpochDaysToIsoDay(easter + 1), // Easter Monday
    formatYmd(year, 5, 1),
    formatYmd(year, 12, 24),
    formatYmd(year, 12, 25),
    formatYmd(year, 12, 26),
    formatYmd(year, 12, 31),
  ]) {
    out.add(d);
  }
}

function addEuronextHolidays(year: number, out: Set<Day>): void {
  const easter = easterSundayUtcEpochDays(year);
  for (const d of [
    formatYmd(year, 1, 1),
    utcEpochDaysToIsoDay(easter - 2),
    utcEpochDaysToIsoDay(easter + 1),
    formatYmd(year, 5, 1),
    formatYmd(year, 12, 25),
    formatYmd(year, 12, 26),
  ]) {
    out.add(d);
  }
}

function addLseHolidays(year: number, out: Set<Day>): void {
  const easter = easterSundayUtcEpochDays(year);
  const jan1Dow = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  const newYear =
    jan1Dow === 6
      ? formatYmd(year, 1, 3)
      : jan1Dow === 0
        ? formatYmd(year, 1, 2)
        : formatYmd(year, 1, 1);
  const dec25Dow = new Date(Date.UTC(year, 11, 25)).getUTCDay();
  const christmasDays: Day[] =
    dec25Dow === 6
      ? [formatYmd(year, 12, 27), formatYmd(year, 12, 28)]
      : dec25Dow === 0
        ? [formatYmd(year, 12, 26), formatYmd(year, 12, 27)]
        : dec25Dow === 5
          ? [formatYmd(year, 12, 25), formatYmd(year, 12, 28)]
          : [formatYmd(year, 12, 25), formatYmd(year, 12, 26)];
  for (const d of [
    newYear,
    utcEpochDaysToIsoDay(easter - 2),
    utcEpochDaysToIsoDay(easter + 1),
    nthIsoWeekdayOfMonth(year, 5, 1, 1), // Early May Bank Holiday
    lastIsoWeekdayOfMonth(year, 5, 1), // Spring Bank Holiday
    lastIsoWeekdayOfMonth(year, 8, 1), // Summer Bank Holiday
    ...christmasDays,
  ]) {
    out.add(d);
  }
}

function observedUsNewYearHoliday(year: number): Day | null {
  const dow = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  // NYSE Rule 7.2 / Nasdaq Rule 5110: when Jan 1 falls on Saturday, the preceding
  // Friday Dec 31 remains an OPEN trading session (no cross-year rollback!).
  if (dow === 6) return null;
  if (dow === 0) return formatYmd(year, 1, 2);
  return formatYmd(year, 1, 1);
}

function addUsEquityHolidays(year: number, out: Set<Day>): void {
  const easter = easterSundayUtcEpochDays(year);
  const newYear = observedUsNewYearHoliday(year);
  const days: Day[] = [
    ...(newYear ? [newYear] : []), // New Year's Day (NYSE Rule 7.2)
    nthIsoWeekdayOfMonth(year, 1, 1, 3), // MLK Day
    nthIsoWeekdayOfMonth(year, 2, 1, 3), // Presidents' Day
    utcEpochDaysToIsoDay(easter - 2), // Good Friday
    lastIsoWeekdayOfMonth(year, 5, 1), // Memorial Day
    observedUsHoliday(year, 7, 4), // Independence Day
    nthIsoWeekdayOfMonth(year, 9, 1, 1), // Labor Day
    nthIsoWeekdayOfMonth(year, 11, 4, 4), // Thanksgiving
    observedUsHoliday(year, 12, 25), // Christmas Day
  ];
  if (year >= 2022) {
    days.push(observedUsHoliday(year, 6, 19)); // Juneteenth
  }
  for (const d of days) {
    out.add(d);
  }
}

function addSwissHolidays(year: number, out: Set<Day>): void {
  const easter = easterSundayUtcEpochDays(year);
  for (const d of [
    formatYmd(year, 1, 1),
    formatYmd(year, 1, 2),
    utcEpochDaysToIsoDay(easter - 2),
    utcEpochDaysToIsoDay(easter + 1),
    formatYmd(year, 5, 1),
    utcEpochDaysToIsoDay(easter + 39), // Ascension Day
    utcEpochDaysToIsoDay(easter + 50), // Whit Monday
    formatYmd(year, 8, 1),
    formatYmd(year, 12, 24),
    formatYmd(year, 12, 25),
    formatYmd(year, 12, 26),
    formatYmd(year, 12, 31),
  ]) {
    out.add(d);
  }
}

/**
 * Builds Warsaw Stock Exchange (XWAR) holiday closed days covering `[from..to]`.
 */
export function buildPolishClosedDaysByMic(
  from: Day,
  to: Day,
): Map<string, ReadonlySet<Day>> {
  const fromYear = Number.parseInt(assertIsoDay(from).slice(0, 4), 10);
  const toYear = Number.parseInt(assertIsoDay(to).slice(0, 4), 10);
  const xwarClosed = new Set<Day>();
  for (let y = fromYear; y <= toYear; y += 1) {
    for (const d of polishMarketClosedDays(y)) {
      xwarClosed.add(d);
    }
  }
  return new Map<string, ReadonlySet<Day>>([["XWAR", xwarClosed]]);
}

/**
 * Builds exchange-specific holiday calendars covering `[from..to]` across GPW
 * (`XWAR`), Xetra/Frankfurt (`XETR`, `XFRA`), Euronext/EU (`XPAR`, `XAMS`,
 * `XBRU`, `XLIS`, `XMAD`, `MTAA`), LSE (`XLON`), US equities (`XNYS`, `XNAS`,
 * `XNGS`, `ARCX`, `BATS`), and SIX Swiss (`XSWX`).
 */
export function buildOkiExchangeClosedDaysByMic(
  from: Day,
  to: Day,
): Map<string, ReadonlySet<Day>> {
  const fromYear = Number.parseInt(assertIsoDay(from).slice(0, 4), 10);
  const toYear = Number.parseInt(assertIsoDay(to).slice(0, 4), 10);

  const xwar = new Set<Day>();
  const xetra = new Set<Day>();
  const euronext = new Set<Day>();
  const lse = new Set<Day>();
  const us = new Set<Day>();
  const swiss = new Set<Day>();

  for (let y = fromYear; y <= toYear; y += 1) {
    for (const d of polishMarketClosedDays(y)) {
      xwar.add(d);
    }
    addXetraHolidays(y, xetra);
    addEuronextHolidays(y, euronext);
    addLseHolidays(y, lse);
    addUsEquityHolidays(y, us);
    addSwissHolidays(y, swiss);
  }

  return new Map<string, ReadonlySet<Day>>([
    ["XWAR", xwar],
    ["XETR", xetra],
    ["XFRA", xetra],
    ["XPAR", euronext],
    ["XAMS", euronext],
    ["XBRU", euronext],
    ["XLIS", euronext],
    ["XMAD", euronext],
    ["MTAA", euronext],
    ["XLON", lse],
    ["XNYS", us],
    ["XNAS", us],
    ["XNGS", us],
    ["ARCX", us],
    ["BATS", us],
    ["XSWX", swiss],
  ]);
}

export function computeOkiDailyValuationForScope(params: {
  readonly from: Day;
  readonly to: Day;
  readonly oki: ScopeOkiSnapshot;
  readonly cashAccounts: readonly WealthAccountInput[];
  readonly transactions: readonly WealthTransactionInput[];
  readonly instruments: readonly WealthInstrumentInput[];
  readonly brokerTrades: readonly WealthBrokerTradeInput[];
  readonly bondPositions: ReadonlyArray<
    Omit<OkiBondPositionInput, "portfolioId"> & {
      readonly portfolioId: Id | null;
    }
  >;
  readonly macroObservations: readonly Observation[];
  readonly quotes: readonly WealthMarketQuoteInput[];
  readonly extraTaxFxQuotes?: readonly WealthFxQuoteInput[];
}): OkiDailyReconstructionResult {
  if (params.oki.accounts.length === 0) {
    return { days: [], components: [] };
  }

  const okiPortfolioIds = new Set(
    params.oki.accounts.map((a) => a.portfolioId),
  );
  const filteredBonds: OkiBondPositionInput[] = [];
  for (const bp of params.bondPositions) {
    if (bp.portfolioId !== null && okiPortfolioIds.has(bp.portfolioId)) {
      filteredBonds.push({
        id: bp.id,
        portfolioId: bp.portfolioId,
        series: bp.series,
        units: bp.units,
        boughtOn: bp.boughtOn,
        redeemedOn: bp.redeemedOn,
      });
    }
  }

  const combinedTaxFxQuotes: WealthFxQuoteInput[] = [
    ...params.oki.taxFxQuotes,
    ...(params.extraTaxFxQuotes ?? []).filter(
      (q) =>
        q.source === NBP_TABLE_A_SOURCE &&
        q.basis === "fixing" &&
        normalizeCurrency(q.to) === "PLN" &&
        normalizeCurrency(q.from) !== "PLN",
    ),
  ];

  const closedDaysByMic = buildOkiExchangeClosedDaysByMic(
    params.from,
    params.to,
  );
  const xwarClosed = closedDaysByMic.get("XWAR")!;
  const closedDaysByInstrument = new Map<string, ReadonlySet<Day>>();
  for (const inst of params.instruments) {
    if (inst.kind === "crypto") continue;
    const mic = inst.mic?.trim().toUpperCase() ?? "";
    if (mic === "CRYPTO") continue;
    if (mic.length === 0) {
      const ccy = normalizeCurrency(inst.currency);
      const isPolishIsin =
        typeof inst.isin === "string" &&
        inst.isin.trim().toUpperCase().startsWith("PL");
      if (ccy === "PLN" || isPolishIsin) {
        // Key strictly by instrument UUID (never bare ticker) so an empty-MIC PL/PLN
        // instrument can never shadow a foreign-MIC instrument sharing the same symbol.
        closedDaysByInstrument.set(inst.id, xwarClosed);
      }
    }
  }

  return reconstructOkiDays({
    from: params.from,
    to: params.to,
    accounts: params.oki.accounts,
    cashAccounts: params.cashAccounts,
    transactions: params.transactions,
    instruments: params.instruments,
    brokerTrades: params.brokerTrades,
    bondPositions: filteredBonds,
    bondEngine: plBondValuationEngine,
    macroObservations: params.macroObservations,
    classifications: params.oki.classifications,
    instrumentSpecs: params.oki.instrumentSpecs,
    cashEvents: params.oki.cashEvents,
    quotes: params.quotes,
    taxFxQuotes: combinedTaxFxQuotes,
    closedDaysByMic,
    closedDaysByInstrument,
    classify: classifyOki,
  });
}

/**
 * Loads carried prior OKI daily rows and components from an active published run
 * over `[fromDay .. prevDay]` when incremental backfill starts at `earliestDirtyDay`.
 * Returns `null` if any currently active OKI account lacks complete prior-day coverage
 * in `activeRunId` (falling back to full OKI recomputation from `fromDay`).
 */
export async function loadCarriedPriorOkiForRun(
  tx: Tx,
  scope: Scope,
  activeRunId: Id,
  fromDay: Day,
  prevDay: Day,
  okiAccounts: readonly OkiAccountValuationInput[],
): Promise<OkiDailyReconstructionResult | null> {
  if (okiAccounts.length === 0) {
    return { days: [], components: [] };
  }

  for (const acc of okiAccounts) {
    // Reject carry if the prior published run still holds rows outside the
    // account's current [opened, closed] bounds inside [fromDay..prevDay]
    // (e.g., when closed_on was shortened earlier than earliestDirtyDay).
    const outsideDaysRes = await tx.client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM public.oki_days
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND run_id = $3::uuid
         AND portfolio_id = $4::uuid
         AND day >= $5::date
         AND day <= $6::date
         AND (day < $7::date OR ($8::date IS NOT NULL AND day > $8::date))`,
      [
        scope.workspace_id,
        scope.scope_id,
        activeRunId,
        acc.portfolioId,
        fromDay,
        prevDay,
        acc.opened,
        acc.closed,
      ],
    );
    if ((outsideDaysRes.rows[0]?.cnt ?? 0) > 0) {
      return null;
    }

    const outsideCompsRes = await tx.client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM public.oki_day_components
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND run_id = $3::uuid
         AND portfolio_id = $4::uuid
         AND day >= $5::date
         AND day <= $6::date
         AND (day < $7::date OR ($8::date IS NOT NULL AND day > $8::date))`,
      [
        scope.workspace_id,
        scope.scope_id,
        activeRunId,
        acc.portfolioId,
        fromDay,
        prevDay,
        acc.opened,
        acc.closed,
      ],
    );
    if ((outsideCompsRes.rows[0]?.cnt ?? 0) > 0) {
      return null;
    }

    const activeStart = fromDay >= acc.opened ? fromDay : acc.opened;
    const activeEnd =
      acc.closed !== null && acc.closed < prevDay ? acc.closed : prevDay;
    if (activeStart > activeEnd) {
      continue;
    }
    const expectedActiveDays = countCalendarDays(activeStart, activeEnd);
    const covRes = await tx.client.query<{
      distinct_days: number;
      min_day: string | null;
      max_day: string | null;
    }>(
      `SELECT COUNT(DISTINCT day)::int AS distinct_days,
              MIN(day)::text AS min_day,
              MAX(day)::text AS max_day
       FROM public.oki_days
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND run_id = $3::uuid
         AND portfolio_id = $4::uuid
         AND day >= $5::date
         AND day <= $6::date`,
      [
        scope.workspace_id,
        scope.scope_id,
        activeRunId,
        acc.portfolioId,
        activeStart,
        activeEnd,
      ],
    );
    const cov = covRes.rows[0];
    if (
      !cov ||
      cov.distinct_days !== expectedActiveDays ||
      cov.min_day !== activeStart ||
      cov.max_day !== activeEnd
    ) {
      return null;
    }

    const grpRes = await tx.client.query<{ bad_days: number }>(
      `SELECT COUNT(*)::int AS bad_days
       FROM (
         SELECT day
         FROM public.oki_days
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND run_id = $3::uuid
           AND portfolio_id = $4::uuid
           AND day >= $5::date
           AND day <= $6::date
         GROUP BY day
         HAVING NOT BOOL_OR(
                  minor IS NULL
                  OR cardinality(missing_codes) > 0
                  OR oki_group = 'unclassified'
                )
            AND COUNT(DISTINCT oki_group) FILTER (
                  WHERE oki_group IN ('savings', 'investment', 'non_exempt')
                    AND minor IS NOT NULL
                    AND cardinality(missing_codes) = 0
                ) <> 3
       ) AS invalid_days`,
      [
        scope.workspace_id,
        scope.scope_id,
        activeRunId,
        acc.portfolioId,
        activeStart,
        activeEnd,
      ],
    );
    if ((grpRes.rows[0]?.bad_days ?? 0) > 0) {
      return null;
    }
  }

  const portfolioIds = okiAccounts.map((a) => a.portfolioId);
  const daysRes = await tx.client.query<OkiDayDbRow>(
    `SELECT portfolio_id, day::text AS day, oki_group,
            minor::text AS minor, source_day::text AS source_day, missing_codes
     FROM public.oki_days
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND run_id = $3::uuid
       AND portfolio_id = ANY($4::uuid[])
       AND day >= $5::date
       AND day <= $6::date
     ORDER BY portfolio_id ASC, day ASC, oki_group ASC`,
    [
      scope.workspace_id,
      scope.scope_id,
      activeRunId,
      portfolioIds,
      fromDay,
      prevDay,
    ],
  );

  const compRes = await tx.client.query<OkiDayComponentDbRow>(
    `SELECT oki_account_id, portfolio_id, day::text AS day, component_key,
            instrument_id, bond_position_id, account_id, cash_event_id,
            quantity_atoms::text AS quantity_atoms, quantity_scale,
            minor::text AS minor, valuation_basis,
            source_day::text AS source_day, oki_group,
            fx_rate_day::text AS fx_rate_day, missing_codes
     FROM public.oki_day_components
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND run_id = $3::uuid
       AND portfolio_id = ANY($4::uuid[])
       AND day >= $5::date
       AND day <= $6::date
     ORDER BY portfolio_id ASC, day ASC, component_key ASC`,
    [
      scope.workspace_id,
      scope.scope_id,
      activeRunId,
      portfolioIds,
      fromDay,
      prevDay,
    ],
  );

  return {
    days: daysRes.rows.map(mapOkiDayRow),
    components: compRes.rows.map(mapOkiDayComponentRow),
  };
}

/**
 * Verifies that every active OKI day inside `[max(fromDay, opened) .. min(toDay, closed)]`
 * has at least one staged `oki_days` row in `runId` and that zero rows exist
 * outside each OKI account's `[opened, closed]` period.
 */
export async function verifyStagedOkiRunCompleteness(
  tx: Tx,
  scope: Scope,
  runId: Id,
  fromDay: Day,
  toDay: Day,
  okiAccounts: readonly OkiAccountValuationInput[],
): Promise<void> {
  if (okiAccounts.length === 0) {
    return;
  }

  for (const acc of okiAccounts) {
    const outsideRes = await tx.client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM public.oki_days
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND run_id = $3::uuid
         AND portfolio_id = $4::uuid
         AND (day < $5::date OR ($6::date IS NOT NULL AND day > $6::date))`,
      [
        scope.workspace_id,
        scope.scope_id,
        runId,
        acc.portfolioId,
        acc.opened,
        acc.closed,
      ],
    );
    if ((outsideRes.rows[0]?.cnt ?? 0) > 0) {
      throw new ConflictError(
        `OKI valuation run ${runId} contains rows outside active account period [${acc.opened}..${acc.closed ?? "open"}]`,
        {
          code: "OKI_OUTSIDE_ACTIVE_PERIOD",
          details: { portfolioId: acc.portfolioId, runId },
        },
      );
    }

    const activeStart = fromDay >= acc.opened ? fromDay : acc.opened;
    const activeEnd =
      acc.closed !== null && acc.closed < toDay ? acc.closed : toDay;
    if (activeStart > activeEnd) {
      continue;
    }

    const expectedDays = countCalendarDays(activeStart, activeEnd);
    const statsRes = await tx.client.query<{
      distinct_days: number;
      min_day: string | null;
      max_day: string | null;
    }>(
      `SELECT COUNT(DISTINCT day)::int AS distinct_days,
              MIN(day)::text AS min_day,
              MAX(day)::text AS max_day
       FROM public.oki_days
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND run_id = $3::uuid
         AND portfolio_id = $4::uuid
         AND day >= $5::date
         AND day <= $6::date`,
      [
        scope.workspace_id,
        scope.scope_id,
        runId,
        acc.portfolioId,
        activeStart,
        activeEnd,
      ],
    );
    const stats = statsRes.rows[0];
    if (
      !stats ||
      stats.distinct_days !== expectedDays ||
      stats.min_day !== activeStart ||
      stats.max_day !== activeEnd
    ) {
      throw new ConflictError(
        `OKI valuation run ${runId} is incomplete for portfolio ${acc.portfolioId} (${stats?.distinct_days ?? 0}/${expectedDays} active days)`,
        {
          code: "INCOMPLETE_OKI_VALUATION_RUN",
          details: {
            portfolioId: acc.portfolioId,
            runId,
            expectedDays,
            actualDays: stats?.distinct_days ?? 0,
            activeStart,
            activeEnd,
          },
        },
      );
    }

    const grpRes = await tx.client.query<{
      bad_days: number;
      first_bad_day: string | null;
    }>(
      `SELECT COUNT(*)::int AS bad_days,
              MIN(day)::text AS first_bad_day
       FROM (
         SELECT day
         FROM public.oki_days
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND run_id = $3::uuid
           AND portfolio_id = $4::uuid
           AND day >= $5::date
           AND day <= $6::date
         GROUP BY day
         HAVING NOT BOOL_OR(
                  minor IS NULL
                  OR cardinality(missing_codes) > 0
                  OR oki_group = 'unclassified'
                )
            AND COUNT(DISTINCT oki_group) FILTER (
                  WHERE oki_group IN ('savings', 'investment', 'non_exempt')
                    AND minor IS NOT NULL
                    AND cardinality(missing_codes) = 0
                ) <> 3
       ) AS invalid_days`,
      [
        scope.workspace_id,
        scope.scope_id,
        runId,
        acc.portfolioId,
        activeStart,
        activeEnd,
      ],
    );
    const grpStats = grpRes.rows[0];
    if ((grpStats?.bad_days ?? 0) > 0) {
      throw new ConflictError(
        `OKI valuation run ${runId} is missing statutory groups on ${grpStats?.bad_days ?? 0} active day(s) for portfolio ${acc.portfolioId}`,
        {
          code: "INCOMPLETE_OKI_VALUATION_RUN",
          details: {
            portfolioId: acc.portfolioId,
            runId,
            badDays: grpStats?.bad_days ?? 0,
            firstBadDay: grpStats?.first_bad_day ?? null,
            activeStart,
            activeEnd,
          },
        },
      );
    }
  }
}

export interface PrefetchedOkiEventFx {
  readonly fxQuote: FxQuote | null;
}

/**
 * Resolves strictly D-1 NBP Table A tax FX outside database locks for a foreign-currency
 * OKI cash event (`fix(eventDay, currency, "PLN", "tax", ...)`).
 */
export async function resolveOkiEventTaxFxOutsideTx(
  eventDay: Day,
  currency: Currency,
  fxOptions?: FixOptions,
): Promise<PrefetchedOkiEventFx> {
  const normCcy = normalizeCurrency(currency);
  if (normCcy === "PLN" || !fxOptions?.nbpProvider) {
    return { fxQuote: null };
  }
  const expectedDay = expectedNbpFixingDay(eventDay);
  try {
    const quote = await fix(eventDay, normCcy, "PLN", "tax", {
      ...fxOptions,
      country: "PL",
    });
    if (
      quote.source === NBP_TABLE_A_SOURCE &&
      quote.basis === "fixing" &&
      quote.effectiveDay === expectedDay
    ) {
      return { fxQuote: quote };
    }
    return { fxQuote: null };
  } catch {
    return { fxQuote: null };
  }
}

async function resolveOkiEventTaxFxFromDb(
  tx: Tx,
  scope: Scope,
  currency: SupportedCurrency,
  eventDay: Day,
): Promise<{ readonly rateN: bigint; readonly rateD: bigint; readonly effectiveDay: Day } | null> {
  const expectedDay = expectedNbpFixingDay(eventDay);
  const directInstruments = [currency, `${currency}/PLN`];

  const mqRes = await tx.client.query<{
    effective_day: string;
    value_n: string;
    value_d: string;
  }>(
    `SELECT effective_day::text AS effective_day,
            value_n::text AS value_n,
            value_d::text AS value_d
     FROM public.market_quotes
     WHERE source = $1::text
       AND interval = '1day'
       AND is_current = true
       AND basis = 'fixing'
       AND currency = 'PLN'
       AND upper(instrument) = ANY($2::text[])
       AND effective_day = $3::date
     ORDER BY revision DESC, quoted_at DESC
     LIMIT 1`,
    [NBP_TABLE_A_SOURCE, directInstruments, expectedDay],
  );

  const snapRes = await tx.client.query<{
    effective_day: string;
    rate_n: string;
    rate_d: string;
  }>(
    `SELECT effective_day::text AS effective_day,
            rate_n::text AS rate_n,
            rate_d::text AS rate_d
     FROM public.fx_snapshots
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source = $3::text
       AND basis = 'fixing'
       AND from_currency = $4::text
       AND to_currency = 'PLN'
       AND effective_day = $5::date
     ORDER BY quoted_at DESC, id DESC
     LIMIT 1`,
    [
      scope.workspace_id,
      scope.scope_id,
      NBP_TABLE_A_SOURCE,
      currency,
      expectedDay,
    ],
  );

  const mq = mqRes.rows[0];
  const snap = snapRes.rows[0];
  if (mq) {
    const rn = BigInt(mq.value_n);
    const rd = BigInt(mq.value_d);
    if (rn > 0n && rd > 0n) {
      return {
        rateN: rn,
        rateD: rd,
        effectiveDay: assertIsoDay(mq.effective_day),
      };
    }
  }
  if (snap) {
    const rn = BigInt(snap.rate_n);
    const rd = BigInt(snap.rate_d);
    if (rn > 0n && rd > 0n) {
      return {
        rateN: rn,
        rateD: rd,
        effectiveDay: assertIsoDay(snap.effective_day),
      };
    }
  }
  return null;
}

function inferDefaultCashKind(
  eventKind: OkiCashEventKind,
  currency: SupportedCurrency,
): OkiCashKind {
  if (eventKind === "receivable") {
    return "settlement_receivable";
  }
  return currency === "PLN" ? "pln_cash" : "foreign_cash";
}

export async function createOkiCashEventInTx(params: {
  readonly tx: Tx;
  readonly account: {
    readonly id: Id;
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly ownerUserId: Id;
    readonly visibility: "private" | "shared";
    readonly portfolioId: Id;
  };
  readonly body: CreateOkiCashEventBodyDto;
  readonly prefetchedFx?: FxQuote | null;
}): Promise<OkiCashEventDto> {
  const { tx, account, body, prefetchedFx } = params;
  if (!isOkiCashEventKind(body.eventKind)) {
    throw new ValidationError("Invalid OKI eventKind", {
      code: "INVALID_OKI_EVENT_KIND",
    });
  }

  const eventDay = assertIsoDay(body.eventDay);
  const lastValuationDay = body.lastValuationDay
    ? assertIsoDay(body.lastValuationDay)
    : null;
  const settledOn = body.settledOn ? assertIsoDay(body.settledOn) : null;
  const currency = normalizeCurrency(body.currency);
  const amountMinor = assertPgBigInt(
    BigInt(body.amountMinor),
    "okiCashEvent.amountMinor",
  );
  if (amountMinor <= 0n) {
    throw new ValidationError("amountMinor must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }

  const cashKind = body.cashKind ?? inferDefaultCashKind(body.eventKind, currency);
  if (!isOkiCashKind(cashKind)) {
    throw new ValidationError("Invalid OKI cashKind", {
      code: "INVALID_OKI_CASH_KIND",
    });
  }

  const isTransfer =
    body.eventKind === "transfer_in" || body.eventKind === "transfer_out";
  if (isTransfer && lastValuationDay === null) {
    throw new ValidationError(
      "lastValuationDay is required for transfer_in and transfer_out events",
      { code: "INVALID_OKI_TRANSFER_CUTOVER" },
    );
  }
  if (!isTransfer && lastValuationDay !== null) {
    throw new ValidationError(
      "lastValuationDay is only allowed for transfer_in and transfer_out events",
      { code: "INVALID_OKI_TRANSFER_CUTOVER" },
    );
  }
  if (
    body.eventKind === "receivable" &&
    cashKind !== "settlement_receivable"
  ) {
    throw new ValidationError(
      "receivable events must use cashKind 'settlement_receivable'",
      { code: "INVALID_OKI_CASH_KIND" },
    );
  }
  if (
    body.eventKind !== "receivable" &&
    cashKind === "settlement_receivable"
  ) {
    throw new ValidationError(
      "cashKind 'settlement_receivable' is only allowed for receivable events",
      { code: "INVALID_OKI_CASH_KIND" },
    );
  }
  if (
    currency === "PLN" &&
    (cashKind === "foreign_cash" || cashKind === "foreign_deposit")
  ) {
    throw new ValidationError(
      "PLN events cannot use foreign_cash or foreign_deposit cashKind",
      { code: "INVALID_OKI_CASH_KIND" },
    );
  }
  if (
    currency !== "PLN" &&
    (cashKind === "pln_cash" || cashKind === "pln_deposit")
  ) {
    throw new ValidationError(
      "Foreign-currency events cannot use pln_cash or pln_deposit cashKind",
      { code: "INVALID_OKI_CASH_KIND" },
    );
  }

  const externalRef =
    body.externalRef && body.externalRef.trim().length > 0
      ? body.externalRef.trim()
      : null;
  if (externalRef !== null) {
    const dupRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.oki_cash_events
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND oki_account_id = $3::uuid
         AND external_ref = $4::text
       LIMIT 1`,
      [account.workspaceId, account.scopeId, account.id, externalRef],
    );
    if (dupRes.rows[0]) {
      throw new ConflictError(
        "An OKI cash event with this externalRef already exists on this OKI account",
        {
          code: "DUPLICATE_OKI_EXTERNAL_REF",
          details: { externalRef, existingEventId: dupRes.rows[0].id },
        },
      );
    }
  }

  const transactionId = body.transactionId ?? null;
  if (transactionId !== null) {
    const portRes = await tx.client.query<{
      settlement_account_id: Id | null;
    }>(
      `SELECT settlement_account_id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR SHARE`,
      [account.workspaceId, account.scopeId, account.portfolioId],
    );
    const settlementAccountId = portRes.rows[0]?.settlement_account_id ?? null;
    if (settlementAccountId === null) {
      throw new ValidationError(
        "Cannot link a transaction because this OKI portfolio has no settlement account configured",
        { code: "INVALID_OKI_TRANSACTION_LINK" },
      );
    }

    const txRes = await tx.client.query<{
      id: Id;
      account_id: Id;
      status: string;
      posting_kind: string;
      currency: string;
      amount_minor: string;
    }>(
      `SELECT id, account_id, status, posting_kind, currency,
              amount_minor::text AS amount_minor
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       FOR UPDATE`,
      [account.workspaceId, account.scopeId, transactionId],
    );
    const linkedTx = txRes.rows[0];
    if (!linkedTx) {
      throw new NotFoundError(
        "Referenced transaction not found in this OKI account's scope",
        { code: "NOT_FOUND" },
      );
    }
    if (linkedTx.status !== "posted") {
      throw new ConflictError(
        "Cannot link an OKI cash event to a voided transaction",
        { code: "TRANSACTION_VOIDED" },
      );
    }
    if (linkedTx.posting_kind !== "ordinary") {
      throw new ValidationError(
        "Cannot link an OKI cash event to a balance adjustment transaction",
        { code: "INVALID_OKI_TRANSACTION_LINK" },
      );
    }
    if (linkedTx.account_id !== settlementAccountId) {
      throw new ValidationError(
        "Referenced transaction does not belong to this OKI portfolio's settlement account",
        { code: "INVALID_OKI_TRANSACTION_LINK" },
      );
    }
    if (normalizeCurrency(linkedTx.currency) !== currency) {
      throw new ValidationError(
        "Referenced transaction currency does not match OKI cash event currency",
        { code: "INVALID_OKI_TRANSACTION_LINK" },
      );
    }
    const txAmountMinor = BigInt(linkedTx.amount_minor);
    const expectsPositive =
      body.eventKind === "deposit" ||
      body.eventKind === "transfer_in" ||
      body.eventKind === "receivable";
    if (expectsPositive ? txAmountMinor <= 0n : txAmountMinor >= 0n) {
      throw new ValidationError(
        `Referenced transaction sign does not match OKI event kind '${body.eventKind}'`,
        { code: "INVALID_OKI_TRANSACTION_LINK" },
      );
    }
    const absTxAmount = txAmountMinor < 0n ? -txAmountMinor : txAmountMinor;
    if (absTxAmount !== amountMinor) {
      throw new ValidationError(
        "Referenced transaction amount does not match OKI cash event amountMinor",
        { code: "INVALID_OKI_TRANSACTION_LINK" },
      );
    }

    const dupTxRes = await tx.client.query<{ id: Id }>(
      `SELECT id
       FROM public.oki_cash_events
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
       LIMIT 1`,
      [account.workspaceId, account.scopeId, transactionId],
    );
    if (dupTxRes.rows[0]) {
      throw new ConflictError(
        "Referenced transaction is already linked to another OKI cash event",
        {
          code: "DUPLICATE_OKI_TRANSACTION_LINK",
          details: { transactionId, existingEventId: dupTxRes.rows[0].id },
        },
      );
    }
  }

  let plnMinor: bigint | null = null;
  let fxRateDay: Day | null = null;
  const expectedFxDay = expectedNbpFixingDay(eventDay);

  if (currency === "PLN") {
    plnMinor = amountMinor;
    fxRateDay = null;
  } else if (
    prefetchedFx &&
    prefetchedFx.source === NBP_TABLE_A_SOURCE &&
    prefetchedFx.basis === "fixing" &&
    prefetchedFx.effectiveDay === expectedFxDay
  ) {
    fxRateDay = assertIsoDay(prefetchedFx.effectiveDay);
    plnMinor = convertMoney(
      { minor: amountMinor, currency },
      prefetchedFx,
    ).minor;
    const reduced = reducePositiveRatio(
      prefetchedFx.value.n,
      prefetchedFx.value.d,
    );
    await tx.client.query(
      `INSERT INTO public.fx_snapshots (
         workspace_id, scope_id, owner_user_id, visibility,
         source, table_number, effective_day, requested_day,
         mode, basis, from_currency, to_currency,
         rate_n, rate_d, source_minor, base_minor, quoted_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::text, $6::text, $7::date, $8::date,
         'tax', $9::text, $10::text, 'PLN',
         $11::numeric(78,0), $12::numeric(78,0), $13::bigint, $14::bigint, $15::timestamptz
       )`,
      [
        account.workspaceId,
        account.scopeId,
        account.ownerUserId,
        account.visibility,
        prefetchedFx.source,
        prefetchedFx.tableNumber ?? null,
        fxRateDay,
        eventDay,
        prefetchedFx.basis,
        currency,
        reduced.n.toString(10),
        reduced.d.toString(10),
        amountMinor.toString(10),
        plnMinor.toString(10),
        prefetchedFx.at,
      ],
    );
  } else {
    const dbFx = await resolveOkiEventTaxFxFromDb(
      tx,
      {
        workspace_id: account.workspaceId,
        scope_id: account.scopeId,
        owner_user_id: account.ownerUserId,
        visibility: account.visibility,
      },
      currency,
      eventDay,
    );
    if (dbFx) {
      fxRateDay = dbFx.effectiveDay;
      plnMinor = convertMoney(
        { minor: amountMinor, currency },
        {
          instrument: `${currency}/PLN`,
          currency: "PLN",
          value: { n: dbFx.rateN, d: dbFx.rateD },
          at: `${dbFx.effectiveDay}T12:00:00.000Z`,
          source: NBP_TABLE_A_SOURCE,
          basis: "fixing",
        },
      ).minor;
    }
  }

  const notes =
    body.notes && body.notes.trim().length > 0 ? body.notes.trim() : null;

  const insRes = await tx.client.query<OkiCashEventDbRow>(
    `INSERT INTO public.oki_cash_events (
       workspace_id, scope_id, owner_user_id, visibility,
       oki_account_id, portfolio_id, transaction_id,
       event_kind, event_day, last_valuation_day, settled_on,
       cash_kind, currency, amount_minor, pln_minor, fx_rate_day,
       confirmed, source, external_ref, notes
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::uuid, $7::uuid,
       $8::text, $9::date, $10::date, $11::date,
       $12::text, $13::text, $14::bigint, $15::bigint, $16::date,
       $17::boolean, $18::text, $19::text, $20::text
     )
     RETURNING
       id, oki_account_id, portfolio_id, transaction_id,
       event_kind, event_day::text AS event_day,
       last_valuation_day::text AS last_valuation_day,
       settled_on::text AS settled_on,
       cash_kind, currency, amount_minor::text AS amount_minor,
       pln_minor::text AS pln_minor, fx_rate_day::text AS fx_rate_day,
       confirmed, source, external_ref, notes,
       created_at, updated_at, revision::text AS revision`,
    [
      account.workspaceId,
      account.scopeId,
      account.ownerUserId,
      account.visibility,
      account.id,
      account.portfolioId,
      transactionId,
      body.eventKind,
      eventDay,
      lastValuationDay,
      settledOn,
      cashKind,
      currency,
      amountMinor.toString(10),
      plnMinor !== null ? plnMinor.toString(10) : null,
      fxRateDay,
      true,
      body.source.trim(),
      externalRef,
      notes,
    ],
  );

  return mapOkiCashEventDto(insRes.rows[0]!);
}

export async function readOkiDaysWithDetailsInTx(params: {
  readonly tx: Tx;
  readonly okiAccountId: Id;
  readonly portfolioId: Id;
  readonly year: number;
  readonly includeComponents: boolean;
  readonly activeRun?: ActiveOkiValuationRunInfo | null;
  readonly isStale?: boolean;
}): Promise<GetOkiDaysResponseDto> {
  const { tx, okiAccountId, portfolioId, year, includeComponents } = params;
  const fromDay = `${String(year).padStart(4, "0")}-01-01` as Day;
  const toDay = `${String(year).padStart(4, "0")}-12-31` as Day;

  const activeRun =
    params.activeRun !== undefined
      ? params.activeRun
      : await resolveActiveRunForPortfolio(tx, portfolioId);
  const isStale = params.isStale ?? false;
  let days: OkiDay[] = [];
  let components: OkiDayComponent[] = [];

  if (activeRun) {
    const dayRes = await tx.client.query<OkiDayDbRow>(
      `SELECT portfolio_id, day::text AS day, oki_group,
              minor::text AS minor, source_day::text AS source_day, missing_codes
       FROM public.oki_days
       WHERE run_id = $1::uuid
         AND portfolio_id = $2::uuid
         AND day >= $3::date
         AND day <= $4::date
       ORDER BY day ASC, oki_group ASC`,
      [activeRun.id, portfolioId, fromDay, toDay],
    );
    days = dayRes.rows.map(mapOkiDayRow);

    if (includeComponents) {
      const compRes = await tx.client.query<OkiDayComponentDbRow>(
        `SELECT oki_account_id, portfolio_id, day::text AS day, component_key,
                instrument_id, bond_position_id, account_id, cash_event_id,
                quantity_atoms::text AS quantity_atoms, quantity_scale,
                minor::text AS minor, valuation_basis,
                source_day::text AS source_day, oki_group,
                fx_rate_day::text AS fx_rate_day, missing_codes
         FROM public.oki_day_components
         WHERE run_id = $1::uuid
           AND portfolio_id = $2::uuid
           AND day >= $3::date
           AND day <= $4::date
         ORDER BY day ASC, component_key ASC`,
        [activeRun.id, portfolioId, fromDay, toDay],
      );
      components = compRes.rows.map(mapOkiDayComponentRow);
    }
  }

  const eventsRes = await tx.client.query<OkiCashEventDbRow>(
    `SELECT id, oki_account_id, portfolio_id, transaction_id,
            event_kind, event_day::text AS event_day,
            last_valuation_day::text AS last_valuation_day,
            settled_on::text AS settled_on,
            cash_kind, currency, amount_minor::text AS amount_minor,
            pln_minor::text AS pln_minor, fx_rate_day::text AS fx_rate_day,
            confirmed, source, external_ref, notes,
            created_at, updated_at, revision::text AS revision
     FROM public.oki_cash_events
     WHERE oki_account_id = $1::uuid
       AND event_day >= $2::date
       AND event_day <= $3::date
     ORDER BY event_day DESC, created_at DESC, id DESC`,
    [okiAccountId, fromDay, toDay],
  );

  let valuedCount = 0;
  let carriedCount = 0;
  let outageCount = 0;
  for (const d of days) {
    if (d.minor === null || d.missing.length > 0) {
      outageCount += 1;
    } else {
      valuedCount += 1;
      if (d.sourceDay !== null && d.sourceDay < d.day) {
        carriedCount += 1;
      }
    }
  }

  return {
    okiAccountId,
    portfolioId,
    year,
    runId: activeRun?.id ?? null,
    generation: activeRun?.generation ?? null,
    complete: activeRun !== null && !isStale && outageCount === 0,
    valuedCount,
    carriedCount,
    outageCount,
    days: days.map(mapOkiDayDto),
    components: components.map(mapOkiDayComponentDto),
    events: eventsRes.rows.map(mapOkiCashEventDto),
  };
}

export interface OkiMovementsReadResult {
  readonly movements: OkiMovement[];
  readonly missing: string[];
}

export interface OkiAccountAverageReadResult {
  readonly account: OkiAccount;
  readonly report: CalculationReport<OkiAverageResult>;
}

interface OkiMovementEventDbRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private" | "shared";
  readonly event_kind: "deposit" | "withdrawal";
  readonly event_day: string;
  readonly currency: string;
  readonly amount_minor: string;
  readonly pln_minor: string | null;
  readonly fx_rate_day: string | null;
}

/**
 * Loads confirmed taxpayer deposit and withdrawal movements (`event_kind IN ('deposit', 'withdrawal')`
 * and `confirmed = true`) for `portfolioId` during calendar year `year`, aggregated per day in PLN.
 *
 * Strictly excludes institutional transfers (`transfer_in`, `transfer_out`), post-sale receivables
 * (`receivable`), unconfirmed drafts, and broker trading turnover (`trades`).
 * Any confirmed foreign-currency movement lacking both frozen `pln_minor` and a D-1 NBP Table A
 * fixing rate is surfaced via `missing` (`MISSING_OKI_MOVEMENT_FX:<CCY>/PLN:<DAY>`).
 */
export async function readOkiMovements(
  tx: Tx,
  portfolioId: Id,
  year: number,
): Promise<OkiMovementsReadResult> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("portfolioId must be a valid UUID", {
      code: "INVALID_UUID",
    });
  }
  if (!Number.isInteger(year) || year < 1999 || year > 2100) {
    throw new ValidationError(`Invalid OKI year '${String(year)}'`, {
      code: "INVALID_YEAR",
    });
  }

  const yyyy = String(year).padStart(4, "0");
  const fromDay = `${yyyy}-01-01` as Day;
  const toDay = `${yyyy}-12-31` as Day;

  const res = await tx.client.query<OkiMovementEventDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            event_kind, event_day::text AS event_day,
            currency, amount_minor::text AS amount_minor,
            pln_minor::text AS pln_minor,
            fx_rate_day::text AS fx_rate_day
     FROM public.oki_cash_events
     WHERE portfolio_id = $1::uuid
       AND event_kind IN ('deposit', 'withdrawal')
       AND confirmed = true
       AND event_day >= $2::date
       AND event_day <= $3::date
     ORDER BY event_day ASC, id ASC`,
    [portfolioId, fromDay, toDay],
  );

  const byDay = new Map<Day, { deposit: bigint; withdrawal: bigint }>();
  const missingSet = new Set<string>();
  const taxFxCache = new Map<
    string,
    Awaited<ReturnType<typeof resolveOkiEventTaxFxFromDb>>
  >();

  for (const row of res.rows) {
    const eventDay = assertIsoDay(row.event_day);
    const currency = normalizeCurrency(row.currency);
    const amountMinor = assertPgBigInt(
      BigInt(row.amount_minor),
      "okiCashEvent.amount_minor",
    );

    let plnMinor: bigint | null = null;
    if (currency === "PLN") {
      plnMinor =
        row.pln_minor !== null
          ? assertPgBigInt(BigInt(row.pln_minor), "okiCashEvent.pln_minor")
          : amountMinor;
    } else if (
      row.pln_minor !== null &&
      row.fx_rate_day !== null &&
      assertIsoDay(row.fx_rate_day) === expectedNbpFixingDay(eventDay)
    ) {
      plnMinor = assertPgBigInt(
        BigInt(row.pln_minor),
        "okiCashEvent.pln_minor",
      );
    } else {
      const fxCacheKey = `${row.scope_id}|${currency}|${eventDay}`;
      let dbFx: Awaited<ReturnType<typeof resolveOkiEventTaxFxFromDb>>;
      if (taxFxCache.has(fxCacheKey)) {
        dbFx = taxFxCache.get(fxCacheKey) ?? null;
      } else {
        dbFx = await resolveOkiEventTaxFxFromDb(
          tx,
          {
            workspace_id: row.workspace_id,
            scope_id: row.scope_id,
            owner_user_id: row.owner_user_id,
            visibility: row.visibility,
          },
          currency,
          eventDay,
        );
        taxFxCache.set(fxCacheKey, dbFx);
      }
      if (dbFx) {
        plnMinor = convertMoney(
          { minor: amountMinor, currency },
          {
            instrument: `${currency}/PLN`,
            currency: "PLN",
            value: { n: dbFx.rateN, d: dbFx.rateD },
            at: `${dbFx.effectiveDay}T12:00:00.000Z`,
            source: NBP_TABLE_A_SOURCE,
            basis: "fixing",
          },
        ).minor;
      } else {
        missingSet.add(`MISSING_OKI_MOVEMENT_FX:${currency}/PLN:${eventDay}`);
        continue;
      }
    }

    const bucket = byDay.get(eventDay) ?? { deposit: 0n, withdrawal: 0n };
    if (row.event_kind === "deposit") {
      bucket.deposit = assertPgBigInt(
        bucket.deposit + plnMinor,
        "okiMovement.deposit",
      );
    } else {
      bucket.withdrawal = assertPgBigInt(
        bucket.withdrawal + plnMinor,
        "okiMovement.withdrawal",
      );
    }
    byDay.set(eventDay, bucket);
  }

  const movements: OkiMovement[] = [];
  for (const [day, totals] of byDay.entries()) {
    movements.push({
      day,
      deposit: totals.deposit,
      withdrawal: totals.withdrawal,
    });
  }

  return {
    movements,
    missing: [...missingSet].sort(),
  };
}

/**
 * Loads an OKI account, its active published daily valuations, and its confirmed
 * deposit/withdrawal movements under active RLS, then computes the dual-denominator
 * `okiAverage` `CalculationReport`.
 */
export async function readOkiAccountAverage(
  tx: Tx,
  portfolioId: Id,
  year: number,
): Promise<OkiAccountAverageReadResult> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("portfolioId must be a valid UUID", {
      code: "INVALID_UUID",
    });
  }
  if (!Number.isInteger(year) || year < 1999 || year > 2100) {
    throw new ValidationError(`Invalid OKI year '${String(year)}'`, {
      code: "INVALID_YEAR",
    });
  }

  const accRes = await tx.client.query<{
    portfolio_id: Id;
    taxpayer_user_id: Id;
    opened_on: string;
    closed_on: string | null;
    fund_exception: boolean;
  }>(
    `SELECT portfolio_id, taxpayer_user_id,
            opened_on::text AS opened_on,
            closed_on::text AS closed_on,
            fund_exception
     FROM public.oki_accounts
     WHERE portfolio_id = $1::uuid
     LIMIT 1`,
    [portfolioId],
  );
  const accRow = accRes.rows[0];
  if (!accRow) {
    throw new NotFoundError(
      `OKI account for portfolio ${portfolioId} not found`,
      { code: "NOT_FOUND" },
    );
  }

  const account: OkiAccount = {
    portfolioId: accRow.portfolio_id,
    taxpayerId: accRow.taxpayer_user_id,
    opened: assertIsoDay(accRow.opened_on),
    closed: accRow.closed_on !== null ? assertIsoDay(accRow.closed_on) : null,
    fundException: Boolean(accRow.fund_exception),
  };

  const days = await readOkiDays(tx, portfolioId, year);
  // Art. 23 ust. 5 fundException forces W = 0n unconditionally, so foreign movement
  // FX gaps cannot affect the OKI average and must not mark the report incomplete.
  const movementsResult: OkiMovementsReadResult = account.fundException
    ? { movements: [], missing: [] }
    : await readOkiMovements(tx, portfolioId, year);

  const baseReport = okiAverage(account, year, days, movementsResult.movements);

  const yyyy = String(year).padStart(4, "0");
  const yearStart = `${yyyy}-01-01` as Day;
  const yearEnd = `${yyyy}-12-31` as Day;
  const activeFrom = account.opened > yearStart ? account.opened : yearStart;
  const activeTo =
    account.closed !== null && account.closed < yearEnd
      ? account.closed
      : yearEnd;

  if (
    !account.fundException &&
    activeFrom <= activeTo &&
    movementsResult.missing.length > 0
  ) {
    const activeMissing = movementsResult.missing.filter((code) => {
      const match = /:(\d{4}-\d{2}-\d{2})$/.exec(code);
      if (!match) return true;
      const day = match[1] as Day;
      return day >= activeFrom && day <= activeTo;
    });
    if (activeMissing.length > 0) {
      const mergedMissing = [
        ...new Set([...baseReport.missing, ...activeMissing]),
      ].sort();
      return {
        account,
        report: {
          ...baseReport,
          complete: false,
          missing: mergedMissing,
        },
      };
    }
  }

  return { account, report: baseReport };
}

/**
 * Convenience wrapper returning the `CalculationReport<OkiAverageResult>` for
 * a single OKI portfolio under active RLS.
 */
export async function computeOkiAverageForPortfolio(
  tx: Tx,
  portfolioId: Id,
  year: number,
): Promise<CalculationReport<OkiAverageResult>> {
  const { report } = await readOkiAccountAverage(tx, portfolioId, year);
  return report;
}
