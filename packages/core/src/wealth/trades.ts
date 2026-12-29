import { assertNoCardSecretsInText } from "../cardSecrets.js";
import { assertTransactionCanBeVoidedInTx, post } from "../ledger.js";
import { enabled, type ModuleTx, type SqlQueryClient } from "../modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  normalizeCurrency,
  reducePositiveRatio,
  type SupportedCurrency,
} from "../money.js";
import {
  CONTRIBUTION_PARTIES,
  type ContributionParty,
  isContributionParty,
  type Quote,
} from "../ports.js";
import {
  ConflictError,
  type Ctx,
  type Currency,
  type Day,
  ForbiddenError,
  type Id,
  type Instant,
  isUuid,
  isVisibility,
  type Money,
  NotFoundError,
  type Qty,
  type Ratio,
  type Scope,
  ValidationError,
  type Visibility,
} from "../types.js";

export type Tx = ModuleTx;

export const PORTFOLIO_TAX_WRAPPERS = [
  "taxable",
  "ike",
  "ikze",
  "oipe",
  "ppe",
  "ppk",
  "oki",
  "other",
] as const;
export type PortfolioTaxWrapper = (typeof PORTFOLIO_TAX_WRAPPERS)[number];

export const PORTFOLIO_ASSET_CLASSES = [
  "mixed",
  "equity",
  "etf",
  "fund",
  "bond",
  "crypto",
  "metal",
] as const;
export type PortfolioAssetClass = (typeof PORTFOLIO_ASSET_CLASSES)[number];

export const INSTRUMENT_KINDS = [
  "equity",
  "etf",
  "fund",
  "bond",
  "crypto",
  "metal",
  "other",
] as const;
export type InstrumentKind = (typeof INSTRUMENT_KINDS)[number];

export const TRADE_KINDS = [
  "buy",
  "sell",
  "split",
  "fee",
  "dividend",
  "deposit",
  "withdrawal",
] as const;
export type TradeKind = (typeof TRADE_KINDS)[number];

export const TRADE_STATUSES = ["active", "superseded", "voided"] as const;
export type TradeStatus = (typeof TRADE_STATUSES)[number];

export const CONTRIBUTION_KINDS = [
  "ike",
  "ikze",
  "oipe",
  "ppe",
  "ppk",
] as const;
export type ContributionKind = (typeof CONTRIBUTION_KINDS)[number];

export { CONTRIBUTION_PARTIES, type ContributionParty, isContributionParty };

export const DEFAULT_INSTRUMENT_SCALE = 8;
export const MAX_INSTRUMENT_SCALE = 18;
const MAX_PG_NUMERIC_DIGITS = 78;
const MAX_SEQUENCE_INT = 2147483647;

const PORTFOLIO_TAX_WRAPPER_SET: ReadonlySet<string> = new Set(
  PORTFOLIO_TAX_WRAPPERS,
);
const PORTFOLIO_ASSET_CLASS_SET: ReadonlySet<string> = new Set(
  PORTFOLIO_ASSET_CLASSES,
);
const INSTRUMENT_KIND_SET: ReadonlySet<string> = new Set(INSTRUMENT_KINDS);
const TRADE_KIND_SET: ReadonlySet<string> = new Set(TRADE_KINDS);
const TRADE_STATUS_SET: ReadonlySet<string> = new Set(TRADE_STATUSES);
const CONTRIBUTION_KIND_SET: ReadonlySet<string> = new Set(CONTRIBUTION_KINDS);

export function isPortfolioTaxWrapper(
  value: unknown,
): value is PortfolioTaxWrapper {
  return typeof value === "string" && PORTFOLIO_TAX_WRAPPER_SET.has(value);
}

export function isPortfolioAssetClass(
  value: unknown,
): value is PortfolioAssetClass {
  return typeof value === "string" && PORTFOLIO_ASSET_CLASS_SET.has(value);
}

export function isInstrumentKind(value: unknown): value is InstrumentKind {
  return typeof value === "string" && INSTRUMENT_KIND_SET.has(value);
}

export function isTradeKind(value: unknown): value is TradeKind {
  return typeof value === "string" && TRADE_KIND_SET.has(value);
}

export function isTradeStatus(value: unknown): value is TradeStatus {
  return typeof value === "string" && TRADE_STATUS_SET.has(value);
}

export function isContributionKind(value: unknown): value is ContributionKind {
  return typeof value === "string" && CONTRIBUTION_KIND_SET.has(value);
}

export interface InstrumentSpec {
  readonly id?: Id;
  readonly isin?: string | null;
  readonly mic?: string | null;
  readonly symbol: string;
  readonly name?: string;
  readonly kind?: InstrumentKind;
  readonly currency: Currency;
  readonly scale?: number;
}

export interface InstrumentRecord {
  readonly id: Id;
  readonly isin: string | null;
  readonly mic: string | null;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: SupportedCurrency;
  readonly scale: number;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
}

export interface CreatePortfolioInput {
  readonly name: string;
  readonly taxWrapper?: PortfolioTaxWrapper;
  readonly assetClass?: PortfolioAssetClass;
  readonly currency: Currency;
  readonly brokerName?: string | null;
  readonly settlementAccountId?: Id | null;
  readonly visibility?: Visibility;
  readonly notes?: string | null;
}

export interface UpdatePortfolioInput {
  readonly expectedRevision: bigint;
  readonly name?: string;
  readonly taxWrapper?: PortfolioTaxWrapper;
  readonly assetClass?: PortfolioAssetClass;
  readonly brokerName?: string | null;
  readonly settlementAccountId?: Id | null;
  readonly notes?: string | null;
  readonly archived?: boolean;
}

export interface PortfolioRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly taxWrapper: PortfolioTaxWrapper;
  readonly assetClass: PortfolioAssetClass;
  readonly currency: SupportedCurrency;
  readonly brokerName: string | null;
  readonly settlementAccountId: Id | null;
  readonly notes: string | null;
  readonly archivedAt: Instant | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly revision: bigint;
}

export type InstrumentRef = Id | InstrumentSpec;

export interface Trade {
  readonly id?: Id;
  readonly portfolioId: Id;
  readonly instrument?: InstrumentRef | null;
  readonly kind: TradeKind;
  readonly occurredAt: Instant;
  readonly sequence?: number;
  readonly taxDay: Day;
  readonly quantity?: Qty | null;
  readonly gross?: Money | null;
  readonly fee?: Money | null;
  readonly splitRatio?: Ratio | null;
  readonly externalId?: string | null;
  readonly settlementAccountId?: Id | null;
  readonly linkedTransactionId?: Id | null;
  readonly postCashMovement?: boolean;
  readonly fxQuote?: Quote;
  readonly supersedesTradeId?: Id | null;
  readonly version?: number;
}

export interface TradeRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly portfolioId: Id;
  readonly instrumentId: Id | null;
  readonly instrumentSymbol: string | null;
  readonly instrumentIsin: string | null;
  readonly instrumentMic: string | null;
  readonly instrumentName: string | null;
  readonly instrumentKind: InstrumentKind | null;
  readonly kind: TradeKind;
  readonly occurredAt: Instant;
  readonly sequence: number;
  readonly taxDay: Day;
  readonly quantity: Qty | null;
  readonly gross: Money | null;
  readonly fee: Money | null;
  readonly splitRatio: Ratio | null;
  readonly externalId: string | null;
  readonly settlementAccountId: Id | null;
  readonly linkedTransactionId: Id | null;
  readonly cashPosted: boolean;
  readonly status: TradeStatus;
  readonly version: number;
  readonly supersedesTradeId: Id | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface PortfolioPositionRecord {
  readonly portfolioId: Id;
  readonly instrument: InstrumentRecord;
  readonly quantity: Qty;
}

export interface RecordTradeOptions {
  readonly requireModuleEnabled?: boolean;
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
  if (tx && typeof tx === "object" && "query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

export function normalizeTradeInstant(value: unknown, field = "timestamp"): Instant {
  return toIsoInstant(value, field);
}

const ISO_SUB_MS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.(\d+))?/;

function parseInstantSubMsMicro(iso: string): number {
  const match = ISO_SUB_MS_RE.exec(iso.trim());
  const frac = match?.[1];
  if (!frac || frac.length <= 3) return 0;
  return Number.parseInt(frac.slice(3, 9).padEnd(6, "0"), 10);
}

export interface TradeOrderKey {
  readonly occurredAt: Instant;
  readonly sequence?: number;
  readonly id?: Id;
}

/**
 * Canonical deterministic ordering `(occurredAt ASC, sequence ASC, id ASC)`
 * with sub-millisecond tie-breaking matching PostgreSQL `timestamptz`.
 */
export function compareTradeOrder(a: TradeOrderKey, b: TradeOrderKey): number {
  const msA = Date.parse(a.occurredAt);
  const msB = Date.parse(b.occurredAt);
  if (Number.isNaN(msA)) {
    throw new ValidationError(`Invalid occurredAt timestamp: "${a.occurredAt}"`, {
      code: "INVALID_INSTANT",
    });
  }
  if (Number.isNaN(msB)) {
    throw new ValidationError(`Invalid occurredAt timestamp: "${b.occurredAt}"`, {
      code: "INVALID_INSTANT",
    });
  }
  if (msA !== msB) return msA - msB;

  const subA = parseInstantSubMsMicro(a.occurredAt);
  const subB = parseInstantSubMsMicro(b.occurredAt);
  if (subA !== subB) return subA - subB;

  const seqA = a.sequence ?? 0;
  const seqB = b.sequence ?? 0;
  if (seqA !== seqB) return seqA - seqB;

  const idA = a.id ?? "";
  const idB = b.id ?? "";
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function toIsoInstant(value: unknown, field = "timestamp"): Instant {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new ValidationError(`Invalid ${field} value`, {
        code: "INVALID_INSTANT",
      });
    }
    return value.toISOString();
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a valid ISO-8601 timestamp`, {
      code: "INVALID_INSTANT",
    });
  }
  const parsed = new Date(value.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Invalid ${field} timestamp: "${value}"`, {
      code: "INVALID_INSTANT",
    });
  }
  return parsed.toISOString();
}

function assertScale(scale: number, context = "scale"): number {
  if (
    typeof scale !== "number" ||
    !Number.isInteger(scale) ||
    scale < 0 ||
    scale > MAX_INSTRUMENT_SCALE
  ) {
    throw new ValidationError(
      `${context} must be an integer between 0 and ${MAX_INSTRUMENT_SCALE}`,
      { code: "INVALID_SCALE" },
    );
  }
  return scale;
}

