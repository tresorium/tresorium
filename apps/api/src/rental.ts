import crypto from "node:crypto";
import {
  type CreateRentDueBodyDto,
  CreateRentDueBodySchema,
  type CreateRentDueResponseDto,
  CreateRentDueResponseSchema,
  type CreateRentReceiptBodyDto,
  CreateRentReceiptBodySchema,
  type CreateRentReceiptResponseDto,
  CreateRentReceiptResponseSchema,
  type CreateRentalDepositBodyDto,
  CreateRentalDepositBodySchema,
  type CreateRentalDepositResponseDto,
  CreateRentalDepositResponseSchema,
  type GetRentLedgerQueryDto,
  GetRentLedgerQuerySchema,
  type GetRentalPerformanceQueryDto,
  GetRentalPerformanceQuerySchema,
  type GetRentalTaxQueryDto,
  GetRentalTaxQuerySchema,
  type PropertyIdParamsDto,
  PropertyIdParamsSchema,
  type PropertyUsagePeriodDto,
  type PutRentalTaxBodyDto,
  PutRentalTaxBodySchema,
  type RentDepositHeldByCurrencyDto,
  type RentDueOccurrenceSummaryDto,
  type RentDueRecordDto,
  type RentDueWithReceiptsDto,
  type RentLedgerResponseDto,
  RentLedgerResponseSchema,
  type RentReceiptClassificationDto,
  type RentReceiptRecordDto,
  type RentalDepositKindDto,
  type RentalDepositRecordDto,
  type RentalPerformanceResponseDto,
  RentalPerformanceResponseSchema,
  type RentalTaxByPropertyItemDto,
  type RentalTaxClassificationRecordDto,
  type RentalTaxInputRecordDto,
  type RentalTaxProfileDto,
  type RentalTaxResponseDto,
  RentalTaxResponseSchema,
  type RentalTaxYearParamsDto,
  RentalTaxYearParamsSchema,
  type VehicleTcoAppliedFxRateDto,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  allocateLargestRemainder,
  analyzeRentalPerformance,
  type AppraisalMethod,
  type AssetCostKind,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type CalculationReport,
  type CalculationReportSource,
  clipOwnershipPeriod,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  type DueState,
  expectedNbpFixingDay,
  type Id,
  type Instant,
  isUuid,
  type LoanScheduleMode,
  NotFoundError,
  normalizeCurrency,
  type Period,
  type PropertyAssetKind,
  reducePositiveRatio,
  type RentalPerformanceAppraisalInput,
  type RentalPerformanceDatedAmount,
  type RentalResult,
  type RentalRevenue,
  type Scope,
  type SupportedCurrency,
  type Usage,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { NBP_TABLE_A_SOURCE } from "@tresorium/country-packs/pl/fx";
import {
  getPlRentalTaxRule,
  PL_RENTAL_TAX_ALLOCATION_METHOD,
  rentalTax,
} from "@tresorium/country-packs/pl/rentalTax";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  assertAssetCostsEnabled,
  assertWriterRole,
  isInstallmentTxMonetarilyConsistent,
  type ResolvedHistoricalFx,
  recordAppliedFxRate,
  resolveHistoricalFixingForDay,
  resolveSnapshotFxForPair,
  type SnapshotJoinFields,
} from "./assetCosts.js";
import { reconstructAllowanceFilteredLoanState } from "./assets.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { recalculateScopeWealthFromDay } from "./backfill.js";
import { registerV1Route } from "./routes.js";

export const RENTAL_LEDGER_CALC_VERSION = "rental_ledger.v1" as const;

const RENT_DUE_CREATE_AUDIT_ACTION = "asset.rent_due.create";
const RENT_RECEIPT_CREATE_AUDIT_ACTION = "asset.rent_receipt.create";
const RENTAL_DEPOSIT_CREATE_AUDIT_ACTION = "asset.rental_deposit.create";

export interface RentLedger {
  readonly due: bigint;
  readonly received: bigint;
  readonly arrears: bigint;
  readonly depositLiability: bigint | null;
  readonly passThrough: bigint;
}

export interface RegisterRentalRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly now?: () => Instant;
}

interface RentalAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

interface RealEstatePropertyRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_kind: PropertyAssetKind;
  readonly name: string;
  readonly currency: string;
  readonly acquired_on: string;
  readonly disposed_on: string | null;
  readonly revision: string;
}

interface RentDueDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_id: string;
  readonly usage_id: string;
  readonly contract_id: string | null;
  readonly due_on: string;
  readonly minor: string;
  readonly currency: string;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface RentReceiptJoinedRow {
  readonly id: string;
  readonly due_id: string;
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly minor: string;
  readonly classification: RentReceiptClassificationDto;
  readonly confirmed: boolean;
  readonly booked_on: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface RentalDepositDbRow {
  readonly id: string;
  readonly asset_id: string;
  readonly transaction_id: string | null;
  readonly day: string;
  readonly kind: RentalDepositKindDto;
  readonly minor: string;
  readonly currency: string;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface FlowOccurrenceSummaryDbRow {
  readonly id: string;
  readonly rent_due_id: string | null;
  readonly occurrence_key: string;
  readonly due_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly state: DueState;
  readonly transaction_id: string | null;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

function scheduleRentalAudit(
  tx: Tx,
  options: RentalAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: sanitizeAuditIp(options.auditIp),
          userAgent: sanitizeAuditUserAgent(options.auditUserAgent),
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Post-commit audit logging must not break committed mutations
    }
  });
}

