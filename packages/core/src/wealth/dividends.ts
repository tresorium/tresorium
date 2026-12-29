import { assertNoCardSecretsInText } from "../cardSecrets.js";
import { enabled, type SqlQueryClient } from "../modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  normalizeCurrency,
  roundRatio,
  type SupportedCurrency,
} from "../money.js";
import type { Quote } from "../ports.js";
import {
  assertValidRatio,
  ConflictError,
  type Day,
  ForbiddenError,
  type Id,
  type Instant,
  isUuid,
  type Money,
  NotFoundError,
  type Qty,
  type Ratio,
  ValidationError,
  type Visibility,
} from "../types.js";
import {
  getInstrument,
  type InstrumentKind,
  type InstrumentRecord,
  type InstrumentRef,
  normalizeTradeInstant,
  record,
  type Tx,
  upsertInstrument,
} from "./trades.js";

export const DEFAULT_DIVIDEND_CALC_VERSION = "pl.taxfx.art11a.v1" as const;

const ISO_COUNTRY_RE = /^[A-Z]{2}$/;
const MAX_EXTERNAL_ID_LENGTH = 256;
const MAX_NOTES_LENGTH = 500;
const MAX_PG_NUMERIC_DIGITS = 78;

export interface DividendBreakdown {
  readonly net: bigint;
  readonly gross: bigint;
  readonly withheld: bigint;
}

export interface DividendFxLegProvenance {
  readonly source: string | null;
  readonly tableNumber: string | null;
  readonly effectiveDay: Day | null;
  readonly rate: Ratio | null;
}

export interface DividendReinvestInput {
  readonly quantity: Qty;
  readonly occurredAt?: Instant;
  readonly taxDay?: Day;
  readonly sequence?: number;
  readonly gross?: Money;
  readonly fee?: Money | null;
  readonly externalId?: string | null;
  readonly settlementAccountId?: Id | null;
  readonly postCashMovement?: boolean;
  readonly fxQuote?: Quote;
}

export interface RecordDividendInput {
  readonly id?: Id;
  readonly portfolioId: Id;
  readonly instrument: InstrumentRef;
  readonly country: string;
  readonly exDay?: Day | null;
  readonly payDay: Day;
  readonly withholdingTaxDay?: Day | null;
  readonly feeTaxDay?: Day | null;
  readonly gross: Money;
  readonly withheld?: Money | null;
  readonly fee?: Money | null;
  readonly grossPln?: bigint | null;
  readonly withheldPln?: bigint | null;
  readonly feePln?: bigint | null;
  readonly netPln?: bigint | null;
  readonly grossFx?: DividendFxLegProvenance | null;
  readonly withheldFx?: DividendFxLegProvenance | null;
  readonly feeFx?: DividendFxLegProvenance | null;
  readonly fxPending?: boolean;
  readonly calcVersion?: string | null;
  readonly externalId?: string | null;
  readonly notes?: string | null;
  readonly reinvest?: DividendReinvestInput | null;
}

export interface RecordDividendOptions {
  readonly requireModuleEnabled?: boolean;
}

export interface DividendRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly instrumentSymbol: string;
  readonly instrumentIsin: string | null;
  readonly instrumentMic: string | null;
  readonly instrumentName: string;
  readonly instrumentKind: InstrumentKind;
  readonly country: string;
  readonly exDay: Day | null;
  readonly payDay: Day;
  readonly withholdingTaxDay: Day;
  readonly feeTaxDay: Day;
  readonly gross: Money;
  readonly withheld: Money;
  readonly fee: Money;
  readonly net: Money;
  readonly grossPln: bigint | null;
  readonly withheldPln: bigint | null;
  readonly feePln: bigint | null;
  readonly netPln: bigint | null;
  readonly grossFx: DividendFxLegProvenance;
  readonly withheldFx: DividendFxLegProvenance;
  readonly feeFx: DividendFxLegProvenance;
  readonly calcVersion: string;
  readonly fxPending: boolean;
  readonly reinvestTradeId: Id | null;
  readonly reinvestQuantity: Qty | null;
  readonly externalId: string | null;
  readonly notes: string | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface DividendCurrencyTotals {
  readonly currency: SupportedCurrency;
  readonly grossMinor: bigint;
  readonly withheldMinor: bigint;
  readonly feeMinor: bigint;
  readonly netMinor: bigint;
}

export interface DividendsBucketSummary {
  readonly fxMode: "tax";
  readonly count: number;
  readonly reinvestedCount: number;
  readonly finalTaxBlocked: boolean;
  readonly fxPendingCount: number;
  readonly grossPln: bigint | null;
  readonly withheldPln: bigint | null;
  readonly feePln: bigint | null;
  readonly netPln: bigint | null;
  readonly byCurrency: readonly DividendCurrencyTotals[];
}

export interface RealizedBucketInput {
  readonly status: "ready" | "pending_fx" | "not_computed";
  readonly finalTaxBlocked: boolean;
  readonly pendingFxCount: number;
  readonly openCostBasisPln: bigint | null;
  readonly grossProceedsPln: bigint | null;
  readonly sellFeesPln: bigint | null;
  readonly netProceedsPln: bigint | null;
  readonly costBasisPln: bigint | null;
  readonly gainPln: bigint | null;
  readonly estimatedPitTaxPln: bigint | null;
}

export interface RealizedBucketSummary extends RealizedBucketInput {
  readonly fxMode: "tax";
}

export type UnrealizedValuationStatus =
  | "ready"
  | "awaiting_marks"
  | "missing_live_fx"
  | "blocked_tax_basis";

export interface UnrealizedPositionValuation {
  readonly instrumentId: Id;
  readonly symbol: string;
  readonly isin: string | null;
  readonly remainingQty: Qty;
  readonly basisPln: bigint;
  readonly markUnitPrice: Money | null;
  readonly markNative: Money | null;
  readonly markPln: bigint | null;
  readonly deltaPln: bigint | null;
  readonly liveFxSource: string | null;
  readonly liveFxEffectiveDay: Day | null;
  readonly liveFxRate: Ratio | null;
  readonly liveFxAt: Instant | null;
}