function assertPositiveNumeric78(value: bigint, context: string): bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${context} must be bigint`);
  }
  if (value <= 0n) {
    throw new ValidationError(`${context} must be strictly positive`, {
      code: "INVALID_POSITIVE_AMOUNT",
    });
  }
  if (value.toString(10).length > MAX_PG_NUMERIC_DIGITS) {
    throw new ValidationError(
      `${context} exceeds PostgreSQL numeric(78,0) precision limit`,
      { code: "NUMERIC_PRECISION_OVERFLOW" },
    );
  }
  return value;
}

function normalizeOptionalIdentifier(
  raw: string | null | undefined,
  opts: {
    readonly field: string;
    readonly maxLength: number;
    readonly uppercase: boolean;
    readonly pattern?: RegExp;
  },
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ValidationError(`${opts.field} must be a string or null`, {
      code: `INVALID_${opts.field.toUpperCase()}`,
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const normalized = opts.uppercase ? trimmed.toUpperCase() : trimmed;
  if (normalized.length < 2 || normalized.length > opts.maxLength) {
    throw new ValidationError(
      `${opts.field} must be between 2 and ${opts.maxLength} characters`,
      { code: `INVALID_${opts.field.toUpperCase()}` },
    );
  }
  if (opts.pattern && !opts.pattern.test(normalized)) {
    throw new ValidationError(`Invalid ${opts.field} format`, {
      code: `INVALID_${opts.field.toUpperCase()}`,
    });
  }
  assertNoCardSecretsInText(normalized, opts.field);
  return normalized;
}

function normalizeOptionalNotes(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ValidationError("notes must be a string or null", {
      code: "INVALID_NOTES",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 500) {
    throw new ValidationError("notes must be at most 500 characters", {
      code: "INVALID_NOTES",
    });
  }
  assertNoCardSecretsInText(trimmed, "notes");
  return trimmed;
}

function isPgErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

interface InstrumentDbRow {
  readonly id: string;
  readonly isin: string | null;
  readonly mic: string | null;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: string;
  readonly scale: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function mapInstrumentRow(row: InstrumentDbRow): InstrumentRecord {
  return {
    id: row.id,
    isin: row.isin,
    mic: row.mic,
    symbol: row.symbol,
    name: row.name,
    kind: row.kind,
    currency: normalizeCurrency(row.currency),
    scale: Number(row.scale),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
  };
}

interface PortfolioDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly tax_wrapper: PortfolioTaxWrapper;
  readonly asset_class: PortfolioAssetClass;
  readonly currency: string;
  readonly broker_name: string | null;
  readonly settlement_account_id: string | null;
  readonly notes: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function mapPortfolioRow(row: PortfolioDbRow): PortfolioRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    taxWrapper: row.tax_wrapper,
    assetClass: row.asset_class,
    currency: normalizeCurrency(row.currency),
    brokerName: row.broker_name,
    settlementAccountId: row.settlement_account_id,
    notes: row.notes,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision),
  };
}

interface TradeDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly portfolio_id: string;
  readonly instrument_id: string | null;
  readonly instrument_symbol?: string | null;
  readonly instrument_isin?: string | null;
  readonly instrument_mic?: string | null;
  readonly instrument_name?: string | null;
  readonly instrument_kind?: InstrumentKind | null;
  readonly kind: TradeKind;
  readonly occurred_at: Date | string;
  readonly sequence: number;
  readonly tax_day: string;
  readonly qty_atoms: string | null;
  readonly qty_scale: number | null;
  readonly gross_minor: string | null;
  readonly gross_currency: string | null;
  readonly fee_minor: string;
  readonly fee_currency: string | null;
  readonly split_n: string | null;
  readonly split_d: string | null;
  readonly external_id: string | null;
  readonly settlement_account_id: string | null;
  readonly linked_transaction_id: string | null;
  readonly cash_posted: boolean;
  readonly status: TradeStatus;
  readonly version: number;
  readonly supersedes_trade_id: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

function mapTradeRow(row: TradeDbRow): TradeRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    portfolioId: row.portfolio_id,
    instrumentId: row.instrument_id,
    instrumentSymbol: row.instrument_symbol ?? null,
    instrumentIsin: row.instrument_isin ?? null,
    instrumentMic: row.instrument_mic ?? null,
    instrumentName: row.instrument_name ?? null,
    instrumentKind: row.instrument_kind ?? null,
    kind: row.kind,
    occurredAt: toIsoInstant(row.occurred_at),
    sequence: Number(row.sequence),
    taxDay: assertIsoDay(String(row.tax_day).slice(0, 10)),
    quantity:
      row.qty_atoms !== null && row.qty_scale !== null
        ? { atoms: BigInt(row.qty_atoms), scale: Number(row.qty_scale) }
        : null,
    gross:
      row.gross_minor !== null && row.gross_currency !== null
        ? {
            minor: BigInt(row.gross_minor),
            currency: normalizeCurrency(row.gross_currency),
          }
        : null,
    fee:
      row.fee_currency !== null
        ? {
            minor: BigInt(row.fee_minor),
            currency: normalizeCurrency(row.fee_currency),
          }
        : null,
    splitRatio:
      row.split_n !== null && row.split_d !== null
        ? { n: BigInt(row.split_n), d: BigInt(row.split_d) }
        : null,
    externalId: row.external_id,
    settlementAccountId: row.settlement_account_id,
    linkedTransactionId: row.linked_transaction_id,
    cashPosted: Boolean(row.cash_posted),
    status: row.status,
    version: Number(row.version),
    supersedesTradeId: row.supersedes_trade_id,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

async function resolveTargetScope(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<Scope> {
  const client = getQueryClient(tx);
  const load = async (): Promise<Scope | null> => {
    const res =
      visibility === "shared"
        ? await client.query(
            `SELECT workspace_id, id, owner_user_id, visibility
             FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'shared'
             LIMIT 1`,
          )
        : await client.query(
            `SELECT workspace_id, id, owner_user_id, visibility
             FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'private'
               AND owner_user_id = app_rls.ctx_user_id()
             LIMIT 1`,
          );
    const row = res.rows[0] as
      | {
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }
      | undefined;
    if (!row) return null;
    return {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
  };

  let scope = await load();
  if (!scope && visibility === "private") {
    await client.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')
       ON CONFLICT (workspace_id, owner_user_id) WHERE visibility = 'private' DO NOTHING`,
      [ctx.workspace_id, ctx.user_id],
    );
    scope = await load();
  }

  if (!scope) {
    throw new NotFoundError("Target workspace scope not found", {
      code: "SCOPE_NOT_FOUND",
    });
  }

  return scope;
}

/**
 * Resolves or upserts an instrument inside the shared `public.instruments` dictionary.
 */
export async function upsertInstrument(
  tx: Tx,
  spec: InstrumentSpec,
): Promise<InstrumentRecord> {
  const client = getQueryClient(tx);

  if (spec.id !== undefined) {
    if (!isUuid(spec.id)) {
      throw new ValidationError("Invalid instrument id: expected UUID", {
        code: "INVALID_INSTRUMENT_ID",
      });
    }
    const byId = await client.query(
      `SELECT id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at
       FROM public.instruments
       WHERE id = $1::uuid
       LIMIT 1`,
      [spec.id],
    );
    const existing = byId.rows[0] as InstrumentDbRow | undefined;
    if (!existing) {
      throw new NotFoundError("Instrument not found", { code: "NOT_FOUND" });
    }
    return mapInstrumentRow(existing);
  }

  if (typeof spec.symbol !== "string" || spec.symbol.trim().length === 0) {
    throw new ValidationError("Instrument symbol is required", {
      code: "INVALID_SYMBOL",
    });
  }
  const symbol = spec.symbol.trim().toUpperCase();
  if (symbol.length > 64) {
    throw new ValidationError("Instrument symbol must be at most 64 characters", {
      code: "INVALID_SYMBOL",
    });
  }
  assertNoCardSecretsInText(symbol, "symbol");

  const name = (spec.name ?? symbol).trim();
  if (name.length === 0 || name.length > 200) {
    throw new ValidationError(
      "Instrument name must be between 1 and 200 characters",
      { code: "INVALID_INSTRUMENT_NAME" },
    );
  }
  assertNoCardSecretsInText(name, "name");

  const kind: InstrumentKind = spec.kind ?? "other";
  if (!isInstrumentKind(kind)) {
    throw new ValidationError(`Invalid instrument kind: "${String(kind)}"`, {
      code: "INVALID_INSTRUMENT_KIND",
    });
  }

  const currency = normalizeCurrency(spec.currency);
  const scale = assertScale(
    spec.scale ?? DEFAULT_INSTRUMENT_SCALE,
    "instrument scale",
  );
  const isin = normalizeOptionalIdentifier(spec.isin, {
    field: "isin",
    maxLength: 32,
    uppercase: true,
    pattern: /^[A-Z0-9._-]+$/,
  });
  const mic = normalizeOptionalIdentifier(spec.mic, {
    field: "mic",
    maxLength: 16,
    uppercase: true,
    pattern: /^[A-Z0-9]+$/,
  });

  if (isin !== null) {
    const ins = await client.query(
      `INSERT INTO public.instruments (
         isin, mic, symbol, name, kind, currency, scale
       )
       VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::smallint)
       ON CONFLICT (isin, (COALESCE(mic, '')), currency) WHERE isin IS NOT NULL
       DO NOTHING
       RETURNING id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at`,
      [isin, mic, symbol, name, kind, currency, scale],
    );
    if (ins.rows.length > 0) {
      return mapInstrumentRow(ins.rows[0] as unknown as InstrumentDbRow);
    }
    const sel = await client.query(
      `SELECT id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at
       FROM public.instruments
       WHERE isin = $1::text
         AND COALESCE(mic, '') = COALESCE($2::text, '')
         AND currency = $3::text
       LIMIT 1`,
      [isin, mic, currency],
    );
    return mapInstrumentRow(sel.rows[0] as unknown as InstrumentDbRow);
  }

  const ins = await client.query(
    `INSERT INTO public.instruments (
       isin, mic, symbol, name, kind, currency, scale
     )
     VALUES (NULL, $1::text, $2::text, $3::text, $4::text, $5::text, $6::smallint)
     ON CONFLICT (symbol, (COALESCE(mic, '')), currency, kind) WHERE isin IS NULL
     DO NOTHING
     RETURNING id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at`,
    [mic, symbol, name, kind, currency, scale],
  );
  if (ins.rows.length > 0) {
    return mapInstrumentRow(ins.rows[0] as unknown as InstrumentDbRow);
  }
  const sel = await client.query(
    `SELECT id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at
     FROM public.instruments
     WHERE isin IS NULL
       AND symbol = $1::text
       AND COALESCE(mic, '') = COALESCE($2::text, '')
       AND currency = $3::text
       AND kind = $4::text
     LIMIT 1`,
    [symbol, mic, currency, kind],
  );
  return mapInstrumentRow(sel.rows[0] as unknown as InstrumentDbRow);
}