function mapRentDueDto(row: RentDueDbRow): RentDueRecordDto {
  return {
    id: row.id,
    assetId: row.asset_id,
    usageId: row.usage_id,
    contractId: row.contract_id,
    dueOn: assertIsoDay(String(row.due_on).slice(0, 10)),
    minor: assertPgBigInt(BigInt(row.minor), "rent_dues.minor").toString(10),
    currency: normalizeCurrency(row.currency),
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapRentReceiptDto(row: RentReceiptJoinedRow): RentReceiptRecordDto {
  return {
    id: row.id,
    dueId: row.due_id,
    transactionId: row.transaction_id,
    splitId: row.split_id,
    minor: assertPgBigInt(BigInt(row.minor), "rent_receipts.minor").toString(
      10,
    ),
    classification: row.classification,
    confirmed: Boolean(row.confirmed),
    bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
    currency: normalizeCurrency(row.currency),
    payee: row.payee,
    title: row.title,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapRentalDepositDto(row: RentalDepositDbRow): RentalDepositRecordDto {
  return {
    id: row.id,
    assetId: row.asset_id,
    transactionId: row.transaction_id,
    day: assertIsoDay(String(row.day).slice(0, 10)),
    kind: row.kind,
    minor: assertPgBigInt(BigInt(row.minor), "rental_deposits.minor").toString(
      10,
    ),
    currency: normalizeCurrency(row.currency),
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapOccurrenceSummaryDto(
  row: FlowOccurrenceSummaryDbRow,
  overrides?: {
    readonly state: DueState;
    readonly amountMinor: bigint;
    readonly remainingMinor: bigint;
    readonly transactionId: Id | null;
  },
): RentDueOccurrenceSummaryDto {
  const amountMinor = overrides
    ? overrides.amountMinor
    : assertPgBigInt(BigInt(row.amount_minor), "flow_occurrences.amount_minor");
  const state = overrides ? overrides.state : row.state;
  const remainingMinor = overrides
    ? overrides.remainingMinor
    : state === "paid" || state === "cancelled"
      ? 0n
      : amountMinor;
  const matchedTxId = overrides ? overrides.transactionId : row.transaction_id;
  return {
    id: row.id,
    occurrenceKey: row.occurrence_key,
    dueOn: assertIsoDay(String(row.due_on).slice(0, 10)),
    amountMinor: amountMinor.toString(10),
    remainingMinor: remainingMinor.toString(10),
    currency: normalizeCurrency(row.currency),
    state,
    transactionId: matchedTxId,
    matchedTransactionId: matchedTxId,
    revision: BigInt(row.revision).toString(10),
  };
}

async function loadRealEstateProperty(
  tx: Tx,
  assetId: Id,
  options: { readonly forUpdate?: boolean } = {},
): Promise<RealEstatePropertyRow> {
  if (!isUuid(assetId)) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const propRes = await tx.client.query<RealEstatePropertyRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_kind,
       name,
       currency,
       to_char(acquired_on, 'YYYY-MM-DD') AS acquired_on,
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on,
       revision::text AS revision
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     ${options.forUpdate ? "FOR UPDATE" : "LIMIT 1"}`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (prop.asset_kind !== "real_estate") {
    throw new ValidationError(
      "Rental ledger is only available for real_estate properties",
      {
        code: "REAL_ESTATE_ONLY",
        details: { assetId: prop.id, assetKind: prop.asset_kind },
      },
    );
  }
  return prop;
}

// =============================================================================
// 1. POST /assets/:id/rent/dues
// =============================================================================

export async function createRentDue(
  tx: Tx,
  assetId: Id,
  input: CreateRentDueBodyDto,
): Promise<{
  readonly response: CreateRentDueResponseDto;
  readonly scope: Scope;
}> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  const prop = await loadRealEstateProperty(tx, assetId, { forUpdate: true });
  if (prop.disposed_on !== null) {
    throw new ConflictError("Cannot add rent dues to a disposed property", {
      code: "PROPERTY_DISPOSED",
      details: { assetId: prop.id, disposedOn: prop.disposed_on },
    });
  }

  const propCurrency = normalizeCurrency(prop.currency);
  const currency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : propCurrency;
  if (currency !== propCurrency) {
    throw new ValidationError(
      `Rent due currency (${currency}) must match property currency (${propCurrency})`,
      {
        code: "CURRENCY_MISMATCH",
        details: { currency, propertyCurrency: propCurrency },
      },
    );
  }

  const dueOn = assertIsoDay(input.dueOn);
  const minor = assertPgBigInt(BigInt(input.minor), "rent due minor");
  if (minor <= 0n) {
    throw new ValidationError("Rent due amount must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }

  const usageRes = await tx.client.query<{
    id: string;
    kind: Usage;
    from_day: string;
    to_day: string | null;
  }>(
    `SELECT
       id,
       kind,
       to_char(from_day, 'YYYY-MM-DD') AS from_day,
       to_char(to_day, 'YYYY-MM-DD') AS to_day
     FROM public.property_usage
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND id = $4::uuid
     LIMIT 1`,
    [prop.workspace_id, prop.scope_id, prop.id, input.usageId],
  );
  const usage = usageRes.rows[0];
  if (!usage) {
    throw new NotFoundError("Property usage period not found on target property", {
      code: "NOT_FOUND",
    });
  }
  if (usage.kind !== "rent") {
    throw new ConflictError(
      "Rent dues may only be recorded during a property_usage period with kind = 'rent'",
      {
        code: "RENT_USAGE_REQUIRED",
        details: { usageId: usage.id, usageKind: usage.kind },
      },
    );
  }
  const usageFrom = assertIsoDay(usage.from_day);
  const usageTo = usage.to_day ? assertIsoDay(usage.to_day) : null;
  if (dueOn < usageFrom || (usageTo !== null && dueOn >= usageTo)) {
    throw new ConflictError(
      `Rent due date (${dueOn}) falls outside rent usage period [${usageFrom}, ${usageTo ?? "open"})`,
      {
        code: "DUE_OUTSIDE_RENT_USAGE",
        details: { dueOn, usageFrom, usageTo },
      },
    );
  }

  const contractId = input.contractId ?? null;
  if (contractId !== null) {
    const ctRes = await tx.client.query<{ id: string; asset_id: string | null }>(
      `SELECT id, asset_id
       FROM public.contracts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [prop.workspace_id, prop.scope_id, contractId],
    );
    const ct = ctRes.rows[0];
    if (!ct) {
      throw new NotFoundError("Contract not found in property scope", {
        code: "NOT_FOUND",
      });
    }
    if (ct.asset_id !== null && ct.asset_id !== prop.id) {
      throw new ConflictError(
        "Linked contract belongs to a different property",
        { code: "CONTRACT_ASSET_MISMATCH" },
      );
    }
  }

  const notes =
    input.notes !== undefined && input.notes !== null && input.notes.trim().length > 0
      ? input.notes.trim()
      : null;

  const dueIns = await tx.client.query<RentDueDbRow>(
    `INSERT INTO public.rent_dues (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       usage_id,
       contract_id,
       due_on,
       minor,
       currency,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::uuid,
       $8::date,
       $9::bigint,
       $10::text,
       $11::text
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       usage_id,
       contract_id,
       to_char(due_on, 'YYYY-MM-DD') AS due_on,
       minor::text AS minor,
       currency,
       notes,
       created_at,
       updated_at,
       revision::text AS revision`,
    [
      prop.workspace_id,
      prop.scope_id,
      prop.owner_user_id,
      prop.visibility,
      prop.id,
      usage.id,
      contractId,
      dueOn,
      minor.toString(10),
      currency,
      notes,
    ],
  );
  const dueRow = dueIns.rows[0]!;

  // Materialize planned positive inflow flow_occurrence for cashflow forecasting
  const occurrenceKey = `rent_due:${dueRow.id}:${dueOn}`;
  const occIns = await tx.client.query<FlowOccurrenceSummaryDbRow>(
    `INSERT INTO public.flow_occurrences (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       occurrence_key,
       due_on,
       amount_minor,
       currency,
       state,
       rent_due_id,
       transaction_id
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::text,
       $6::date,
       $7::bigint,
       $8::text,
       'planned',
       $9::uuid,
       NULL
     )
     RETURNING
       id,
       rent_due_id,
       occurrence_key,
       to_char(due_on, 'YYYY-MM-DD') AS due_on,
       amount_minor::text AS amount_minor,
       currency,
       state,
       transaction_id,
       revision::text AS revision`,
    [
      prop.workspace_id,
      prop.scope_id,
      prop.owner_user_id,
      prop.visibility,
      occurrenceKey,
      dueOn,
      minor.toString(10),
      currency,
      dueRow.id,
    ],
  );
  const occRow = occIns.rows[0]!;

  return {
    response: {
      due: mapRentDueDto(dueRow),
      occurrence: mapOccurrenceSummaryDto(occRow),
    },
    scope: {
      workspace_id: prop.workspace_id,
      scope_id: prop.scope_id,
      owner_user_id: prop.owner_user_id,
      visibility: prop.visibility,
    },
  };
}

// =============================================================================
// 2. POST /assets/:id/rent/receipts
// =============================================================================

export async function createRentReceipt(
  tx: Tx,
  assetId: Id,
  input: CreateRentReceiptBodyDto,
): Promise<{
  readonly response: CreateRentReceiptResponseDto;
  readonly scope: Scope;
}> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  // Canonical cross-table lock order: lock public.transactions FOR UPDATE BEFORE public.properties FOR UPDATE
  let txRow: {
    id: string;
    scope_id: string;
    booked_on: string;
    amount_minor: string;
    currency: string;
    payee: string;
    title: string;
    status: "posted" | "voided";
    voided_at: Date | string | null;
    posting_kind: "ordinary" | "balance_adjustment";
  } | null = null;
  if (isUuid(input.transactionId)) {
    const txRes = await tx.client.query<{
      id: string;
      scope_id: string;
      booked_on: string;
      amount_minor: string;
      currency: string;
      payee: string;
      title: string;
      status: "posted" | "voided";
      voided_at: Date | string | null;
      posting_kind: "ordinary" | "balance_adjustment";
    }>(
      `SELECT
         id,
         scope_id,
         to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
         amount_minor::text AS amount_minor,
         currency,
         payee,
         title,
         status,
         voided_at,
         posting_kind
       FROM public.transactions
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND id = $1::uuid
       FOR UPDATE`,
      [input.transactionId],
    );
    txRow = txRes.rows[0] ?? null;
  }

  const prop = await loadRealEstateProperty(tx, assetId, { forUpdate: true });

  const dueRes = await tx.client.query<RentDueDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       usage_id,
       contract_id,
       to_char(due_on, 'YYYY-MM-DD') AS due_on,
       minor::text AS minor,
       currency,
       notes,
       created_at,
       updated_at,
       revision::text AS revision
     FROM public.rent_dues
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND id = $4::uuid
     FOR UPDATE`,
    [prop.workspace_id, prop.scope_id, prop.id, input.dueId],
  );
  const dueRow = dueRes.rows[0];
  if (!dueRow) {
    throw new NotFoundError("Rent due not found for target property", {
      code: "NOT_FOUND",
    });
  }

  const minor = assertPgBigInt(BigInt(input.minor), "rent receipt minor");
  if (minor <= 0n) {
    throw new ValidationError("Rent receipt minor must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }

  const classification = input.classification;
  const confirmed =
    classification === "rent"
      ? true
      : input.confirmed !== undefined
        ? Boolean(input.confirmed)
        : false;
  if (classification === "rent" && input.confirmed === false) {
    throw new ValidationError(
      "Receipts with classification 'rent' must be confirmed",
      { code: "INVALID_CONFIRMATION" },
    );
  }

  if (!txRow || txRow.scope_id !== prop.scope_id) {
    throw new NotFoundError("Transaction not found in property scope", {
      code: "NOT_FOUND",
    });
  }
  if (txRow.status !== "posted" || txRow.voided_at !== null) {
    throw new ConflictError(
      "Cannot link a voided transaction to a rent receipt",
      { code: "TRANSACTION_VOIDED" },
    );
  }
  if (txRow.posting_kind !== "ordinary") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be linked as rent receipts",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }
  const txAmountMinor = assertPgBigInt(
    BigInt(txRow.amount_minor),
    "transactions.amount_minor",
  );
  if (txAmountMinor <= 0n) {
    throw new ValidationError(
      "Rent receipts require a positive (inflow) transaction",
      { code: "INVALID_TRANSACTION_SIGN" },
    );
  }
  if (normalizeCurrency(txRow.currency) !== normalizeCurrency(dueRow.currency)) {
    throw new ValidationError(
      `Transaction currency (${txRow.currency}) must match rent due currency (${dueRow.currency})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }

  // Reject linking any transaction that belongs to a confirmed internal transfer pair
  const confirmedTransferRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.transfer_pairs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status = 'confirmed'
       AND (left_transaction_id = $3::uuid OR right_transaction_id = $3::uuid)
     LIMIT 1`,
    [prop.workspace_id, prop.scope_id, txRow.id],
  );
  if (confirmedTransferRes.rows.length > 0) {
    throw new ConflictError(
      "Confirmed internal transfer transactions cannot be linked as rent receipts",
      { code: "CONFIRMED_TRANSFER_FORBIDDEN" },
    );
  }

  const splitId = input.splitId ?? null;
  let splitAmountMinor: bigint | null = null;
  if (splitId !== null) {
    const spRes = await tx.client.query<{ id: string; amount_minor: string }>(
      `SELECT id, amount_minor::text AS amount_minor
       FROM public.splits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND id = $4::uuid
       LIMIT 1`,
      [prop.workspace_id, prop.scope_id, txRow.id, splitId],
    );
    const spRow = spRes.rows[0];
    if (!spRow) {
      throw new NotFoundError("Split not found on linked transaction", {
        code: "NOT_FOUND",
      });
    }
    splitAmountMinor = assertPgBigInt(
      BigInt(spRow.amount_minor),
      "splits.amount_minor",
    );
    if (splitAmountMinor <= 0n) {
      throw new ValidationError(
        "Rent receipts on splits require a positive (inflow) split amount",
        { code: "INVALID_SPLIT_SIGN" },
      );
    }
  }

  // Validate disjointness and allocation headroom on transaction & split
  const existingTxReceiptsRes = await tx.client.query<{
    split_id: string | null;
    minor: string;
  }>(
    `SELECT split_id, minor::text AS minor
     FROM public.rent_receipts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [prop.workspace_id, prop.scope_id, txRow.id],
  );
  let existingReceiptsSum = 0n;
  let existingSplitSum = 0n;
  let hasWhole = false;
  let hasSplit = false;
  for (const r of existingTxReceiptsRes.rows) {
    const m = BigInt(r.minor);
    existingReceiptsSum += m;
    if (r.split_id === null) {
      hasWhole = true;
    } else {
      hasSplit = true;
      if (splitId !== null && r.split_id === splitId) {
        existingSplitSum += m;
      }
    }
  }
  if ((splitId === null && hasSplit) || (splitId !== null && hasWhole)) {
    throw new ConflictError(
      "Cannot mix whole-transaction and split-level rent receipts on the same transaction",
      { code: "DISJOINT_ALLOCATION" },
    );
  }

  const existingOtherRes = await tx.client.query<{
    dep_sum: string;
    pl_sum: string;
    ps_sum: string;
    split_pl_sum: string;
  }>(
    `SELECT
       COALESCE((
         SELECT SUM(minor)
         FROM public.rental_deposits
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = $3::uuid
       ), 0)::text AS dep_sum,
       COALESCE((
         SELECT SUM(principal_minor + own_minor)
         FROM public.personal_loans
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = $3::uuid
       ), 0)::text AS pl_sum,
       COALESCE((
         SELECT SUM(amount_minor)
         FROM public.personal_settlements
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = $3::uuid
       ), 0)::text AS ps_sum,
       COALESCE((
         SELECT SUM(principal_minor + own_minor)
         FROM public.personal_loans
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = $3::uuid
           AND $4::uuid IS NOT NULL
           AND split_id = $4::uuid
       ), 0)::text AS split_pl_sum`,
    [prop.workspace_id, prop.scope_id, txRow.id, splitId],
  );
  const existingDepositsSum = BigInt(existingOtherRes.rows[0]?.dep_sum ?? "0");
  const existingLoansSum = BigInt(existingOtherRes.rows[0]?.pl_sum ?? "0");
  const existingSettlementsSum = BigInt(existingOtherRes.rows[0]?.ps_sum ?? "0");
  const existingSplitLoansSum = BigInt(
    existingOtherRes.rows[0]?.split_pl_sum ?? "0",
  );

  if (
    existingReceiptsSum +
      existingDepositsSum +
      existingLoansSum +
      existingSettlementsSum +
      minor >
    txAmountMinor
  ) {
    throw new ConflictError(
      "Allocated rent receipts, deposits, and personal loan liabilities exceed linked transaction amount",
      { code: "OVER_ALLOCATED" },
    );
  }
  if (
    splitAmountMinor !== null &&
    existingSplitSum + existingSplitLoansSum + minor > splitAmountMinor
  ) {
    throw new ConflictError(
      "Allocated rent receipts and personal loans exceed linked split amount",
      { code: "OVER_ALLOCATED" },
    );
  }

  const insRes = await tx.client.query<{
    id: string;
    due_id: string;
    transaction_id: string;
    split_id: string | null;
    minor: string;
    classification: RentReceiptClassificationDto;
    confirmed: boolean;
    created_at: Date | string;
    updated_at: Date | string;
    revision: string;
  }>(
    `INSERT INTO public.rent_receipts (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       due_id,
       transaction_id,
       split_id,
       minor,
       classification,
       confirmed
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::uuid,
       $8::bigint,
       $9::text,
       $10::boolean
     )
     RETURNING
       id,
       due_id,
       transaction_id,
       split_id,
       minor::text AS minor,
       classification,
       confirmed,
       created_at,
       updated_at,
       revision::text AS revision`,
    [
      prop.workspace_id,
      prop.scope_id,
      prop.owner_user_id,
      prop.visibility,
      dueRow.id,
      txRow.id,
      splitId,
      minor.toString(10),
      classification,
      confirmed,
    ],
  );
  const inserted = insRes.rows[0]!;

  // Recompute due totals across all receipts for this due
  const totalsRes = await tx.client.query<{
    classification: RentReceiptClassificationDto;
    total: string;
  }>(
    `SELECT classification, COALESCE(SUM(minor), 0)::text AS total
     FROM public.rent_receipts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND due_id = $3::uuid
     GROUP BY classification`,
    [prop.workspace_id, prop.scope_id, dueRow.id],
  );
  let receivedMinor = 0n;
  let passThroughMinor = 0n;
  let ownerUtilitiesMinor = 0n;
  for (const row of totalsRes.rows) {
    const val = assertPgBigInt(BigInt(row.total), "rent_receipts sum");
    if (row.classification === "rent") receivedMinor = val;
    else if (row.classification === "pass_through") passThroughMinor = val;
    else if (row.classification === "owner_utilities") ownerUtilitiesMinor = val;
  }

  const dueMinor = assertPgBigInt(BigInt(dueRow.minor), "rent_dues.minor");
  const arrearsMinor = dueMinor > receivedMinor ? dueMinor - receivedMinor : 0n;

  // Update linked flow_occurrence when a 'rent' receipt is posted
  let occurrenceDto: RentDueOccurrenceSummaryDto | null = null;
  const occRes = await tx.client.query<FlowOccurrenceSummaryDbRow>(
    `SELECT
       id,
       rent_due_id,
       occurrence_key,
       to_char(due_on, 'YYYY-MM-DD') AS due_on,
       amount_minor::text AS amount_minor,
       currency,
       state,
       transaction_id,
       revision::text AS revision
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND rent_due_id = $3::uuid
     FOR UPDATE`,
    [prop.workspace_id, prop.scope_id, dueRow.id],
  );
  const existingOcc = occRes.rows[0] ?? null;
  if (existingOcc) {
    if (classification === "rent") {
      if (arrearsMinor > 0n) {
        const updOcc = await tx.client.query<FlowOccurrenceSummaryDbRow>(
          `UPDATE public.flow_occurrences
           SET amount_minor = $4::bigint,
               state = 'planned',
               transaction_id = NULL,
               updated_at = now(),
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           RETURNING
             id,
             rent_due_id,
             occurrence_key,
             to_char(due_on, 'YYYY-MM-DD') AS due_on,
             amount_minor::text AS amount_minor,
             currency,
             state,
             transaction_id,
             revision::text AS revision`,
          [
            prop.workspace_id,
            prop.scope_id,
            existingOcc.id,
            arrearsMinor.toString(10),
          ],
        );
        occurrenceDto = mapOccurrenceSummaryDto(updOcc.rows[0]!);
      } else {
        const updOcc = await tx.client.query<FlowOccurrenceSummaryDbRow>(
          `UPDATE public.flow_occurrences
           SET amount_minor = $4::bigint,
               state = 'paid',
               transaction_id = $5::uuid,
               updated_at = now(),
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           RETURNING
             id,
             rent_due_id,
             occurrence_key,
             to_char(due_on, 'YYYY-MM-DD') AS due_on,
             amount_minor::text AS amount_minor,
             currency,
             state,
             transaction_id,
             revision::text AS revision`,
          [
            prop.workspace_id,
            prop.scope_id,
            existingOcc.id,
            dueMinor.toString(10),
            txRow.id,
          ],
        );
        occurrenceDto = mapOccurrenceSummaryDto(updOcc.rows[0]!);
      }
    } else {
      occurrenceDto = mapOccurrenceSummaryDto(existingOcc);
    }
  }

  return {
    response: {
      receipt: mapRentReceiptDto({
        ...inserted,
        booked_on: txRow.booked_on,
        currency: txRow.currency,
        payee: txRow.payee,
        title: txRow.title,
      }),
      dueSummary: {
        dueId: dueRow.id,
        dueMinor: dueMinor.toString(10),
        receivedMinor: receivedMinor.toString(10),
        arrearsMinor: arrearsMinor.toString(10),
        passThroughMinor: passThroughMinor.toString(10),
        ownerUtilitiesMinor: ownerUtilitiesMinor.toString(10),
      },
      occurrence: occurrenceDto,
    },
    scope: {
      workspace_id: prop.workspace_id,
      scope_id: prop.scope_id,
      owner_user_id: prop.owner_user_id,
      visibility: prop.visibility,
    },
  };
}

// =============================================================================
// 3. POST /assets/:id/rent/deposits
// =============================================================================

export async function createRentalDeposit(
  tx: Tx,
  ctx: Ctx,
  assetId: Id,
  input: CreateRentalDepositBodyDto,
): Promise<{
  readonly response: CreateRentalDepositResponseDto;
  readonly scope: Scope;
}> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  // Canonical cross-table lock order: lock public.transactions FOR UPDATE BEFORE public.properties FOR UPDATE
  let preLockedTxRow: {
    id: string;
    scope_id: string;
    booked_on: string;
    amount_minor: string;
    currency: string;
    status: "posted" | "voided";
    voided_at: Date | string | null;
    posting_kind: "ordinary" | "balance_adjustment";
  } | null = null;
  if (
    input.kind !== "forfeited" &&
    input.transactionId !== undefined &&
    input.transactionId !== null &&
    isUuid(input.transactionId)
  ) {
    const txRes = await tx.client.query<{
      id: string;
      scope_id: string;
      booked_on: string;
      amount_minor: string;
      currency: string;
      status: "posted" | "voided";
      voided_at: Date | string | null;
      posting_kind: "ordinary" | "balance_adjustment";
    }>(
      `SELECT
         id,
         scope_id,
         to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
         amount_minor::text AS amount_minor,
         currency,
         status,
         voided_at,
         posting_kind
       FROM public.transactions
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND id = $1::uuid
       FOR UPDATE`,
      [input.transactionId],
    );
    preLockedTxRow = txRes.rows[0] ?? null;
  }

  const prop = await loadRealEstateProperty(tx, assetId, { forUpdate: true });
  const minor = assertPgBigInt(BigInt(input.minor), "rental deposit minor");
  if (minor <= 0n) {
    throw new ValidationError("Rental deposit amount must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }

  let day: Day;
  let currency: SupportedCurrency;
  let transactionId: Id | null = null;

  if (input.kind === "forfeited") {
    if (input.transactionId !== undefined && input.transactionId !== null) {
      throw new ValidationError(
        "Forfeited rental deposits must not link a cash transaction",
        { code: "FORFEIT_NO_TRANSACTION" },
      );
    }
    if (!input.day) {
      throw new ValidationError(
        "Field 'day' is required for forfeited rental deposits",
        { code: "DAY_REQUIRED" },
      );
    }
    day = assertIsoDay(input.day);
    currency =
      input.currency !== undefined
        ? normalizeCurrency(input.currency)
        : normalizeCurrency(prop.currency);
  } else {
    if (!input.transactionId) {
      throw new ValidationError(
        "Field 'transactionId' is required for received and refunded rental deposits",
        { code: "TRANSACTION_REQUIRED" },
      );
    }
    transactionId = input.transactionId;
    const txRow =
      preLockedTxRow && preLockedTxRow.scope_id === prop.scope_id
        ? preLockedTxRow
        : null;
    if (!txRow) {
      throw new NotFoundError("Transaction not found in property scope", {
        code: "NOT_FOUND",
      });
    }
    if (txRow.status !== "posted" || txRow.voided_at !== null) {
      throw new ConflictError(
        "Cannot link a voided transaction to a rental deposit",
        { code: "TRANSACTION_VOIDED" },
      );
    }
    if (txRow.posting_kind !== "ordinary") {
      throw new ValidationError(
        "Balance adjustment transactions cannot be linked to rental deposits",
        { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
      );
    }
    const txAmountMinor = assertPgBigInt(
      BigInt(txRow.amount_minor),
      "transactions.amount_minor",
    );
    if (input.kind === "received" && txAmountMinor <= 0n) {
      throw new ValidationError(
        "Received rental deposit requires a positive (inflow) transaction",
        { code: "INVALID_TRANSACTION_SIGN" },
      );
    }
    if (input.kind === "refunded" && txAmountMinor >= 0n) {
      throw new ValidationError(
        "Refunded rental deposit requires a negative (outflow) transaction",
        { code: "INVALID_TRANSACTION_SIGN" },
      );
    }
    const txDay = assertIsoDay(txRow.booked_on);
    if (input.day !== undefined && assertIsoDay(input.day) !== txDay) {
      throw new ValidationError(
        `Deposit day (${input.day}) must match linked transaction bookedOn (${txDay})`,
        { code: "DATE_MISMATCH" },
      );
    }
    day = txDay;
    const txCurrency = normalizeCurrency(txRow.currency);
    if (
      input.currency !== undefined &&
      normalizeCurrency(input.currency) !== txCurrency
    ) {
      throw new ValidationError(
        `Deposit currency (${input.currency}) must match linked transaction currency (${txCurrency})`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    currency = txCurrency;

    // Reject linking any transaction that belongs to a confirmed internal transfer pair
    const confirmedTransferRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.transfer_pairs
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND status = 'confirmed'
         AND (left_transaction_id = $3::uuid OR right_transaction_id = $3::uuid)
       LIMIT 1`,
      [prop.workspace_id, prop.scope_id, txRow.id],
    );
    if (confirmedTransferRes.rows.length > 0) {
      throw new ConflictError(
        "Confirmed internal transfer transactions cannot be linked as rental deposits",
        { code: "CONFIRMED_TRANSFER_FORBIDDEN" },
      );
    }

    const allocRes = await tx.client.query<{
      dep_sum: string;
      rr_sum: string;
      pl_sum: string;
      ps_sum: string;
    }>(
      `SELECT
         COALESCE((
           SELECT SUM(d.minor)
           FROM public.rental_deposits AS d
           WHERE d.workspace_id = $1::uuid
             AND d.scope_id = $2::uuid
             AND d.transaction_id = $3::uuid
         ), 0)::text AS dep_sum,
         COALESCE((
           SELECT SUM(rr.minor)
           FROM public.rent_receipts AS rr
           WHERE rr.workspace_id = $1::uuid
             AND rr.scope_id = $2::uuid
             AND rr.transaction_id = $3::uuid
         ), 0)::text AS rr_sum,
         COALESCE((
           SELECT SUM(pl.principal_minor + pl.own_minor)
           FROM public.personal_loans AS pl
           WHERE pl.workspace_id = $1::uuid
             AND pl.scope_id = $2::uuid
             AND pl.transaction_id = $3::uuid
         ), 0)::text AS pl_sum,
         COALESCE((
           SELECT SUM(ps.amount_minor)
           FROM public.personal_settlements AS ps
           WHERE ps.workspace_id = $1::uuid
             AND ps.scope_id = $2::uuid
             AND ps.transaction_id = $3::uuid
         ), 0)::text AS ps_sum`,
      [prop.workspace_id, prop.scope_id, txRow.id],
    );
    const allocated =
      BigInt(allocRes.rows[0]?.dep_sum ?? "0") +
      BigInt(allocRes.rows[0]?.rr_sum ?? "0") +
      BigInt(allocRes.rows[0]?.pl_sum ?? "0") +
      BigInt(allocRes.rows[0]?.ps_sum ?? "0");
    const txAbs = txAmountMinor < 0n ? -txAmountMinor : txAmountMinor;
    if (allocated + minor > txAbs) {
      throw new ConflictError(
        "Total rental deposits, rent receipts, and personal loan allocations on transaction exceed transaction amount",
        { code: "OVER_ALLOCATED" },
      );
    }
  }

  // Enforce chronological & cumulative held deposit balance per (asset_id, currency)
  const existingDepsRes = await tx.client.query<{
    day: string;
    kind: RentalDepositKindDto;
    minor: string;
  }>(
    `SELECT
       to_char(day, 'YYYY-MM-DD') AS day,
       kind,
       minor::text AS minor
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND currency = $4::text
     ORDER BY day ASC, created_at ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id, currency],
  );

  const deltaByDay = new Map<Day, bigint>();
  for (const row of existingDepsRes.rows) {
    const d = assertIsoDay(row.day);
    const m = BigInt(row.minor);
    const signed = row.kind === "received" ? m : -m;
    deltaByDay.set(d, (deltaByDay.get(d) ?? 0n) + signed);
  }
  const candidateSigned = input.kind === "received" ? minor : -minor;
  deltaByDay.set(day, (deltaByDay.get(day) ?? 0n) + candidateSigned);

  const sortedDays = [...deltaByDay.keys()].sort();
  let runningBalance = 0n;
  for (const d of sortedDays) {
    runningBalance += deltaByDay.get(d) ?? 0n;
    if (runningBalance < 0n) {
      throw new ConflictError(
        "Rental deposit refund or forfeiture exceeds held deposit balance",
        {
          code: "INSUFFICIENT_DEPOSIT_BALANCE",
          details: {
            assetId: prop.id,
            currency,
            day: d,
            resultingBalanceMinor: runningBalance.toString(10),
          },
        },
      );
    }
  }

  const notes =
    input.notes !== undefined && input.notes !== null && input.notes.trim().length > 0
      ? input.notes.trim()
      : null;

  const insRes = await tx.client.query<RentalDepositDbRow>(
    `INSERT INTO public.rental_deposits (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       transaction_id,
       day,
       kind,
       minor,
       currency,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::date,
       $8::text,
       $9::bigint,
       $10::text,
       $11::text
     )
     RETURNING
       id,
       asset_id,
       transaction_id,
       to_char(day, 'YYYY-MM-DD') AS day,
       kind,
       minor::text AS minor,
       currency,
       notes,
       created_at,
       revision::text AS revision`,
    [
      prop.workspace_id,
      prop.scope_id,
      prop.owner_user_id,
      prop.visibility,
      prop.id,
      transactionId,
      day,
      input.kind,
      minor.toString(10),
      currency,
      notes,
    ],
  );
  const inserted = insRes.rows[0]!;

  const propScope: Scope = {
    workspace_id: prop.workspace_id,
    scope_id: prop.scope_id,
    owner_user_id: prop.owner_user_id,
    visibility: prop.visibility,
  };

  // Recalculate scope wealth_days from deposit day so payables_minor stays strictly consistent
  await recalculateScopeWealthFromDay(tx, ctx, propScope, day);

  return {
    response: {
      deposit: mapRentalDepositDto(inserted),
      heldBalanceMinor: runningBalance.toString(10),
    },
    scope: propScope,
  };
}

// =============================================================================
// 4. Core Rent Ledger Computation (`rentLedger`) & GET /assets/:id/rent
// =============================================================================

async function computeRentLedgerInternal(
  tx: Tx,
  assetId: Id,
  period: Period,
): Promise<{
  readonly report: CalculationReport<RentLedger>;
  readonly payload: RentLedgerResponseDto;
}> {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const asOf = addCalendarDays(to, -1);

  const prop = await loadRealEstateProperty(tx, assetId);
  const propCurrency = normalizeCurrency(prop.currency);

  const wsRes = await tx.client.query<{ country: string }>(
    `SELECT country
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const country = (wsRes.rows[0]?.country ?? "PL").trim().toUpperCase();

  // Load rent usage periods for UI due creation convenience
  const usageRes = await tx.client.query<{
    id: string;
    from_day: string;
    to_day: string | null;
    kind: Usage;
    revision: string;
  }>(
    `SELECT
       id,
       to_char(from_day, 'YYYY-MM-DD') AS from_day,
       to_char(to_day, 'YYYY-MM-DD') AS to_day,
       kind,
       revision::text AS revision
     FROM public.property_usage
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND kind = 'rent'
     ORDER BY from_day ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const rentUsagePeriods: PropertyUsagePeriodDto[] = usageRes.rows.map((u) => ({
    id: u.id,
    fromDay: assertIsoDay(u.from_day),
    toDay: u.to_day ? assertIsoDay(u.to_day) : null,
    kind: u.kind,
    revision: BigInt(u.revision).toString(10),
  }));

  // Load rent dues inside half-open [from, to)
  const duesRes = await tx.client.query<RentDueDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       usage_id,
       contract_id,
       to_char(due_on, 'YYYY-MM-DD') AS due_on,
       minor::text AS minor,
       currency,
       notes,
       created_at,
       updated_at,
       revision::text AS revision
     FROM public.rent_dues
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND due_on >= $4::date
       AND due_on < $5::date
     ORDER BY due_on ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id, from, to],
  );
  const dueIds = duesRes.rows.map((r) => r.id);

  // Load receipts & occurrences for those dues
  const receiptsByDueId = new Map<Id, RentReceiptJoinedRow[]>();
  const occByDueId = new Map<Id, FlowOccurrenceSummaryDbRow>();
  if (dueIds.length > 0) {
    const receiptsRes = await tx.client.query<RentReceiptJoinedRow>(
      `SELECT
         rr.id,
         rr.due_id,
         rr.transaction_id,
         rr.split_id,
         rr.minor::text AS minor,
         rr.classification,
         rr.confirmed,
         to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
         t.currency,
         t.payee,
         t.title,
         rr.created_at,
         rr.updated_at,
         rr.revision::text AS revision
       FROM public.rent_receipts AS rr
       JOIN public.transactions AS t
         ON t.workspace_id = rr.workspace_id
        AND t.scope_id = rr.scope_id
        AND t.id = rr.transaction_id
       WHERE rr.workspace_id = $1::uuid
         AND rr.scope_id = $2::uuid
         AND rr.due_id = ANY($3::uuid[])
         AND t.booked_on < $4::date
       ORDER BY t.booked_on ASC, rr.created_at ASC, rr.id ASC`,
      [prop.workspace_id, prop.scope_id, dueIds, to],
    );
    for (const r of receiptsRes.rows) {
      const list = receiptsByDueId.get(r.due_id) ?? [];
      list.push(r);
      receiptsByDueId.set(r.due_id, list);
    }

    const occRes = await tx.client.query<FlowOccurrenceSummaryDbRow>(
      `SELECT
         id,
         rent_due_id,
         occurrence_key,
         to_char(due_on, 'YYYY-MM-DD') AS due_on,
         amount_minor::text AS amount_minor,
         currency,
         state,
         transaction_id,
         revision::text AS revision
       FROM public.flow_occurrences
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND rent_due_id = ANY($3::uuid[])`,
      [prop.workspace_id, prop.scope_id, dueIds],
    );
    for (const o of occRes.rows) {
      if (o.rent_due_id) {
        occByDueId.set(o.rent_due_id, o);
      }
    }
  }

  // Load append-only rental_deposits up to period end (day < to)
  const depositsRes = await tx.client.query<RentalDepositDbRow>(
    `SELECT
       id,
       asset_id,
       transaction_id,
       to_char(day, 'YYYY-MM-DD') AS day,
       kind,
       minor::text AS minor,
       currency,
       notes,
       created_at,
       revision::text AS revision
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND day < $4::date
     ORDER BY day ASC, created_at ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id, to],
  );

  const sources: CalculationReportSource[] = [];
  const missingSet = new Set<string>();
  const appliedFxRatesMap = new Map<string, VehicleTcoAppliedFxRateDto>();
  const fxCache = new Map<string, ResolvedHistoricalFx | null>();

  let totalDue = 0n;
  let totalReceived = 0n;
  let totalArrears = 0n;
  let totalPassThrough = 0n;
  let totalOwnerUtilities = 0n;
  let unconfirmedUtilitiesCount = 0;

  const duesWithReceipts: RentDueWithReceiptsDto[] = [];

  for (const dueRow of duesRes.rows) {
    const dueMinor = assertPgBigInt(BigInt(dueRow.minor), "rent_dues.minor");
    const dueOn = assertIsoDay(dueRow.due_on);
    totalDue = assertPgBigInt(totalDue + dueMinor, "totalDue");
    sources.push({
      id: `rent_due:${dueRow.id}`,
      day: dueOn,
      version: BigInt(dueRow.revision).toString(10),
    });

    const receipts = receiptsByDueId.get(dueRow.id) ?? [];
    let dueReceived = 0n;
    let duePassThrough = 0n;
    let dueOwnerUtilities = 0n;

    for (const r of receipts) {
      const m = assertPgBigInt(BigInt(r.minor), "rent_receipts.minor");
      sources.push({
        id: `rent_receipt:${r.id}`,
        day: assertIsoDay(r.booked_on),
        version: BigInt(r.revision).toString(10),
      });
      if (!r.confirmed) {
        unconfirmedUtilitiesCount += 1;
        missingSet.add("unconfirmed_utilities_classification");
      }
      if (r.classification === "rent") {
        dueReceived = assertPgBigInt(dueReceived + m, "dueReceived");
      } else if (r.classification === "pass_through") {
        duePassThrough = assertPgBigInt(duePassThrough + m, "duePassThrough");
      } else if (r.classification === "owner_utilities") {
        dueOwnerUtilities = assertPgBigInt(
          dueOwnerUtilities + m,
          "dueOwnerUtilities",
        );
      }
    }

    const dueArrears = dueMinor > dueReceived ? dueMinor - dueReceived : 0n;
    totalReceived = assertPgBigInt(totalReceived + dueReceived, "totalReceived");
    totalArrears = assertPgBigInt(totalArrears + dueArrears, "totalArrears");
    totalPassThrough = assertPgBigInt(
      totalPassThrough + duePassThrough,
      "totalPassThrough",
    );
    totalOwnerUtilities = assertPgBigInt(
      totalOwnerUtilities + dueOwnerUtilities,
      "totalOwnerUtilities",
    );

    const occ = occByDueId.get(dueRow.id) ?? null;
    // Derive historical occurrence state, remainingMinor, and matchedTransactionId
    // strictly from rent receipts booked BEFORE `to` (ZERO lookahead!).
    let historicalOccDto: RentDueOccurrenceSummaryDto | null = null;
    if (occ) {
      if (occ.state === "cancelled") {
        historicalOccDto = mapOccurrenceSummaryDto(occ, {
          state: "cancelled",
          amountMinor: assertPgBigInt(
            BigInt(occ.amount_minor),
            "flow_occurrences.amount_minor",
          ),
          remainingMinor: 0n,
          transactionId: null,
        });
      } else if (dueArrears > 0n) {
        historicalOccDto = mapOccurrenceSummaryDto(occ, {
          state: "planned",
          amountMinor: dueArrears,
          remainingMinor: dueArrears,
          transactionId: null,
        });
      } else {
        const rentReceiptsBeforeTo = receipts.filter(
          (r) => r.classification === "rent",
        );
        const settledTxId =
          rentReceiptsBeforeTo[rentReceiptsBeforeTo.length - 1]
            ?.transaction_id ?? null;
        historicalOccDto = mapOccurrenceSummaryDto(occ, {
          state: "paid",
          amountMinor: dueMinor,
          remainingMinor: 0n,
          transactionId: settledTxId,
        });
      }
    }
    duesWithReceipts.push({
      due: mapRentDueDto(dueRow),
      receivedMinor: dueReceived.toString(10),
      arrearsMinor: dueArrears.toString(10),
      passThroughMinor: duePassThrough.toString(10),
      ownerUtilitiesMinor: dueOwnerUtilities.toString(10),
      occurrence: historicalOccDto,
      receipts: receipts.map(mapRentReceiptDto),
    });
  }

  // Aggregate held deposits per currency up to period end
  const depTotalsByCcy = new Map<
    SupportedCurrency,
    { received: bigint; refunded: bigint; forfeited: bigint }
  >();
  for (const depRow of depositsRes.rows) {
    const ccy = normalizeCurrency(depRow.currency);
    const m = assertPgBigInt(BigInt(depRow.minor), "rental_deposits.minor");
    sources.push({
      id: `rental_deposit:${depRow.id}`,
      day: assertIsoDay(depRow.day),
      version: BigInt(depRow.revision).toString(10),
    });
    const bucket = depTotalsByCcy.get(ccy) ?? {
      received: 0n,
      refunded: 0n,
      forfeited: 0n,
    };
    if (depRow.kind === "received") bucket.received += m;
    else if (depRow.kind === "refunded") bucket.refunded += m;
    else bucket.forfeited += m;
    depTotalsByCcy.set(ccy, bucket);
  }

  const heldDepositsByCurrency: RentDepositHeldByCurrencyDto[] = [];
  let totalDepositLiability = 0n;
  let depositFxMissing = false;
  for (const ccy of [...depTotalsByCcy.keys()].sort()) {
    const b = depTotalsByCcy.get(ccy)!;
    const held = b.received - b.refunded - b.forfeited;
    const clampedHeld = held > 0n ? held : 0n;
    heldDepositsByCurrency.push({
      currency: ccy,
      receivedMinor: b.received.toString(10),
      refundedMinor: b.refunded.toString(10),
      forfeitedMinor: b.forfeited.toString(10),
      heldMinor: clampedHeld.toString(10),
    });

    if (clampedHeld === 0n) continue;
    if (ccy === propCurrency) {
      totalDepositLiability = assertPgBigInt(
        totalDepositLiability + clampedHeld,
        "totalDepositLiability",
      );
    } else {
      const fx = await resolveHistoricalFixingForDay(
        tx,
        ccy,
        propCurrency,
        asOf,
        country,
        fxCache,
      );
      if (!fx) {
        depositFxMissing = true;
        missingSet.add(`missing_fx:${ccy}/${propCurrency}`);
      } else {
        recordAppliedFxRate(appliedFxRatesMap, fx);
        const conv = convertMoney(
          { minor: clampedHeld, currency: ccy },
          fx.quote,
        );
        totalDepositLiability = assertPgBigInt(
          totalDepositLiability + conv.minor,
          "totalDepositLiability",
        );
      }
    }
  }

  const missing = [...missingSet].sort();
  const complete = missing.length === 0;
  const value: RentLedger = {
    due: totalDue,
    received: totalReceived,
    arrears: totalArrears,
    depositLiability: depositFxMissing ? null : totalDepositLiability,
    passThrough: totalPassThrough,
  };
  const assumptions = [
    "refundable_deposit_is_liability",
    "arrears_from_rent_receipts_only",
    "pass_through_separated_from_owner_income",
    "utilities_classification_requires_confirmation",
    "exact_math",
  ];

  const report: CalculationReport<RentLedger> = {
    value,
    period: { from, to },
    currency: propCurrency,
    complete,
    missing,
    sources,
    asOf,
    version: RENTAL_LEDGER_CALC_VERSION,
    assumptions,
  };

  const payload: RentLedgerResponseDto = {
    assetId: prop.id,
    assetName: prop.name,
    currency: propCurrency,
    acquiredOn: assertIsoDay(prop.acquired_on),
    disposedOn: prop.disposed_on ? assertIsoDay(prop.disposed_on) : null,
    report: {
      value: {
        due: value.due.toString(10),
        received: value.received.toString(10),
        arrears: value.arrears.toString(10),
        depositLiability:
          value.depositLiability !== null
            ? value.depositLiability.toString(10)
            : null,
        passThrough: value.passThrough.toString(10),
      },
      period: { from, to },
      currency: propCurrency,
      complete,
      missing,
      sources,
      asOf,
      version: RENTAL_LEDGER_CALC_VERSION,
      assumptions,
    },
    ownerUtilitiesMinor: totalOwnerUtilities.toString(10),
    unconfirmedUtilitiesCount,
    rentUsagePeriods,
    dues: duesWithReceipts,
    deposits: depositsRes.rows.map(mapRentalDepositDto),
    heldDepositsByCurrency,
    appliedFxRates: [...appliedFxRatesMap.values()],
  };

  return { report, payload };
}

/**
 * Public M3v2-31 domain contract: computes rent due, received, arrears, held
 * refundable deposit liability, and tenant pass-through utilities for a
 * real-estate property over half-open `[period.from, period.to)`.
 */
export async function rentLedger(
  tx: Tx,
  assetId: Id,
  period: Period,
): Promise<CalculationReport<RentLedger>> {
  const { report } = await computeRentLedgerInternal(tx, assetId, period);
  return report;
}

export async function getRentLedgerPayload(
  tx: Tx,
  assetId: Id,
  query: GetRentLedgerQueryDto,
  now?: () => Instant,
  ctx?: Ctx,
): Promise<RentLedgerResponseDto> {
  await assertAssetCostsEnabled(tx);

  if (query.view === "ours" || query.view === "mine") {
    const prop = await loadRealEstateProperty(tx, assetId);
    if (query.view === "ours" && prop.visibility !== "shared") {
      throw new NotFoundError("Property not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (
      query.view === "mine" &&
      (prop.visibility !== "private" ||
        (ctx && prop.owner_user_id !== ctx.user_id))
    ) {
      throw new NotFoundError("Property not found in active scope", {
        code: "NOT_FOUND",
      });
    }
  }

  let from: Day;
  let to: Day;
  if (query.from && query.to) {
    from = assertIsoDay(query.from);
    to = assertIsoDay(query.to);
  } else {
    const wsRes = await tx.client.query<{ timezone: string }>(
      `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
    );
    const tz = wsRes.rows[0]?.timezone ?? "UTC";
    const today = getTodayInTimeZone(tz, now ? new Date(now()) : new Date());
    const year = Number.parseInt(today.slice(0, 4), 10);
    from = query.from
      ? assertIsoDay(query.from)
      : (`${String(year).padStart(4, "0")}-01-01` as Day);
    to = query.to
      ? assertIsoDay(query.to)
      : (`${String(year + 1).padStart(4, "0")}-01-01` as Day);
  }

  const { payload } = await computeRentLedgerInternal(tx, assetId, {
    from,
    to,
  });
  return payload;
}

// =============================================================================
// 4b. M3v2-32 Polish Rental Tax (Ryczałt) per Taxpayer & Year (Strictly Private)
// =============================================================================

interface RentalTaxProfileDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private";
  readonly year: number;
  readonly marital_election: boolean;
  readonly marital_community_confirmed: boolean;
  readonly statement_filed_confirmed: boolean;
  readonly evidence: string | null;
  readonly rule_version: string;
  readonly verified_mixed_excess_split: boolean;
  readonly verified_related_excess_minor: string | null;
  readonly verified_revenue_fingerprint: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface RentalTaxInputDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private";
  readonly year: number;
  readonly property_ref: string;
  readonly day: string;
  readonly eligible_minor: string;
  readonly related: boolean;
  readonly confirmed: boolean;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface RentalTaxClassificationDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private";
  readonly year: number;
  readonly property_ref: string;
  readonly related: boolean;
  readonly confirmed: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

const RESERVED_RENTAL_PROPERTY_REF_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function mapRentalTaxClassificationDto(
  row: RentalTaxClassificationDbRow,
): RentalTaxClassificationRecordDto {
  return {
    id: row.id,
    year: Number(row.year),
    propertyRef: row.property_ref,
    related: Boolean(row.related),
    confirmed: Boolean(row.confirmed),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

export function computeRentalTaxRevenueFingerprint(
  rows: readonly RentalRevenue[],
): string {
  const tuples = rows
    .map(
      (r) =>
        [
          r.propertyRef.trim(),
          assertIsoDay(r.day),
          assertPgBigInt(r.minor, "fingerprint.minor").toString(10),
          r.related ? "1" : "0",
        ] as const,
    )
    .sort((a, b) => {
      for (let i = 0; i < 4; i += 1) {
        if (a[i]! < b[i]!) return -1;
        if (a[i]! > b[i]!) return 1;
      }
      return 0;
    });
  const canonical = JSON.stringify(["tresorium:rental-tax-rev-fp:v1", tuples]);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

interface TaxpayerRentReceiptDbRow {
  readonly receipt_id: string;
  readonly property_id: string;
  readonly property_name: string;
  readonly property_visibility: Visibility;
  readonly booked_on: string;
  readonly minor: string;
  readonly currency: string;
  readonly classification: RentReceiptClassificationDto;
  readonly confirmed: boolean;
  readonly revision: string;
}

function mapRentalTaxInputDto(
  row: RentalTaxInputDbRow,
): RentalTaxInputRecordDto {
  return {
    id: row.id,
    year: Number(row.year),
    propertyRef: row.property_ref,
    day: assertIsoDay(String(row.day).slice(0, 10)),
    eligibleMinor: assertPgBigInt(
      BigInt(row.eligible_minor),
      "rental_tax_inputs.eligible_minor",
    ).toString(10),
    related: Boolean(row.related),
    confirmed: Boolean(row.confirmed),
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

async function resolvePrivateScopeForTaxpayer(
  tx: Tx,
  ctx: Ctx,
): Promise<Scope> {
  const scopeRes = await tx.client.query<{
    workspace_id: string;
    id: string;
    owner_user_id: string;
    visibility: "private";
  }>(
    `SELECT workspace_id, id, owner_user_id, visibility
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND visibility = 'private'
       AND owner_user_id = $1::uuid
     LIMIT 1`,
    [ctx.user_id],
  );
  const row = scopeRes.rows[0];
  if (!row) {
    throw new NotFoundError("Private scope not found for authenticated user", {
      code: "NOT_FOUND",
    });
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: "private",
  };
}

async function loadAndAssertPolishRentalTaxWorkspace(tx: Tx): Promise<{
  readonly kind: "personal" | "household" | "business";
  readonly personal_owner_user_id: string | null;
  readonly country: string;
  readonly timezone: string;
}> {
  const wsRes = await tx.client.query<{
    kind: "personal" | "household" | "business";
    personal_owner_user_id: string | null;
    country: string;
    timezone: string;
  }>(
    `SELECT kind, personal_owner_user_id, country, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const ws = wsRes.rows[0];
  if (!ws) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const country = ws.country.trim().toUpperCase();
  if (country !== "PL") {
    throw new ValidationError(
      `Polish rental flat-rate tax (ryczałt) is only supported for country="PL", received "${country}"`,
      { code: "UNSUPPORTED_TAX_COUNTRY" },
    );
  }
  return {
    kind: ws.kind,
    personal_owner_user_id: ws.personal_owner_user_id,
    country,
    timezone: ws.timezone,
  };
}

interface PolishTaxFxLookupResult {
  readonly fx: ResolvedHistoricalFx | null;
  readonly expectedDay: Day | null;
  readonly unsupportedCalendar?: boolean;
}

/**
 * Polish statutory tax FX resolver per art. 11a ust. 1 ustawy o PIT / art. 6 ust. 1c
 * ustawy o zryczałtowanym podatku dochodowym (`pl.taxfx.art11a.v1`):
 * - Uses strictly NBP Table A (`nbp:a`) direct `CCY -> PLN` average rates.
 * - Computes the EXACT statutory preceding Polish business day (`expectedNbpFixingDay`,
 *   skipping weekends & statutory Polish holidays).
 * - Requires an exact match on `effective_day = expectedDay` AND zero open `market_gaps`
 *   outages covering `expectedDay` — NEVER silently substitutes an older rate when a
 *   business day's NBP fixing failed to ingest, NEVER uses same-day fixings, and NEVER
 *   falls back to ECB rates.
 */
async function resolvePolishArt11aTaxFxForDay(
  tx: Tx,
  fromCurrency: SupportedCurrency,
  receiptDay: Day,
  cache: Map<string, PolishTaxFxLookupResult>,
): Promise<PolishTaxFxLookupResult> {
  if (fromCurrency === "PLN") {
    return { fx: null, expectedDay: null };
  }
  const cacheKey = `${fromCurrency}\u0000PLN\u0000${receiptDay}`;
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  let expectedDay: Day;
  try {
    expectedDay = expectedNbpFixingDay(receiptDay);
  } catch {
    const res: PolishTaxFxLookupResult = {
      fx: null,
      expectedDay: null,
      unsupportedCalendar: true,
    };
    cache.set(cacheKey, res);
    return res;
  }

  const directInstruments = [
    fromCurrency,
    `${fromCurrency}/PLN`,
    `FX:${fromCurrency}/PLN`,
  ];

  // Fail closed if an open market_gaps outage covers this currency/day
  const gapRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.market_gaps
     WHERE source = $1::text
       AND status <> 'resolved'
       AND (
         (
           gap_kind = 'fx'
           AND from_currency = $2::text
           AND to_currency = 'PLN'
           AND (
             requested_day = $3::date
             OR (mode = 'tax' AND requested_day = $4::date)
           )
         )
         OR (
           gap_kind = 'market'
           AND upper(instrument) = ANY($5::text[])
           AND currency = 'PLN'
           AND basis = 'fixing'
           AND interval = '1day'
           AND range_from <= $3::date
           AND range_to >= $3::date
         )
       )
     LIMIT 1`,
    [
      NBP_TABLE_A_SOURCE,
      fromCurrency,
      expectedDay,
      receiptDay,
      directInstruments,
    ],
  );
  if (gapRes.rows.length > 0) {
    const res: PolishTaxFxLookupResult = { fx: null, expectedDay };
    cache.set(cacheKey, res);
    return res;
  }

  const mqRes = await tx.client.query<{
    effective_day: string;
    value_n: string;
    value_d: string;
    source: string;
  }>(
    `SELECT
       effective_day::text AS effective_day,
       value_n::text AS value_n,
       value_d::text AS value_d,
       source
     FROM public.market_quotes
     WHERE source = $1::text
       AND basis = 'fixing'
       AND is_current = true
       AND interval = '1day'
       AND currency = 'PLN'
       AND upper(instrument) = ANY($2::text[])
       AND effective_day = $3::date
     ORDER BY revision DESC, quoted_at DESC
     LIMIT 1`,
    [NBP_TABLE_A_SOURCE, directInstruments, expectedDay],
  );

  const mq = mqRes.rows[0];
  let resolved: ResolvedHistoricalFx | null = null;
  if (mq) {
    const effDay = assertIsoDay(String(mq.effective_day).slice(0, 10));
    const value = reducePositiveRatio(BigInt(mq.value_n), BigInt(mq.value_d));
    resolved = {
      quote: {
        instrument: `${fromCurrency}/PLN`,
        currency: "PLN",
        value,
        at: `${effDay}T00:00:00.000Z`,
        source: NBP_TABLE_A_SOURCE,
        basis: "fixing",
      },
      fromCurrency,
      toCurrency: "PLN",
      effectiveDay: effDay,
      kind: "historical_fixing",
      inverted: false,
    };
  }

  const out: PolishTaxFxLookupResult = { fx: resolved, expectedDay };
  cache.set(cacheKey, out);
  return out;
}

interface LoadedTaxpayerRentalYearState {
  readonly effectiveAsOf: Day;
  readonly profileRow: RentalTaxProfileDbRow | null;
  readonly inputsRows: readonly RentalTaxInputDbRow[];
  readonly classificationsRows: readonly RentalTaxClassificationDbRow[];
  readonly propNamesById: Map<string, string>;
  readonly revenueRows: readonly RentalRevenue[];
  readonly extraMissing: Set<string>;
  readonly extraSources: CalculationReportSource[];
  readonly appliedFxRatesMap: Map<string, VehicleTcoAppliedFxRateDto>;
  readonly unconfirmedReceiptsCount: number;
  readonly unconfirmedInputsCount: number;
  readonly hasMissingFx: boolean;
  readonly hasUnconfirmedClassification: boolean;
}

export async function loadTaxpayerRentalYearState(
  tx: Tx,
  ctx: Ctx,
  privateScope: Scope,
  isPersonalSoloWorkspace: boolean,
  year: number,
  now?: () => Instant,
  options: { readonly excludeTransactionIds?: readonly Id[] } = {},
): Promise<LoadedTaxpayerRentalYearState> {
  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((id) => isUuid(id)))]
      : [];
  const rule = getPlRentalTaxRule(year);
  const fromDay = `${String(year).padStart(4, "0")}-01-01` as Day;
  const yearEnd = `${String(year).padStart(4, "0")}-12-31` as Day;
  const todayPl = getTodayInTimeZone(
    "Europe/Warsaw",
    now ? new Date(now()) : new Date(),
  );
  const effectiveAsOf = yearEnd < todayPl ? yearEnd : todayPl;

  // 1. Load caller's strictly private rental_tax_profile, rental_tax_inputs (<= effectiveAsOf), & rental_tax_classifications
  const profileRes = await tx.client.query<RentalTaxProfileDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility, year,
       marital_election, marital_community_confirmed, statement_filed_confirmed,
       evidence, rule_version,
       verified_mixed_excess_split,
       verified_related_excess_minor::text AS verified_related_excess_minor,
       verified_revenue_fingerprint,
       created_at, updated_at, revision::text AS revision
     FROM public.rental_tax_profiles
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND owner_user_id = $3::uuid
       AND year = $4::integer
     LIMIT 1`,
    [privateScope.workspace_id, privateScope.scope_id, ctx.user_id, year],
  );
  const profileRow = profileRes.rows[0] ?? null;

  const inputsRes = await tx.client.query<RentalTaxInputDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility, year,
       property_ref, to_char(day, 'YYYY-MM-DD') AS day,
       eligible_minor::text AS eligible_minor, related, confirmed,
       notes, created_at, updated_at, revision::text AS revision
     FROM public.rental_tax_inputs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND owner_user_id = $3::uuid
       AND year = $4::integer
     ORDER BY day ASC, property_ref ASC, id ASC`,
    [privateScope.workspace_id, privateScope.scope_id, ctx.user_id, year],
  );

  const classificationsRes =
    await tx.client.query<RentalTaxClassificationDbRow>(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility, year,
         property_ref, related, confirmed,
         created_at, updated_at, revision::text AS revision
       FROM public.rental_tax_classifications
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND owner_user_id = $3::uuid
         AND year = $4::integer
       ORDER BY property_ref ASC, id ASC`,
      [privateScope.workspace_id, privateScope.scope_id, ctx.user_id, year],
    );

  const classificationByPropRef = new Map<
    string,
    RentalTaxClassificationDbRow
  >();
  for (const c of classificationsRes.rows) {
    classificationByPropRef.set(c.property_ref, c);
  }

  // 2. Load cash-basis posted rent_receipts in calendar year [fromDay, effectiveAsOf] attributed to caller
  const receiptsRes = await tx.client.query<TaxpayerRentReceiptDbRow>(
    `SELECT
       rr.id AS receipt_id,
       p.id AS property_id,
       p.name AS property_name,
       p.visibility AS property_visibility,
       to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
       rr.minor::text AS minor,
       t.currency,
       rr.classification,
       rr.confirmed,
       rr.revision::text AS revision
     FROM public.rent_receipts AS rr
     JOIN public.rent_dues AS rd
       ON rd.workspace_id = rr.workspace_id
      AND rd.scope_id = rr.scope_id
      AND rd.id = rr.due_id
     JOIN public.properties AS p
       ON p.workspace_id = rd.workspace_id
      AND p.scope_id = rd.scope_id
      AND p.id = rd.asset_id
     JOIN public.transactions AS t
       ON t.workspace_id = rr.workspace_id
      AND t.scope_id = rr.scope_id
      AND t.id = rr.transaction_id
     WHERE rr.workspace_id = app_rls.ctx_workspace_id()
       AND p.asset_kind = 'real_estate'
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary'
       AND t.booked_on >= $1::date
       AND t.booked_on <= $2::date
       AND (
         (p.visibility = 'private' AND p.owner_user_id = $3::uuid)
         OR ($4::boolean = true AND p.visibility = 'shared')
       )${
         excludedTxIds.length > 0
           ? "\n       AND NOT (rr.transaction_id = ANY($5::uuid[]))"
           : ""
       }
     ORDER BY t.booked_on ASC, p.id ASC, rr.id ASC`,
    excludedTxIds.length > 0
      ? [fromDay, effectiveAsOf, ctx.user_id, isPersonalSoloWorkspace, excludedTxIds]
      : [fromDay, effectiveAsOf, ctx.user_id, isPersonalSoloWorkspace],
  );

  // Load visible property names for friendly breakdown labels (strictly caller's visible rows)
  const propNamesById = new Map<string, string>();
  const propNamesRes = await tx.client.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM public.properties
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND asset_kind = 'real_estate'
       AND (
         (visibility = 'private' AND owner_user_id = $1::uuid)
         OR visibility = 'shared'
       )`,
    [ctx.user_id],
  );
  for (const p of propNamesRes.rows) {
    propNamesById.set(p.id, p.name);
  }

  const revenueRows: RentalRevenue[] = [];
  const extraMissing = new Set<string>();
  const extraSources: CalculationReportSource[] = [];
  const appliedFxRatesMap = new Map<string, VehicleTcoAppliedFxRateDto>();
  const fxCache = new Map<string, PolishTaxFxLookupResult>();

  let unconfirmedReceiptsCount = 0;
  let unconfirmedInputsCount = 0;
  let hasMissingFx = false;
  let hasUnconfirmedClassification = false;

  if (profileRow) {
    extraSources.push({
      id: `rental_tax_profile:${profileRow.id}`,
      day: assertIsoDay(toIsoInstant(profileRow.updated_at).slice(0, 10)),
      version: BigInt(profileRow.revision).toString(10),
    });
  }

  for (const cls of classificationsRes.rows) {
    extraSources.push({
      id: `rental_tax_classification:${cls.id}`,
      day: assertIsoDay(toIsoInstant(cls.updated_at).slice(0, 10)),
      version: BigInt(cls.revision).toString(10),
    });
  }

  for (const r of receiptsRes.rows) {
    const bookedOn = assertIsoDay(r.booked_on);
    propNamesById.set(r.property_id, r.property_name);
    extraSources.push({
      id: `rent_receipt:${r.receipt_id}`,
      day: bookedOn,
      version: BigInt(r.revision).toString(10),
    });

    if (!r.confirmed) {
      unconfirmedReceiptsCount += 1;
      extraMissing.add("unconfirmed_utilities_classification");
      continue;
    }

    if (r.classification === "pass_through") {
      // Confirmed tenant pass-through utilities are strictly excluded from ryczałt base
      continue;
    }

    // Confirmed 'rent' or confirmed 'owner_utilities'
    const receiptMinor = assertPgBigInt(BigInt(r.minor), "rent_receipts.minor");
    const ccy = normalizeCurrency(r.currency);
    let plnMinor: bigint;
    if (ccy === "PLN") {
      plnMinor = receiptMinor;
    } else {
      const fxResult = await resolvePolishArt11aTaxFxForDay(
        tx,
        ccy,
        bookedOn,
        fxCache,
      );
      if (!fxResult.fx) {
        hasMissingFx = true;
        extraMissing.add("missing_fx_rate");
        extraMissing.add(`missing_fx:${ccy}/PLN`);
        if (fxResult.expectedDay) {
          extraMissing.add(`missing_fx:${ccy}/PLN:${fxResult.expectedDay}`);
        } else if (fxResult.unsupportedCalendar) {
          extraMissing.add(
            `unsupported_nbp_calendar:${bookedOn.slice(0, 4)}`,
          );
        }
        continue;
      }
      recordAppliedFxRate(appliedFxRatesMap, fxResult.fx);
      plnMinor = convertMoney(
        { minor: receiptMinor, currency: ccy },
        fxResult.fx.quote,
      ).minor;
    }

    const cls = classificationByPropRef.get(r.property_id);
    let isRelated = Boolean(cls?.related ?? false);
    if (rule.relatedExcessApplies) {
      if (cls && cls.confirmed === true) {
        isRelated = Boolean(cls.related);
      } else {
        hasUnconfirmedClassification = true;
        extraMissing.add("unconfirmed_related_party_classification");
        extraMissing.add(
          `unconfirmed_related_party_classification:${r.property_id}`,
        );
      }
    }

    revenueRows.push({
      propertyRef: r.property_id,
      day: bookedOn,
      minor: plnMinor,
      related: isRelated,
    });
  }

  for (const inp of inputsRes.rows) {
    const day = assertIsoDay(String(inp.day).slice(0, 10));
    // Preserve future-dated inputs in editable `inputsRows` so mid-year saves do not
    // delete them, while strictly excluding them from as-of calculation and sources.
    if (day > effectiveAsOf) {
      continue;
    }
    extraSources.push({
      id: `rental_tax_input:${inp.id}`,
      day,
      version: BigInt(inp.revision).toString(10),
    });
    if (!inp.confirmed) {
      unconfirmedInputsCount += 1;
      extraMissing.add("unconfirmed_rental_tax_input");
      continue;
    }
    revenueRows.push({
      propertyRef: inp.property_ref,
      day,
      minor: assertPgBigInt(
        BigInt(inp.eligible_minor),
        "rental_tax_inputs.eligible_minor",
      ),
      related: Boolean(inp.related),
    });
  }

  return {
    effectiveAsOf,
    profileRow,
    inputsRows: inputsRes.rows,
    classificationsRows: classificationsRes.rows,
    propNamesById,
    revenueRows,
    extraMissing,
    extraSources,
    appliedFxRatesMap,
    unconfirmedReceiptsCount,
    unconfirmedInputsCount,
    hasMissingFx,
    hasUnconfirmedClassification,
  };
}

export async function getRentalTaxYearPayload(
  tx: Tx,
  ctx: Ctx,
  year: number,
  query: GetRentalTaxQueryDto = {},
  now?: () => Instant,
  options: { readonly excludeTransactionIds?: readonly Id[] } = {},
): Promise<RentalTaxResponseDto> {
  await assertAssetCostsEnabled(tx);
  const ws = await loadAndAssertPolishRentalTaxWorkspace(tx);
  const rule = getPlRentalTaxRule(year);

  const privateScope = await resolvePrivateScopeForTaxpayer(tx, ctx);
  const isPersonalSoloWorkspace =
    ws.kind === "personal" && ws.personal_owner_user_id === ctx.user_id;

  const state = await loadTaxpayerRentalYearState(
    tx,
    ctx,
    privateScope,
    isPersonalSoloWorkspace,
    year,
    now,
    options,
  );
  const {
    effectiveAsOf,
    profileRow,
    inputsRows,
    classificationsRows,
    propNamesById,
    revenueRows,
    extraMissing,
    extraSources,
    appliedFxRatesMap,
    unconfirmedReceiptsCount,
    unconfirmedInputsCount,
    hasMissingFx,
    hasUnconfirmedClassification,
  } = state;

  const jointElection = Boolean(
    profileRow &&
      profileRow.marital_election &&
      profileRow.marital_community_confirmed &&
      profileRow.statement_filed_confirmed,
  );

  const currentRevenueFingerprint =
    computeRentalTaxRevenueFingerprint(revenueRows);

  let verifiedMixedExcessSplit: boolean | undefined =
    query.verifiedMixedExcessSplit === "true" ? true : undefined;
  let verifiedRelatedExcessMinor: bigint | undefined =
    query.verifiedRelatedExcessMinor !== undefined
      ? assertPgBigInt(
          BigInt(query.verifiedRelatedExcessMinor),
          "verifiedRelatedExcessMinor",
        )
      : undefined;
  let hasStaleMixedVerification = false;

  if (
    verifiedMixedExcessSplit === undefined &&
    verifiedRelatedExcessMinor === undefined &&
    profileRow?.verified_mixed_excess_split === true
  ) {
    if (
      profileRow.verified_revenue_fingerprint === currentRevenueFingerprint
    ) {
      verifiedMixedExcessSplit = true;
      if (profileRow.verified_related_excess_minor !== null) {
        verifiedRelatedExcessMinor = assertPgBigInt(
          BigInt(profileRow.verified_related_excess_minor),
          "rental_tax_profiles.verified_related_excess_minor",
        );
      }
    } else {
      hasStaleMixedVerification = true;
      extraMissing.add("mixed_excess_verification_stale");
    }
  }

  const calcReport = rentalTax(year, revenueRows, jointElection, {
    verifiedMixedExcessSplit,
    verifiedRelatedExcessMinor,
    asOf: effectiveAsOf,
    extraMissing: [...extraMissing],
    extraSources,
  });

  // Never output a finalized PLN tax total if FX is missing, a 2027+ ledger property lacks confirmed
  // related-party classification, or a previously verified mixed-excess split is stale!
  const blocked =
    hasMissingFx || hasUnconfirmedClassification || hasStaleMixedVerification;
  const effectiveValue = blocked ? null : calcReport.value;
  const effectiveComplete = blocked ? false : calcReport.complete;

  // Summarize revenue per propertyRef (sorted lexicographically)
  let totalQualifiedRevenue = 0n;
  let relatedRevenue = 0n;
  let unrelatedRevenue = 0n;
  const revenueByRef = new Map<string, bigint>();
  for (const row of revenueRows) {
    totalQualifiedRevenue = assertPgBigInt(
      totalQualifiedRevenue + row.minor,
      "totalQualifiedRevenue",
    );
    if (row.related) {
      relatedRevenue = assertPgBigInt(
        relatedRevenue + row.minor,
        "relatedRevenue",
      );
    } else {
      unrelatedRevenue = assertPgBigInt(
        unrelatedRevenue + row.minor,
        "unrelatedRevenue",
      );
    }
    revenueByRef.set(
      row.propertyRef,
      assertPgBigInt(
        (revenueByRef.get(row.propertyRef) ?? 0n) + row.minor,
        "propertyRevenue",
      ),
    );
  }

  const sortedRefs = [...revenueByRef.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const byPropertyBreakdown: RentalTaxByPropertyItemDto[] = sortedRefs.map(
    (ref) => ({
      propertyRef: ref,
      propertyName: propNamesById.get(ref) ?? null,
      revenueMinor: (revenueByRef.get(ref) ?? 0n).toString(10),
      allocatedTaxMinor:
        effectiveValue && effectiveValue.byProperty[ref] !== undefined
          ? effectiveValue.byProperty[ref]!.toString(10)
          : null,
    }),
  );

  const byPropertyDto: Record<string, string> = {};
  if (effectiveValue) {
    for (const [k, v] of Object.entries(effectiveValue.byProperty)) {
      Object.defineProperty(byPropertyDto, k, {
        value: v.toString(10),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  const thresholdMinor = jointElection
    ? rule.jointThresholdMinor
    : rule.standardThresholdMinor;

  const profileDto: RentalTaxProfileDto = profileRow
    ? {
        id: profileRow.id,
        year: Number(profileRow.year),
        maritalElection: Boolean(profileRow.marital_election),
        maritalCommunityConfirmed: Boolean(
          profileRow.marital_community_confirmed,
        ),
        statementFiledConfirmed: Boolean(profileRow.statement_filed_confirmed),
        evidence: profileRow.evidence,
        ruleVersion: profileRow.rule_version,
        verifiedMixedExcessSplit: Boolean(
          profileRow.verified_mixed_excess_split,
        ),
        verifiedRelatedExcessMinor:
          profileRow.verified_related_excess_minor !== null
            ? BigInt(profileRow.verified_related_excess_minor).toString(10)
            : null,
        verifiedRevenueFingerprint: profileRow.verified_revenue_fingerprint,
        revision: BigInt(profileRow.revision).toString(10),
        updatedAt: toIsoInstant(profileRow.updated_at),
      }
    : {
        id: null,
        year,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        evidence: null,
        ruleVersion: rule.version,
        verifiedMixedExcessSplit: false,
        verifiedRelatedExcessMinor: null,
        verifiedRevenueFingerprint: null,
        revision: "0",
        updatedAt: null,
      };

  return {
    year,
    currency: "PLN",
    ruleVersion: rule.version,
    thresholdMinor: thresholdMinor.toString(10),
    totalQualifiedRevenueMinor: totalQualifiedRevenue.toString(10),
    relatedRevenueMinor: relatedRevenue.toString(10),
    unrelatedRevenueMinor: unrelatedRevenue.toString(10),
    baseRateBps: rule.baseRateBps.toString(10),
    excessRateBps: rule.excessRateBps.toString(10),
    relatedExcessRateBps: rule.relatedExcessRateBps.toString(10),
    allocationMethod: PL_RENTAL_TAX_ALLOCATION_METHOD,
    currentRevenueFingerprint,
    profile: profileDto,
    inputs: inputsRows.map(mapRentalTaxInputDto),
    classifications: classificationsRows.map(mapRentalTaxClassificationDto),
    byPropertyBreakdown,
    unconfirmedReceiptsCount,
    unconfirmedInputsCount,
    legalSources: rule.legalSources.map((s) => ({
      title: s.title,
      url: s.url,
      updatedOn: s.updatedOn,
    })),
    appliedFxRates: [...appliedFxRatesMap.values()],
    report: {
      value: effectiveValue
        ? {
            tax: effectiveValue.tax.toString(10),
            byProperty: byPropertyDto,
          }
        : null,
      period: calcReport.period,
      currency: calcReport.currency,
      complete: effectiveComplete,
      missing: calcReport.missing,
      sources: calcReport.sources,
      asOf: calcReport.asOf,
      version: calcReport.version,
      assumptions: calcReport.assumptions,
    },
  };
}

export async function upsertRentalTaxYear(
  tx: Tx,
  ctx: Ctx,
  year: number,
  body: PutRentalTaxBodyDto,
  now?: () => Instant,
): Promise<{
  readonly response: RentalTaxResponseDto;
  readonly scope: Scope;
}> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);
  const ws = await loadAndAssertPolishRentalTaxWorkspace(tx);
  const rule = getPlRentalTaxRule(year);

  const expectedRevision = assertPgBigInt(
    BigInt(body.expectedRevision),
    "expectedRevision",
  );
  if (expectedRevision < 0n) {
    throw new ValidationError(
      "expectedRevision must be a non-negative integer string",
      { code: "INVALID_REVISION" },
    );
  }

  if (
    body.maritalElection &&
    (!body.maritalCommunityConfirmed || !body.statementFiledConfirmed)
  ) {
    throw new ValidationError(
      "Both marital community of property and filed written single-spouse statement must be confirmed for the 200,000 PLN threshold",
      { code: "MARITAL_ELECTION_UNCONFIRMED" },
    );
  }

  if (
    body.verifiedRelatedExcessMinor !== undefined &&
    body.verifiedRelatedExcessMinor !== null &&
    body.verifiedMixedExcessSplit !== true
  ) {
    throw new ValidationError(
      "verifiedMixedExcessSplit must be true when verifiedRelatedExcessMinor is specified",
      { code: "INVALID_MIXED_EXCESS_SPLIT" },
    );
  }

  const evidence =
    body.evidence !== undefined &&
    body.evidence !== null &&
    body.evidence.trim().length > 0
      ? body.evidence.trim()
      : null;
  if (evidence !== null) {
    assertNoCardSecretsInText(evidence, "evidence");
  }

  const normalizedInputs: Array<{
    readonly propertyRef: string;
    readonly day: Day;
    readonly eligibleMinor: bigint;
    readonly related: boolean;
    readonly confirmed: boolean;
    readonly notes: string | null;
  }> = [];

  if (body.inputs !== undefined) {
    for (let i = 0; i < body.inputs.length; i += 1) {
      const item = body.inputs[i]!;
      const propertyRef = item.propertyRef.trim();
      if (
        propertyRef.length === 0 ||
        propertyRef.length > 120 ||
        RESERVED_RENTAL_PROPERTY_REF_KEYS.has(propertyRef)
      ) {
        throw new ValidationError(
          `inputs[${i}].propertyRef must be a valid 1..120 character identifier`,
          { code: "INVALID_PROPERTY_REF" },
        );
      }
      assertNoCardSecretsInText(propertyRef, `inputs[${i}].propertyRef`);

      const day = assertIsoDay(item.day);
      const dayYear = Number.parseInt(day.slice(0, 4), 10);
      if (dayYear !== year) {
        throw new ValidationError(
          `inputs[${i}].day (${day}) must fall within calendar year ${year}`,
          { code: "INVALID_DAY_YEAR", details: { day, year } },
        );
      }

      const eligibleMinor = assertPgBigInt(
        BigInt(item.eligibleMinor),
        `inputs[${i}].eligibleMinor`,
      );
      if (eligibleMinor <= 0n) {
        throw new ValidationError(
          `inputs[${i}].eligibleMinor must be strictly positive`,
          { code: "INVALID_AMOUNT" },
        );
      }

      const notes =
        item.notes !== undefined &&
        item.notes !== null &&
        item.notes.trim().length > 0
          ? item.notes.trim()
          : null;
      if (notes !== null) {
        assertNoCardSecretsInText(notes, `inputs[${i}].notes`);
      }

      normalizedInputs.push({
        propertyRef,
        day,
        eligibleMinor,
        related: Boolean(item.related),
        confirmed: Boolean(item.confirmed),
        notes,
      });
    }
  }

  const normalizedClassifications: Array<{
    readonly propertyRef: string;
    readonly related: boolean;
    readonly confirmed: boolean;
  }> = [];
  if (body.classifications !== undefined) {
    const seenPropRefs = new Set<string>();
    for (let i = 0; i < body.classifications.length; i += 1) {
      const item = body.classifications[i]!;
      const propertyRef = item.propertyRef.trim();
      if (
        propertyRef.length === 0 ||
        propertyRef.length > 120 ||
        RESERVED_RENTAL_PROPERTY_REF_KEYS.has(propertyRef)
      ) {
        throw new ValidationError(
          `classifications[${i}].propertyRef must be a valid 1..120 character identifier`,
          { code: "INVALID_PROPERTY_REF" },
        );
      }
      assertNoCardSecretsInText(
        propertyRef,
        `classifications[${i}].propertyRef`,
      );
      if (seenPropRefs.has(propertyRef)) {
        throw new ValidationError(
          `Duplicate propertyRef "${propertyRef}" in classifications`,
          { code: "DUPLICATE_PROPERTY_REF" },
        );
      }
      seenPropRefs.add(propertyRef);
      normalizedClassifications.push({
        propertyRef,
        related: Boolean(item.related),
        confirmed: Boolean(item.confirmed),
      });
    }
  }

  const privateScope = await resolvePrivateScopeForTaxpayer(tx, ctx);
  const isPersonalSoloWorkspace =
    ws.kind === "personal" && ws.personal_owner_user_id === ctx.user_id;

  // Lock existing profile if present to enforce mandatory optimistic concurrency revision
  const existingRes = await tx.client.query<{ id: string; revision: string }>(
    `SELECT id, revision::text AS revision
     FROM public.rental_tax_profiles
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND owner_user_id = $3::uuid
       AND year = $4::integer
     FOR UPDATE`,
    [privateScope.workspace_id, privateScope.scope_id, ctx.user_id, year],
  );
  const existing = existingRes.rows[0] ?? null;

  let profileId: string;
  if (existing) {
    if (BigInt(existing.revision) !== expectedRevision) {
      throw new ConflictError(
        "Rental tax profile was modified concurrently; reload and retry",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRevision.toString(10),
            actualRevision: existing.revision,
          },
        },
      );
    }

    await tx.client.query(
      `UPDATE public.rental_tax_profiles
       SET marital_election = $1::boolean,
           marital_community_confirmed = $2::boolean,
           statement_filed_confirmed = $3::boolean,
           evidence = $4::text,
           rule_version = $5::text,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $6::uuid
         AND scope_id = $7::uuid
         AND id = $8::uuid`,
      [
        body.maritalElection,
        body.maritalCommunityConfirmed,
        body.statementFiledConfirmed,
        evidence,
        rule.version,
        privateScope.workspace_id,
        privateScope.scope_id,
        existing.id,
      ],
    );
    profileId = existing.id;
  } else {
    if (expectedRevision !== 0n) {
      throw new ConflictError(
        "Rental tax profile does not exist yet for expectedRevision",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRevision.toString(10),
            actualRevision: "0",
          },
        },
      );
    }

    try {
      const insProf = await tx.client.query<{ id: string }>(
        `INSERT INTO public.rental_tax_profiles (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           year,
           marital_election,
           marital_community_confirmed,
           statement_filed_confirmed,
           evidence,
           rule_version
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           'private',
           $4::integer,
           $5::boolean,
           $6::boolean,
           $7::boolean,
           $8::text,
           $9::text
         )
         RETURNING id`,
        [
          privateScope.workspace_id,
          privateScope.scope_id,
          ctx.user_id,
          year,
          body.maritalElection,
          body.maritalCommunityConfirmed,
          body.statementFiledConfirmed,
          evidence,
          rule.version,
        ],
      );
      profileId = insProf.rows[0]!.id;
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        (err as { code?: unknown }).code === "23505" &&
        (err as { constraint?: unknown }).constraint ===
          "rental_tax_profiles_ws_scope_owner_year_unique"
      ) {
        throw new ConflictError(
          "Rental tax profile was created concurrently; reload and retry",
          { code: "REVISION_CONFLICT" },
        );
      }
      throw err;
    }
  }

  if (body.inputs !== undefined) {
    await tx.client.query(
      `DELETE FROM public.rental_tax_inputs
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND owner_user_id = $3::uuid
         AND year = $4::integer`,
      [privateScope.workspace_id, privateScope.scope_id, ctx.user_id, year],
    );

    for (const item of normalizedInputs) {
      await tx.client.query(
        `INSERT INTO public.rental_tax_inputs (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           year,
           property_ref,
           day,
           eligible_minor,
           related,
           confirmed,
           notes
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           'private',
           $4::integer,
           $5::text,
           $6::date,
           $7::bigint,
           $8::boolean,
           $9::boolean,
           $10::text
         )`,
        [
          privateScope.workspace_id,
          privateScope.scope_id,
          ctx.user_id,
          year,
          item.propertyRef,
          item.day,
          item.eligibleMinor.toString(10),
          item.related,
          item.confirmed,
          item.notes,
        ],
      );
    }
  }

  if (body.classifications !== undefined) {
    await tx.client.query(
      `DELETE FROM public.rental_tax_classifications
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND owner_user_id = $3::uuid
         AND year = $4::integer`,
      [privateScope.workspace_id, privateScope.scope_id, ctx.user_id, year],
    );

    for (const item of normalizedClassifications) {
      await tx.client.query(
        `INSERT INTO public.rental_tax_classifications (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           year,
           property_ref,
           related,
           confirmed
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           'private',
           $4::integer,
           $5::text,
           $6::boolean,
           $7::boolean
         )`,
        [
          privateScope.workspace_id,
          privateScope.scope_id,
          ctx.user_id,
          year,
          item.propertyRef,
          item.related,
          item.confirmed,
        ],
      );
    }
  }

  // Persist or clear verified mixed-excess split with SHA-256 revenue fingerprint binding
  if (body.verifiedMixedExcessSplit === true) {
    const state = await loadTaxpayerRentalYearState(
      tx,
      ctx,
      privateScope,
      isPersonalSoloWorkspace,
      year,
      now,
    );
    if (
      state.hasMissingFx ||
      state.hasUnconfirmedClassification ||
      state.unconfirmedReceiptsCount > 0 ||
      state.unconfirmedInputsCount > 0
    ) {
      throw new ValidationError(
        "Cannot verify mixed-excess split while receipts, inputs, classifications, or FX rates are incomplete",
        { code: "INCOMPLETE_REVENUE_FOR_VERIFICATION" },
      );
    }
    if (
      !body.verifiedRevenueFingerprint ||
      body.verifiedRevenueFingerprint.trim().length === 0
    ) {
      throw new ValidationError(
        "verifiedRevenueFingerprint is required when verifiedMixedExcessSplit is true",
        { code: "VERIFIED_FINGERPRINT_REQUIRED" },
      );
    }
    const fingerprint = computeRentalTaxRevenueFingerprint(state.revenueRows);
    if (body.verifiedRevenueFingerprint !== fingerprint) {
      throw new ConflictError(
        "Rental revenue changed since verification review; reload and reconfirm",
        {
          code: "RENTAL_TAX_REVENUE_CHANGED",
          details: {
            expectedFingerprint: body.verifiedRevenueFingerprint,
            currentFingerprint: fingerprint,
          },
        },
      );
    }
    const verifiedRelMinor =
      body.verifiedRelatedExcessMinor !== undefined &&
      body.verifiedRelatedExcessMinor !== null
        ? assertPgBigInt(
            BigInt(body.verifiedRelatedExcessMinor),
            "verifiedRelatedExcessMinor",
          )
        : undefined;
    const jointElection = Boolean(
      body.maritalElection &&
        body.maritalCommunityConfirmed &&
        body.statementFiledConfirmed,
    );
    const checkReport = rentalTax(year, state.revenueRows, jointElection, {
      verifiedMixedExcessSplit: true,
      verifiedRelatedExcessMinor: verifiedRelMinor,
      asOf: state.effectiveAsOf,
    });
    if (checkReport.value === null) {
      throw new ValidationError(
        "Mixed related/unrelated excess split is ambiguous or unverified; provide an explicit verifiedRelatedExcessMinor",
        { code: "AMBIGUOUS_MIXED_EXCESS_SPLIT" },
      );
    }
    await tx.client.query(
      `UPDATE public.rental_tax_profiles
       SET verified_mixed_excess_split = true,
           verified_related_excess_minor = $1::bigint,
           verified_revenue_fingerprint = $2::text,
           updated_at = now()
       WHERE workspace_id = $3::uuid
         AND scope_id = $4::uuid
         AND id = $5::uuid`,
      [
        verifiedRelMinor !== undefined ? verifiedRelMinor.toString(10) : null,
        fingerprint,
        privateScope.workspace_id,
        privateScope.scope_id,
        profileId,
      ],
    );
  } else if (body.verifiedMixedExcessSplit === false) {
    await tx.client.query(
      `UPDATE public.rental_tax_profiles
       SET verified_mixed_excess_split = false,
           verified_related_excess_minor = NULL,
           verified_revenue_fingerprint = NULL,
           updated_at = now()
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [privateScope.workspace_id, privateScope.scope_id, profileId],
    );
  }

  const response = await getRentalTaxYearPayload(tx, ctx, year, {}, now);
  return { response, scope: privateScope };
}

// =============================================================================
// 4c. M3v2-33 Per-Property Rental Economic Performance (NOI, CF, ROI, CoC, XIRR)
// =============================================================================

interface RealEstatePerformancePropertyRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_kind: PropertyAssetKind;
  readonly name: string;
  readonly currency: string;
  readonly acquired_on: string;
  readonly acquisition_cost_minor: string;
  readonly disposed_on: string | null;
  readonly disposal_proceeds_minor: string | null;
  readonly revision: string;
}

const RENTAL_CAPEX_KINDS: ReadonlySet<string> = new Set(["renovation", "capex"]);

function serializeNullableBigInt(v: bigint | null): string | null {
  return v !== null ? v.toString(10) : null;
}

function serializeNullableRatio(
  r: { readonly n: bigint; readonly d: bigint } | null,
): { readonly n: string; readonly d: string } | null {
  return r !== null ? { n: r.n.toString(10), d: r.d.toString(10) } : null;
}

async function computeRentalPerformanceInternal(
  tx: Tx,
  ctx: Ctx,
  assetId: Id,
  period: Period,
  options: {
    readonly view?: View;
    readonly now?: () => Instant;
    readonly excludeTransactionIds?: readonly Id[];
  } = {},
): Promise<{
  readonly report: CalculationReport<RentalResult>;
  readonly payload: RentalPerformanceResponseDto;
}> {
  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((id) => isUuid(id)))]
      : [];
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }
  if (!isUuid(assetId)) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  // 1. Load property and enforce real_estate + scope/view visibility
  const propRes = await tx.client.query<RealEstatePerformancePropertyRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_kind,
       name,
       currency,
       to_char(acquired_on, 'YYYY-MM-DD') AS acquired_on,
       acquisition_cost_minor::text AS acquisition_cost_minor,
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on,
       disposal_proceeds_minor::text AS disposal_proceeds_minor,
       revision::text AS revision
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (prop.asset_kind !== "real_estate") {
    throw new ValidationError(
      "Rental performance is only available for real_estate properties",
      {
        code: "REAL_ESTATE_ONLY",
        details: { assetId: prop.id, assetKind: prop.asset_kind },
      },
    );
  }

  if (options.view === "ours" && prop.visibility !== "shared") {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    options.view === "mine" &&
    (prop.visibility !== "private" || prop.owner_user_id !== ctx.user_id)
  ) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const wsRes = await tx.client.query<{
    kind: "personal" | "household" | "business";
    personal_owner_user_id: string | null;
    country: string;
    timezone: string;
  }>(
    `SELECT kind, personal_owner_user_id, country, timezone
     FROM public.workspaces
     WHERE id = $1::uuid
     LIMIT 1`,
    [prop.workspace_id],
  );
  const ws = wsRes.rows[0];
  const workspaceCountry = (ws?.country ?? "PL").trim().toUpperCase();
  const isPersonalSoloWorkspace =
    ws?.kind === "personal" && ws?.personal_owner_user_id === ctx.user_id;

  const effectiveView: View =
    options.view ??
    (prop.visibility === "shared"
      ? isPersonalSoloWorkspace
        ? "all"
        : "ours"
      : "mine");

  // CRITICAL §3.3 Privacy Invariant: shared ("ours") view MUST NEVER query or reveal private taxpayer tax
  const taxHiddenInSharedView = effectiveView === "ours";

  const propCurrency = normalizeCurrency(prop.currency);
  const acquiredOn = assertIsoDay(prop.acquired_on);
  const disposedOn = prop.disposed_on ? assertIsoDay(prop.disposed_on) : null;
  const acquisitionCostMinor = assertPgBigInt(
    BigInt(prop.acquisition_cost_minor),
    "properties.acquisition_cost_minor",
  );
  const disposalProceedsMinor =
    prop.disposal_proceeds_minor !== null
      ? assertPgBigInt(
          BigInt(prop.disposal_proceeds_minor),
          "properties.disposal_proceeds_minor",
        )
      : null;

  const requestedPeriod: Period = { from, to };
  const clippedPeriod = clipOwnershipPeriod(
    requestedPeriod,
    acquiredOn,
    disposedOn,
  );
  const workspaceTimezone = ws?.timezone?.trim() || "UTC";
  const today = getTodayInTimeZone(
    workspaceTimezone,
    options.now ? new Date(options.now()) : new Date(),
  );
  const periodEndInclusive = addCalendarDays(
    clippedPeriod ? clippedPeriod.to : to,
    -1,
  );
  const asOf = periodEndInclusive <= today ? periodEndInclusive : today;

  const fxCache = new Map<string, ResolvedHistoricalFx | null>();
  const appliedFxRatesMap = new Map<string, VehicleTcoAppliedFxRateDto>();
  const extraMissing = new Set<string>();
  const extraSources: CalculationReportSource[] = [];
  const seenSourceKeys = new Set<string>();
  const pushSource = (src: CalculationReportSource): void => {
    const key = `${src.id}\u0000${src.day}\u0000${src.version}`;
    if (!seenSourceKeys.has(key)) {
      seenSourceKeys.add(key);
      extraSources.push(src);
    }
  };

  // 2. Load property profile (purchase fees & invested equity)
  const profRes = await tx.client.query<{
    id: string;
    purchase_fees_minor: string;
    equity_minor: string | null;
    revision: string;
  }>(
    `SELECT
       id,
       purchase_fees_minor::text AS purchase_fees_minor,
       equity_minor::text AS equity_minor,
       revision::text AS revision
     FROM public.property_profiles
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     LIMIT 1`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const profRow = profRes.rows[0] ?? null;
  const purchaseFeesMinor = profRow
    ? assertPgBigInt(
        BigInt(profRow.purchase_fees_minor),
        "property_profiles.purchase_fees_minor",
      )
    : 0n;
  const investedEquityMinor =
    profRow && profRow.equity_minor !== null
      ? assertPgBigInt(
          BigInt(profRow.equity_minor),
          "property_profiles.equity_minor",
        )
      : null;
  if (profRow) {
    pushSource({
      id: `property_profile:${profRow.id}`,
      day: asOf,
      version: BigInt(profRow.revision).toString(10),
    });
  }

  // 3. Load appraisals (for closing/opening valuations & valueChange)
  const appraisalsRes = await tx.client.query<{
    id: string;
    valued_on: string;
    value_minor: string;
    currency: string;
    method: AppraisalMethod;
    created_at: Date | string;
    revision: string;
  }>(
    `SELECT
       id,
       to_char(valued_on, 'YYYY-MM-DD') AS valued_on,
       value_minor::text AS value_minor,
       currency,
       method,
       created_at,
       revision::text AS revision
     FROM public.appraisals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND property_id = $3::uuid
     ORDER BY valued_on DESC, created_at DESC, id DESC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );

  const appraisals: RentalPerformanceAppraisalInput[] = [];
  for (const row of appraisalsRes.rows) {
    const valuedOn = assertIsoDay(row.valued_on);
    const srcCcy = normalizeCurrency(row.currency);
    const rawMinor = assertPgBigInt(
      BigInt(row.value_minor),
      "appraisals.value_minor",
    );
    if (srcCcy === propCurrency) {
      appraisals.push({
        id: row.id,
        valuedOn,
        valueMinor: rawMinor,
        sourceCurrency: srcCcy,
        method: row.method,
        fxMissing: false,
        createdAt: toIsoInstant(row.created_at),
        revision: BigInt(row.revision).toString(10),
      });
    } else {
      const fx = await resolveHistoricalFixingForDay(
        tx,
        srcCcy,
        propCurrency,
        valuedOn,
        workspaceCountry,
        fxCache,
      );
      if (!fx) {
        appraisals.push({
          id: row.id,
          valuedOn,
          valueMinor: null,
          sourceCurrency: srcCcy,
          method: row.method,
          fxMissing: true,
          createdAt: toIsoInstant(row.created_at),
          revision: BigInt(row.revision).toString(10),
        });
      } else {
        recordAppliedFxRate(appliedFxRatesMap, fx);
        const conv = convertMoney(
          { minor: rawMinor, currency: srcCcy },
          fx.quote,
        ).minor;
        appraisals.push({
          id: row.id,
          valuedOn,
          valueMinor: conv,
          sourceCurrency: srcCcy,
          method: row.method,
          fxMissing: false,
          createdAt: toIsoInstant(row.created_at),
          revision: BigInt(row.revision).toString(10),
        });
      }
    }
  }

  let dueMinor = 0n;
  let receivedMinor = 0n;
  let receiptFxMissing = false;
  const receivedByYear = new Map<number, bigint>();
  const receiptFxMissingByYear = new Set<number>();
  let operatingSum = 0n;
  let operatingFxMissing = false;
  let capexSum = 0n;
  let capexFxMissing = false;
  let priorCapexSum = 0n;
  let priorCapexFxMissing = false;
  let financingFeesSum = 0n;
  let financingFeesFxMissing = false;
  let installmentsSum = 0n;
  let principalSum = 0n;
  let installmentsFxMissing = false;
  let startDebtSum = 0n;
  let startDebtFxMissing = false;
  let endDebtSum = 0n;
  let endDebtFxMissing = false;

  const datedReceipts: RentalPerformanceDatedAmount[] = [];
  const datedOperating: RentalPerformanceDatedAmount[] = [];
  const datedCapex: RentalPerformanceDatedAmount[] = [];
  const datedFinancingFees: RentalPerformanceDatedAmount[] = [];
  const datedInstallments: RentalPerformanceDatedAmount[] = [];
  const datedTaxFlows: RentalPerformanceDatedAmount[] = [];
  let taxMinor: bigint | null = null;

  if (clippedPeriod !== null) {
    const { from: clippedFrom, to: clippedTo } = clippedPeriod;
    const clippedEndInclusive = addCalendarDays(clippedTo, -1);
    const effectiveEndInclusive =
      clippedEndInclusive <= asOf ? clippedEndInclusive : asOf;
    const effectiveTo =
      clippedFrom <= effectiveEndInclusive
        ? addCalendarDays(effectiveEndInclusive, 1)
        : clippedFrom;

    // 4. Load rent dues inside [clippedFrom, effectiveTo)
    const duesRes = await tx.client.query<{
      id: string;
      due_on: string;
      minor: string;
      currency: string;
      revision: string;
    }>(
      `SELECT
         id,
         to_char(due_on, 'YYYY-MM-DD') AS due_on,
         minor::text AS minor,
         currency,
         revision::text AS revision
       FROM public.rent_dues
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND asset_id = $3::uuid
         AND due_on >= $4::date
         AND due_on < $5::date
       ORDER BY due_on ASC, id ASC`,
      [prop.workspace_id, prop.scope_id, prop.id, clippedFrom, effectiveTo],
    );
    for (const d of duesRes.rows) {
      const m = assertPgBigInt(BigInt(d.minor), "rent_dues.minor");
      dueMinor = assertPgBigInt(dueMinor + m, "dueMinor");
      pushSource({
        id: `rent_due:${d.id}`,
        day: assertIsoDay(d.due_on),
        version: BigInt(d.revision).toString(10),
      });
    }

    // 5. Load cash-basis posted rent receipts inside [clippedFrom, clippedTo)
    //    (excludes pass_through utilities and refundable deposits)
    const rcptRes = await tx.client.query<{
      id: string;
      minor: string;
      classification: RentReceiptClassificationDto;
      confirmed: boolean;
      booked_on: string;
      currency: string;
      revision: string;
    }>(
      `SELECT
         rr.id,
         rr.minor::text AS minor,
         rr.classification,
         rr.confirmed,
         to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
         t.currency,
         rr.revision::text AS revision
       FROM public.rent_receipts AS rr
       JOIN public.rent_dues AS rd
         ON rd.workspace_id = rr.workspace_id
        AND rd.scope_id = rr.scope_id
        AND rd.id = rr.due_id
       JOIN public.transactions AS t
         ON t.workspace_id = rr.workspace_id
        AND t.scope_id = rr.scope_id
        AND t.id = rr.transaction_id
       WHERE rr.workspace_id = $1::uuid
         AND rr.scope_id = $2::uuid
         AND rd.asset_id = $3::uuid
         AND t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.posting_kind = 'ordinary'
         AND t.booked_on >= $4::date
         AND t.booked_on < $5::date${
           excludedTxIds.length > 0
             ? "\n         AND NOT (rr.transaction_id = ANY($6::uuid[]))"
             : ""
         }
       ORDER BY t.booked_on ASC, rr.created_at ASC, rr.id ASC`,
      excludedTxIds.length > 0
        ? [prop.workspace_id, prop.scope_id, prop.id, clippedFrom, effectiveTo, excludedTxIds]
        : [prop.workspace_id, prop.scope_id, prop.id, clippedFrom, effectiveTo],
    );

    for (const r of rcptRes.rows) {
      const bookedOn = assertIsoDay(r.booked_on);
      pushSource({
        id: `rent_receipt:${r.id}`,
        day: bookedOn,
        version: BigInt(r.revision).toString(10),
      });
      if (!r.confirmed) {
        extraMissing.add("unconfirmed_utilities_classification");
        continue;
      }
      if (r.classification === "pass_through") {
        // Confirmed tenant pass-through utilities are strictly excluded from rental cash receipts
        continue;
      }
      // Confirmed 'rent' and confirmed 'owner_utilities' both enter owner rental cashflow & XIRR
      const rcptYear = Number.parseInt(bookedOn.slice(0, 4), 10);
      const rawMinor = assertPgBigInt(BigInt(r.minor), "rent_receipts.minor");
      const srcCcy = normalizeCurrency(r.currency);
      let convMinor = rawMinor;
      if (srcCcy !== propCurrency) {
        const fx = await resolveHistoricalFixingForDay(
          tx,
          srcCcy,
          propCurrency,
          bookedOn,
          workspaceCountry,
          fxCache,
        );
        if (!fx) {
          receiptFxMissing = true;
          receiptFxMissingByYear.add(rcptYear);
          extraMissing.add(`missing_fx_rate:${srcCcy}->${propCurrency}`);
          continue;
        }
        recordAppliedFxRate(appliedFxRatesMap, fx);
        convMinor = convertMoney(
          { minor: rawMinor, currency: srcCcy },
          fx.quote,
        ).minor;
      }
      receivedMinor = assertPgBigInt(receivedMinor + convMinor, "receivedMinor");
      receivedByYear.set(
        rcptYear,
        assertPgBigInt(
          (receivedByYear.get(rcptYear) ?? 0n) + convMinor,
          "receivedByYear",
        ),
      );
      datedReceipts.push({ day: bookedOn, minor: convMinor });
    }
    if (receiptFxMissing) {
      extraMissing.add("missing_receipt_fx");
    }

    // 6. Load installment link deduplication map across scope
    const linkedTxRes = await tx.client.query<
      {
        linked_transaction_id: string;
        inst_total_minor: string;
        property_id: string | null;
        loan_currency: string;
        tx_amount_minor: string | null;
        tx_currency: string | null;
        tx_status: string | null;
        tx_voided_at: Date | string | null;
        tx_base_amount_minor: string | null;
        tx_base_currency: string | null;
      } & SnapshotJoinFields
    >(
      `SELECT
         ins.linked_transaction_id,
         ins.total_minor::text AS inst_total_minor,
         ln.property_id,
         ln.currency AS loan_currency,
         t.amount_minor::text AS tx_amount_minor,
         t.currency AS tx_currency,
         t.status AS tx_status,
         t.voided_at AS tx_voided_at,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         fs.from_currency AS snap_from_currency,
         fs.to_currency AS snap_to_currency,
         fs.rate_n::text AS snap_rate_n,
         fs.rate_d::text AS snap_rate_d,
         to_char(fs.effective_day, 'YYYY-MM-DD') AS snap_effective_day,
         fs.source AS snap_source,
         fs.basis AS snap_basis
       FROM public.installments AS ins
       JOIN public.loans AS ln
         ON ln.workspace_id = ins.workspace_id
        AND ln.scope_id = ins.scope_id
        AND ln.id = ins.loan_id
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = ins.workspace_id
        AND t.scope_id = ins.scope_id
        AND t.id = ins.linked_transaction_id
       LEFT JOIN public.fx_snapshots AS fs
         ON fs.workspace_id = t.workspace_id
        AND fs.scope_id = t.scope_id
        AND fs.id = t.fx_snapshot_id
       WHERE ins.workspace_id = $1::uuid
         AND ins.scope_id = $2::uuid
         AND ins.linked_transaction_id IS NOT NULL${
           excludedTxIds.length > 0
             ? "\n         AND NOT (ins.linked_transaction_id = ANY($3::uuid[]))"
             : ""
         }`,
      excludedTxIds.length > 0
        ? [prop.workspace_id, prop.scope_id, excludedTxIds]
        : [prop.workspace_id, prop.scope_id],
    );

    const allPropertyInstallmentLinkedTxIds = new Set<Id>();
    const conflictingInstallmentLinkedTxIds = new Set<Id>();
    const mismatchedInstallmentLinkedTxIds = new Set<Id>();

    for (const r of linkedTxRes.rows) {
      if (r.property_id === prop.id) {
        allPropertyInstallmentLinkedTxIds.add(r.linked_transaction_id);
        const consistent = isInstallmentTxMonetarilyConsistent({
          installmentTotalMinor: assertPgBigInt(
            BigInt(r.inst_total_minor),
            "installments.total_minor",
          ),
          loanCurrency: normalizeCurrency(r.loan_currency),
          txAmountMinor: r.tx_amount_minor,
          txCurrency: r.tx_currency,
          txStatus: r.tx_status,
          txVoidedAt: r.tx_voided_at,
          txBaseAmountMinor: r.tx_base_amount_minor,
          txBaseCurrency: r.tx_base_currency,
          snapshot: r,
        });
        if (!consistent) {
          mismatchedInstallmentLinkedTxIds.add(r.linked_transaction_id);
        }
      } else {
        conflictingInstallmentLinkedTxIds.add(r.linked_transaction_id);
      }
    }

    // 7. Load all loans linked to this property (including paid-off/archived for exact historical debt service & principal)
    const loansRes = await tx.client.query<{
      id: string;
      currency: string;
      principal_minor: string;
      current_balance_minor: string;
      annual_rate_bps: number;
      term_months: number;
      remaining_months: number;
      prepayment_mode: LoanScheduleMode;
      scheduled_payment_minor: string;
      started_on: string;
      closed_at: Date | string | null;
      revision: string;
    }>(
      `SELECT
         id,
         currency,
         principal_minor::text AS principal_minor,
         current_balance_minor::text AS current_balance_minor,
         annual_rate_bps,
         term_months,
         remaining_months,
         prepayment_mode,
         scheduled_payment_minor::text AS scheduled_payment_minor,
         to_char(started_on, 'YYYY-MM-DD') AS started_on,
         closed_at,
         revision::text AS revision
       FROM public.loans
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND property_id = $3::uuid
       ORDER BY created_at ASC, id ASC`,
      [prop.workspace_id, prop.scope_id, prop.id],
    );

    // Load ALL installments (including any allowance-excluded ones) so we can
    // reconstruct unaffected opening/closing loan balances cleanly when excluded
    // repayments exist, covering both isolated and intermediate excluded rows.
    const allInstRes = await tx.client.query<
      {
        id: string;
        loan_id: string;
        paid_on: string;
        opening_balance_minor: string;
        principal_minor: string;
        interest_minor: string;
        extra_minor: string;
        total_minor: string;
        outstanding_minor: string;
        annual_rate_bps: number;
        linked_transaction_id: string | null;
        loan_currency: string;
        revision: string;
        tx_amount_minor: string | null;
        tx_currency: string | null;
        tx_base_amount_minor: string | null;
        tx_base_currency: string | null;
      } & SnapshotJoinFields
    >(
      `SELECT
         ins.id,
         ins.loan_id,
         to_char(ins.paid_on, 'YYYY-MM-DD') AS paid_on,
         ins.opening_balance_minor::text AS opening_balance_minor,
         ins.principal_minor::text AS principal_minor,
         ins.interest_minor::text AS interest_minor,
         ins.extra_minor::text AS extra_minor,
         ins.total_minor::text AS total_minor,
         ins.outstanding_minor::text AS outstanding_minor,
         ins.annual_rate_bps,
         ins.linked_transaction_id,
         ln.currency AS loan_currency,
         ins.revision::text AS revision,
         t.amount_minor::text AS tx_amount_minor,
         t.currency AS tx_currency,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         fs.from_currency AS snap_from_currency,
         fs.to_currency AS snap_to_currency,
         fs.rate_n::text AS snap_rate_n,
         fs.rate_d::text AS snap_rate_d,
         to_char(fs.effective_day, 'YYYY-MM-DD') AS snap_effective_day,
         fs.source AS snap_source,
         fs.basis AS snap_basis
       FROM public.installments AS ins
       JOIN public.loans AS ln
         ON ln.workspace_id = ins.workspace_id
        AND ln.scope_id = ins.scope_id
        AND ln.id = ins.loan_id
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = ins.workspace_id
        AND t.scope_id = ins.scope_id
        AND t.id = ins.linked_transaction_id
       LEFT JOIN public.fx_snapshots AS fs
         ON fs.workspace_id = t.workspace_id
        AND fs.scope_id = t.scope_id
        AND fs.id = t.fx_snapshot_id
       WHERE ins.workspace_id = $1::uuid
         AND ins.scope_id = $2::uuid
         AND ln.property_id = $3::uuid
       ORDER BY ins.paid_on ASC, ins.created_at ASC, ins.id ASC`,
      [prop.workspace_id, prop.scope_id, prop.id],
    );

    const rawInstallmentsByLoanId = new Map<
      Id,
      Array<(typeof allInstRes.rows)[number]>
    >();
    for (const row of allInstRes.rows) {
      const list = rawInstallmentsByLoanId.get(row.loan_id) ?? [];
      list.push(row);
      rawInstallmentsByLoanId.set(row.loan_id, list);
    }

    const excludedTxIdSet = new Set<string>(excludedTxIds);

    // Reconstruct allowance-filtered loan timelines & exact opening/closing debt
    for (const loan of loansRes.rows) {
      pushSource({
        id: `loan:${loan.id}`,
        day: asOf,
        version: BigInt(loan.revision).toString(10),
      });
      const recon = reconstructAllowanceFilteredLoanState(
        loan,
        rawInstallmentsByLoanId.get(loan.id) ?? [],
        excludedTxIdSet,
      );
      if (!recon.canReconstruct) {
        startDebtFxMissing = true;
        endDebtFxMissing = true;
        installmentsFxMissing = true;
        extraMissing.add(`excluded_installment_debt_unavailable:${loan.id}`);
        continue;
      }

      for (const rec of recon.eligibleInstallments) {
        const row = rec.row;
        const paidOn = assertIsoDay(row.paid_on);
        if (paidOn < clippedFrom || paidOn >= effectiveTo) continue;

        pushSource({
          id: `installment:${row.id}`,
          day: paidOn,
          version: BigInt(row.revision).toString(10),
        });
        if (
          row.linked_transaction_id &&
          mismatchedInstallmentLinkedTxIds.has(row.linked_transaction_id)
        ) {
          extraMissing.add(
            `installment_amount_mismatch:${row.linked_transaction_id}`,
          );
        }

        const srcCcy = normalizeCurrency(row.loan_currency);
        const rawPrincipal = rec.principalMinor;
        const rawInterest = rec.interestMinor;
        const rawExtra = rec.extraMinor;
        const rawTotal = rec.totalMinor;

        let convTotal = rawTotal;
        let convPrincipal = rawPrincipal;
        let convExtra = rawExtra;

        if (srcCcy !== propCurrency) {
          const snapFx = resolveSnapshotFxForPair(row, srcCcy, propCurrency);
          const resolvedFx =
            snapFx ??
            (await resolveHistoricalFixingForDay(
              tx,
              srcCcy,
              propCurrency,
              paidOn,
              workspaceCountry,
              fxCache,
            ));
          if (!resolvedFx) {
            installmentsFxMissing = true;
            extraMissing.add(`missing_fx_rate:${srcCcy}->${propCurrency}`);
            continue;
          }
          recordAppliedFxRate(appliedFxRatesMap, resolvedFx);
          convTotal = convertMoney(
            { minor: rawTotal, currency: srcCcy },
            resolvedFx.quote,
          ).minor;
          if (
            resolvedFx.kind === "frozen_snapshot" &&
            !resolvedFx.inverted &&
            row.tx_currency !== null &&
            normalizeCurrency(row.tx_currency) === srcCcy &&
            row.tx_base_currency !== null &&
            normalizeCurrency(row.tx_base_currency) === propCurrency &&
            row.tx_amount_minor !== null &&
            row.tx_base_amount_minor !== null
          ) {
            const rawTxAmt = BigInt(row.tx_amount_minor);
            const absTx = rawTxAmt < 0n ? -rawTxAmt : rawTxAmt;
            const rawTxBase = BigInt(row.tx_base_amount_minor);
            const absBase = rawTxBase < 0n ? -rawTxBase : rawTxBase;
            if (absTx === rawTotal && absBase > 0n) {
              convTotal = absBase;
            }
          }
          const [pPart, , ePart] =
            rawTotal === 0n
              ? [0n, 0n, 0n]
              : allocateLargestRemainder(convTotal, [
                  rawPrincipal,
                  rawInterest,
                  rawExtra,
                ]);
          convPrincipal = pPart!;
          convExtra = ePart!;
        }

        installmentsSum = assertPgBigInt(
          installmentsSum + convTotal,
          "installmentsSum",
        );
        principalSum = assertPgBigInt(
          principalSum + convPrincipal + convExtra,
          "principalSum",
        );
        datedInstallments.push({ day: paidOn, minor: convTotal });
      }

      const loanCcy = normalizeCurrency(loan.currency);
      const startedOn = assertIsoDay(loan.started_on);
      const closedDay = recon.closedDay;
      const loanInsts = recon.eligibleInstallments;

      let startBalRaw: bigint;
      if (startedOn > clippedFrom) {
        startBalRaw = 0n;
      } else {
        let lastBefore: (typeof loanInsts)[number] | null = null;
        let firstOnOrAfter: (typeof loanInsts)[number] | null = null;
        for (const ins of loanInsts) {
          const pDay = assertIsoDay(ins.row.paid_on);
          if (pDay < clippedFrom) {
            lastBefore = ins;
          } else if (firstOnOrAfter === null) {
            firstOnOrAfter = ins;
          }
        }
        if (lastBefore) {
          startBalRaw = lastBefore.outstandingMinor;
        } else if (firstOnOrAfter) {
          startBalRaw = firstOnOrAfter.openingBalanceMinor;
        } else {
          startBalRaw = recon.currentBalanceMinor;
        }
      }

      let endBalRaw: bigint;
      if (startedOn > effectiveEndInclusive) {
        endBalRaw = 0n;
      } else {
        let lastOnOrBefore: (typeof loanInsts)[number] | null = null;
        let firstAfter: (typeof loanInsts)[number] | null = null;
        for (const ins of loanInsts) {
          const pDay = assertIsoDay(ins.row.paid_on);
          if (pDay <= effectiveEndInclusive) {
            lastOnOrBefore = ins;
          } else if (firstAfter === null) {
            firstAfter = ins;
          }
        }
        if (lastOnOrBefore) {
          endBalRaw = lastOnOrBefore.outstandingMinor;
        } else if (firstAfter) {
          endBalRaw = firstAfter.openingBalanceMinor;
        } else if (closedDay !== null && closedDay <= effectiveEndInclusive) {
          endBalRaw = 0n;
        } else {
          endBalRaw = recon.currentBalanceMinor;
        }
      }

      if (loanCcy === propCurrency) {
        startDebtSum = assertPgBigInt(startDebtSum + startBalRaw, "startDebtSum");
        endDebtSum = assertPgBigInt(endDebtSum + endBalRaw, "endDebtSum");
      } else {
        if (startBalRaw > 0n) {
          const fx = await resolveHistoricalFixingForDay(
            tx,
            loanCcy,
            propCurrency,
            clippedFrom,
            workspaceCountry,
            fxCache,
          );
          if (!fx) {
            startDebtFxMissing = true;
            extraMissing.add(`missing_fx_rate:${loanCcy}->${propCurrency}`);
          } else {
            recordAppliedFxRate(appliedFxRatesMap, fx);
            startDebtSum = assertPgBigInt(
              startDebtSum +
                convertMoney({ minor: startBalRaw, currency: loanCcy }, fx.quote)
                  .minor,
              "startDebtSum",
            );
          }
        }
        if (endBalRaw > 0n) {
          const fx = await resolveHistoricalFixingForDay(
            tx,
            loanCcy,
            propCurrency,
            effectiveEndInclusive,
            workspaceCountry,
            fxCache,
          );
          if (!fx) {
            endDebtFxMissing = true;
            extraMissing.add(`missing_fx_rate:${loanCcy}->${propCurrency}`);
          } else {
            recordAppliedFxRate(appliedFxRatesMap, fx);
            endDebtSum = assertPgBigInt(
              endDebtSum +
                convertMoney({ minor: endBalRaw, currency: loanCcy }, fx.quote)
                  .minor,
              "endDebtSum",
            );
          }
        }
      }
    }

    // 8. Load posted asset_cost_parts from acquiredOn up to clippedTo
    //    (prior CAPEX feeds cumulative cost basis; in-period parts feed operating/CAPEX/financing_fee)
    type RawPerfPartRow = {
      id: string;
      transaction_id: string;
      split_id: string | null;
      minor: string;
      kind: AssetCostKind;
      booked_on: string;
      currency: string;
      revision: string;
      tx_amount_minor: string;
      tx_base_amount_minor: string | null;
      tx_base_currency: string | null;
    } & SnapshotJoinFields;

    const partsRes = await tx.client.query<RawPerfPartRow>(
      `SELECT
         acp.id,
         acp.transaction_id,
         acp.split_id,
         acp.minor::text AS minor,
         acp.kind,
         to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
         t.currency,
         acp.revision::text AS revision,
         t.amount_minor::text AS tx_amount_minor,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         fs.from_currency AS snap_from_currency,
         fs.to_currency AS snap_to_currency,
         fs.rate_n::text AS snap_rate_n,
         fs.rate_d::text AS snap_rate_d,
         to_char(fs.effective_day, 'YYYY-MM-DD') AS snap_effective_day,
         fs.source AS snap_source,
         fs.basis AS snap_basis
       FROM public.asset_cost_parts AS acp
       JOIN public.transactions AS t
         ON t.workspace_id = acp.workspace_id
        AND t.scope_id = acp.scope_id
        AND t.id = acp.transaction_id
       LEFT JOIN public.fx_snapshots AS fs
         ON fs.workspace_id = t.workspace_id
        AND fs.scope_id = t.scope_id
        AND fs.id = t.fx_snapshot_id
       WHERE acp.workspace_id = $1::uuid
         AND acp.scope_id = $2::uuid
         AND acp.asset_id = $3::uuid
         AND t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.booked_on >= $4::date
         AND t.booked_on < $5::date${
           excludedTxIds.length > 0
             ? "\n         AND NOT (acp.transaction_id = ANY($6::uuid[]))"
             : ""
         }
       ORDER BY t.booked_on ASC, acp.created_at ASC, acp.id ASC`,
      excludedTxIds.length > 0
        ? [prop.workspace_id, prop.scope_id, prop.id, acquiredOn, effectiveTo, excludedTxIds]
        : [prop.workspace_id, prop.scope_id, prop.id, acquiredOn, effectiveTo],
    );

    const relevantParts = partsRes.rows.filter((row) => {
      const day = assertIsoDay(row.booked_on);
      if (day >= clippedFrom) return true;
      return RENTAL_CAPEX_KINDS.has(row.kind);
    });

    const foreignPartsByTx = new Map<Id, RawPerfPartRow[]>();
    for (const row of relevantParts) {
      const srcCcy = normalizeCurrency(row.currency);
      if (
        srcCcy === propCurrency ||
        allPropertyInstallmentLinkedTxIds.has(row.transaction_id) ||
        conflictingInstallmentLinkedTxIds.has(row.transaction_id)
      ) {
        continue;
      }
      const list = foreignPartsByTx.get(row.transaction_id) ?? [];
      list.push(row);
      foreignPartsByTx.set(row.transaction_id, list);
    }

    const foreignTxIds = [...foreignPartsByTx.keys()];
    const allPartsByForeignTx = new Map<
      Id,
      Array<{ readonly id: Id; readonly minor: bigint }>
    >();
    if (foreignTxIds.length > 0) {
      const allForeignRes = await tx.client.query<{
        id: string;
        transaction_id: string;
        minor: string;
      }>(
        `SELECT id, transaction_id, minor::text AS minor
         FROM public.asset_cost_parts
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = ANY($3::uuid[])
         ORDER BY transaction_id ASC, asset_id ASC, split_id ASC NULLS FIRST, id ASC`,
        [prop.workspace_id, prop.scope_id, foreignTxIds],
      );
      for (const r of allForeignRes.rows) {
        const list = allPartsByForeignTx.get(r.transaction_id) ?? [];
        list.push({
          id: r.id,
          minor: assertPgBigInt(BigInt(r.minor), "asset_cost_parts.minor"),
        });
        allPartsByForeignTx.set(r.transaction_id, list);
      }
    }

    const convertedPartMinorById = new Map<Id, bigint | null>();
    for (const [txId, txPartRows] of foreignPartsByTx.entries()) {
      const first = txPartRows[0]!;
      const day = assertIsoDay(first.booked_on);
      const srcCcy = normalizeCurrency(first.currency);
      const snapFx = resolveSnapshotFxForPair(first, srcCcy, propCurrency);
      const resolvedFx =
        snapFx ??
        (await resolveHistoricalFixingForDay(
          tx,
          srcCcy,
          propCurrency,
          day,
          workspaceCountry,
          fxCache,
        ));
      if (!resolvedFx) {
        for (const r of txPartRows) {
          convertedPartMinorById.set(r.id, null);
        }
        continue;
      }
      recordAppliedFxRate(appliedFxRatesMap, resolvedFx);
      const rawTxAmt = BigInt(first.tx_amount_minor);
      const absTx = rawTxAmt < 0n ? -rawTxAmt : rawTxAmt;
      const allTxParts =
        allPartsByForeignTx.get(txId) ??
        txPartRows.map((r) => ({ id: r.id, minor: BigInt(r.minor) }));
      const allPartMinors = allTxParts.map((p) => p.minor);
      let allPartSum = 0n;
      for (const m of allPartMinors) allPartSum += m;

      const useFrozenBase =
        resolvedFx.kind === "frozen_snapshot" &&
        !resolvedFx.inverted &&
        first.tx_base_currency !== null &&
        normalizeCurrency(first.tx_base_currency) === propCurrency &&
        first.tx_base_amount_minor !== null;

      let txConvertedBase: bigint;
      if (useFrozenBase) {
        const rawBase = BigInt(first.tx_base_amount_minor!);
        const absBase = rawBase < 0n ? -rawBase : rawBase;
        txConvertedBase =
          absBase > 0n
            ? absBase
            : convertMoney({ minor: absTx, currency: srcCcy }, resolvedFx.quote)
                .minor;
      } else {
        txConvertedBase = convertMoney(
          { minor: absTx, currency: srcCcy },
          resolvedFx.quote,
        ).minor;
      }
      const unallocated = absTx > allPartSum ? absTx - allPartSum : 0n;
      const weights =
        unallocated > 0n ? [...allPartMinors, unallocated] : allPartMinors;
      const allocated = allocateLargestRemainder(txConvertedBase, weights);
      for (let idx = 0; idx < allTxParts.length; idx += 1) {
        convertedPartMinorById.set(allTxParts[idx]!.id, allocated[idx]!);
      }
    }

    for (const row of relevantParts) {
      const day = assertIsoDay(row.booked_on);
      if (allPropertyInstallmentLinkedTxIds.has(row.transaction_id)) {
        if (mismatchedInstallmentLinkedTxIds.has(row.transaction_id)) {
          extraMissing.add(`installment_amount_mismatch:${row.transaction_id}`);
        }
        continue;
      }
      if (conflictingInstallmentLinkedTxIds.has(row.transaction_id)) {
        extraMissing.add(`conflicting_installment_link:${row.transaction_id}`);
        continue;
      }

      pushSource({
        id: `asset_cost_part:${row.id}`,
        day,
        version: BigInt(row.revision).toString(10),
      });

      const srcCcy = normalizeCurrency(row.currency);
      const convertedMinor: bigint | null =
        srcCcy === propCurrency
          ? assertPgBigInt(BigInt(row.minor), "asset_cost_parts.minor")
          : (convertedPartMinorById.get(row.id) ?? null);

      const isPrior = day < clippedFrom;
      const isCapex = RENTAL_CAPEX_KINDS.has(row.kind);

      if (convertedMinor === null) {
        extraMissing.add(`missing_fx_rate:${srcCcy}->${propCurrency}`);
        if (isPrior) {
          priorCapexFxMissing = true;
        } else if (isCapex) {
          capexFxMissing = true;
        } else if (row.kind === "financing_fee") {
          financingFeesFxMissing = true;
        } else {
          operatingFxMissing = true;
        }
        continue;
      }

      if (isPrior) {
        priorCapexSum = assertPgBigInt(
          priorCapexSum + convertedMinor,
          "priorCapexSum",
        );
      } else if (isCapex) {
        capexSum = assertPgBigInt(capexSum + convertedMinor, "capexSum");
        datedCapex.push({ day, minor: convertedMinor });
      } else if (row.kind === "financing_fee") {
        financingFeesSum = assertPgBigInt(
          financingFeesSum + convertedMinor,
          "financingFeesSum",
        );
        datedFinancingFees.push({ day, minor: convertedMinor });
      } else {
        operatingSum = assertPgBigInt(
          operatingSum + convertedMinor,
          "operatingSum",
        );
        datedOperating.push({ day, minor: convertedMinor });
      }
    }

    // 9. Load private taxpayer rental tax allocation ONLY when NOT in shared view!
    if (!taxHiddenInSharedView) {
      if (workspaceCountry !== "PL") {
        extraMissing.add("unsupported_tax_country");
      } else {
        const startYear = Number.parseInt(clippedFrom.slice(0, 4), 10);
        const endYear = Number.parseInt(clippedEndInclusive.slice(0, 4), 10);
        let allYearsCovered = true;
        for (let y = startYear; y <= endYear; y += 1) {
          const yearStart = `${String(y).padStart(4, "0")}-01-01` as Day;
          const yearEnd = `${String(y + 1).padStart(4, "0")}-01-01` as Day;
          const effStart = acquiredOn > yearStart ? acquiredOn : yearStart;
          const dispExcl =
            disposedOn !== null ? addCalendarDays(disposedOn, 1) : null;
          const effEnd =
            dispExcl !== null && dispExcl < yearEnd ? dispExcl : yearEnd;
          if (effStart < clippedFrom || effEnd > clippedTo) {
            allYearsCovered = false;
            break;
          }
        }

        if (!allYearsCovered) {
          extraMissing.add("partial_year_tax_allocation_unavailable");
        } else {
          let totalTaxAcc = 0n;
          let taxOk = true;
          const autoAttributedToCaller =
            (prop.visibility === "private" &&
              prop.owner_user_id === ctx.user_id) ||
            (isPersonalSoloWorkspace && prop.visibility === "shared");

          for (let y = startYear; y <= endYear; y += 1) {
            const taxPayload = await getRentalTaxYearPayload(
              tx,
              ctx,
              y,
              {},
              options.now,
              excludedTxIds.length > 0 ? { excludeTransactionIds: excludedTxIds } : {},
            );
            for (const src of taxPayload.report.sources) {
              pushSource(src);
            }
            for (const fx of taxPayload.appliedFxRates) {
              const key = `${fx.fromCurrency}\u0000${fx.toCurrency}\u0000${fx.day}\u0000${fx.source}\u0000${fx.kind}\u0000${fx.inverted ? "1" : "0"}`;
              if (!appliedFxRatesMap.has(key)) {
                appliedFxRatesMap.set(key, fx);
              }
            }
            if (!taxPayload.report.complete || taxPayload.report.value === null) {
              taxOk = false;
              for (const m of taxPayload.report.missing) {
                extraMissing.add(m);
              }
              break;
            }
            const rawPropTax = taxPayload.report.value.byProperty[prop.id];
            let yearTaxPln: bigint;
            if (rawPropTax !== undefined) {
              yearTaxPln = assertPgBigInt(BigInt(rawPropTax), "allocatedTax");
            } else if (
              autoAttributedToCaller ||
              (!receiptFxMissingByYear.has(y) &&
                (receivedByYear.get(y) ?? 0n) === 0n)
            ) {
              yearTaxPln = 0n;
            } else {
              taxOk = false;
              break;
            }

            const yearEndDay = `${String(y).padStart(4, "0")}-12-31` as Day;
            const taxFlowDay =
              yearEndDay <= effectiveEndInclusive
                ? yearEndDay
                : effectiveEndInclusive;

            let yearTaxInPropCcy = yearTaxPln;
            if (propCurrency !== "PLN" && yearTaxPln > 0n) {
              const fx = await resolveHistoricalFixingForDay(
                tx,
                "PLN",
                propCurrency,
                taxFlowDay,
                workspaceCountry,
                fxCache,
              );
              if (!fx) {
                taxOk = false;
                extraMissing.add(`missing_fx_rate:PLN->${propCurrency}`);
                break;
              }
              recordAppliedFxRate(appliedFxRatesMap, fx);
              yearTaxInPropCcy = convertMoney(
                { minor: yearTaxPln, currency: "PLN" },
                fx.quote,
              ).minor;
            }

            totalTaxAcc = assertPgBigInt(
              totalTaxAcc + yearTaxInPropCcy,
              "totalTaxAcc",
            );
            if (yearTaxInPropCcy > 0n) {
              datedTaxFlows.push({ day: taxFlowDay, minor: yearTaxInPropCcy });
            }
          }

          if (taxOk) {
            taxMinor = totalTaxAcc;
          }
        }
      }
    }
  }

  const analysis = analyzeRentalPerformance({
    period: requestedPeriod,
    asOf,
    currency: propCurrency,
    acquiredOn,
    acquisitionCostMinor,
    purchaseFeesMinor,
    investedEquityMinor,
    disposedOn,
    disposalProceedsMinor,
    dueMinor,
    receivedMinor: receiptFxMissing ? null : receivedMinor,
    operatingMinor: operatingFxMissing ? null : operatingSum,
    installmentsMinor: installmentsFxMissing ? null : installmentsSum,
    financingFeesMinor: financingFeesFxMissing ? null : financingFeesSum,
    principalMinor: installmentsFxMissing ? null : principalSum,
    capexMinor: capexFxMissing ? null : capexSum,
    priorCapexMinor: priorCapexFxMissing ? null : priorCapexSum,
    taxMinor,
    taxHiddenInSharedView,
    startDebtMinor: startDebtFxMissing ? null : startDebtSum,
    endDebtMinor: endDebtFxMissing ? null : endDebtSum,
    appraisals,
    datedReceipts,
    datedOperating,
    datedInstallments,
    datedFinancingFees,
    datedCapex,
    datedTaxFlows,
    extraMissing: [...extraMissing],
    extraSources,
  });

  const payload: RentalPerformanceResponseDto = {
    assetId: prop.id,
    assetName: prop.name,
    currency: propCurrency,
    view: effectiveView,
    taxHiddenInSharedView: analysis.taxHiddenInSharedView,
    acquiredOn,
    disposedOn,
    requestedPeriod: analysis.requestedPeriod,
    clippedPeriod: analysis.clippedPeriod,
    isFullYear: analysis.isFullYear,
    fullYearsCount: analysis.fullYearsCount,
    report: {
      value: analysis.report.value
        ? {
            noi: analysis.report.value.noi.toString(10),
            cf: serializeNullableBigInt(analysis.report.value.cf),
            roi: serializeNullableRatio(analysis.report.value.roi),
            cashOnCash: serializeNullableRatio(analysis.report.value.cashOnCash),
            xirr: serializeNullableRatio(analysis.report.value.xirr),
            principal: analysis.report.value.principal.toString(10),
            valueChange: serializeNullableBigInt(
              analysis.report.value.valueChange,
            ),
          }
        : null,
      period: analysis.report.period,
      currency: analysis.report.currency,
      complete: analysis.report.complete,
      missing: [...analysis.report.missing],
      sources: [...analysis.report.sources],
      asOf: analysis.report.asOf,
      version: analysis.report.version,
      assumptions: [...analysis.report.assumptions],
    },
    components: {
      dueMinor: analysis.components.dueMinor.toString(10),
      receivedMinor: serializeNullableBigInt(analysis.components.receivedMinor),
      operatingMinor: serializeNullableBigInt(
        analysis.components.operatingMinor,
      ),
      installmentsMinor: serializeNullableBigInt(
        analysis.components.installmentsMinor,
      ),
      financingFeesMinor: serializeNullableBigInt(
        analysis.components.financingFeesMinor,
      ),
      capexMinor: serializeNullableBigInt(analysis.components.capexMinor),
      cumulativeCapexMinor: serializeNullableBigInt(
        analysis.components.cumulativeCapexMinor,
      ),
      taxMinor: serializeNullableBigInt(analysis.components.taxMinor),
      principalMinor: serializeNullableBigInt(
        analysis.components.principalMinor,
      ),
      acquisitionCostMinor:
        analysis.components.acquisitionCostMinor.toString(10),
      purchaseFeesMinor: analysis.components.purchaseFeesMinor.toString(10),
      costBasisMinor: serializeNullableBigInt(
        analysis.components.costBasisMinor,
      ),
      investedEquityMinor: serializeNullableBigInt(
        analysis.components.investedEquityMinor,
      ),
      startDebtMinor: serializeNullableBigInt(
        analysis.components.startDebtMinor,
      ),
      endDebtMinor: serializeNullableBigInt(analysis.components.endDebtMinor),
    },
    startValuation: analysis.startValuation
      ? {
          source: analysis.startValuation.source,
          day: analysis.startValuation.day,
          valueMinor: analysis.startValuation.valueMinor.toString(10),
          appraisalId: analysis.startValuation.appraisalId,
        }
      : null,
    endValuation: analysis.endValuation
      ? {
          source: analysis.endValuation.source,
          day: analysis.endValuation.day,
          valueMinor: analysis.endValuation.valueMinor.toString(10),
          appraisalId: analysis.endValuation.appraisalId,
        }
      : null,
    xirrSchedule: analysis.xirrSchedule.map((f) => ({
      day: f.day,
      minor: f.minor.toString(10),
      kind: f.kind,
    })),
    appliedFxRates: [...appliedFxRatesMap.values()],
  };

  return { report: analysis.report, payload };
}

/**
 * Brief M3v2-33 domain contract:
 * `getRentalPerformance(tx: Tx, ctx: Ctx, assetId: Id, period: Period, options?: { view?: View }): Promise<CalculationReport<RentalResult>>`
 */
export async function getRentalPerformance(
  tx: Tx,
  ctx: Ctx,
  assetId: Id,
  period: Period,
  options: {
    readonly view?: View;
    readonly now?: () => Instant;
    readonly excludeTransactionIds?: readonly Id[];
  } = {},
): Promise<CalculationReport<RentalResult>> {
  await assertAssetCostsEnabled(tx);
  const { report } = await computeRentalPerformanceInternal(
    tx,
    ctx,
    assetId,
    period,
    options,
  );
  return report;
}

export async function getRentalPerformancePayload(
  tx: Tx,
  ctx: Ctx,
  assetId: Id,
  query: GetRentalPerformanceQueryDto = {},
  now?: () => Instant,
): Promise<RentalPerformanceResponseDto> {
  await assertAssetCostsEnabled(tx);

  let from: Day;
  let to: Day;
  if (query.from && query.to) {
    from = assertIsoDay(query.from);
    to = assertIsoDay(query.to);
  } else {
    const wsRes = await tx.client.query<{ timezone: string }>(
      `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
    );
    const tz = wsRes.rows[0]?.timezone ?? "UTC";
    const today = getTodayInTimeZone(tz, now ? new Date(now()) : new Date());
    const year = Number.parseInt(today.slice(0, 4), 10);
    from = query.from
      ? assertIsoDay(query.from)
      : (`${String(year).padStart(4, "0")}-01-01` as Day);
    to = query.to
      ? assertIsoDay(query.to)
      : (`${String(year + 1).padStart(4, "0")}-01-01` as Day);
  }

  const { payload } = await computeRentalPerformanceInternal(
    tx,
    ctx,
    assetId,
    { from, to },
    {
      ...(query.view !== undefined ? { view: query.view } : {}),
      ...(now ? { now } : {}),
    },
  );
  return payload;
}

// =============================================================================
// 5. Fastify Route Registration
// =============================================================================

export function registerRentalRoutes(
  app: FastifyInstance,
  options: RegisterRentalRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "POST",
    path: "/assets/:id/rent/dues",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Record a scheduled rent due strictly within a real-estate property's 'rent' usage period and materialize a planned forecast inflow occurrence",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: CreateRentDueBodySchema,
    responseSchema: CreateRentDueResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const result = await createRentDue(tx!, params.id, body);
      scheduleRentalAudit(
        tx!,
        { ...options, ...getRequestAuditMeta(request) },
        {
          actor: ctx.user_id,
          action: RENT_DUE_CREATE_AUDIT_ACTION,
          result: "success",
          scope: result.scope,
        },
      );
      return {
        statusCode: 201,
        body: result.response,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/assets/:id/rent/receipts",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Link a posted inflow transaction (whole or split) as rent, tenant pass-through utilities, or owner utilities against a rent due, shrinking or closing its forecast inflow occurrence",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: CreateRentReceiptBodySchema,
    responseSchema: CreateRentReceiptResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const result = await createRentReceipt(tx!, params.id, body);
      scheduleRentalAudit(
        tx!,
        { ...options, ...getRequestAuditMeta(request) },
        {
          actor: ctx.user_id,
          action: RENT_RECEIPT_CREATE_AUDIT_ACTION,
          result: "success",
          scope: result.scope,
        },
      );
      return {
        statusCode: 201,
        body: result.response,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/assets/:id/rent/deposits",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Append a tenant security deposit event (received, refunded, or explicit non-cash forfeiture) enforcing held-deposit balance and keeping net worth invariant on refundable deposits",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: CreateRentalDepositBodySchema,
    responseSchema: CreateRentalDepositResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const result = await createRentalDeposit(tx!, ctx, params.id, body);
      scheduleRentalAudit(
        tx!,
        { ...options, ...getRequestAuditMeta(request) },
        {
          actor: ctx.user_id,
          action: RENTAL_DEPOSIT_CREATE_AUDIT_ACTION,
          result: "success",
          scope: result.scope,
        },
      );
      return {
        statusCode: 201,
        body: result.response,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/assets/:id/rent",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Compute the property rent ledger (due, received, arrears, held refundable deposit liability, and separated pass-through utilities) with §16.2 provenance and partial-report warnings for unconfirmed utilities",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    querySchema: GetRentLedgerQuerySchema,
    responseSchema: RentLedgerResponseSchema,
    handler: async ({ ctx, params, query, withScope: runScoped }) => {
      const payload = await runScoped((tx) =>
        getRentLedgerPayload(tx, params.id, query, options.now, ctx),
      );
      return {
        statusCode: 200,
        body: payload,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/rental-tax/:year",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Compute the authenticated taxpayer's strictly private annual Polish private rental flat-rate tax (ryczałt) with single-threshold aggregation and disclosed per-property allocation",
    tags: ["assets", "investments"],
    paramsSchema: RentalTaxYearParamsSchema,
    querySchema: GetRentalTaxQuerySchema,
    responseSchema: RentalTaxResponseSchema,
    handler: async ({ ctx, params, query, withScope: runScoped }) => {
      const payload = await runScoped((tx) =>
        getRentalTaxYearPayload(tx, ctx, params.year, query, options.now),
      );
      return {
        statusCode: 200,
        body: payload,
      };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/rental-tax/:year",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Upsert the authenticated taxpayer's strictly private Polish rental tax profile (spousal threshold confirmations) and external/adjustment rental tax inputs for a calendar year",
    tags: ["assets", "investments"],
    paramsSchema: RentalTaxYearParamsSchema,
    bodySchema: PutRentalTaxBodySchema,
    responseSchema: RentalTaxResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const result = await upsertRentalTaxYear(
        tx!,
        ctx,
        params.year,
        body,
        options.now,
      );
      scheduleRentalAudit(
        tx!,
        { ...options, ...getRequestAuditMeta(request) },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.TAX_RENTAL_PROFILE_UPSERT,
          result: "success",
          scope: result.scope,
        },
      );
      return {
        statusCode: 200,
        body: result.response,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/assets/:id/rental-performance",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    summary:
      "Compute per-property rental economic performance (accrual NOI, cashflow CF, non-extrapolated annual ROI & Cash-on-Cash, exact dated XIRR with CAPEX counted once, separate principal paydown & value change) while hiding private taxpayer tax in shared view",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    querySchema: GetRentalPerformanceQuerySchema,
    responseSchema: RentalPerformanceResponseSchema,
    handler: async ({ ctx, params, query, withScope: runScoped }) => {
      const payload = await runScoped((tx) =>
        getRentalPerformancePayload(tx, ctx, params.id, query, options.now),
      );
      return {
        statusCode: 200,
        body: payload,
      };
    },
  });
}