export interface UnrealizedBucketInput {
  readonly status: UnrealizedValuationStatus;
  readonly basisPln: bigint | null;
  readonly markPln: bigint | null;
  readonly valuedInstrumentCount: number;
  readonly totalOpenInstrumentCount: number;
  readonly missingMarkInstrumentIds: readonly Id[];
  readonly positions: readonly UnrealizedPositionValuation[];
}

export interface UnrealizedBucketSummary extends UnrealizedBucketInput {
  readonly fxMode: "live";
  readonly deltaPln: bigint | null;
}

export interface FeesBucketInput {
  readonly finalTaxBlocked: boolean;
  readonly standaloneFeesPln: bigint | null;
  readonly buyFeesPln: bigint | null;
  readonly sellFeesPln: bigint | null;
}

export interface FeesBucketSummary {
  readonly fxMode: "tax";
  readonly finalTaxBlocked: boolean;
  readonly standaloneFeesPln: bigint | null;
  readonly buyFeesPln: bigint | null;
  readonly sellFeesPln: bigint | null;
  readonly dividendFeesPln: bigint | null;
  readonly totalPln: bigint | null;
}

export interface PortfolioPnlBreakdown {
  readonly realized: RealizedBucketSummary;
  readonly unrealized: UnrealizedBucketSummary;
  readonly dividends: DividendsBucketSummary;
  readonly fees: FeesBucketSummary;
}

/**
 * Pure BigInt dividend withholding breakdown:
 * validates non-negative gross/withheld/fee with `withheld + fee <= gross`
 * and returns exact `{ net: gross - withheld - fee, gross, withheld }`.
 */
export function dividend(
  gross: bigint,
  withheld: bigint,
  fee: bigint,
): DividendBreakdown {
  assertPgBigInt(gross, "dividend.gross");
  assertPgBigInt(withheld, "dividend.withheld");
  assertPgBigInt(fee, "dividend.fee");

  if (gross < 0n) {
    throw new ValidationError("Dividend gross must be non-negative", {
      code: "INVALID_DIVIDEND_AMOUNT",
    });
  }
  if (withheld < 0n) {
    throw new ValidationError("Dividend withholding tax must be non-negative", {
      code: "INVALID_DIVIDEND_AMOUNT",
    });
  }
  if (fee < 0n) {
    throw new ValidationError("Dividend fee must be non-negative", {
      code: "INVALID_DIVIDEND_AMOUNT",
    });
  }
  if (withheld + fee > gross) {
    throw new ValidationError(
      "Dividend withheld tax plus fee cannot exceed gross amount",
      { code: "INVALID_DIVIDEND_AMOUNT" },
    );
  }

  const net = assertPgBigInt(gross - withheld - fee, "dividend.net");
  return { net, gross, withheld };
}

/**
 * Pure BigInt unrealized market change (`mark - basis`) in minor units.
 */
export function unrealized(mark: bigint, basis: bigint): bigint {
  assertPgBigInt(mark, "unrealized.mark");
  assertPgBigInt(basis, "unrealized.basis");
  return assertPgBigInt(mark - basis, "unrealized.delta");
}

/**
 * Computes exact minor-unit market valuation for `quantity` at `unitPriceMinor`.
 */
export function computeMarkValueMinor(
  quantity: Qty,
  unitPriceMinor: bigint,
): bigint {
  if (typeof quantity !== "object" || typeof quantity.atoms !== "bigint") {
    throw new TypeError("quantity.atoms must be bigint");
  }
  if (quantity.atoms < 0n) {
    throw new ValidationError("quantity.atoms must be non-negative", {
      code: "INVALID_QUANTITY",
    });
  }
  if (
    typeof quantity.scale !== "number" ||
    !Number.isInteger(quantity.scale) ||
    quantity.scale < 0 ||
    quantity.scale > 18
  ) {
    throw new ValidationError("quantity.scale must be an integer between 0 and 18", {
      code: "INVALID_SCALE",
    });
  }
  assertPgBigInt(unitPriceMinor, "mark.unitPriceMinor");
  if (unitPriceMinor < 0n) {
    throw new ValidationError("unitPriceMinor must be non-negative", {
      code: "INVALID_MARK_PRICE",
    });
  }
  const scaleFactor = 10n ** BigInt(quantity.scale);
  return roundRatio(quantity.atoms * unitPriceMinor, scaleFactor);
}

/**
 * Validates and normalizes an ISO-3166 alpha-2 source country code (e.g. "US", "IE", "PL").
 */
export function assertIsoCountry(country: string): string {
  if (typeof country !== "string") {
    throw new ValidationError("Dividend country must be a 2-letter ISO-3166 string", {
      code: "INVALID_COUNTRY",
    });
  }
  const normalized = country.trim().toUpperCase();
  if (!ISO_COUNTRY_RE.test(normalized)) {
    throw new ValidationError(
      `Invalid ISO-3166 alpha-2 country code: "${country}"`,
      { code: "INVALID_COUNTRY", details: { country } },
    );
  }
  return normalized;
}