export async function getInstrument(
  tx: Tx,
  instrumentId: Id,
): Promise<InstrumentRecord> {
  if (!isUuid(instrumentId)) {
    throw new ValidationError("Invalid instrumentId: expected UUID", {
      code: "INVALID_INSTRUMENT_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at
     FROM public.instruments
     WHERE id = $1::uuid
     LIMIT 1`,
    [instrumentId],
  );
  const row = res.rows[0] as InstrumentDbRow | undefined;
  if (!row) {
    throw new NotFoundError("Instrument not found", { code: "NOT_FOUND" });
  }
  return mapInstrumentRow(row);
}

export async function listInstruments(
  tx: Tx,
  options: {
    readonly q?: string;
    readonly kind?: InstrumentKind;
    readonly limit?: number;
  } = {},
): Promise<InstrumentRecord[]> {
  const client = getQueryClient(tx);
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
  if (options.kind !== undefined && !isInstrumentKind(options.kind)) {
    throw new ValidationError("Invalid instrument kind filter", {
      code: "INVALID_INSTRUMENT_KIND",
    });
  }
  const search = options.q?.trim();
  const pattern =
    search && search.length > 0
      ? `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
      : null;

  const res = await client.query(
    `SELECT id, isin, mic, symbol, name, kind, currency, scale, created_at, updated_at
     FROM public.instruments
     WHERE ($1::text IS NULL OR kind = $1::text)
       AND (
         $2::text IS NULL
         OR symbol ILIKE $2::text ESCAPE '\\'
         OR name ILIKE $2::text ESCAPE '\\'
         OR COALESCE(isin, '') ILIKE $2::text ESCAPE '\\'
         OR COALESCE(mic, '') ILIKE $2::text ESCAPE '\\'
       )
     ORDER BY symbol ASC, currency ASC, id ASC
     LIMIT $3::integer`,
    [options.kind ?? null, pattern, limit],
  );

  return (res.rows as unknown as InstrumentDbRow[]).map(mapInstrumentRow);
}

async function assertSameScopeSettlementAccount(
  tx: Tx,
  accountId: Id,
  scope: Pick<Scope, "workspace_id" | "scope_id" | "visibility">,
): Promise<{ readonly id: Id; readonly currency: SupportedCurrency }> {
  if (!isUuid(accountId)) {
    throw new ValidationError("Invalid settlementAccountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT id, workspace_id, scope_id, visibility, currency, archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [accountId],
  );
  const acc = res.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        visibility: Visibility;
        currency: string;
        archived_at: Date | string | null;
      }
    | undefined;
  if (!acc) {
    throw new NotFoundError("Settlement account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    acc.workspace_id !== scope.workspace_id ||
    acc.scope_id !== scope.scope_id ||
    acc.visibility !== scope.visibility
  ) {
    throw new ValidationError(
      "Settlement account must belong to the exact same scope as the portfolio",
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (acc.archived_at !== null) {
    throw new ConflictError("Cannot link an archived settlement account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }
  return {
    id: acc.id,
    currency: normalizeCurrency(acc.currency),
  };
}

export async function createPortfolio(
  tx: Tx,
  ctx: Ctx,
  input: CreatePortfolioInput,
): Promise<PortfolioRecord> {
  if (typeof input.name !== "string") {
    throw new ValidationError("Portfolio name is required", {
      code: "INVALID_NAME",
    });
  }
  const name = input.name.trim();
  if (name.length === 0 || name.length > 120) {
    throw new ValidationError(
      "Portfolio name must be between 1 and 120 characters",
      { code: "INVALID_NAME" },
    );
  }
  assertNoCardSecretsInText(name, "name");

  const taxWrapper: PortfolioTaxWrapper = input.taxWrapper ?? "taxable";
  if (!isPortfolioTaxWrapper(taxWrapper)) {
    throw new ValidationError(
      `Invalid portfolio taxWrapper: "${String(taxWrapper)}"`,
      { code: "INVALID_TAX_WRAPPER" },
    );
  }

  const assetClass: PortfolioAssetClass = input.assetClass ?? "mixed";
  if (!isPortfolioAssetClass(assetClass)) {
    throw new ValidationError(
      `Invalid portfolio assetClass: "${String(assetClass)}"`,
      { code: "INVALID_ASSET_CLASS" },
    );
  }

  const currency = normalizeCurrency(input.currency);
  const visibility: Visibility = input.visibility ?? "shared";
  if (!isVisibility(visibility)) {
    throw new ValidationError("Invalid portfolio visibility", {
      code: "INVALID_VISIBILITY",
    });
  }

  let brokerName: string | null = null;
  if (input.brokerName !== undefined && input.brokerName !== null) {
    const trimmed = input.brokerName.trim();
    if (trimmed.length > 120) {
      throw new ValidationError("brokerName must be at most 120 characters", {
        code: "INVALID_BROKER_NAME",
      });
    }
    if (trimmed.length > 0) {
      assertNoCardSecretsInText(trimmed, "brokerName");
      brokerName = trimmed;
    }
  }
  const notes = normalizeOptionalNotes(input.notes);
  const scope = await resolveTargetScope(tx, ctx, visibility);

  let settlementAccountId: Id | null = null;
  if (
    input.settlementAccountId !== undefined &&
    input.settlementAccountId !== null
  ) {
    const acc = await assertSameScopeSettlementAccount(
      tx,
      input.settlementAccountId,
      scope,
    );
    settlementAccountId = acc.id;
  }

  const client = getQueryClient(tx);
  if (taxWrapper === "oki" && settlementAccountId !== null) {
    const sharedOkiRes = await client.query(
      `SELECT id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND tax_wrapper = 'oki'
         AND settlement_account_id = $3::uuid
       LIMIT 1`,
      [scope.workspace_id, scope.scope_id, settlementAccountId],
    );
    if (sharedOkiRes.rows[0]) {
      throw new ConflictError(
        "Settlement account is already bound to another OKI portfolio",
        {
          code: "OKI_SETTLEMENT_ACCOUNT_SHARED",
          details: {
            settlementAccountId,
            existingPortfolioId: (sharedOkiRes.rows[0] as { id: string }).id,
          },
        },
      );
    }
  }
  const res = await client.query(
    `INSERT INTO public.portfolios (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       tax_wrapper,
       asset_class,
       currency,
       broker_name,
       settlement_account_id,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::text,
       $6::text,
       $7::text,
       $8::text,
       $9::text,
       $10::uuid,
       $11::text
     )
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, tax_wrapper, asset_class, currency, broker_name,
       settlement_account_id, notes, archived_at, created_at, updated_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      name,
      taxWrapper,
      assetClass,
      currency,
      brokerName,
      settlementAccountId,
      notes,
    ],
  );
  return mapPortfolioRow(res.rows[0] as unknown as PortfolioDbRow);
}

export async function getPortfolio(
  tx: Tx,
  portfolioId: Id,
): Promise<PortfolioRecord> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, tax_wrapper, asset_class, currency, broker_name,
       settlement_account_id, notes, archived_at, created_at, updated_at,
       revision::text AS revision
     FROM public.portfolios
     WHERE id = $1::uuid
     LIMIT 1`,
    [portfolioId],
  );
  const row = res.rows[0] as PortfolioDbRow | undefined;
  if (!row) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapPortfolioRow(row);
}

export async function listPortfolios(
  tx: Tx,
  options: {
    readonly scopeIds?: readonly Id[];
    readonly includeArchived?: boolean;
  } = {},
): Promise<PortfolioRecord[]> {
  const client = getQueryClient(tx);
  const includeArchived = options.includeArchived ?? false;
  if (options.scopeIds !== undefined) {
    if (options.scopeIds.length === 0) {
      return [];
    }
    const res = await client.query(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         name, tax_wrapper, asset_class, currency, broker_name,
         settlement_account_id, notes, archived_at, created_at, updated_at,
         revision::text AS revision
       FROM public.portfolios
       WHERE scope_id = ANY($1::uuid[])
         AND ($2::boolean OR archived_at IS NULL)
       ORDER BY created_at ASC, id ASC`,
      [[...options.scopeIds], includeArchived],
    );
    return (res.rows as unknown as PortfolioDbRow[]).map(mapPortfolioRow);
  }

  const res = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, tax_wrapper, asset_class, currency, broker_name,
       settlement_account_id, notes, archived_at, created_at, updated_at,
       revision::text AS revision
     FROM public.portfolios
     WHERE ($1::boolean OR archived_at IS NULL)
     ORDER BY created_at ASC, id ASC`,
    [includeArchived],
  );
  return (res.rows as unknown as PortfolioDbRow[]).map(mapPortfolioRow);
}

export async function updatePortfolio(
  tx: Tx,
  portfolioId: Id,
  input: UpdatePortfolioInput,
): Promise<PortfolioRecord> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }
  const client = getQueryClient(tx);

  const curRes = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, tax_wrapper, asset_class, currency, broker_name,
       settlement_account_id, notes, archived_at, created_at, updated_at,
       revision::text AS revision
     FROM public.portfolios
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [portfolioId],
  );
  const current = curRes.rows[0] as PortfolioDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (BigInt(current.revision) !== input.expectedRevision) {
    throw new ConflictError("Portfolio revision conflict", {
      code: "REVISION_CONFLICT",
    });
  }

  let nextName = current.name;
  if (input.name !== undefined) {
    const trimmed = input.name.trim();
    if (trimmed.length === 0 || trimmed.length > 120) {
      throw new ValidationError(
        "Portfolio name must be between 1 and 120 characters",
        { code: "INVALID_NAME" },
      );
    }
    assertNoCardSecretsInText(trimmed, "name");
    nextName = trimmed;
  }

  let nextTaxWrapper = current.tax_wrapper;
  if (input.taxWrapper !== undefined) {
    if (!isPortfolioTaxWrapper(input.taxWrapper)) {
      throw new ValidationError("Invalid portfolio taxWrapper", {
        code: "INVALID_TAX_WRAPPER",
      });
    }
    if (
      (current.tax_wrapper === "oki" || input.taxWrapper === "oki") &&
      input.taxWrapper !== current.tax_wrapper
    ) {
      throw new ConflictError(
        "Historical portfolio tax wrapper regime cannot be switched into or out of OKI",
        { code: "TAX_WRAPPER_IMMUTABLE" },
      );
    }
    nextTaxWrapper = input.taxWrapper;
  }

  let nextAssetClass = current.asset_class;
  if (input.assetClass !== undefined) {
    if (!isPortfolioAssetClass(input.assetClass)) {
      throw new ValidationError("Invalid portfolio assetClass", {
        code: "INVALID_ASSET_CLASS",
      });
    }
    nextAssetClass = input.assetClass;
  }

  let nextBrokerName = current.broker_name;
  if (input.brokerName !== undefined) {
    if (input.brokerName === null) {
      nextBrokerName = null;
    } else {
      const trimmed = input.brokerName.trim();
      if (trimmed.length > 120) {
        throw new ValidationError("brokerName must be at most 120 characters", {
          code: "INVALID_BROKER_NAME",
        });
      }
      if (trimmed.length > 0) {
        assertNoCardSecretsInText(trimmed, "brokerName");
        nextBrokerName = trimmed;
      } else {
        nextBrokerName = null;
      }
    }
  }

  let nextSettlementAccountId = current.settlement_account_id;
  if (input.settlementAccountId !== undefined) {
    if (input.settlementAccountId === null) {
      nextSettlementAccountId = null;
    } else {
      const acc = await assertSameScopeSettlementAccount(
        tx,
        input.settlementAccountId,
        {
          workspace_id: current.workspace_id,
          scope_id: current.scope_id,
          visibility: current.visibility,
        },
      );
      nextSettlementAccountId = acc.id;
    }
  }

  if (
    current.tax_wrapper === "oki" &&
    nextSettlementAccountId !== current.settlement_account_id
  ) {
    const linkedEvRes = await client.query(
      `SELECT id
       FROM public.oki_cash_events
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND portfolio_id = $3::uuid
         AND transaction_id IS NOT NULL
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (linkedEvRes.rows[0]) {
      throw new ConflictError(
        "Cannot detach or reassign settlementAccountId on an OKI portfolio that has cash events linked to ledger transactions",
        {
          code: "OKI_SETTLEMENT_ACCOUNT_LOCKED_BY_EVENTS",
          details: {
            portfolioId: current.id,
            currentSettlementAccountId: current.settlement_account_id,
            linkedEventId: (linkedEvRes.rows[0] as { id: string }).id,
          },
        },
      );
    }
  }

  if (nextTaxWrapper === "oki" && nextSettlementAccountId !== null) {
    const sharedOkiRes = await client.query(
      `SELECT id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND tax_wrapper = 'oki'
         AND settlement_account_id = $3::uuid
         AND id <> $4::uuid
       LIMIT 1`,
      [
        current.workspace_id,
        current.scope_id,
        nextSettlementAccountId,
        current.id,
      ],
    );
    if (sharedOkiRes.rows[0]) {
      throw new ConflictError(
        "Settlement account is already bound to another OKI portfolio",
        {
          code: "OKI_SETTLEMENT_ACCOUNT_SHARED",
          details: {
            settlementAccountId: nextSettlementAccountId,
            existingPortfolioId: (sharedOkiRes.rows[0] as { id: string }).id,
          },
        },
      );
    }
  }

  const nextNotes =
    input.notes !== undefined
      ? normalizeOptionalNotes(input.notes)
      : current.notes;

  let nextArchivedAtSql: string | null = current.archived_at
    ? toIsoInstant(current.archived_at)
    : null;
  if (input.archived === true && current.archived_at === null) {
    nextArchivedAtSql = new Date().toISOString();
  } else if (input.archived === false) {
    nextArchivedAtSql = null;
  }

  const updatedRes = await client.query(
    `UPDATE public.portfolios
     SET name = $2::text,
         tax_wrapper = $3::text,
         asset_class = $4::text,
         broker_name = $5::text,
         settlement_account_id = $6::uuid,
         notes = $7::text,
         archived_at = $8::timestamptz,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, tax_wrapper, asset_class, currency, broker_name,
       settlement_account_id, notes, archived_at, created_at, updated_at,
       revision::text AS revision`,
    [
      portfolioId,
      nextName,
      nextTaxWrapper,
      nextAssetClass,
      nextBrokerName,
      nextSettlementAccountId,
      nextNotes,
      nextArchivedAtSql,
    ],
  );
  return mapPortfolioRow(updatedRes.rows[0] as unknown as PortfolioDbRow);
}

/**
 * Signed cashflow impact on the settlement account in the trade's currency.
 */
export function computeTradeCashDeltaMinor(params: {
  readonly kind: TradeKind;
  readonly gross: Money | null;
  readonly fee: Money | null;
}): bigint {
  const grossMinor = params.gross?.minor ?? 0n;
  const feeMinor = params.fee?.minor ?? 0n;
  switch (params.kind) {
    case "buy":
      return assertPgBigInt(-(grossMinor + feeMinor), "buy cash delta");
    case "sell":
      return assertPgBigInt(grossMinor - feeMinor, "sell cash delta");
    case "dividend":
      return assertPgBigInt(grossMinor - feeMinor, "dividend cash delta");
    case "fee":
      return assertPgBigInt(-feeMinor, "fee cash delta");
    case "deposit":
      return assertPgBigInt(grossMinor - feeMinor, "deposit cash delta");
    case "withdrawal":
      return assertPgBigInt(-(grossMinor + feeMinor), "withdrawal cash delta");
    case "split":
      return 0n;
  }
}

interface NormalizedTradeFields {
  readonly portfolioId: Id;
  readonly explicitId: Id | null;
  readonly kind: TradeKind;
  readonly occurredAt: Instant;
  readonly sequence: number;
  readonly taxDay: Day;
  readonly rawQuantity: Qty | null;
  readonly gross: Money | null;
  readonly fee: Money | null;
  readonly splitRatio: Ratio | null;
  readonly externalId: string | null;
  readonly version: number;
  readonly supersedesTradeId: Id | null;
}

function validateTradeStructure(event: Trade): NormalizedTradeFields {
  if (!event || typeof event !== "object") {
    throw new ValidationError("Trade event must be an object", {
      code: "INVALID_TRADE",
    });
  }
  if (!isUuid(event.portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }
  let explicitId: Id | null = null;
  if (event.id !== undefined) {
    if (!isUuid(event.id)) {
      throw new ValidationError("Invalid trade id: expected UUID", {
        code: "INVALID_TRADE_ID",
      });
    }
    explicitId = event.id;
  }
  if (!isTradeKind(event.kind)) {
    throw new ValidationError(`Invalid trade kind: "${String(event.kind)}"`, {
      code: "INVALID_TRADE_KIND",
    });
  }
  const occurredAt = toIsoInstant(event.occurredAt, "occurredAt");

  const sequence = event.sequence ?? 0;
  if (
    typeof sequence !== "number" ||
    !Number.isInteger(sequence) ||
    sequence < 0 ||
    sequence > MAX_SEQUENCE_INT
  ) {
    throw new ValidationError(
      "sequence must be a non-negative 32-bit integer",
      { code: "INVALID_SEQUENCE" },
    );
  }
  const taxDay = assertIsoDay(event.taxDay);

  const version = event.version ?? 1;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > MAX_SEQUENCE_INT
  ) {
    throw new ValidationError("version must be a positive integer", {
      code: "INVALID_VERSION",
    });
  }

  let supersedesTradeId: Id | null = null;
  if (
    event.supersedesTradeId !== undefined &&
    event.supersedesTradeId !== null
  ) {
    if (!isUuid(event.supersedesTradeId)) {
      throw new ValidationError("Invalid supersedesTradeId: expected UUID", {
        code: "INVALID_TRADE_ID",
      });
    }
    if (explicitId !== null && explicitId === event.supersedesTradeId) {
      throw new ValidationError("A trade cannot supersede itself", {
        code: "INVALID_SUPERSEDE_TARGET",
      });
    }
    supersedesTradeId = event.supersedesTradeId;
  }

  let externalId: string | null = null;
  if (event.externalId !== undefined && event.externalId !== null) {
    if (typeof event.externalId !== "string") {
      throw new ValidationError("externalId must be a string or null", {
        code: "INVALID_EXTERNAL_ID",
      });
    }
    const trimmed = event.externalId.trim();
    if (trimmed.length === 0 || trimmed.length > 256) {
      throw new ValidationError(
        "externalId must be between 1 and 256 characters",
        { code: "INVALID_EXTERNAL_ID" },
      );
    }
    assertNoCardSecretsInText(trimmed, "externalId");
    externalId = trimmed;
  }

  let rawQuantity: Qty | null = null;
  if (event.quantity !== undefined && event.quantity !== null) {
    if (
      typeof event.quantity !== "object" ||
      typeof event.quantity.atoms !== "bigint"
    ) {
      throw new ValidationError("quantity must be a Qty with bigint atoms", {
        code: "INVALID_QUANTITY",
      });
    }
    const atoms = assertPositiveNumeric78(
      event.quantity.atoms,
      "quantity.atoms",
    );
    const scale = assertScale(event.quantity.scale, "quantity.scale");
    rawQuantity = { atoms, scale };
  }

  let gross: Money | null = null;
  if (event.gross !== undefined && event.gross !== null) {
    if (
      typeof event.gross !== "object" ||
      typeof event.gross.minor !== "bigint"
    ) {
      throw new ValidationError("gross must be a Money object with bigint minor", {
        code: "INVALID_MONEY",
      });
    }
    const minorVal = assertPgBigInt(event.gross.minor, "gross.minor");
    const ccy = normalizeCurrency(event.gross.currency);
    gross = { minor: minorVal, currency: ccy };
  }

  let fee: Money | null = null;
  if (event.fee !== undefined && event.fee !== null) {
    if (
      typeof event.fee !== "object" ||
      typeof event.fee.minor !== "bigint"
    ) {
      throw new ValidationError("fee must be a Money object with bigint minor", {
        code: "INVALID_MONEY",
      });
    }
    const minorVal = assertPgBigInt(event.fee.minor, "fee.minor");
    if (minorVal < 0n) {
      throw new ValidationError("fee.minor must be non-negative", {
        code: "INVALID_FEE",
      });
    }
    const ccy = normalizeCurrency(event.fee.currency);
    fee = { minor: minorVal, currency: ccy };
  }

  let splitRatio: Ratio | null = null;
  if (event.splitRatio !== undefined && event.splitRatio !== null) {
    if (
      typeof event.splitRatio !== "object" ||
      typeof event.splitRatio.n !== "bigint" ||
      typeof event.splitRatio.d !== "bigint"
    ) {
      throw new ValidationError("splitRatio must be a Ratio with bigint n and d", {
        code: "INVALID_SPLIT_RATIO",
      });
    }
    const n = assertPositiveNumeric78(event.splitRatio.n, "splitRatio.n");
    const d = assertPositiveNumeric78(event.splitRatio.d, "splitRatio.d");
    splitRatio = { n, d };
  }

  const hasInstrument =
    event.instrument !== undefined && event.instrument !== null;

  switch (event.kind) {
    case "buy":
    case "sell":
      if (!hasInstrument) {
        throw new ValidationError(
          `${event.kind} event requires an instrument`,
          { code: "INSTRUMENT_REQUIRED" },
        );
      }
      if (rawQuantity === null) {
        throw new ValidationError(
          `${event.kind} event requires a strictly positive quantity`,
          { code: "QUANTITY_REQUIRED" },
        );
      }
      if (gross === null || gross.minor < 0n) {
        throw new ValidationError(
          `${event.kind} event requires a non-negative gross amount`,
          { code: "GROSS_REQUIRED" },
        );
      }
      if (splitRatio !== null) {
        throw new ValidationError(
          `${event.kind} event must not include splitRatio`,
          { code: "UNEXPECTED_SPLIT_RATIO" },
        );
      }
      break;

    case "split":
      if (!hasInstrument) {
        throw new ValidationError("split event requires an instrument", {
          code: "INSTRUMENT_REQUIRED",
        });
      }
      if (splitRatio === null) {
        throw new ValidationError("split event requires splitRatio", {
          code: "SPLIT_RATIO_REQUIRED",
        });
      }
      if (rawQuantity !== null) {
        throw new ValidationError("split event must not specify quantity", {
          code: "UNEXPECTED_QUANTITY",
        });
      }
      if (gross !== null) {
        throw new ValidationError("split event must not specify gross", {
          code: "UNEXPECTED_GROSS",
        });
      }
      if (fee !== null && fee.minor > 0n) {
        throw new ValidationError("split event must not have a non-zero fee", {
          code: "UNEXPECTED_FEE",
        });
      }
      fee = null;
      break;

    case "dividend":
      if (!hasInstrument) {
        throw new ValidationError("dividend event requires an instrument", {
          code: "INSTRUMENT_REQUIRED",
        });
      }
      if (gross === null || gross.minor <= 0n) {
        throw new ValidationError(
          "dividend event requires a strictly positive gross amount",
          { code: "GROSS_REQUIRED" },
        );
      }
      if (rawQuantity !== null) {
        throw new ValidationError("dividend event must not specify quantity", {
          code: "UNEXPECTED_QUANTITY",
        });
      }
      if (splitRatio !== null) {
        throw new ValidationError("dividend event must not specify splitRatio", {
          code: "UNEXPECTED_SPLIT_RATIO",
        });
      }
      break;

    case "fee":
      if (fee === null || fee.minor <= 0n) {
        throw new ValidationError(
          "fee event requires a strictly positive fee amount",
          { code: "FEE_REQUIRED" },
        );
      }
      if (rawQuantity !== null) {
        throw new ValidationError("fee event must not specify quantity", {
          code: "UNEXPECTED_QUANTITY",
        });
      }
      if (gross !== null) {
        throw new ValidationError("fee event must not specify gross", {
          code: "UNEXPECTED_GROSS",
        });
      }
      if (splitRatio !== null) {
        throw new ValidationError("fee event must not specify splitRatio", {
          code: "UNEXPECTED_SPLIT_RATIO",
        });
      }
      break;

    case "deposit":
    case "withdrawal":
      if (hasInstrument) {
        throw new ValidationError(
          `${event.kind} event must not specify an instrument`,
          { code: "UNEXPECTED_INSTRUMENT" },
        );
      }
      if (gross === null || gross.minor <= 0n) {
        throw new ValidationError(
          `${event.kind} event requires a strictly positive gross amount`,
          { code: "GROSS_REQUIRED" },
        );
      }
      if (rawQuantity !== null) {
        throw new ValidationError(
          `${event.kind} event must not specify quantity`,
          { code: "UNEXPECTED_QUANTITY" },
        );
      }
      if (splitRatio !== null) {
        throw new ValidationError(
          `${event.kind} event must not specify splitRatio`,
          { code: "UNEXPECTED_SPLIT_RATIO" },
        );
      }
      break;
  }

  return {
    portfolioId: event.portfolioId,
    explicitId,
    kind: event.kind,
    occurredAt,
    sequence,
    taxDay,
    rawQuantity,
    gross,
    fee,
    splitRatio,
    externalId,
    version,
    supersedesTradeId,
  };
}

export function assertValidTradePayload(event: Trade): void {
  validateTradeStructure(event);
}

async function assertNoNegativeChronologicalPosition(
  tx: Tx,
  portfolioId: Id,
  instrumentId: Id,
  instrumentScale: number,
  candidate?: PositionComputationEvent,
  excludeTradeId?: Id,
): Promise<void> {
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       id, kind, occurred_at, sequence,
       qty_atoms::text AS qty_atoms, qty_scale,
       split_n::text AS split_n, split_d::text AS split_d
     FROM public.trades
     WHERE portfolio_id = $1::uuid
       AND instrument_id = $2::uuid
       AND status = 'active'
       AND kind IN ('buy', 'sell', 'split')
       AND ($3::uuid IS NULL OR id <> $3::uuid)
     ORDER BY occurred_at ASC, sequence ASC, id ASC`,
    [portfolioId, instrumentId, excludeTradeId ?? null],
  );

  const events: PositionComputationEvent[] = (
    res.rows as ReadonlyArray<{
      id: string;
      kind: TradeKind;
      occurred_at: Date | string;
      sequence: number;
      qty_atoms: string | null;
      qty_scale: number | null;
      split_n: string | null;
      split_d: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    kind: r.kind,
    occurredAt: toIsoInstant(r.occurred_at),
    sequence: Number(r.sequence),
    status: "active",
    quantity:
      r.qty_atoms !== null && r.qty_scale !== null
        ? { atoms: BigInt(r.qty_atoms), scale: Number(r.qty_scale) }
        : null,
    splitRatio:
      r.split_n !== null && r.split_d !== null
        ? { n: BigInt(r.split_n), d: BigInt(r.split_d) }
        : null,
  }));

  if (candidate) {
    events.push(candidate);
  }

  const { minAtoms } = replayPositionTimeline(events, instrumentScale);
  if (minAtoms < 0n) {
    throw new ValidationError(
      "Insufficient open position in portfolio for this trade timeline",
      {
        code: "INSUFFICIENT_POSITION",
        details: { portfolioId, instrumentId },
      },
    );
  }
}

async function resolveFxQuoteForTradeCash(
  tx: Tx,
  fromCurrency: SupportedCurrency,
  day: Day,
  providedQuote?: Quote,
): Promise<Quote> {
  const client = getQueryClient(tx);
  const wsRes = await client.query(
    `SELECT base_currency
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const baseCcy = normalizeCurrency(
    String((wsRes.rows[0] as { base_currency?: string } | undefined)?.base_currency ?? "PLN"),
  );

  if (fromCurrency === baseCcy) {
    return {
      instrument: `${fromCurrency}/${baseCcy}`,
      currency: baseCcy,
      value: { n: 1n, d: 1n },
      at: `${day}T00:00:00.000Z`,
      source: "identity",
      basis: "fixing",
    };
  }

  if (providedQuote) {
    return providedQuote;
  }

  const mqRes = await client.query(
    `SELECT source, effective_day::text AS effective_day, quoted_at, value_n::text AS value_n, value_d::text AS value_d
     FROM public.market_quotes
     WHERE currency = $1::text
       AND instrument = ANY($2::text[])
       AND basis = 'fixing'
       AND is_current = true
       AND interval = '1day'
       AND effective_day <= $3::date
     ORDER BY effective_day DESC, quoted_at DESC
     LIMIT 1`,
    [baseCcy, [fromCurrency, `${fromCurrency}/${baseCcy}`], day],
  );
  const mqRow = mqRes.rows[0] as
    | {
        source: string;
        effective_day: string;
        quoted_at: Date | string;
        value_n: string;
        value_d: string;
      }
    | undefined;
  if (!mqRow) {
    throw new ValidationError(
      `Missing FX fixing quote for ${fromCurrency}/${baseCcy} on or before ${day}`,
      { code: "MISSING_FIX" },
    );
  }

  return {
    instrument: `${fromCurrency}/${baseCcy}`,
    currency: baseCcy,
    value: reducePositiveRatio(BigInt(mqRow.value_n), BigInt(mqRow.value_d)),
    at: toIsoInstant(mqRow.quoted_at),
    source: mqRow.source,
    basis: "fixing",
  };
}

function matchesExistingTradePayload(
  existing: TradeDbRow,
  candidate: {
    readonly kind: TradeKind;
    readonly instrumentId: Id | null;
    readonly occurredAt: Instant;
    readonly sequence: number;
    readonly taxDay: Day;
    readonly qtyAtoms: bigint | null;
    readonly qtyScale: number | null;
    readonly grossMinor: bigint | null;
    readonly grossCurrency: Currency | null;
    readonly feeMinor: bigint;
    readonly feeCurrency: Currency | null;
    readonly splitN: bigint | null;
    readonly splitD: bigint | null;
  },
): boolean {
  const existingAt = toIsoInstant(existing.occurred_at);
  const existingTaxDay = String(existing.tax_day).slice(0, 10);
  const existingFeeCurrency =
    BigInt(existing.fee_minor) === 0n ? null : existing.fee_currency;
  const candidateFeeCurrency =
    candidate.feeMinor === 0n ? null : candidate.feeCurrency;

  return (
    existing.kind === candidate.kind &&
    existing.instrument_id === candidate.instrumentId &&
    existingAt === candidate.occurredAt &&
    Number(existing.sequence) === candidate.sequence &&
    existingTaxDay === candidate.taxDay &&
    (existing.qty_atoms === null ? null : BigInt(existing.qty_atoms)) ===
      candidate.qtyAtoms &&
    (existing.qty_scale === null ? null : Number(existing.qty_scale)) ===
      candidate.qtyScale &&
    (existing.gross_minor === null ? null : BigInt(existing.gross_minor)) ===
      candidate.grossMinor &&
    existing.gross_currency === candidate.grossCurrency &&
    BigInt(existing.fee_minor) === candidate.feeMinor &&
    existingFeeCurrency === candidateFeeCurrency &&
    (existing.split_n === null ? null : BigInt(existing.split_n)) ===
      candidate.splitN &&
    (existing.split_d === null ? null : BigInt(existing.split_d)) ===
      candidate.splitD
  );
}

/**
 * Records an immutable, scope-isolated investment trade or cash ledger event
 * inside an active RLS transaction (`withScope`).
 */
export async function record(
  tx: Tx,
  event: Trade,
  options: RecordTradeOptions = {},
): Promise<Id> {
  if (options.requireModuleEnabled) {
    const isEnabled = await enabled(tx, "investments_net_worth");
    if (!isEnabled) {
      throw new ForbiddenError(
        "Module 'investments_net_worth' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  const parsed = validateTradeStructure(event);
  const client = getQueryClient(tx);

  const needsPositionLock =
    parsed.kind === "buy" || parsed.kind === "sell" || parsed.kind === "split";
  const effectiveTradeId: Id | null =
    parsed.explicitId ??
    (typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : null);

  // 1. Lock parent portfolio (FOR UPDATE for position-affecting events, FOR SHARE otherwise)
  const portRes = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, tax_wrapper, asset_class, currency, broker_name,
       settlement_account_id, notes, archived_at, created_at, updated_at,
       revision::text AS revision
     FROM public.portfolios
     WHERE id = $1::uuid
     LIMIT 1
     ${needsPositionLock ? "FOR UPDATE" : "FOR SHARE"}`,
    [parsed.portfolioId],
  );
  const portfolioRow = portRes.rows[0] as PortfolioDbRow | undefined;
  if (!portfolioRow) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (portfolioRow.archived_at !== null) {
    throw new ConflictError("Cannot record trade on an archived portfolio", {
      code: "PORTFOLIO_ARCHIVED",
    });
  }

  // 2. Resolve instrument (if applicable) & normalize quantity atoms to instrument scale
  let resolvedInstrument: InstrumentRecord | null = null;
  if (event.instrument !== undefined && event.instrument !== null) {
    if (typeof event.instrument === "string") {
      resolvedInstrument = await getInstrument(tx, event.instrument);
    } else if (typeof event.instrument === "object") {
      const spec: InstrumentSpec =
        event.instrument.scale === undefined && parsed.rawQuantity !== null
          ? { ...event.instrument, scale: parsed.rawQuantity.scale }
          : event.instrument;
      resolvedInstrument = await upsertInstrument(tx, spec);
    } else {
      throw new ValidationError("instrument must be a UUID or InstrumentSpec", {
        code: "INVALID_INSTRUMENT",
      });
    }
  }

  let normalizedQtyAtoms: bigint | null = null;
  let normalizedQtyScale: number | null = null;
  if (parsed.rawQuantity !== null) {
    if (!resolvedInstrument) {
      throw new ValidationError("Instrument is required for quantity trades", {
        code: "INSTRUMENT_REQUIRED",
      });
    }
    if (parsed.rawQuantity.scale > resolvedInstrument.scale) {
      throw new ValidationError(
        `Trade quantity scale (${parsed.rawQuantity.scale}) exceeds instrument scale (${resolvedInstrument.scale})`,
        { code: "INVALID_QUANTITY_SCALE" },
      );
    }
    const deltaScale = resolvedInstrument.scale - parsed.rawQuantity.scale;
    const scaledAtoms =
      deltaScale === 0
        ? parsed.rawQuantity.atoms
        : parsed.rawQuantity.atoms * 10n ** BigInt(deltaScale);
    normalizedQtyAtoms = assertPositiveNumeric78(scaledAtoms, "qty_atoms");
    normalizedQtyScale = resolvedInstrument.scale;
  }

  const feeMinor = parsed.fee?.minor ?? 0n;
  const feeCurrency =
    feeMinor > 0n
      ? parsed.fee!.currency
      : parsed.fee !== null
        ? parsed.fee.currency
        : null;

  // 3. Idempotent externalId deduplication inside active portfolio
  if (parsed.externalId !== null) {
    const existingRes = await client.query(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         portfolio_id, instrument_id, kind, occurred_at, sequence,
         tax_day::text AS tax_day, qty_atoms::text AS qty_atoms, qty_scale,
         gross_minor::text AS gross_minor, gross_currency,
         fee_minor::text AS fee_minor, fee_currency,
         split_n::text AS split_n, split_d::text AS split_d,
         external_id, settlement_account_id, linked_transaction_id,
         cash_posted, status, version, supersedes_trade_id,
         created_at, revision::text AS revision
       FROM public.trades
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND portfolio_id = $3::uuid
         AND external_id = $4::text
         AND status = 'active'
       LIMIT 1`,
      [
        portfolioRow.workspace_id,
        portfolioRow.scope_id,
        portfolioRow.id,
        parsed.externalId,
      ],
    );
    const existing = existingRes.rows[0] as TradeDbRow | undefined;
    if (existing) {
      const samePayload = matchesExistingTradePayload(existing, {
        kind: parsed.kind,
        instrumentId: resolvedInstrument?.id ?? null,
        occurredAt: parsed.occurredAt,
        sequence: parsed.sequence,
        taxDay: parsed.taxDay,
        qtyAtoms: normalizedQtyAtoms,
        qtyScale: normalizedQtyScale,
        grossMinor: parsed.gross?.minor ?? null,
        grossCurrency: parsed.gross?.currency ?? null,
        feeMinor,
        feeCurrency,
        splitN: parsed.splitRatio?.n ?? null,
        splitD: parsed.splitRatio?.d ?? null,
      });
      if (samePayload) {
        return existing.id;
      }
      throw new ConflictError(
        "externalId is already used by a different active trade in this portfolio",
        { code: "DUPLICATE_EXTERNAL_ID" },
      );
    }
  }

  // 3b. Enforce non-negative chronological holdings across the active timeline before cash posting
  if (needsPositionLock && resolvedInstrument !== null) {
    await assertNoNegativeChronologicalPosition(
      tx,
      portfolioRow.id,
      resolvedInstrument.id,
      resolvedInstrument.scale,
      {
        id: effectiveTradeId ?? "ffffffff-ffff-ffff-ffff-ffffffffffff",
        kind: parsed.kind,
        occurredAt: parsed.occurredAt,
        sequence: parsed.sequence,
        status: "active",
        quantity:
          normalizedQtyAtoms !== null && normalizedQtyScale !== null
            ? { atoms: normalizedQtyAtoms, scale: normalizedQtyScale }
            : null,
        splitRatio: parsed.splitRatio,
      },
    );
  }

  // 4. Settlement account & single-attribution cashflow deduplication
  let settlementAccountId: Id | null =
    event.settlementAccountId ?? portfolioRow.settlement_account_id ?? null;
  let settlementCurrency: SupportedCurrency | null = null;
  if (settlementAccountId !== null) {
    const acc = await assertSameScopeSettlementAccount(tx, settlementAccountId, {
      workspace_id: portfolioRow.workspace_id,
      scope_id: portfolioRow.scope_id,
      visibility: portfolioRow.visibility,
    });
    settlementAccountId = acc.id;
    settlementCurrency = acc.currency;
  }

  let linkedTransactionId: Id | null = null;
  let cashPosted = false;

  if (
    event.linkedTransactionId !== undefined &&
    event.linkedTransactionId !== null
  ) {
    if (!isUuid(event.linkedTransactionId)) {
      throw new ValidationError("Invalid linkedTransactionId: expected UUID", {
        code: "INVALID_TRANSACTION_ID",
      });
    }
    const txRes = await client.query(
      `SELECT id, workspace_id, scope_id, account_id, status, posting_kind
       FROM public.transactions
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [event.linkedTransactionId],
    );
    const txRow = txRes.rows[0] as
      | {
          id: string;
          workspace_id: string;
          scope_id: string;
          account_id: string;
          status: string;
          posting_kind: string;
        }
      | undefined;
    if (!txRow) {
      throw new NotFoundError(
        "Settlement transaction not found in active scope",
        { code: "NOT_FOUND" },
      );
    }
    if (
      txRow.workspace_id !== portfolioRow.workspace_id ||
      txRow.scope_id !== portfolioRow.scope_id
    ) {
      throw new ValidationError(
        "Linked settlement transaction must belong to the exact same scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    if (txRow.posting_kind !== "ordinary") {
      throw new ValidationError(
        "Balance adjustment transactions cannot be linked to broker trades",
        { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
      );
    }
    if (txRow.status !== "posted") {
      throw new ConflictError(
        "Cannot link a voided settlement transaction",
        { code: "TRANSACTION_VOIDED" },
      );
    }
    if (
      event.settlementAccountId !== undefined &&
      event.settlementAccountId !== null &&
      txRow.account_id !== event.settlementAccountId
    ) {
      throw new ValidationError(
        "Linked transaction belongs to a different settlement account",
        { code: "SETTLEMENT_ACCOUNT_MISMATCH" },
      );
    }

    const claimedRes = await client.query(
      `SELECT id
       FROM public.trades
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND linked_transaction_id = $3::uuid
         AND status = 'active'
       LIMIT 1`,
      [portfolioRow.workspace_id, portfolioRow.scope_id, txRow.id],
    );
    if (claimedRes.rows.length > 0) {
      throw new ConflictError(
        "Settlement transaction is already linked to a trade",
        { code: "TRADE_CASH_ALREADY_LINKED" },
      );
    }

    settlementAccountId = txRow.account_id;
    linkedTransactionId = txRow.id;
    cashPosted = false;
  } else if (event.postCashMovement === true) {
    const cashDelta = computeTradeCashDeltaMinor({
      kind: parsed.kind,
      gross: parsed.gross,
      fee: parsed.fee,
    });
    if (cashDelta !== 0n) {
      if (settlementAccountId === null || settlementCurrency === null) {
        throw new ValidationError(
          "settlementAccountId is required to post trade cash movement",
          { code: "SETTLEMENT_ACCOUNT_REQUIRED" },
        );
      }
      const tradeCurrency =
        parsed.gross?.currency ??
        parsed.fee?.currency ??
        normalizeCurrency(portfolioRow.currency);

      if (
        parsed.gross &&
        parsed.fee &&
        parsed.fee.minor > 0n &&
        parsed.gross.currency !== parsed.fee.currency
      ) {
        throw new ValidationError(
          `Fee currency (${parsed.fee.currency}) must match gross currency (${parsed.gross.currency}) when posting single cash movement`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      if (tradeCurrency !== settlementCurrency) {
        throw new ValidationError(
          `Trade currency (${tradeCurrency}) does not match settlement account currency (${settlementCurrency})`,
          { code: "CURRENCY_MISMATCH" },
        );
      }

      // Check if an imported settlement movement with matching externalId already exists on this account
      let matchedExistingTxId: Id | null = null;
      if (parsed.externalId !== null) {
        const impRes = await client.query(
          `SELECT t.id
           FROM public.transactions AS t
           WHERE t.workspace_id = $1::uuid
             AND t.scope_id = $2::uuid
             AND t.account_id = $3::uuid
             AND t.status = 'posted'
             AND t.posting_kind = 'ordinary'
             AND t.amount_minor = $4::bigint
             AND t.currency = $5::text
             AND t.source_id IN ($6::text, $7::text)
             AND NOT EXISTS (
               SELECT 1
               FROM public.trades AS tr
               WHERE tr.workspace_id = t.workspace_id
                 AND tr.scope_id = t.scope_id
                 AND tr.linked_transaction_id = t.id
                 AND tr.status = 'active'
             )
           LIMIT 1
           FOR UPDATE OF t`,
          [
            portfolioRow.workspace_id,
            portfolioRow.scope_id,
            settlementAccountId,
            cashDelta.toString(10),
            settlementCurrency,
            parsed.externalId,
            `trade:${portfolioRow.id}:${parsed.externalId}`,
          ],
        );
        matchedExistingTxId =
          (impRes.rows[0] as { id?: string } | undefined)?.id ?? null;
      }

      if (matchedExistingTxId !== null) {
        linkedTransactionId = matchedExistingTxId;
        cashPosted = false;
      } else {
        const fxQuote = await resolveFxQuoteForTradeCash(
          tx,
          settlementCurrency,
          parsed.taxDay,
          event.fxQuote,
        );
        const sourceIdForCash = parsed.externalId
          ? parsed.version > 1 || parsed.supersedesTradeId !== null
            ? `trade:${portfolioRow.id}:${parsed.externalId}:v${parsed.version}`
            : `trade:${portfolioRow.id}:${parsed.externalId}`
          : effectiveTradeId
            ? `trade:${effectiveTradeId}`
            : null;
        const payee = portfolioRow.broker_name ?? portfolioRow.name;
        const title = resolvedInstrument
          ? `${parsed.kind.toUpperCase()} ${resolvedInstrument.symbol}`
          : `${parsed.kind.toUpperCase()} ${portfolioRow.name}`;

        linkedTransactionId = await post(
          tx,
          settlementAccountId,
          {
            sourceId: sourceIdForCash,
            booked: parsed.taxDay,
            occurred: parsed.occurredAt.slice(0, 10),
            amount: { minor: cashDelta, currency: settlementCurrency },
            payee: payee.slice(0, 240),
            title: title.slice(0, 512),
          },
          fxQuote,
          { source: "trade" },
        );
        cashPosted = true;
      }
    }
  }

  // 5. Insert immutable trade row
  const insertCols = effectiveTradeId
    ? `id, workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
       qty_atoms, qty_scale, gross_minor, gross_currency,
       fee_minor, fee_currency, split_n, split_d, external_id,
       settlement_account_id, linked_transaction_id, cash_posted,
       status, version, supersedes_trade_id`
    : `workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
       qty_atoms, qty_scale, gross_minor, gross_currency,
       fee_minor, fee_currency, split_n, split_d, external_id,
       settlement_account_id, linked_transaction_id, cash_posted,
       status, version, supersedes_trade_id`;

  const baseParams: unknown[] = [
    portfolioRow.workspace_id,
    portfolioRow.scope_id,
    portfolioRow.owner_user_id,
    portfolioRow.visibility,
    portfolioRow.id,
    resolvedInstrument?.id ?? null,
    parsed.kind,
    parsed.occurredAt,
    parsed.sequence,
    parsed.taxDay,
    normalizedQtyAtoms !== null ? normalizedQtyAtoms.toString(10) : null,
    normalizedQtyScale,
    parsed.gross ? parsed.gross.minor.toString(10) : null,
    parsed.gross ? parsed.gross.currency : null,
    feeMinor.toString(10),
    feeCurrency,
    parsed.splitRatio ? parsed.splitRatio.n.toString(10) : null,
    parsed.splitRatio ? parsed.splitRatio.d.toString(10) : null,
    parsed.externalId,
    settlementAccountId,
    linkedTransactionId,
    cashPosted,
    "active",
    parsed.version,
    parsed.supersedesTradeId,
  ];

  const valuesSql = effectiveTradeId
    ? `$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
       $6::uuid, $7::uuid, $8::text, $9::timestamptz, $10::integer, $11::date,
       $12::numeric(78,0), $13::smallint, $14::bigint, $15::text,
       $16::bigint, $17::text, $18::numeric(78,0), $19::numeric(78,0), $20::text,
       $21::uuid, $22::uuid, $23::boolean,
       $24::text, $25::integer, $26::uuid`
    : `$1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::uuid, $7::text, $8::timestamptz, $9::integer, $10::date,
       $11::numeric(78,0), $12::smallint, $13::bigint, $14::text,
       $15::bigint, $16::text, $17::numeric(78,0), $18::numeric(78,0), $19::text,
       $20::uuid, $21::uuid, $22::boolean,
       $23::text, $24::integer, $25::uuid`;

  const params = effectiveTradeId
    ? [effectiveTradeId, ...baseParams]
    : baseParams;

  try {
    const inserted = await client.query(
      `INSERT INTO public.trades (${insertCols})
       VALUES (${valuesSql})
       RETURNING id`,
      params,
    );
    return String((inserted.rows[0] as { id: string }).id);
  } catch (err) {
    if (isPgErrorCode(err, "23505")) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("linked_tx")) {
        throw new ConflictError(
          "Settlement transaction is already linked to a trade",
          { code: "TRADE_CASH_ALREADY_LINKED", cause: err },
        );
      }
      throw new ConflictError(
        "Duplicate trade id, externalId, or version conflict",
        { code: "TRADE_CONFLICT", cause: err },
      );
    }
    throw err;
  }
}

/**
 * Atomically marks an active trade as `'superseded'` and records a new
 * versioned replacement trade (`version = old.version + 1`, `supersedesTradeId = old.id`).
 */
export async function supersedeTrade(
  tx: Tx,
  tradeId: Id,
  overrides: Partial<
    Pick<
      Trade,
      | "occurredAt"
      | "sequence"
      | "taxDay"
      | "quantity"
      | "gross"
      | "fee"
      | "splitRatio"
      | "settlementAccountId"
      | "fxQuote"
    >
  >,
): Promise<Id> {
  if (!isUuid(tradeId)) {
    throw new ValidationError("Invalid tradeId: expected UUID", {
      code: "INVALID_TRADE_ID",
    });
  }
  const client = getQueryClient(tx);

  // Follow strict portfolios -> trades -> transactions lock ordering
  const probeRes = await client.query(
    `SELECT portfolio_id
     FROM public.trades
     WHERE id = $1::uuid
     LIMIT 1`,
    [tradeId],
  );
  const probe = probeRes.rows[0] as { portfolio_id: string } | undefined;
  if (!probe) {
    throw new NotFoundError("Trade not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  await client.query(
    `SELECT id FROM public.portfolios WHERE id = $1::uuid FOR UPDATE`,
    [probe.portfolio_id],
  );

  const curRes = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, instrument_id, kind, occurred_at, sequence,
       tax_day::text AS tax_day, qty_atoms::text AS qty_atoms, qty_scale,
       gross_minor::text AS gross_minor, gross_currency,
       fee_minor::text AS fee_minor, fee_currency,
       split_n::text AS split_n, split_d::text AS split_d,
       external_id, settlement_account_id, linked_transaction_id,
       cash_posted, status, version, supersedes_trade_id,
       created_at, revision::text AS revision
     FROM public.trades
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [tradeId],
  );
  const existingRow = curRes.rows[0] as TradeDbRow | undefined;
  if (!existingRow) {
    throw new NotFoundError("Trade not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (existingRow.status !== "active") {
    throw new ConflictError("Only active trades can be superseded", {
      code: "TRADE_NOT_ACTIVE",
    });
  }

  const mapped = mapTradeRow(existingRow);

  if (mapped.cashPosted && mapped.linkedTransactionId !== null) {
    await assertTransactionCanBeVoidedInTx(
      tx,
      { workspaceId: mapped.workspaceId, scopeId: mapped.scopeId },
      mapped.linkedTransactionId,
    );
  }

  await client.query(
    `UPDATE public.trades
     SET status = 'superseded',
         revision = revision + 1
     WHERE id = $1::uuid`,
    [tradeId],
  );

  // Preserve single-attribution cashflow on supersession:
  // - If the prior version auto-posted a cash ledger tx (`cash_posted = true`), void that old posted tx
  //   and re-post a single replacement cash tx when the new version has non-zero net cash movement.
  // - If an imported/manual bank tx was attached (`cash_posted = false`), transfer `linkedTransactionId`
  //   cleanly onto the replacement active row without modifying or duplicating the bank tx.
  if (mapped.cashPosted && mapped.linkedTransactionId !== null) {
    await client.query(
      `UPDATE public.transactions
       SET status = 'voided',
           voided_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'posted'`,
      [mapped.workspaceId, mapped.scopeId, mapped.linkedTransactionId],
    );
  }

  const nextGross =
    overrides.gross !== undefined ? overrides.gross : mapped.gross;
  const nextFee = overrides.fee !== undefined ? overrides.fee : mapped.fee;
  const nextSettlementAccountId =
    overrides.settlementAccountId !== undefined
      ? overrides.settlementAccountId
      : mapped.settlementAccountId;

  const carryLinkedTxId =
    !mapped.cashPosted && mapped.linkedTransactionId !== null
      ? mapped.linkedTransactionId
      : null;

  const shouldRepostCash =
    mapped.cashPosted &&
    nextSettlementAccountId !== null &&
    computeTradeCashDeltaMinor({
      kind: mapped.kind,
      gross: nextGross,
      fee: nextFee,
    }) !== 0n;

  return record(tx, {
    portfolioId: mapped.portfolioId,
    instrument: mapped.instrumentId,
    kind: mapped.kind,
    occurredAt: overrides.occurredAt ?? mapped.occurredAt,
    sequence: overrides.sequence ?? mapped.sequence,
    taxDay: overrides.taxDay ?? mapped.taxDay,
    quantity:
      overrides.quantity !== undefined ? overrides.quantity : mapped.quantity,
    gross: nextGross,
    fee: nextFee,
    splitRatio:
      overrides.splitRatio !== undefined
        ? overrides.splitRatio
        : mapped.splitRatio,
    externalId: mapped.externalId,
    settlementAccountId: nextSettlementAccountId,
    ...(carryLinkedTxId !== null
      ? { linkedTransactionId: carryLinkedTxId }
      : {}),
    ...(shouldRepostCash
      ? {
          postCashMovement: true,
          ...(overrides.fxQuote !== undefined
            ? { fxQuote: overrides.fxQuote }
            : {}),
        }
      : {}),
    supersedesTradeId: mapped.id,
    version: mapped.version + 1,
  });
}

/**
 * Voids an active trade without deleting history, voiding any auto-posted cash
 * transaction (`cash_posted = true`) while leaving imported/manually linked
 * bank transactions untouched.
 */
export async function voidTrade(tx: Tx, tradeId: Id): Promise<TradeRecord> {
  if (!isUuid(tradeId)) {
    throw new ValidationError("Invalid tradeId: expected UUID", {
      code: "INVALID_TRADE_ID",
    });
  }
  const client = getQueryClient(tx);

  // Follow strict portfolios -> trades -> transactions lock ordering
  const probeRes = await client.query(
    `SELECT portfolio_id
     FROM public.trades
     WHERE id = $1::uuid
     LIMIT 1`,
    [tradeId],
  );
  const probe = probeRes.rows[0] as { portfolio_id: string } | undefined;
  if (!probe) {
    throw new NotFoundError("Trade not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  await client.query(
    `SELECT id FROM public.portfolios WHERE id = $1::uuid FOR UPDATE`,
    [probe.portfolio_id],
  );

  const res = await client.query(
    `SELECT
       id, workspace_id, scope_id, portfolio_id, instrument_id,
       kind, status, linked_transaction_id, cash_posted
     FROM public.trades
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [tradeId],
  );
  const row = res.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        portfolio_id: string;
        instrument_id: string | null;
        kind: TradeKind;
        status: TradeStatus;
        linked_transaction_id: string | null;
        cash_posted: boolean;
      }
    | undefined;
  if (!row) {
    throw new NotFoundError("Trade not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (row.status !== "active") {
    throw new ConflictError("Trade is already inactive", {
      code: "TRADE_NOT_ACTIVE",
    });
  }

  // Validate position invariant BEFORE mutating any row
  if (
    (row.kind === "buy" || row.kind === "split") &&
    row.instrument_id !== null
  ) {
    const inst = await getInstrument(tx, row.instrument_id);
    await assertNoNegativeChronologicalPosition(
      tx,
      row.portfolio_id,
      row.instrument_id,
      inst.scale,
      undefined,
      row.id,
    );
  }

  if (row.cash_posted && row.linked_transaction_id !== null) {
    await assertTransactionCanBeVoidedInTx(
      tx,
      { workspaceId: row.workspace_id, scopeId: row.scope_id },
      row.linked_transaction_id,
    );
  }

  await client.query(
    `UPDATE public.trades
     SET status = 'voided',
         revision = revision + 1
     WHERE id = $1::uuid`,
    [tradeId],
  );

  if (row.cash_posted && row.linked_transaction_id !== null) {
    await client.query(
      `UPDATE public.transactions
       SET status = 'voided',
           voided_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'posted'`,
      [row.workspace_id, row.scope_id, row.linked_transaction_id],
    );
  }

  return getTrade(tx, tradeId);
}

/**
 * Links an existing settlement account transaction (`public.transactions`) to an
 * existing unlinked trade in the exact same scope (`cash_posted = false`),
 * guaranteeing 1:1 attribution and zero double-counting of imported bank rows.
 */
export async function linkTradeCash(
  tx: Tx,
  tradeId: Id,
  transactionId: Id,
): Promise<TradeRecord> {
  if (!isUuid(tradeId)) {
    throw new ValidationError("Invalid tradeId: expected UUID", {
      code: "INVALID_TRADE_ID",
    });
  }
  if (!isUuid(transactionId)) {
    throw new ValidationError("Invalid transactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }

  const client = getQueryClient(tx);

  const tradeRes = await client.query(
    `SELECT id, workspace_id, scope_id, portfolio_id, settlement_account_id, linked_transaction_id, status
     FROM public.trades
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [tradeId],
  );
  const tradeRow = tradeRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        portfolio_id: string;
        settlement_account_id: string | null;
        linked_transaction_id: string | null;
        status: TradeStatus;
      }
    | undefined;
  if (!tradeRow) {
    throw new NotFoundError("Trade not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (tradeRow.status !== "active") {
    throw new ConflictError("Cannot link cash to an inactive trade", {
      code: "TRADE_NOT_ACTIVE",
    });
  }
  if (tradeRow.linked_transaction_id !== null) {
    if (tradeRow.linked_transaction_id === transactionId) {
      return getTrade(tx, tradeId);
    }
    throw new ConflictError(
      "Trade already has a linked settlement transaction",
      { code: "TRADE_CASH_ALREADY_LINKED" },
    );
  }

  const txRes = await client.query(
    `SELECT id, workspace_id, scope_id, account_id, status, posting_kind
     FROM public.transactions
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [transactionId],
  );
  const txRow = txRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        account_id: string;
        status: string;
        posting_kind: string;
      }
    | undefined;
  if (!txRow) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    txRow.workspace_id !== tradeRow.workspace_id ||
    txRow.scope_id !== tradeRow.scope_id
  ) {
    throw new ValidationError(
      "Transaction must belong to the exact same scope as the trade",
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (txRow.posting_kind !== "ordinary") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be linked to broker trades",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }
  if (txRow.status !== "posted") {
    throw new ConflictError("Cannot link a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }
  if (
    tradeRow.settlement_account_id !== null &&
    tradeRow.settlement_account_id !== txRow.account_id
  ) {
    throw new ValidationError(
      "Transaction belongs to a different settlement account",
      { code: "SETTLEMENT_ACCOUNT_MISMATCH" },
    );
  }

  try {
    await client.query(
      `UPDATE public.trades
       SET settlement_account_id = COALESCE(settlement_account_id, $2::uuid),
           linked_transaction_id = $3::uuid,
           revision = revision + 1
       WHERE id = $1::uuid`,
      [tradeId, txRow.account_id, txRow.id],
    );
  } catch (err) {
    if (isPgErrorCode(err, "23505")) {
      throw new ConflictError(
        "Settlement transaction is already linked to another trade",
        { code: "TRADE_CASH_ALREADY_LINKED", cause: err },
      );
    }
    throw err;
  }

  return getTrade(tx, tradeId);
}

const TRADE_SELECT_COLUMNS = `
       t.id, t.workspace_id, t.scope_id, t.owner_user_id, t.visibility,
       t.portfolio_id, t.instrument_id,
       i.symbol AS instrument_symbol,
       i.isin AS instrument_isin,
       i.mic AS instrument_mic,
       i.name AS instrument_name,
       i.kind AS instrument_kind,
       t.kind, t.occurred_at, t.sequence,
       t.tax_day::text AS tax_day,
       t.qty_atoms::text AS qty_atoms, t.qty_scale,
       t.gross_minor::text AS gross_minor, t.gross_currency,
       t.fee_minor::text AS fee_minor, t.fee_currency,
       t.split_n::text AS split_n, t.split_d::text AS split_d,
       t.external_id, t.settlement_account_id, t.linked_transaction_id,
       t.cash_posted, t.status, t.version, t.supersedes_trade_id,
       t.created_at, t.revision::text AS revision`;

export async function getTrade(tx: Tx, tradeId: Id): Promise<TradeRecord> {
  if (!isUuid(tradeId)) {
    throw new ValidationError("Invalid tradeId: expected UUID", {
      code: "INVALID_TRADE_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT ${TRADE_SELECT_COLUMNS}
     FROM public.trades AS t
     LEFT JOIN public.instruments AS i ON i.id = t.instrument_id
     WHERE t.id = $1::uuid
     LIMIT 1`,
    [tradeId],
  );
  const row = res.rows[0] as TradeDbRow | undefined;
  if (!row) {
    throw new NotFoundError("Trade not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapTradeRow(row);
}

/**
 * Checks whether a trade (active, superseded, or voided) exists in the given
 * portfolio without loading trade rows into memory.
 */
export async function portfolioTradeExists(
  tx: Tx,
  portfolioId: Id,
  tradeId: Id,
): Promise<boolean> {
  if (!isUuid(portfolioId) || !isUuid(tradeId)) {
    return false;
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT 1
     FROM public.trades
     WHERE portfolio_id = $1::uuid
       AND id = $2::uuid
     LIMIT 1`,
    [portfolioId, tradeId],
  );
  return res.rows.length > 0;
}

async function queryPortfolioTradesBatch(
  client: SqlQueryClient,
  portfolioId: Id,
  includeInactive: boolean,
  batchLimit: number,
  afterTradeId: Id | null,
): Promise<TradeRecord[]> {
  const res =
    afterTradeId === null
      ? await client.query(
          `SELECT ${TRADE_SELECT_COLUMNS}
           FROM public.trades AS t
           LEFT JOIN public.instruments AS i ON i.id = t.instrument_id
           WHERE t.portfolio_id = $1::uuid
             AND ($2::boolean OR t.status = 'active')
           ORDER BY t.occurred_at ASC, t.sequence ASC, t.id ASC
           LIMIT $3::integer`,
          [portfolioId, includeInactive, batchLimit],
        )
      : await client.query(
          `WITH cursor_row AS (
             SELECT occurred_at, sequence, id
             FROM public.trades
             WHERE portfolio_id = $1::uuid
               AND id = $4::uuid
             LIMIT 1
           )
           SELECT ${TRADE_SELECT_COLUMNS}
           FROM public.trades AS t
           CROSS JOIN cursor_row AS c
           LEFT JOIN public.instruments AS i ON i.id = t.instrument_id
           WHERE t.portfolio_id = $1::uuid
             AND ($2::boolean OR t.status = 'active')
             AND (t.occurred_at, t.sequence, t.id) > (c.occurred_at, c.sequence, c.id)
           ORDER BY t.occurred_at ASC, t.sequence ASC, t.id ASC
           LIMIT $3::integer`,
          [portfolioId, includeInactive, batchLimit, afterTradeId],
        );

  return (res.rows as unknown as TradeDbRow[]).map(mapTradeRow);
}

export async function listPortfolioTrades(
  tx: Tx,
  portfolioId: Id,
  options: {
    readonly includeInactive?: boolean;
    readonly limit?: number;
  } = {},
): Promise<TradeRecord[]> {
  await getPortfolio(tx, portfolioId);
  const client = getQueryClient(tx);
  const includeInactive = options.includeInactive ?? false;
  const limit = Math.min(1000, Math.max(1, Math.trunc(options.limit ?? 500)));

  return queryPortfolioTradesBatch(client, portfolioId, includeInactive, limit, null);
}

/**
 * Sequentially loads every trade matching the filter for `portfolioId` using
 * deterministic `(occurred_at, sequence, id)` keyset pagination, avoiding any
 * 500/1000-row silent truncation and avoiding concurrent queries on `tx`.
 */
export async function listAllPortfolioTrades(
  tx: Tx,
  portfolioId: Id,
  options: {
    readonly includeInactive?: boolean;
    readonly batchSize?: number;
  } = {},
): Promise<TradeRecord[]> {
  await getPortfolio(tx, portfolioId);
  const client = getQueryClient(tx);
  const includeInactive = options.includeInactive ?? false;
  const batchSize = Math.min(1000, Math.max(1, Math.trunc(options.batchSize ?? 1000)));

  const all: TradeRecord[] = [];
  let afterTradeId: Id | null = null;
  while (true) {
    const batch = await queryPortfolioTradesBatch(
      client,
      portfolioId,
      includeInactive,
      batchSize,
      afterTradeId,
    );
    all.push(...batch);
    if (batch.length < batchSize) {
      break;
    }
    afterTradeId = batch[batch.length - 1]!.id;
  }
  return all;
}

/**
 * Sequentially loads all active (`status = 'active'`) trades for `portfolioId`
 * in deterministic `(occurred_at, sequence, id)` order without row-cap truncation.
 */
export async function listAllActivePortfolioTrades(
  tx: Tx,
  portfolioId: Id,
): Promise<TradeRecord[]> {
  return listAllPortfolioTrades(tx, portfolioId, { includeInactive: false });
}

/**
 * Loads targeted trade records by ID within `portfolioId` sequentially in chunks,
 * preserving provenance for historical superseded/voided lots without scanning
 * every inactive trade row in the portfolio.
 */
export async function listPortfolioTradesByIds(
  tx: Tx,
  portfolioId: Id,
  tradeIds: readonly Id[],
): Promise<TradeRecord[]> {
  if (tradeIds.length === 0) {
    return [];
  }
  await getPortfolio(tx, portfolioId);
  const client = getQueryClient(tx);

  const uniqueIds: Id[] = [];
  const seen = new Set<Id>();
  for (const id of tradeIds) {
    if (!isUuid(id)) {
      throw new ValidationError("Invalid tradeId: expected UUID", {
        code: "INVALID_TRADE_ID",
      });
    }
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const results: TradeRecord[] = [];
  for (let i = 0; i < uniqueIds.length; i += 1000) {
    const chunk = uniqueIds.slice(i, i + 1000);
    const res = await client.query(
      `SELECT ${TRADE_SELECT_COLUMNS}
       FROM public.trades AS t
       LEFT JOIN public.instruments AS i ON i.id = t.instrument_id
       WHERE t.portfolio_id = $1::uuid
         AND t.id = ANY($2::uuid[])
       ORDER BY t.occurred_at ASC, t.sequence ASC, t.id ASC`,
      [portfolioId, chunk],
    );
    results.push(...(res.rows as unknown as TradeDbRow[]).map(mapTradeRow));
  }
  return results;
}

export interface PositionComputationEvent {
  readonly id: Id;
  readonly kind: TradeKind;
  readonly occurredAt: Instant;
  readonly sequence: number;
  readonly status?: TradeStatus;
  readonly quantity: Qty | null;
  readonly splitRatio: Ratio | null;
}

function replayPositionTimeline(
  events: readonly PositionComputationEvent[],
  instrumentScale: number,
): { readonly finalAtoms: bigint; readonly minAtoms: bigint; readonly scale: number } {
  const scale = assertScale(instrumentScale, "instrumentScale");
  const sorted = [...events]
    .filter((ev) => ev.status === undefined || ev.status === "active")
    .sort(compareTradeOrder);

  let atoms = 0n;
  let minAtoms = 0n;
  for (const ev of sorted) {
    if (ev.kind === "buy" && ev.quantity) {
      const deltaScale = scale - ev.quantity.scale;
      const deltaAtoms =
        deltaScale >= 0
          ? ev.quantity.atoms * 10n ** BigInt(deltaScale)
          : ev.quantity.atoms / 10n ** BigInt(-deltaScale);
      atoms += deltaAtoms;
    } else if (ev.kind === "sell" && ev.quantity) {
      const deltaScale = scale - ev.quantity.scale;
      const deltaAtoms =
        deltaScale >= 0
          ? ev.quantity.atoms * 10n ** BigInt(deltaScale)
          : ev.quantity.atoms / 10n ** BigInt(-deltaScale);
      atoms -= deltaAtoms;
    } else if (ev.kind === "split" && ev.splitRatio) {
      atoms = (atoms * ev.splitRatio.n) / ev.splitRatio.d;
    }
    if (atoms < minAtoms) {
      minAtoms = atoms;
    }
  }

  return { finalAtoms: atoms, minAtoms, scale };
}

/**
 * Pure deterministic BigInt position replay ordered strictly by
 * `(occurredAt ASC, sequence ASC, id ASC)`.
 */
export function computePositionQty(
  events: readonly PositionComputationEvent[],
  instrumentScale: number,
): Qty {
  const { finalAtoms, scale } = replayPositionTimeline(events, instrumentScale);
  return { atoms: finalAtoms, scale };
}

/**
 * Computes the current quantity held of `instrumentId` strictly within
 * `portfolioId` (never aggregating across separate broker accounts).
 */
export async function getPosition(
  tx: Tx,
  portfolioId: Id,
  instrumentId: Id,
  options: { readonly asOf?: Instant } = {},
): Promise<Qty> {
  await getPortfolio(tx, portfolioId);
  const inst = await getInstrument(tx, instrumentId);
  const asOf =
    options.asOf !== undefined ? toIsoInstant(options.asOf, "asOf") : null;

  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       id, kind, occurred_at, sequence,
       qty_atoms::text AS qty_atoms, qty_scale,
       split_n::text AS split_n, split_d::text AS split_d
     FROM public.trades
     WHERE portfolio_id = $1::uuid
       AND instrument_id = $2::uuid
       AND status = 'active'
       AND kind IN ('buy', 'sell', 'split')
       AND ($3::timestamptz IS NULL OR occurred_at <= $3::timestamptz)
     ORDER BY occurred_at ASC, sequence ASC, id ASC`,
    [portfolioId, instrumentId, asOf],
  );

  const events: PositionComputationEvent[] = (
    res.rows as ReadonlyArray<{
      id: string;
      kind: TradeKind;
      occurred_at: Date | string;
      sequence: number;
      qty_atoms: string | null;
      qty_scale: number | null;
      split_n: string | null;
      split_d: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    kind: r.kind,
    occurredAt: toIsoInstant(r.occurred_at),
    sequence: Number(r.sequence),
    status: "active",
    quantity:
      r.qty_atoms !== null && r.qty_scale !== null
        ? { atoms: BigInt(r.qty_atoms), scale: Number(r.qty_scale) }
        : null,
    splitRatio:
      r.split_n !== null && r.split_d !== null
        ? { n: BigInt(r.split_n), d: BigInt(r.split_d) }
        : null,
  }));

  return computePositionQty(events, inst.scale);
}

/**
 * Batch-computes active instrument positions across multiple portfolios in one
 * SQL query (`ANY($1::uuid[])`) to eliminate N+1 query overhead on list endpoints.
 */
export async function listPositionsForPortfolios(
  tx: Tx,
  portfolioIds: readonly Id[],
  options: { readonly asOf?: Instant; readonly includeZero?: boolean } = {},
): Promise<Map<Id, PortfolioPositionRecord[]>> {
  const result = new Map<Id, PortfolioPositionRecord[]>();
  const uniquePortfolioIds = [...new Set(portfolioIds)];
  for (const pid of uniquePortfolioIds) {
    if (!isUuid(pid)) {
      throw new ValidationError("Invalid portfolioId: expected UUID", {
        code: "INVALID_PORTFOLIO_ID",
      });
    }
    result.set(pid, []);
  }
  if (uniquePortfolioIds.length === 0) {
    return result;
  }

  const asOf =
    options.asOf !== undefined ? toIsoInstant(options.asOf, "asOf") : null;
  const includeZero = options.includeZero ?? false;

  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       t.portfolio_id, t.id, t.kind, t.occurred_at, t.sequence,
       t.qty_atoms::text AS qty_atoms, t.qty_scale,
       t.split_n::text AS split_n, t.split_d::text AS split_d,
       i.id AS inst_id, i.isin AS inst_isin, i.mic AS inst_mic,
       i.symbol AS inst_symbol, i.name AS inst_name, i.kind AS inst_kind,
       i.currency AS inst_currency, i.scale AS inst_scale,
       i.created_at AS inst_created_at, i.updated_at AS inst_updated_at
     FROM public.trades AS t
     JOIN public.instruments AS i ON i.id = t.instrument_id
     WHERE t.portfolio_id = ANY($1::uuid[])
       AND t.status = 'active'
       AND t.kind IN ('buy', 'sell', 'split')
       AND ($2::timestamptz IS NULL OR t.occurred_at <= $2::timestamptz)
     ORDER BY t.portfolio_id ASC, t.occurred_at ASC, t.sequence ASC, t.id ASC`,
    [uniquePortfolioIds, asOf],
  );

  const grouped = new Map<
    Id,
    Map<
      Id,
      {
        readonly instrument: InstrumentRecord;
        readonly events: PositionComputationEvent[];
      }
    >
  >();

  for (const row of res.rows as ReadonlyArray<{
    portfolio_id: string;
    id: string;
    kind: TradeKind;
    occurred_at: Date | string;
    sequence: number;
    qty_atoms: string | null;
    qty_scale: number | null;
    split_n: string | null;
    split_d: string | null;
    inst_id: string;
    inst_isin: string | null;
    inst_mic: string | null;
    inst_symbol: string;
    inst_name: string;
    inst_kind: InstrumentKind;
    inst_currency: string;
    inst_scale: number;
    inst_created_at: Date | string;
    inst_updated_at: Date | string;
  }>) {
    let byInstrument = grouped.get(row.portfolio_id);
    if (!byInstrument) {
      byInstrument = new Map();
      grouped.set(row.portfolio_id, byInstrument);
    }
    let bucket = byInstrument.get(row.inst_id);
    if (!bucket) {
      bucket = {
        instrument: mapInstrumentRow({
          id: row.inst_id,
          isin: row.inst_isin,
          mic: row.inst_mic,
          symbol: row.inst_symbol,
          name: row.inst_name,
          kind: row.inst_kind,
          currency: row.inst_currency,
          scale: row.inst_scale,
          created_at: row.inst_created_at,
          updated_at: row.inst_updated_at,
        }),
        events: [],
      };
      byInstrument.set(row.inst_id, bucket);
    }
    bucket.events.push({
      id: row.id,
      kind: row.kind,
      occurredAt: toIsoInstant(row.occurred_at),
      sequence: Number(row.sequence),
      status: "active",
      quantity:
        row.qty_atoms !== null && row.qty_scale !== null
          ? { atoms: BigInt(row.qty_atoms), scale: Number(row.qty_scale) }
          : null,
      splitRatio:
        row.split_n !== null && row.split_d !== null
          ? { n: BigInt(row.split_n), d: BigInt(row.split_d) }
          : null,
    });
  }

  for (const [pid, byInstrument] of grouped.entries()) {
    const positions: PortfolioPositionRecord[] = [];
    for (const { instrument, events } of byInstrument.values()) {
      const qty = computePositionQty(events, instrument.scale);
      if (includeZero || qty.atoms !== 0n) {
        positions.push({
          portfolioId: pid,
          instrument,
          quantity: qty,
        });
      }
    }
    positions.sort(
      (a, b) =>
        a.instrument.symbol.localeCompare(b.instrument.symbol) ||
        a.instrument.id.localeCompare(b.instrument.id),
    );
    result.set(pid, positions);
  }

  return result;
}

/**
 * Lists all active instrument positions held inside a single portfolio.
 */
export async function listPortfolioPositions(
  tx: Tx,
  portfolioId: Id,
  options: { readonly asOf?: Instant; readonly includeZero?: boolean } = {},
): Promise<PortfolioPositionRecord[]> {
  await getPortfolio(tx, portfolioId);
  const byPortfolio = await listPositionsForPortfolios(tx, [portfolioId], options);
  return byPortfolio.get(portfolioId) ?? [];
}