function getQueryClient(tx: Tx): SqlQueryClient {
  if (
    tx &&
    typeof tx === "object" &&
    "client" in tx &&
    tx.client &&
    typeof tx.client.query === "function"
  ) {
    return tx.client;
  }
  if (
    tx &&
    typeof tx === "object" &&
    "query" in tx &&
    typeof tx.query === "function"
  ) {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

function isPgErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function normalizeOptionalShortString(
  raw: string | null | undefined,
  maxLength: number,
  code: string,
  field: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ValidationError(`${field} must be a string or null`, { code });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${field} must be at most ${maxLength} characters`, {
      code,
    });
  }
  return trimmed;
}

function normalizeRatioOrNull(
  raw: Ratio | null | undefined,
  field: string,
): Ratio | null {
  if (raw === undefined || raw === null) return null;
  assertValidRatio(raw);
  if (raw.n <= 0n || raw.d <= 0n) {
    throw new ValidationError(`${field} numerator and denominator must be > 0`, {
      code: "INVALID_FX_RATE",
    });
  }
  if (
    raw.n.toString(10).length > MAX_PG_NUMERIC_DIGITS ||
    raw.d.toString(10).length > MAX_PG_NUMERIC_DIGITS
  ) {
    throw new ValidationError(`${field} exceeds numeric(78,0) precision limit`, {
      code: "INVALID_FX_RATE",
    });
  }
  return { n: raw.n, d: raw.d };
}

function normalizeProvenance(
  raw: DividendFxLegProvenance | null | undefined,
  field: string,
): DividendFxLegProvenance {
  if (!raw) {
    return { source: null, tableNumber: null, effectiveDay: null, rate: null };
  }
  return {
    source: normalizeOptionalShortString(
      raw.source,
      64,
      "INVALID_FX_SOURCE",
      `${field}.source`,
    ),
    tableNumber: normalizeOptionalShortString(
      raw.tableNumber,
      64,
      "INVALID_FX_TABLE_NUMBER",
      `${field}.tableNumber`,
    ),
    effectiveDay:
      raw.effectiveDay !== undefined && raw.effectiveDay !== null
        ? assertIsoDay(raw.effectiveDay)
        : null,
    rate: normalizeRatioOrNull(raw.rate, `${field}.rate`),
  };
}

function validateMoneyObject(raw: Money, field: string): Money {
  if (!raw || typeof raw !== "object" || typeof raw.minor !== "bigint") {
    throw new ValidationError(`${field} must be a Money object with bigint minor`, {
      code: "INVALID_MONEY",
    });
  }
  return {
    minor: assertPgBigInt(raw.minor, `${field}.minor`),
    currency: normalizeCurrency(raw.currency),
  };
}

function identityPlnProvenance(): DividendFxLegProvenance {
  return {
    source: "identity",
    tableNumber: null,
    effectiveDay: null,
    rate: { n: 1n, d: 1n },
  };
}

function emptyProvenance(): DividendFxLegProvenance {
  return {
    source: null,
    tableNumber: null,
    effectiveDay: null,
    rate: null,
  };
}

interface ResolvedLegPln {
  readonly pln: bigint | null;
  readonly fx: DividendFxLegProvenance;
}

function resolveDividendLegPln(params: {
  readonly amount: Money;
  readonly passedPln: bigint | null | undefined;
  readonly passedFx: DividendFxLegProvenance | null | undefined;
  readonly fxPending: boolean;
  readonly field: string;
}): ResolvedLegPln {
  if (params.amount.minor === 0n) {
    return {
      pln: params.passedPln ?? 0n,
      fx: params.passedFx
        ? normalizeProvenance(params.passedFx, `${params.field}Fx`)
        : emptyProvenance(),
    };
  }

  if (params.amount.currency === "PLN") {
    return {
      pln: params.passedPln ?? params.amount.minor,
      fx: params.passedFx
        ? normalizeProvenance(params.passedFx, `${params.field}Fx`)
        : identityPlnProvenance(),
    };
  }

  const fx = normalizeProvenance(params.passedFx, `${params.field}Fx`);
  if (params.passedPln === undefined || params.passedPln === null) {
    if (!params.fxPending) {
      throw new ValidationError(
        `Foreign dividend ${params.field} (${params.amount.currency}) requires resolved PLN tax valuation or fxPending=true`,
        { code: "FX_REQUIRED" },
      );
    }
    return { pln: null, fx };
  }

  const pln = assertPgBigInt(params.passedPln, `${params.field}Pln`);
  if (pln < 0n) {
    throw new ValidationError(`${params.field}Pln must be non-negative`, {
      code: "INVALID_MONEY",
    });
  }
  return { pln, fx };
}

interface DividendDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly portfolio_id: string;
  readonly instrument_id: string;
  readonly instrument_symbol: string;
  readonly instrument_isin: string | null;
  readonly instrument_mic: string | null;
  readonly instrument_name: string;
  readonly instrument_kind: InstrumentKind;
  readonly country: string;
  readonly ex_day: string | null;
  readonly pay_day: string;
  readonly withholding_tax_day: string;
  readonly fee_tax_day: string;
  readonly gross_minor: string;
  readonly gross_currency: string;
  readonly withheld_minor: string;
  readonly withheld_currency: string;
  readonly fee_minor: string;
  readonly fee_currency: string;
  readonly net_minor: string;
  readonly net_currency: string;
  readonly gross_pln: string | null;
  readonly withheld_pln: string | null;
  readonly fee_pln: string | null;
  readonly net_pln: string | null;
  readonly gross_fx_source: string | null;
  readonly gross_fx_table_number: string | null;
  readonly gross_fx_effective_day: string | null;
  readonly gross_fx_rate_n: string | null;
  readonly gross_fx_rate_d: string | null;
  readonly withheld_fx_source: string | null;
  readonly withheld_fx_table_number: string | null;
  readonly withheld_fx_effective_day: string | null;
  readonly withheld_fx_rate_n: string | null;
  readonly withheld_fx_rate_d: string | null;
  readonly fee_fx_source: string | null;
  readonly fee_fx_table_number: string | null;
  readonly fee_fx_effective_day: string | null;
  readonly fee_fx_rate_n: string | null;
  readonly fee_fx_rate_d: string | null;
  readonly calc_version: string;
  readonly fx_pending: boolean;
  readonly reinvest_trade_id: string | null;
  readonly reinvest_qty_atoms: string | null;
  readonly reinvest_qty_scale: number | null;
  readonly external_id: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

function mapRatioFromRow(
  n: string | null,
  d: string | null,
): Ratio | null {
  if (n === null || d === null) return null;
  return { n: BigInt(n), d: BigInt(d) };
}

function mapDividendRow(row: DividendDbRow): DividendRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    portfolioId: row.portfolio_id,
    instrumentId: row.instrument_id,
    instrumentSymbol: row.instrument_symbol,
    instrumentIsin: row.instrument_isin,
    instrumentMic: row.instrument_mic,
    instrumentName: row.instrument_name,
    instrumentKind: row.instrument_kind,
    country: row.country,
    exDay: row.ex_day ? assertIsoDay(String(row.ex_day).slice(0, 10)) : null,
    payDay: assertIsoDay(String(row.pay_day).slice(0, 10)),
    withholdingTaxDay: assertIsoDay(
      String(row.withholding_tax_day).slice(0, 10),
    ),
    feeTaxDay: assertIsoDay(String(row.fee_tax_day).slice(0, 10)),
    gross: {
      minor: BigInt(row.gross_minor),
      currency: normalizeCurrency(row.gross_currency),
    },
    withheld: {
      minor: BigInt(row.withheld_minor),
      currency: normalizeCurrency(row.withheld_currency),
    },
    fee: {
      minor: BigInt(row.fee_minor),
      currency: normalizeCurrency(row.fee_currency),
    },
    net: {
      minor: BigInt(row.net_minor),
      currency: normalizeCurrency(row.net_currency),
    },
    grossPln: row.gross_pln !== null ? BigInt(row.gross_pln) : null,
    withheldPln: row.withheld_pln !== null ? BigInt(row.withheld_pln) : null,
    feePln: row.fee_pln !== null ? BigInt(row.fee_pln) : null,
    netPln: row.net_pln !== null ? BigInt(row.net_pln) : null,
    grossFx: {
      source: row.gross_fx_source,
      tableNumber: row.gross_fx_table_number,
      effectiveDay: row.gross_fx_effective_day
        ? assertIsoDay(String(row.gross_fx_effective_day).slice(0, 10))
        : null,
      rate: mapRatioFromRow(row.gross_fx_rate_n, row.gross_fx_rate_d),
    },
    withheldFx: {
      source: row.withheld_fx_source,
      tableNumber: row.withheld_fx_table_number,
      effectiveDay: row.withheld_fx_effective_day
        ? assertIsoDay(String(row.withheld_fx_effective_day).slice(0, 10))
        : null,
      rate: mapRatioFromRow(row.withheld_fx_rate_n, row.withheld_fx_rate_d),
    },
    feeFx: {
      source: row.fee_fx_source,
      tableNumber: row.fee_fx_table_number,
      effectiveDay: row.fee_fx_effective_day
        ? assertIsoDay(String(row.fee_fx_effective_day).slice(0, 10))
        : null,
      rate: mapRatioFromRow(row.fee_fx_rate_n, row.fee_fx_rate_d),
    },
    calcVersion: row.calc_version,
    fxPending: Boolean(row.fx_pending),
    reinvestTradeId: row.reinvest_trade_id,
    reinvestQuantity:
      row.reinvest_qty_atoms !== null && row.reinvest_qty_scale !== null
        ? {
            atoms: BigInt(row.reinvest_qty_atoms),
            scale: Number(row.reinvest_qty_scale),
          }
        : null,
    externalId: row.external_id,
    notes: row.notes,
    createdAt: normalizeTradeInstant(row.created_at, "createdAt"),
    revision: BigInt(row.revision),
  };
}

const DIVIDEND_SELECT_SQL = `
  SELECT
    d.id,
    d.workspace_id,
    d.scope_id,
    d.owner_user_id,
    d.visibility,
    d.portfolio_id,
    d.instrument_id,
    i.symbol AS instrument_symbol,
    i.isin AS instrument_isin,
    i.mic AS instrument_mic,
    i.name AS instrument_name,
    i.kind AS instrument_kind,
    d.country,
    d.ex_day::text AS ex_day,
    d.pay_day::text AS pay_day,
    d.withholding_tax_day::text AS withholding_tax_day,
    d.fee_tax_day::text AS fee_tax_day,
    d.gross_minor::text AS gross_minor,
    d.gross_currency,
    d.withheld_minor::text AS withheld_minor,
    d.withheld_currency,
    d.fee_minor::text AS fee_minor,
    d.fee_currency,
    d.net_minor::text AS net_minor,
    d.net_currency,
    d.gross_pln::text AS gross_pln,
    d.withheld_pln::text AS withheld_pln,
    d.fee_pln::text AS fee_pln,
    d.net_pln::text AS net_pln,
    d.gross_fx_source,
    d.gross_fx_table_number,
    d.gross_fx_effective_day::text AS gross_fx_effective_day,
    d.gross_fx_rate_n::text AS gross_fx_rate_n,
    d.gross_fx_rate_d::text AS gross_fx_rate_d,
    d.withheld_fx_source,
    d.withheld_fx_table_number,
    d.withheld_fx_effective_day::text AS withheld_fx_effective_day,
    d.withheld_fx_rate_n::text AS withheld_fx_rate_n,
    d.withheld_fx_rate_d::text AS withheld_fx_rate_d,
    d.fee_fx_source,
    d.fee_fx_table_number,
    d.fee_fx_effective_day::text AS fee_fx_effective_day,
    d.fee_fx_rate_n::text AS fee_fx_rate_n,
    d.fee_fx_rate_d::text AS fee_fx_rate_d,
    d.calc_version,
    d.fx_pending,
    d.reinvest_trade_id,
    rt.qty_atoms::text AS reinvest_qty_atoms,
    rt.qty_scale AS reinvest_qty_scale,
    d.external_id,
    d.notes,
    d.created_at,
    d.revision::text AS revision
  FROM public.dividends AS d
  JOIN public.instruments AS i ON i.id = d.instrument_id
  LEFT JOIN public.trades AS rt ON rt.id = d.reinvest_trade_id
`;

/**
 * Records an immutable dividend & foreign withholding event under `FOR UPDATE`
 * portfolio lock, optionally creating a linked `buy` trade atomically (DRIP).
 */
export async function recordDividend(
  tx: Tx,
  input: RecordDividendInput,
  options: RecordDividendOptions = {},
): Promise<DividendRecord> {
  if (options.requireModuleEnabled) {
    const isEnabled = await enabled(tx, "investments_net_worth");
    if (!isEnabled) {
      throw new ForbiddenError(
        "Module 'investments_net_worth' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  if (!input || typeof input !== "object") {
    throw new ValidationError("Dividend input must be an object", {
      code: "INVALID_DIVIDEND",
    });
  }
  if (!isUuid(input.portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }
  let explicitId: Id | null = null;
  if (input.id !== undefined) {
    if (!isUuid(input.id)) {
      throw new ValidationError("Invalid dividend id: expected UUID", {
        code: "INVALID_DIVIDEND_ID",
      });
    }
    explicitId = input.id;
  }

  const country = assertIsoCountry(input.country);
  const payDay = assertIsoDay(input.payDay);
  const exDay =
    input.exDay !== undefined && input.exDay !== null
      ? assertIsoDay(input.exDay)
      : null;
  const withholdingTaxDay =
    input.withholdingTaxDay !== undefined && input.withholdingTaxDay !== null
      ? assertIsoDay(input.withholdingTaxDay)
      : payDay;
  const feeTaxDay =
    input.feeTaxDay !== undefined && input.feeTaxDay !== null
      ? assertIsoDay(input.feeTaxDay)
      : payDay;

  const gross = validateMoneyObject(input.gross, "gross");
  if (gross.minor <= 0n) {
    throw new ValidationError("Dividend gross must be strictly positive", {
      code: "INVALID_DIVIDEND_AMOUNT",
    });
  }

  const rawWithheld =
    input.withheld !== undefined && input.withheld !== null
      ? validateMoneyObject(input.withheld, "withheld")
      : { minor: 0n, currency: gross.currency };
  const rawFee =
    input.fee !== undefined && input.fee !== null
      ? validateMoneyObject(input.fee, "fee")
      : { minor: 0n, currency: gross.currency };

  if (rawWithheld.minor > 0n && rawWithheld.currency !== gross.currency) {
    throw new ValidationError(
      `Withholding tax currency (${rawWithheld.currency}) must match gross currency (${gross.currency})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  if (rawFee.minor > 0n && rawFee.currency !== gross.currency) {
    throw new ValidationError(
      `Dividend fee currency (${rawFee.currency}) must match gross currency (${gross.currency})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }

  const withheld: Money = {
    minor: rawWithheld.minor,
    currency: rawWithheld.minor === 0n ? gross.currency : rawWithheld.currency,
  };
  const fee: Money = {
    minor: rawFee.minor,
    currency: rawFee.minor === 0n ? gross.currency : rawFee.currency,
  };
  const computed = dividend(gross.minor, withheld.minor, fee.minor);
  const net: Money = { minor: computed.net, currency: gross.currency };

  const externalId = normalizeOptionalShortString(
    input.externalId,
    MAX_EXTERNAL_ID_LENGTH,
    "INVALID_EXTERNAL_ID",
    "externalId",
  );
  if (externalId) {
    assertNoCardSecretsInText(externalId, "externalId");
  }

  let notes: string | null = null;
  if (input.notes !== undefined && input.notes !== null) {
    if (typeof input.notes !== "string") {
      throw new ValidationError("notes must be a string or null", {
        code: "INVALID_NOTES",
      });
    }
    const trimmed = input.notes.trim();
    if (trimmed.length > MAX_NOTES_LENGTH) {
      throw new ValidationError(
        `notes must be at most ${MAX_NOTES_LENGTH} characters`,
        { code: "INVALID_NOTES" },
      );
    }
    if (trimmed.length > 0) {
      assertNoCardSecretsInText(trimmed, "notes");
      notes = trimmed;
    }
  }

  const calcVersion =
    normalizeOptionalShortString(
      input.calcVersion,
      64,
      "INVALID_CALC_VERSION",
      "calcVersion",
    ) ?? DEFAULT_DIVIDEND_CALC_VERSION;

  const fxPending = Boolean(input.fxPending);
  const resolvedGross = resolveDividendLegPln({
    amount: gross,
    passedPln: input.grossPln,
    passedFx: input.grossFx,
    fxPending,
    field: "gross",
  });
  const resolvedWithheld = resolveDividendLegPln({
    amount: withheld,
    passedPln: input.withheldPln,
    passedFx: input.withheldFx,
    fxPending,
    field: "withheld",
  });
  const resolvedFee = resolveDividendLegPln({
    amount: fee,
    passedPln: input.feePln,
    passedFx: input.feeFx,
    fxPending,
    field: "fee",
  });

  let netPln: bigint | null = null;
  if (!fxPending) {
    if (
      resolvedGross.pln === null ||
      resolvedWithheld.pln === null ||
      resolvedFee.pln === null
    ) {
      throw new ValidationError(
        "Resolved PLN legs are required when fxPending is false",
        { code: "FX_REQUIRED" },
      );
    }
    const expectedNetPln = assertPgBigInt(
      resolvedGross.pln - resolvedWithheld.pln - resolvedFee.pln,
      "dividend.netPln",
    );
    if (input.netPln !== undefined && input.netPln !== null) {
      const provided = assertPgBigInt(input.netPln, "dividend.netPln");
      if (provided !== expectedNetPln) {
        throw new ValidationError(
          "Provided netPln does not match grossPln - withheldPln - feePln",
          { code: "INVALID_DIVIDEND_AMOUNT" },
        );
      }
    }
    netPln = expectedNetPln;
  }

  const client = getQueryClient(tx);

  // 1. Lock parent portfolio FOR UPDATE (same lock hierarchy as trades.ts)
  const portRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, settlement_account_id, archived_at
     FROM public.portfolios
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [input.portfolioId],
  );
  const portfolioRow = portRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        settlement_account_id: string | null;
        archived_at: Date | string | null;
      }
    | undefined;
  if (!portfolioRow) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (portfolioRow.archived_at !== null) {
    throw new ConflictError("Cannot record dividend on an archived portfolio", {
      code: "PORTFOLIO_ARCHIVED",
    });
  }

  // 2. Resolve or upsert instrument
  let resolvedInstrument: InstrumentRecord;
  if (typeof input.instrument === "string") {
    resolvedInstrument = await getInstrument(tx, input.instrument);
  } else if (input.instrument && typeof input.instrument === "object") {
    resolvedInstrument = await upsertInstrument(tx, input.instrument);
  } else {
    throw new ValidationError("instrument must be a UUID or InstrumentSpec", {
      code: "INVALID_INSTRUMENT",
    });
  }

  // Normalize optional DRIP reinvest payload up-front so idempotency checks & trade insert match strictly
  let normalizedReinvest: {
    readonly scaledQtyAtoms: bigint;
    readonly qtyScale: number;
    readonly gross: Money;
    readonly fee: Money | null;
    readonly occurredAt: Instant;
    readonly taxDay: Day;
    readonly sequence: number;
    readonly externalId: string | null;
    readonly settlementAccountId: Id | null | undefined;
    readonly postCashMovement: boolean;
    readonly fxQuote?: Quote;
  } | null = null;

  if (input.reinvest !== undefined && input.reinvest !== null) {
    const rawQty = input.reinvest.quantity;
    if (
      !rawQty ||
      typeof rawQty.atoms !== "bigint" ||
      !Number.isInteger(rawQty.scale) ||
      rawQty.scale < 0 ||
      rawQty.scale > resolvedInstrument.scale ||
      rawQty.atoms <= 0n
    ) {
      throw new ValidationError(
        `Invalid reinvest quantity for instrument scale ${resolvedInstrument.scale}`,
        { code: "INVALID_QUANTITY" },
      );
    }
    const deltaScale = resolvedInstrument.scale - rawQty.scale;
    const scaledQtyAtoms =
      deltaScale === 0 ? rawQty.atoms : rawQty.atoms * 10n ** BigInt(deltaScale);
    const reinvestGross =
      input.reinvest.gross !== undefined
        ? validateMoneyObject(input.reinvest.gross, "reinvest.gross")
        : net;
    const reinvestFee =
      input.reinvest.fee !== undefined && input.reinvest.fee !== null
        ? validateMoneyObject(input.reinvest.fee, "reinvest.fee")
        : null;
    const reinvestOccurredAt = normalizeTradeInstant(
      input.reinvest.occurredAt ?? `${payDay}T12:00:00.000Z`,
      "reinvest.occurredAt",
    );
    const reinvestTaxDay = assertIsoDay(input.reinvest.taxDay ?? payDay);
    const reinvestSequence = input.reinvest.sequence ?? 0;

    let reinvestExternalId: string | null = null;
    if (input.reinvest.externalId !== undefined) {
      reinvestExternalId = normalizeOptionalShortString(
        input.reinvest.externalId,
        MAX_EXTERNAL_ID_LENGTH,
        "INVALID_EXTERNAL_ID",
        "reinvest.externalId",
      );
    } else if (externalId !== null) {
      const candidate = `${externalId}:reinvest`;
      if (candidate.length <= MAX_EXTERNAL_ID_LENGTH) {
        reinvestExternalId = candidate;
      }
    }

    normalizedReinvest = {
      scaledQtyAtoms,
      qtyScale: resolvedInstrument.scale,
      gross: reinvestGross,
      fee: reinvestFee,
      occurredAt: reinvestOccurredAt,
      taxDay: reinvestTaxDay,
      sequence: reinvestSequence,
      externalId: reinvestExternalId,
      settlementAccountId: input.reinvest.settlementAccountId,
      postCashMovement: Boolean(input.reinvest.postCashMovement),
      ...(input.reinvest.fxQuote !== undefined
        ? { fxQuote: input.reinvest.fxQuote }
        : {}),
    };
  }

  // 3. Idempotent externalId check
  if (externalId !== null) {
    const existingRes = await client.query(
      `${DIVIDEND_SELECT_SQL}
       WHERE d.workspace_id = $1::uuid
         AND d.scope_id = $2::uuid
         AND d.portfolio_id = $3::uuid
         AND d.external_id = $4::text
       LIMIT 1`,
      [
        portfolioRow.workspace_id,
        portfolioRow.scope_id,
        portfolioRow.id,
        externalId,
      ],
    );
    const existing = existingRes.rows[0] as DividendDbRow | undefined;
    if (existing) {
      const mapped = mapDividendRow(existing);
      let matches =
        mapped.instrumentId === resolvedInstrument.id &&
        mapped.country === country &&
        mapped.payDay === payDay &&
        mapped.withholdingTaxDay === withholdingTaxDay &&
        mapped.feeTaxDay === feeTaxDay &&
        mapped.exDay === exDay &&
        mapped.gross.minor === gross.minor &&
        mapped.gross.currency === gross.currency &&
        mapped.withheld.minor === withheld.minor &&
        (withheld.minor === 0n || mapped.withheld.currency === withheld.currency) &&
        mapped.fee.minor === fee.minor &&
        (fee.minor === 0n || mapped.fee.currency === fee.currency) &&
        (mapped.reinvestTradeId !== null) === (normalizedReinvest !== null);

      if (
        matches &&
        normalizedReinvest !== null &&
        mapped.reinvestTradeId !== null
      ) {
        const tradeRes = await client.query(
          `SELECT occurred_at, sequence, tax_day::text AS tax_day,
                  qty_atoms::text AS qty_atoms, qty_scale,
                  gross_minor::text AS gross_minor, gross_currency,
                  fee_minor::text AS fee_minor, fee_currency,
                  external_id, settlement_account_id, linked_transaction_id, cash_posted
           FROM public.trades
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           LIMIT 1`,
          [portfolioRow.workspace_id, portfolioRow.scope_id, mapped.reinvestTradeId],
        );
        const rt = tradeRes.rows[0] as
          | {
              occurred_at: Date | string;
              sequence: number;
              tax_day: string;
              qty_atoms: string | null;
              qty_scale: number | null;
              gross_minor: string | null;
              gross_currency: string | null;
              fee_minor: string;
              fee_currency: string | null;
              external_id: string | null;
              settlement_account_id: string | null;
              linked_transaction_id: string | null;
              cash_posted: boolean;
            }
          | undefined;
        const expectedSettlementAccId =
          normalizedReinvest.settlementAccountId ??
          portfolioRow.settlement_account_id ??
          null;
        const expectedFeeMinor = normalizedReinvest.fee?.minor ?? 0n;
        matches =
          Boolean(rt) &&
          rt!.qty_atoms !== null &&
          BigInt(rt!.qty_atoms) === normalizedReinvest.scaledQtyAtoms &&
          Number(rt!.qty_scale) === normalizedReinvest.qtyScale &&
          rt!.gross_minor !== null &&
          BigInt(rt!.gross_minor) === normalizedReinvest.gross.minor &&
          rt!.gross_currency === normalizedReinvest.gross.currency &&
          BigInt(rt!.fee_minor) === expectedFeeMinor &&
          (expectedFeeMinor === 0n ||
            rt!.fee_currency === normalizedReinvest.fee!.currency) &&
          normalizeTradeInstant(rt!.occurred_at, "reinvest.occurredAt") ===
            normalizedReinvest.occurredAt &&
          assertIsoDay(String(rt!.tax_day).slice(0, 10)) ===
            normalizedReinvest.taxDay &&
          Number(rt!.sequence) === normalizedReinvest.sequence &&
          rt!.settlement_account_id === expectedSettlementAccId &&
          Boolean(rt!.cash_posted || rt!.linked_transaction_id !== null) ===
            normalizedReinvest.postCashMovement &&
          rt!.external_id === normalizedReinvest.externalId;
      }

      if (matches) {
        return mapped;
      }
      throw new ConflictError(
        "externalId is already used by a different dividend in this portfolio",
        { code: "DUPLICATE_EXTERNAL_ID" },
      );
    }
  }

  // 4. Optional DRIP Reinvest -> atomically record linked `buy` trade
  let reinvestTradeId: Id | null = null;
  if (normalizedReinvest !== null) {
    reinvestTradeId = await record(tx, {
      portfolioId: portfolioRow.id,
      instrument: resolvedInstrument.id,
      kind: "buy",
      occurredAt: normalizedReinvest.occurredAt,
      sequence: normalizedReinvest.sequence,
      taxDay: normalizedReinvest.taxDay,
      quantity: {
        atoms: normalizedReinvest.scaledQtyAtoms,
        scale: normalizedReinvest.qtyScale,
      },
      gross: normalizedReinvest.gross,
      fee: normalizedReinvest.fee,
      ...(normalizedReinvest.externalId !== null
        ? { externalId: normalizedReinvest.externalId }
        : {}),
      ...(normalizedReinvest.settlementAccountId !== undefined
        ? { settlementAccountId: normalizedReinvest.settlementAccountId }
        : {}),
      postCashMovement: normalizedReinvest.postCashMovement,
      ...(normalizedReinvest.fxQuote !== undefined
        ? { fxQuote: normalizedReinvest.fxQuote }
        : {}),
    });
  }

  // 5. Insert immutable dividend record
  const dividendId = explicitId ?? globalThis.crypto.randomUUID();
  try {
    await client.query(
      `INSERT INTO public.dividends (
         id, workspace_id, scope_id, owner_user_id, visibility,
         portfolio_id, instrument_id, country,
         ex_day, pay_day, withholding_tax_day, fee_tax_day,
         gross_minor, gross_currency,
         withheld_minor, withheld_currency,
         fee_minor, fee_currency,
         net_minor, net_currency,
         gross_pln, withheld_pln, fee_pln, net_pln,
         gross_fx_source, gross_fx_table_number, gross_fx_effective_day, gross_fx_rate_n, gross_fx_rate_d,
         withheld_fx_source, withheld_fx_table_number, withheld_fx_effective_day, withheld_fx_rate_n, withheld_fx_rate_d,
         fee_fx_source, fee_fx_table_number, fee_fx_effective_day, fee_fx_rate_n, fee_fx_rate_d,
         calc_version, fx_pending, reinvest_trade_id, external_id, notes
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
         $6::uuid, $7::uuid, $8::text,
         $9::date, $10::date, $11::date, $12::date,
         $13::bigint, $14::text,
         $15::bigint, $16::text,
         $17::bigint, $18::text,
         $19::bigint, $20::text,
         $21::bigint, $22::bigint, $23::bigint, $24::bigint,
         $25::text, $26::text, $27::date, $28::numeric(78,0), $29::numeric(78,0),
         $30::text, $31::text, $32::date, $33::numeric(78,0), $34::numeric(78,0),
         $35::text, $36::text, $37::date, $38::numeric(78,0), $39::numeric(78,0),
         $40::text, $41::boolean, $42::uuid, $43::text, $44::text
       )`,
      [
        dividendId,
        portfolioRow.workspace_id,
        portfolioRow.scope_id,
        portfolioRow.owner_user_id,
        portfolioRow.visibility,
        portfolioRow.id,
        resolvedInstrument.id,
        country,
        exDay,
        payDay,
        withholdingTaxDay,
        feeTaxDay,
        gross.minor.toString(10),
        gross.currency,
        withheld.minor.toString(10),
        withheld.currency,
        fee.minor.toString(10),
        fee.currency,
        net.minor.toString(10),
        net.currency,
        resolvedGross.pln !== null ? resolvedGross.pln.toString(10) : null,
        resolvedWithheld.pln !== null
          ? resolvedWithheld.pln.toString(10)
          : null,
        resolvedFee.pln !== null ? resolvedFee.pln.toString(10) : null,
        netPln !== null ? netPln.toString(10) : null,
        resolvedGross.fx.source,
        resolvedGross.fx.tableNumber,
        resolvedGross.fx.effectiveDay,
        resolvedGross.fx.rate ? resolvedGross.fx.rate.n.toString(10) : null,
        resolvedGross.fx.rate ? resolvedGross.fx.rate.d.toString(10) : null,
        resolvedWithheld.fx.source,
        resolvedWithheld.fx.tableNumber,
        resolvedWithheld.fx.effectiveDay,
        resolvedWithheld.fx.rate
          ? resolvedWithheld.fx.rate.n.toString(10)
          : null,
        resolvedWithheld.fx.rate
          ? resolvedWithheld.fx.rate.d.toString(10)
          : null,
        resolvedFee.fx.source,
        resolvedFee.fx.tableNumber,
        resolvedFee.fx.effectiveDay,
        resolvedFee.fx.rate ? resolvedFee.fx.rate.n.toString(10) : null,
        resolvedFee.fx.rate ? resolvedFee.fx.rate.d.toString(10) : null,
        calcVersion,
        fxPending,
        reinvestTradeId,
        externalId,
        notes,
      ],
    );
  } catch (err) {
    if (isPgErrorCode(err, "23505")) {
      throw new ConflictError("Duplicate dividend id or externalId", {
        code: "DIVIDEND_CONFLICT",
        cause: err,
      });
    }
    throw err;
  }

  return getDividend(tx, dividendId);
}

/**
 * Fetches a single visible dividend record by ID.
 */
export async function getDividend(tx: Tx, dividendId: Id): Promise<DividendRecord> {
  if (!isUuid(dividendId)) {
    throw new ValidationError("Invalid dividendId: expected UUID", {
      code: "INVALID_DIVIDEND_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `${DIVIDEND_SELECT_SQL}
     WHERE d.id = $1::uuid
     LIMIT 1`,
    [dividendId],
  );
  const row = res.rows[0] as DividendDbRow | undefined;
  if (!row) {
    throw new NotFoundError("Dividend not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapDividendRow(row);
}

/**
 * Lists all visible dividends for a portfolio ordered deterministically by
 * `(pay_day DESC, created_at DESC, id DESC)`.
 */
export async function listPortfolioDividends(
  tx: Tx,
  portfolioId: Id,
): Promise<DividendRecord[]> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }
  const client = getQueryClient(tx);
  const portRes = await client.query(
    `SELECT id FROM public.portfolios WHERE id = $1::uuid LIMIT 1`,
    [portfolioId],
  );
  if (portRes.rows.length === 0) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const res = await client.query(
    `${DIVIDEND_SELECT_SQL}
     WHERE d.portfolio_id = $1::uuid
     ORDER BY d.pay_day DESC, d.created_at DESC, d.id DESC`,
    [portfolioId],
  );
  return (res.rows as unknown as DividendDbRow[]).map(mapDividendRow);
}

/**
 * Summarizes dividend records into native currency totals and strictly blocked
 * or ready Polish Tax FX totals in PLN grosze.
 */
export function summarizeDividends(
  dividends: readonly DividendRecord[],
): DividendsBucketSummary {
  let reinvestedCount = 0;
  let fxPendingCount = 0;
  let grossPln = 0n;
  let withheldPln = 0n;
  let feePln = 0n;
  let netPln = 0n;

  const byCcyMap = new Map<
    SupportedCurrency,
    {
      grossMinor: bigint;
      withheldMinor: bigint;
      feeMinor: bigint;
      netMinor: bigint;
    }
  >();

  for (const div of dividends) {
    if (div.reinvestTradeId !== null) {
      reinvestedCount += 1;
    }
    const ccy = normalizeCurrency(div.gross.currency);
    const prev = byCcyMap.get(ccy) ?? {
      grossMinor: 0n,
      withheldMinor: 0n,
      feeMinor: 0n,
      netMinor: 0n,
    };
    byCcyMap.set(ccy, {
      grossMinor: assertPgBigInt(
        prev.grossMinor + div.gross.minor,
        "dividend.grossMinor",
      ),
      withheldMinor: assertPgBigInt(
        prev.withheldMinor + div.withheld.minor,
        "dividend.withheldMinor",
      ),
      feeMinor: assertPgBigInt(prev.feeMinor + div.fee.minor, "dividend.feeMinor"),
      netMinor: assertPgBigInt(prev.netMinor + div.net.minor, "dividend.netMinor"),
    });

    if (
      div.fxPending ||
      div.grossPln === null ||
      div.withheldPln === null ||
      div.feePln === null ||
      div.netPln === null
    ) {
      fxPendingCount += 1;
      continue;
    }

    grossPln = assertPgBigInt(grossPln + div.grossPln, "dividends.grossPln");
    withheldPln = assertPgBigInt(
      withheldPln + div.withheldPln,
      "dividends.withheldPln",
    );
    feePln = assertPgBigInt(feePln + div.feePln, "dividends.feePln");
    netPln = assertPgBigInt(netPln + div.netPln, "dividends.netPln");
  }

  const finalTaxBlocked = fxPendingCount > 0;
  const byCurrency: DividendCurrencyTotals[] = [...byCcyMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, totals]) => ({
      currency,
      ...totals,
    }));

  return {
    fxMode: "tax",
    count: dividends.length,
    reinvestedCount,
    finalTaxBlocked,
    fxPendingCount,
    grossPln: finalTaxBlocked ? null : grossPln,
    withheldPln: finalTaxBlocked ? null : withheldPln,
    feePln: finalTaxBlocked ? null : feePln,
    netPln: finalTaxBlocked ? null : netPln,
    byCurrency,
  };
}

/**
 * Builds the 4 strictly separated portfolio P&L buckets:
 * 1) `realized` (FIFO sales, Tax FX)
 * 2) `unrealized` (open market change `unrealized(mark, basis)`, Live/Mark FX)
 * 3) `dividends` (Tax FX separated from sales and fees)
 * 4) `fees` (standalone fees separated from embedded buy/sell/dividend fees)
 */
export function summarizePortfolioPnl(params: {
  readonly realized: RealizedBucketInput;
  readonly unrealized: UnrealizedBucketInput;
  readonly dividends: DividendsBucketSummary;
  readonly fees: FeesBucketInput;
}): PortfolioPnlBreakdown {
  const unrealizedDelta =
    params.unrealized.markPln !== null && params.unrealized.basisPln !== null
      ? unrealized(params.unrealized.markPln, params.unrealized.basisPln)
      : null;

  const feesBlocked =
    params.fees.finalTaxBlocked ||
    params.dividends.finalTaxBlocked ||
    params.fees.standaloneFeesPln === null ||
    params.fees.buyFeesPln === null ||
    params.fees.sellFeesPln === null ||
    params.dividends.feePln === null;

  const totalFeesPln = feesBlocked
    ? null
    : assertPgBigInt(
        params.fees.standaloneFeesPln! +
          params.fees.buyFeesPln! +
          params.fees.sellFeesPln! +
          params.dividends.feePln!,
        "fees.totalPln",
      );

  return {
    realized: {
      fxMode: "tax",
      ...params.realized,
    },
    unrealized: {
      fxMode: "live",
      ...params.unrealized,
      deltaPln: unrealizedDelta,
    },
    dividends: params.dividends,
    fees: {
      fxMode: "tax",
      finalTaxBlocked: feesBlocked,
      standaloneFeesPln: params.fees.standaloneFeesPln,
      buyFeesPln: params.fees.buyFeesPln,
      sellFeesPln: params.fees.sellFeesPln,
      dividendFeesPln: params.dividends.feePln,
      totalPln: totalFeesPln,
    },
  };
}
