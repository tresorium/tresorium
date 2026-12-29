import {
  type AssetCostPartDto,
  type AssetCostsResponseDto,
  AssetCostsResponseSchema,
  type AssignAssetLinkBodyDto,
  AssignAssetLinkBodySchema,
  type DocumentIdParamsDto,
  DocumentIdParamsSchema,
  type DocumentItemIdParamsDto,
  DocumentItemIdParamsSchema,
  type DocumentResponseDto,
  DocumentResponseSchema,
  type DocumentSummaryDto,
  type GetAssetCostsQueryDto,
  GetAssetCostsQuerySchema,
  type GetTransactionAssetPartsQueryDto,
  GetTransactionAssetPartsQuerySchema,
  type GetVehicleTcoQueryDto,
  GetVehicleTcoQuerySchema,
  type PropertyIdParamsDto,
  PropertyIdParamsSchema,
  type PutTransactionAssetPartsBodyDto,
  PutTransactionAssetPartsBodySchema,
  type ReceiptItemDto,
  type ReceiptItemResponseDto,
  ReceiptItemResponseSchema,
  type ScheduledFlowDto,
  type ScheduledFlowIdParamsDto,
  ScheduledFlowIdParamsSchema,
  type ScheduledFlowResponseDto,
  ScheduledFlowResponseSchema,
  type TransactionAssetPartsResponseDto,
  TransactionAssetPartsResponseSchema,
  type TransactionIdParamsDto,
  TransactionIdParamsSchema,
  type VehicleTcoAppliedFxRateDto,
  type VehicleTcoResponseDto,
  VehicleTcoResponseSchema,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  allocateLargestRemainder,
  type AppraisalMethod,
  type AssetCostKind,
  type AssetPart,
  assertIsoDay,
  assertPgBigInt,
  type CalculationReport,
  carrierToAssetCostKind,
  clipOwnershipPeriod,
  computeVehicleTco,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  type EnergyCarrier,
  type EnergyFill,
  enabled,
  ForbiddenError,
  groupAssetPartsByCurrency,
  groupAssetPartsByCurrencyAndKind,
  type Id,
  type Instant,
  isRole,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  type Period,
  type PropertyAssetKind,
  type Quote,
  reducePositiveRatio,
  type Role,
  type Scope,
  sumAssetParts,
  type SupportedCurrency,
  type Tco,
  ValidationError,
  validateAssetPartsForTransaction,
  VEHICLE_TCO_CALC_VERSION,
  type VehicleTcoAppraisalInput,
  type VehicleTcoInstallmentInput,
  type VehicleTcoPartInput,
  type View,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import {
  ECB_EXR_SOURCE,
  ECB_FALLBACK_SOURCE,
  NBP_TABLE_A_SOURCE,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { type DocumentDbRow, mapDocumentRowToSummary } from "./documents/store.js";
import { loadAssetDeadlines } from "./occurrences.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const ASSET_PARTS_LINK_AUDIT_ACTION = "asset.cost_parts.link";
const DOCUMENT_ASSET_ASSIGN_AUDIT_ACTION = "document.asset.assign";
const RECEIPT_ITEM_ASSET_ASSIGN_AUDIT_ACTION = "receipt_item.asset.assign";
const SCHEDULED_FLOW_ASSET_ASSIGN_AUDIT_ACTION = "scheduled_flow.asset.assign";

export interface RegisterAssetCostRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly now?: () => Instant;
}

interface AssetCostAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

interface AssetCostPartJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_id: string;
  readonly asset_name: string;
  readonly asset_kind: PropertyAssetKind;
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly minor: string;
  readonly kind: AssetCostKind;
  readonly booked_on: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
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

function scheduleAssetCostAudit(
  tx: Tx,
  options: AssetCostAuditOptions,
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

async function readCallerContext(tx: Tx): Promise<CallerContext> {
  const res = await tx.client.query<{
    workspace_id: string | null;
    user_id: string | null;
    role: string | null;
  }>(
    `SELECT
       app_rls.ctx_workspace_id()::text AS workspace_id,
       app_rls.ctx_user_id()::text AS user_id,
       app_rls.ctx_role() AS role`,
  );
  const row = res.rows[0];
  if (
    !row?.workspace_id ||
    !row.user_id ||
    !row.role ||
    !isUuid(row.workspace_id) ||
    !isUuid(row.user_id) ||
    !isRole(row.role)
  ) {
    throw new ForbiddenError("Invalid active workspace scope context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

export async function assertWriterRole(tx: Tx): Promise<CallerContext> {
  const caller = await readCallerContext(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError("Viewers cannot modify asset cost allocations or links", {
      code: "FORBIDDEN",
    });
  }
  return caller;
}

export async function assertAssetCostsEnabled(tx: Tx): Promise<void> {
  const isEnabled = await enabled(tx, "asset_costs");
  if (!isEnabled) {
    throw new ForbiddenError(
      "Module 'asset_costs' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
}

async function assertSameScopeAssetExists(
  tx: Tx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  assetIds: readonly Id[],
): Promise<void> {
  const uniqueIds = [...new Set(assetIds)].sort((a, b) => a.localeCompare(b));
  if (uniqueIds.length === 0) return;
  for (const id of uniqueIds) {
    if (!isUuid(id)) {
      throw new ValidationError("Invalid assetId: expected UUID", {
        code: "INVALID_ASSET_ID",
      });
    }
  }

  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.properties
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC
     FOR SHARE`,
    [scope.workspaceId, scope.scopeId, uniqueIds],
  );
  if (res.rows.length !== uniqueIds.length) {
    throw new NotFoundError("Asset not found in target scope", {
      code: "NOT_FOUND",
    });
  }
}

function mapAssetCostPartRow(row: AssetCostPartJoinedRow): AssetCostPartDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    assetId: row.asset_id,
    assetName: row.asset_name,
    assetKind: row.asset_kind,
    transactionId: row.transaction_id,
    splitId: row.split_id,
    minor: assertPgBigInt(BigInt(row.minor), "asset_cost_parts.minor").toString(10),
    kind: row.kind,
    bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
    currency: normalizeCurrency(row.currency),
    payee: row.payee,
    title: row.title,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

/**
 * Brief domain interface:
 * `linkAssetParts(tx: Tx, transactionId: Id, parts: AssetPart[], revision: bigint): Promise<void>`
 *
 * Atomically replaces asset cost allocations for `transactionId` under a `FOR UPDATE`
 * transaction lock with optimistic `revision` concurrency checking.
 *
 * Invariants:
 * - Never modifies transaction budget category, amount, or splits.
 * - Rejects whole-tx + split mixing, multiple whole-tx parts, sign mismatch, or
 *   over-allocation by even `1n` with HTTP 409.
 * - Rejects foreign or cross-scope assets/transactions with HTTP 404.
 * - Requires `asset_costs` module enabled (HTTP 403 when disabled).
 */
export async function linkAssetParts(
  tx: Tx,
  transactionId: Id,
  parts: readonly AssetPart[],
  revision: bigint,
): Promise<void> {
  if (!isUuid(transactionId)) {
    throw new ValidationError("Invalid transactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  const expectedRevision = assertPgBigInt(revision, "transaction revision");
  if (expectedRevision < 1n) {
    throw new ValidationError("Revision must be a positive integer", {
      code: "INVALID_REVISION",
    });
  }

  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  // 1. Acquire FOR UPDATE lock on parent transaction first (canonical lock hierarchy)
  const txRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    amount_minor: string;
    currency: string;
    base_amount_minor: string | null;
    base_currency: string | null;
    fx_snapshot_id: string | null;
    status: "posted" | "voided";
    voided_at: Date | string | null;
    posting_kind: "ordinary" | "balance_adjustment";
    revision: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       amount_minor::text AS amount_minor,
       currency,
       base_amount_minor::text AS base_amount_minor,
       base_currency,
       fx_snapshot_id,
       status,
       voided_at,
       posting_kind,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [transactionId],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (txRow.posting_kind === "balance_adjustment") {
    throw new ValidationError(
      "Balance adjustment transactions cannot carry asset cost allocations",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }
  if (txRow.status !== "posted" || txRow.voided_at !== null) {
    throw new ConflictError(
      "Cannot allocate asset cost parts to a voided transaction",
      { code: "TRANSACTION_VOIDED" },
    );
  }
  if (BigInt(txRow.revision) !== expectedRevision) {
    throw new ConflictError("Transaction revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: expectedRevision.toString(10),
        currentRevision: txRow.revision,
      },
    });
  }

  // Reject confirmed internal transfers (transfers are not asset expenses)
  if (parts.length > 0) {
    const transferRes = await tx.client.query<{ id: string }>(
      `SELECT tp.id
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
       WHERE tp.workspace_id = $1::uuid
         AND tp.scope_id = $2::uuid
         AND tp.status = 'confirmed'
         AND (tp.left_transaction_id = $3::uuid OR tp.right_transaction_id = $3::uuid)
       LIMIT 1`,
      [txRow.workspace_id, txRow.scope_id, txRow.id],
    );
    if (transferRes.rows.length > 0) {
      throw new ConflictError(
        "Internal transfer transactions cannot carry asset cost allocations",
        { code: "TRANSFER_LINK_FORBIDDEN" },
      );
    }

    // Reject linking a transaction that belongs to a loan installment on a DIFFERENT
    // (or unlinked) asset OR whose monetary amount disagrees with the installment total
    // so loan principal or mismatched ledger amounts can never corrupt economic TCO.
    const instRes = await tx.client.query<{
      installment_id: string;
      loan_id: string;
      property_id: string | null;
      total_minor: string;
      loan_currency: string;
    }>(
      `SELECT
         ins.id AS installment_id,
         ins.loan_id,
         ln.property_id,
         ins.total_minor::text AS total_minor,
         ln.currency AS loan_currency
       FROM public.installments AS ins
       JOIN public.loans AS ln
         ON ln.workspace_id = ins.workspace_id
        AND ln.scope_id = ins.scope_id
        AND ln.id = ins.loan_id
       WHERE ins.workspace_id = $1::uuid
         AND ins.scope_id = $2::uuid
         AND ins.linked_transaction_id = $3::uuid
       FOR SHARE OF ln`,
      [txRow.workspace_id, txRow.scope_id, txRow.id],
    );
    if (instRes.rows.length > 0) {
      let snapFields: SnapshotJoinFields = {
        snap_from_currency: null,
        snap_to_currency: null,
        snap_rate_n: null,
        snap_rate_d: null,
        snap_effective_day: null,
        snap_source: null,
        snap_basis: null,
      };
      if (txRow.fx_snapshot_id !== null) {
        const snapRes = await tx.client.query<{
          snap_from_currency: string;
          snap_to_currency: string;
          snap_rate_n: string;
          snap_rate_d: string;
          snap_effective_day: string;
          snap_source: string;
          snap_basis: string;
        }>(
          `SELECT
             from_currency AS snap_from_currency,
             to_currency AS snap_to_currency,
             rate_n::text AS snap_rate_n,
             rate_d::text AS snap_rate_d,
             to_char(effective_day, 'YYYY-MM-DD') AS snap_effective_day,
             source AS snap_source,
             basis AS snap_basis
           FROM public.fx_snapshots
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           LIMIT 1`,
          [txRow.workspace_id, txRow.scope_id, txRow.fx_snapshot_id],
        );
        if (snapRes.rows[0]) {
          snapFields = snapRes.rows[0];
        }
      }
      for (const inst of instRes.rows) {
        for (const part of parts) {
          if (inst.property_id === null || part.assetId !== inst.property_id) {
            throw new ConflictError(
              "Transaction is linked to a loan installment for a different or unlinked asset",
              {
                code: "INSTALLMENT_ASSET_CONFLICT",
                details: {
                  transactionId: txRow.id,
                  installmentId: inst.installment_id,
                  loanId: inst.loan_id,
                  loanPropertyId: inst.property_id,
                  requestedAssetId: part.assetId,
                },
              },
            );
          }
        }
        const monetarilyConsistent = isInstallmentTxMonetarilyConsistent({
          installmentTotalMinor: assertPgBigInt(
            BigInt(inst.total_minor),
            "installments.total_minor",
          ),
          loanCurrency: normalizeCurrency(inst.loan_currency),
          txAmountMinor: txRow.amount_minor,
          txCurrency: txRow.currency,
          txStatus: txRow.status,
          txVoidedAt: txRow.voided_at,
          txBaseAmountMinor: txRow.base_amount_minor,
          txBaseCurrency: txRow.base_currency,
          snapshot: snapFields,
        });
        if (!monetarilyConsistent) {
          throw new ConflictError(
            "Transaction amount or currency does not match its linked loan installment",
            {
              code: "INSTALLMENT_AMOUNT_MISMATCH",
              details: {
                transactionId: txRow.id,
                installmentId: inst.installment_id,
                loanId: inst.loan_id,
                installmentTotalMinor: inst.total_minor,
              },
            },
          );
        }
      }
    }
  }

  // 2. Lock transaction splits FOR SHARE
  const splitsRes = await tx.client.query<{ id: string; amount_minor: string }>(
    `SELECT id, amount_minor::text AS amount_minor
     FROM public.splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
     ORDER BY id ASC
     FOR SHARE`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );
  const splitAmounts = new Map<Id, bigint>(
    splitsRes.rows.map((r) => [
      r.id,
      assertPgBigInt(BigInt(r.amount_minor), "splits.amount_minor"),
    ]),
  );

  // 3. Verify every referenced asset exists in the exact same (workspace_id, scope_id) -> 404 otherwise
  if (parts.length > 0) {
    await assertSameScopeAssetExists(
      tx,
      { workspaceId: txRow.workspace_id, scopeId: txRow.scope_id },
      parts.map((p) => p.assetId),
    );
  }

  // Verify every non-null splitId belongs to this transaction -> 404 if missing/foreign
  for (const part of parts) {
    if (part.splitId !== null && !splitAmounts.has(part.splitId)) {
      throw new NotFoundError("Split not found on target transaction", {
        code: "NOT_FOUND",
      });
    }
  }

  // 4. Pure domain validation (disjointness, single whole-tx, sign, sum <= source)
  const validated = validateAssetPartsForTransaction({
    transactionId: txRow.id,
    transactionAmountMinor: assertPgBigInt(
      BigInt(txRow.amount_minor),
      "transactions.amount_minor",
    ),
    splits: splitAmounts,
    parts,
  });

  // 4b. Verify replacement parts preserve any existing vehicle_energy links on this transaction
  const energyDepsRes = await tx.client.query<{
    id: string;
    asset_id: string;
    split_id: string | null;
    carrier: EnergyCarrier;
    cost_minor: string;
  }>(
    `SELECT id, asset_id, split_id, carrier, cost_minor::text AS cost_minor
     FROM public.vehicle_energy
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
     FOR SHARE`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );
  if (energyDepsRes.rows.length > 0) {
    const replacementByKey = new Map<string, bigint>();
    for (const part of validated.parts) {
      const key = `${part.assetId}\u0000${part.splitId ?? ""}\u0000${part.kind}`;
      replacementByKey.set(key, (replacementByKey.get(key) ?? 0n) + part.minor);
    }
    for (const dep of energyDepsRes.rows) {
      const expectedKind = carrierToAssetCostKind(dep.carrier);
      const key = `${dep.asset_id}\u0000${dep.split_id ?? ""}\u0000${expectedKind}`;
      const allocatedMinor = replacementByKey.get(key) ?? 0n;
      const requiredMinor = BigInt(dep.cost_minor);
      if (allocatedMinor < requiredMinor) {
        throw new ConflictError(
          "Cannot remove or shrink asset cost allocation still referenced by a vehicle energy log entry",
          {
            code: "LINKED_VEHICLE_ENERGY",
            details: {
              energyEntryId: dep.id,
              assetId: dep.asset_id,
              splitId: dep.split_id,
              expectedKind,
              requiredMinor: requiredMinor.toString(10),
              allocatedMinor: allocatedMinor.toString(10),
            },
          },
        );
      }
    }
  }

  // 5. Atomically replace asset_cost_parts for this transaction
  await tx.client.query(
    `DELETE FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );

  for (const part of validated.parts) {
    await tx.client.query(
      `INSERT INTO public.asset_cost_parts (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         asset_id,
         transaction_id,
         split_id,
         minor,
         kind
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
         $9::text
       )`,
      [
        txRow.workspace_id,
        txRow.scope_id,
        txRow.owner_user_id,
        txRow.visibility,
        part.assetId,
        txRow.id,
        part.splitId,
        part.minor.toString(10),
        part.kind,
      ],
    );
  }

  // 6. Bump parent transaction revision for optimistic concurrency (leaves category/amount/splits untouched)
  await tx.client.query(
    `UPDATE public.transactions
     SET revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );
}

/**
 * Brief domain interface:
 * `assetParts(tx: Tx, assetId: Id, period: Period): Promise<AssetPart[]>`
 *
 * Reads ledger-sourced cost allocations for `assetId` over half-open `[from, to)`.
 * Always preserves historical allocations after asset disposal and regardless of
 * module toggle state. Documents and schedules are NEVER summed here.
 */
export async function assetParts(
  tx: Tx,
  assetId: Id,
  period: Period,
): Promise<AssetPart[]> {
  if (!isUuid(assetId)) {
    throw new ValidationError("Invalid assetId: expected UUID", {
      code: "INVALID_ASSET_ID",
    });
  }
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError("Half-open period requires from strictly before to", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const propRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
  }>(
    `SELECT id, workspace_id, scope_id
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const res = await tx.client.query<{
    asset_id: string;
    transaction_id: string;
    split_id: string | null;
    minor: string;
    kind: AssetCostKind;
  }>(
    `SELECT
       acp.asset_id,
       acp.transaction_id,
       acp.split_id,
       acp.minor::text AS minor,
       acp.kind
     FROM public.asset_cost_parts AS acp
     JOIN public.transactions AS t
       ON t.workspace_id = acp.workspace_id
      AND t.scope_id = acp.scope_id
      AND t.id = acp.transaction_id
     WHERE acp.workspace_id = $1::uuid
       AND acp.scope_id = $2::uuid
       AND acp.asset_id = $3::uuid
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.booked_on >= $4::date
       AND t.booked_on < $5::date
     ORDER BY t.booked_on ASC, acp.created_at ASC, acp.id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id, from, to],
  );

  return res.rows.map((row) => ({
    assetId: row.asset_id,
    transactionId: row.transaction_id,
    splitId: row.split_id,
    minor: assertPgBigInt(BigInt(row.minor), "asset_cost_parts.minor"),
    kind: row.kind,
  }));
}

export async function getTransactionAssetParts(
  tx: Tx,
  transactionId: Id,
  options: { readonly view?: View } = {},
): Promise<TransactionAssetPartsResponseDto> {
  if (!isUuid(transactionId)) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  let allowedScopeIds: readonly Id[] | null = null;
  if (options.view !== undefined) {
    allowedScopeIds = await visibleScopes(tx, options.view);
    if (allowedScopeIds.length === 0) {
      throw new NotFoundError("Transaction not found in active scope", {
        code: "NOT_FOUND",
      });
    }
  }

  const txRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    booked_on: string;
    amount_minor: string;
    currency: string;
    payee: string;
    title: string;
    status: "posted" | "voided";
    revision: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       status,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
       AND ($2::uuid[] IS NULL OR scope_id = ANY($2::uuid[]))
     LIMIT 1`,
    [transactionId, allowedScopeIds],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const splitsRes = await tx.client.query<{
    id: string;
    position: number;
    amount_minor: string;
    note: string | null;
  }>(
    `SELECT id, position, amount_minor::text AS amount_minor, note
     FROM public.splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
     ORDER BY position ASC, id ASC`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );

  const partsRes = await tx.client.query<AssetCostPartJoinedRow>(
    `SELECT
       acp.id,
       acp.workspace_id,
       acp.scope_id,
       acp.owner_user_id,
       acp.visibility,
       acp.asset_id,
       p.name AS asset_name,
       p.asset_kind,
       acp.transaction_id,
       acp.split_id,
       acp.minor::text AS minor,
       acp.kind,
       to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
       t.currency,
       t.payee,
       t.title,
       acp.created_at,
       acp.updated_at,
       acp.revision::text AS revision
     FROM public.asset_cost_parts AS acp
     JOIN public.properties AS p
       ON p.workspace_id = acp.workspace_id
      AND p.scope_id = acp.scope_id
      AND p.id = acp.asset_id
     JOIN public.transactions AS t
       ON t.workspace_id = acp.workspace_id
      AND t.scope_id = acp.scope_id
      AND t.id = acp.transaction_id
     WHERE acp.workspace_id = $1::uuid
       AND acp.scope_id = $2::uuid
       AND acp.transaction_id = $3::uuid
     ORDER BY acp.created_at ASC, acp.id ASC`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );

  const mapped = partsRes.rows.map(mapAssetCostPartRow);
  const totalAllocated = sumAssetParts(
    mapped.map((p) => ({ minor: BigInt(p.minor) })),
  );

  return {
    transactionId: txRow.id,
    transactionRevision: BigInt(txRow.revision).toString(10),
    totalAllocatedMinor: totalAllocated.toString(10),
    transaction: {
      id: txRow.id,
      scopeId: txRow.scope_id,
      bookedOn: assertIsoDay(txRow.booked_on),
      amountMinor: BigInt(txRow.amount_minor).toString(10),
      currency: normalizeCurrency(txRow.currency),
      payee: txRow.payee,
      title: txRow.title,
      status: txRow.status,
      splits: splitsRes.rows.map((sp) => ({
        id: sp.id,
        position: Number(sp.position),
        amountMinor: BigInt(sp.amount_minor).toString(10),
        note: sp.note,
      })),
    },
    parts: mapped,
  };
}

export async function getAssetPropertyCosts(
  tx: Tx,
  propertyId: Id,
  query: GetAssetCostsQueryDto = {},
): Promise<AssetCostsResponseDto> {
  if (!isUuid(propertyId)) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const from = query.from ? assertIsoDay(query.from) : null;
  const to = query.to ? assertIsoDay(query.to) : null;
  if (from && to && from >= to) {
    throw new ValidationError("Half-open period requires from strictly before to", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const propRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    asset_kind: PropertyAssetKind;
    name: string;
    currency: string;
    acquired_on: string;
    disposed_on: string | null;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       asset_kind,
       name,
       currency,
       to_char(acquired_on, 'YYYY-MM-DD') AS acquired_on,
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [propertyId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  // 1. Ledger-sourced costs ONLY (documents & schedules are NEVER summed as costs)
  const costRowsRes = await tx.client.query<AssetCostPartJoinedRow>(
    `SELECT
       acp.id,
       acp.workspace_id,
       acp.scope_id,
       acp.owner_user_id,
       acp.visibility,
       acp.asset_id,
       p.name AS asset_name,
       p.asset_kind,
       acp.transaction_id,
       acp.split_id,
       acp.minor::text AS minor,
       acp.kind,
       to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
       t.currency,
       t.payee,
       t.title,
       acp.created_at,
       acp.updated_at,
       acp.revision::text AS revision
     FROM public.asset_cost_parts AS acp
     JOIN public.properties AS p
       ON p.workspace_id = acp.workspace_id
      AND p.scope_id = acp.scope_id
      AND p.id = acp.asset_id
     JOIN public.transactions AS t
       ON t.workspace_id = acp.workspace_id
      AND t.scope_id = acp.scope_id
      AND t.id = acp.transaction_id
     WHERE acp.workspace_id = $1::uuid
       AND acp.scope_id = $2::uuid
       AND acp.asset_id = $3::uuid
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND ($4::date IS NULL OR t.booked_on >= $4::date)
       AND ($5::date IS NULL OR t.booked_on < $5::date)
     ORDER BY t.booked_on DESC, acp.created_at DESC, acp.id DESC`,
    [prop.workspace_id, prop.scope_id, prop.id, from, to],
  );
  const propCurrency = normalizeCurrency(prop.currency);
  const costParts = costRowsRes.rows.map(mapAssetCostPartRow);
  const currencyTotalsMap = groupAssetPartsByCurrency(
    costParts.map((p) => ({ currency: p.currency, minor: BigInt(p.minor) })),
  );
  const totalsByCurrency = [...currencyTotalsMap.entries()]
    .map(([currency, entry]) => ({
      currency: normalizeCurrency(currency),
      totalMinor: entry.totalMinor.toString(10),
      count: entry.count,
    }))
    .sort((a, b) => {
      if (a.currency === propCurrency && b.currency !== propCurrency) return -1;
      if (b.currency === propCurrency && a.currency !== propCurrency) return 1;
      return a.currency.localeCompare(b.currency);
    });
  const allMatchPropCurrency = totalsByCurrency.every(
    (entry) => entry.currency === propCurrency,
  );
  const totalCostMinor: string | null = allMatchPropCurrency
    ? (currencyTotalsMap.get(propCurrency)?.totalMinor ?? 0n).toString(10)
    : null;
  const byKind = groupAssetPartsByCurrencyAndKind(
    costParts.map((p) => ({
      currency: p.currency,
      kind: p.kind,
      minor: BigInt(p.minor),
    })),
  )
    .map((entry) => ({
      currency: normalizeCurrency(entry.currency),
      kind: entry.kind,
      totalMinor: entry.totalMinor.toString(10),
      count: entry.count,
    }))
    .sort((a, b) => {
      if (a.currency === propCurrency && b.currency !== propCurrency) return -1;
      if (b.currency === propCurrency && a.currency !== propCurrency) return 1;
      const ccyCmp = a.currency.localeCompare(b.currency);
      if (ccyCmp !== 0) return ccyCmp;
      const diff = BigInt(b.totalMinor) - BigInt(a.totalMinor);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return a.kind.localeCompare(b.kind);
    });

  // 2. Non-cost evidence & related objects (reusing contracts.asset_id, projects.asset_id, loans.property_id without copying)
  // Run sequentially on the single transaction client (pg@9 forbids concurrent queries on one PoolClient).
  const docsRes = await tx.client.query<{
    id: string;
    doc_type: "receipt" | "invoice" | "bill";
    vendor_name: string | null;
    original_filename: string | null;
    captured_on: string | null;
    currency: string | null;
    total_minor: string | null;
    warranty_until: string | null;
    statutory_warranty_until: string | null;
    revision: string;
  }>(
    `SELECT
       id, doc_type, vendor_name, original_filename,
       to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
       currency, total_minor::text AS total_minor,
       to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       revision::text AS revision
     FROM public.documents
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     ORDER BY captured_on DESC NULLS LAST, created_at DESC, id DESC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const itemsRes = await tx.client.query<{
    id: string;
    document_id: string;
    line_no: number;
    label: string;
    amount_minor: string;
    currency: string | null;
    revision: string;
  }>(
    `SELECT
       ri.id, ri.document_id, ri.line_no, ri.label,
       ri.amount_minor::text AS amount_minor,
       d.currency,
       ri.revision::text AS revision
     FROM public.receipt_items AS ri
     JOIN public.documents AS d
       ON d.workspace_id = ri.workspace_id
      AND d.scope_id = ri.scope_id
      AND d.id = ri.document_id
      AND d.status = 'ready'
      AND d.deleted_at IS NULL
     WHERE ri.workspace_id = $1::uuid
       AND ri.scope_id = $2::uuid
       AND ri.asset_id = $3::uuid
     ORDER BY d.captured_on DESC NULLS LAST, ri.line_no ASC, ri.id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const warrantiesRes = await tx.client.query<{
    id: string;
    document_id: string;
    warranty_kind: "warranty" | "statutory";
    due_on: string;
    window_days: number;
    status: "active" | "acknowledged" | "cancelled";
  }>(
    `SELECT
       a.id, a.document_id, a.warranty_kind,
       to_char(a.due_on, 'YYYY-MM-DD') AS due_on,
       a.window_days, a.status
     FROM public.document_warranty_alerts AS a
     JOIN public.documents AS d
       ON d.workspace_id = a.workspace_id
      AND d.scope_id = a.scope_id
      AND d.id = a.document_id
      AND d.status = 'ready'
      AND d.deleted_at IS NULL
     WHERE a.workspace_id = $1::uuid
       AND a.scope_id = $2::uuid
       AND COALESCE(a.asset_id, d.asset_id) = $3::uuid
       AND a.status <> 'cancelled'
     ORDER BY a.due_on ASC, a.window_days ASC, a.id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const flowsRes = await tx.client.query<{
    id: string;
    label: string;
    kind: "income" | "expense";
    amount_minor: string;
    currency: string;
    cadence: "once" | "monthly" | "quarterly" | "yearly";
    start_on: string;
    end_on: string | null;
    status: "active" | "paused" | "completed";
    revision: string;
  }>(
    `SELECT
       id, label, kind,
       amount_minor::text AS amount_minor,
       currency, cadence,
       to_char(start_on, 'YYYY-MM-DD') AS start_on,
       to_char(end_on, 'YYYY-MM-DD') AS end_on,
       status,
       revision::text AS revision
     FROM public.scheduled_flows
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     ORDER BY start_on ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const contractsRes = await tx.client.query<{
    id: string;
    name: string;
    provider: string | null;
    kind:
      | "life_insurance"
      | "home_insurance"
      | "auto_insurance"
      | "telecom"
      | "utilities"
      | "lease"
      | "loyalty"
      | "other";
    starts_on: string;
    ends_on: string | null;
    renewal_minor: string | null;
    renewal_currency: string | null;
    decision: "undecided" | "keep" | "cancel" | "renewed";
  }>(
    `SELECT
       id, name, provider, kind,
       to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
       to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
       renewal_minor::text AS renewal_minor,
       renewal_currency,
       decision
     FROM public.contracts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND archived_at IS NULL
     ORDER BY ends_on ASC NULLS LAST, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const projectsRes = await tx.client.query<{
    id: string;
    name: string;
    currency: string;
    budget_minor: string;
    status: "planned" | "active" | "completed" | "archived";
    exclude_typical: boolean;
  }>(
    `SELECT
       id, name, currency,
       budget_minor::text AS budget_minor,
       status, exclude_typical
     FROM public.projects
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     ORDER BY created_at DESC, id DESC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const loansRes = await tx.client.query<{
    id: string;
    name: string;
    lender: string | null;
    loan_kind: "mortgage" | "auto" | "personal" | "credit_card" | "student" | "other";
    currency: string;
    current_balance_minor: string;
    scheduled_payment_minor: string;
    closed_at: Date | string | null;
  }>(
    `SELECT
       id, name, lender, loan_kind, currency,
       current_balance_minor::text AS current_balance_minor,
       scheduled_payment_minor::text AS scheduled_payment_minor,
       closed_at
     FROM public.loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND property_id = $3::uuid
       AND archived_at IS NULL
     ORDER BY created_at ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );

  return {
    propertyId: prop.id,
    assetKind: prop.asset_kind,
    name: prop.name,
    currency: propCurrency,
    acquiredOn: assertIsoDay(prop.acquired_on),
    disposedOn: prop.disposed_on ? assertIsoDay(prop.disposed_on) : null,
    period: { from, to },
    totalCostMinor,
    totalsByCurrency,
    byKind,
    costParts,
    evidence: {
      documents: docsRes.rows.map((d) => ({
        id: d.id,
        docType: d.doc_type,
        vendorName: d.vendor_name,
        originalFilename: d.original_filename,
        capturedOn: d.captured_on ? assertIsoDay(d.captured_on) : null,
        currency: d.currency ? normalizeCurrency(d.currency) : null,
        totalMinor: d.total_minor,
        warrantyUntil: d.warranty_until ? assertIsoDay(d.warranty_until) : null,
        statutoryWarrantyUntil: d.statutory_warranty_until
          ? assertIsoDay(d.statutory_warranty_until)
          : null,
        revision: BigInt(d.revision).toString(10),
      })),
      receiptItems: itemsRes.rows.map((i) => ({
        id: i.id,
        documentId: i.document_id,
        lineNo: Number(i.line_no),
        label: i.label,
        amountMinor: BigInt(i.amount_minor).toString(10),
        currency: i.currency ? normalizeCurrency(i.currency) : null,
        revision: BigInt(i.revision).toString(10),
      })),
      warrantyAlerts: warrantiesRes.rows.map((w) => ({
        id: w.id,
        documentId: w.document_id,
        warrantyKind: w.warranty_kind,
        dueOn: assertIsoDay(w.due_on),
        windowDays: w.window_days as 30 | 7,
        status: w.status,
      })),
      scheduledFlows: flowsRes.rows.map((f) => ({
        id: f.id,
        label: f.label,
        kind: f.kind,
        amountMinor: BigInt(f.amount_minor).toString(10),
        currency: normalizeCurrency(f.currency),
        cadence: f.cadence,
        startOn: assertIsoDay(f.start_on),
        endOn: f.end_on ? assertIsoDay(f.end_on) : null,
        status: f.status,
        revision: BigInt(f.revision).toString(10),
      })),
      contracts: contractsRes.rows.map((c) => ({
        id: c.id,
        name: c.name,
        provider: c.provider,
        kind: c.kind,
        startsOn: assertIsoDay(c.starts_on),
        endsOn: c.ends_on ? assertIsoDay(c.ends_on) : null,
        renewalMinor: c.renewal_minor,
        renewalCurrency: c.renewal_currency
          ? normalizeCurrency(c.renewal_currency)
          : null,
        decision: c.decision,
      })),
      projects: projectsRes.rows.map((p) => ({
        id: p.id,
        name: p.name,
        currency: normalizeCurrency(p.currency),
        budgetMinor: BigInt(p.budget_minor).toString(10),
        status: p.status,
        excludeTypical: Boolean(p.exclude_typical),
      })),
      loans: loansRes.rows.map((l) => ({
        id: l.id,
        name: l.name,
        lender: l.lender,
        loanKind: l.loan_kind,
        currency: normalizeCurrency(l.currency),
        currentBalanceMinor: BigInt(l.current_balance_minor).toString(10),
        scheduledPaymentMinor: BigInt(l.scheduled_payment_minor).toString(10),
        closedAt: l.closed_at ? toIsoInstant(l.closed_at) : null,
      })),
    },
  };
}

/**
 * Updates ONLY `documents.asset_id` (plus `updated_at` and `revision`) with
 * optimistic revision checking and zero modification to document content.
 * Inherited `document_warranty_alerts.asset_id` rows update via DB trigger.
 */
export async function assignDocumentAsset(
  tx: Tx,
  documentId: Id,
  input: AssignAssetLinkBodyDto,
): Promise<{ readonly document: DocumentSummaryDto; readonly scope: Scope }> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  if (!isUuid(documentId)) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  const docRes = await tx.client.query<DocumentDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       doc_type, counterparty_tax_id,
       net_minor::text AS net_minor,
       vat_minor::text AS vat_minor,
       vat_rate_bps,
       original_filename, mime_type,
       plain_size_bytes::text AS plain_size_bytes,
       width, height,
       to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
       currency,
       total_minor::text AS total_minor,
       vendor_name, notes,
       to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       uploaded_by_user_id,
       source_document_id, source_settlement_id,
       asset_id,
       status, storage_backend, storage_key,
       cipher_size_bytes::text AS cipher_size_bytes,
       plain_sha256,
       wrapped_file_key, wrap_nonce, wrap_tag,
       content_nonce, content_tag,
       key_version, version,
       created_at, updated_at, deleted_at,
       revision::text AS revision
     FROM public.documents
     WHERE id = $1::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     FOR UPDATE`,
    [documentId],
  );
  const doc = docRes.rows[0];
  if (!doc) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  if (doc.source_settlement_id !== null) {
    throw new ConflictError(
      "Settlement-managed shared document copy cannot be modified directly",
      { code: "SETTLEMENT_MANAGED_DOCUMENT" },
    );
  }
  if (BigInt(doc.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Document revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: doc.revision,
      },
    });
  }

  if (input.assetId !== null) {
    await assertSameScopeAssetExists(
      tx,
      { workspaceId: doc.workspace_id, scopeId: doc.scope_id },
      [input.assetId],
    );
  }

  const updatedRes = await tx.client.query<DocumentDbRow>(
    `UPDATE public.documents
     SET asset_id = $4::uuid,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       doc_type, counterparty_tax_id,
       net_minor::text AS net_minor,
       vat_minor::text AS vat_minor,
       vat_rate_bps,
       original_filename, mime_type,
       plain_size_bytes::text AS plain_size_bytes,
       width, height,
       to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
       currency,
       total_minor::text AS total_minor,
       vendor_name, notes,
       to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       uploaded_by_user_id,
       source_document_id, source_settlement_id,
       asset_id,
       status, storage_backend, storage_key,
       cipher_size_bytes::text AS cipher_size_bytes,
       plain_sha256,
       wrapped_file_key, wrap_nonce, wrap_tag,
       content_nonce, content_tag,
       key_version, version,
       created_at, updated_at, deleted_at,
       revision::text AS revision`,
    [doc.workspace_id, doc.scope_id, doc.id, input.assetId],
  );
  const updated = updatedRes.rows[0]!;
  return {
    document: mapDocumentRowToSummary(updated),
    scope: {
      workspace_id: updated.workspace_id,
      scope_id: updated.scope_id,
      owner_user_id: updated.owner_user_id,
      visibility: updated.visibility,
    },
  };
}

/**
 * Updates ONLY `receipt_items.asset_id` (plus `updated_at` and `revision`) with
 * optimistic revision checking and zero modification to item content.
 */
export async function assignReceiptItemAsset(
  tx: Tx,
  documentId: Id,
  itemId: Id,
  input: AssignAssetLinkBodyDto,
): Promise<{
  readonly item: ReceiptItemDto;
  readonly documentRevision: string;
  readonly scope: Scope;
}> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  if (!isUuid(documentId) || !isUuid(itemId)) {
    throw new NotFoundError("Receipt item not found", { code: "NOT_FOUND" });
  }

  // Canonical lock order: parent document FOR UPDATE before receipt_item FOR UPDATE
  // so bumping documents.revision stays deadlock-free with saveReceiptItems().
  const docRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    source_settlement_id: string | null;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, source_settlement_id
     FROM public.documents
     WHERE id = $1::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     FOR UPDATE`,
    [documentId],
  );
  const doc = docRes.rows[0];
  if (!doc) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  if (doc.source_settlement_id !== null) {
    throw new ConflictError(
      "Settlement-managed shared document copy cannot be modified directly",
      { code: "SETTLEMENT_MANAGED_DOCUMENT" },
    );
  }

  const itemRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    document_id: string;
    revision: string;
  }>(
    `SELECT id, workspace_id, scope_id, document_id, revision::text AS revision
     FROM public.receipt_items
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid
       AND id = $4::uuid
     FOR UPDATE`,
    [doc.workspace_id, doc.scope_id, doc.id, itemId],
  );
  const item = itemRes.rows[0];
  if (!item) {
    throw new NotFoundError("Receipt item not found", { code: "NOT_FOUND" });
  }
  if (BigInt(item.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Receipt item revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: item.revision,
      },
    });
  }

  if (input.assetId !== null) {
    await assertSameScopeAssetExists(
      tx,
      { workspaceId: doc.workspace_id, scopeId: doc.scope_id },
      [input.assetId],
    );
  }

  const updRes = await tx.client.query<{
    id: string;
    document_id: string;
    line_no: number;
    label: string;
    quantity_milli: number;
    gross_minor: string;
    discount_minor: string;
    amount_minor: string;
    category_id: string | null;
    asset_id: string | null;
    notes: string | null;
    created_at: Date | string;
    updated_at: Date | string;
    revision: string;
  }>(
    `UPDATE public.receipt_items
     SET asset_id = $4::uuid,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING
       id, document_id, line_no, label, quantity_milli,
       gross_minor::text AS gross_minor,
       discount_minor::text AS discount_minor,
       amount_minor::text AS amount_minor,
       category_id, asset_id, notes,
       created_at, updated_at, revision::text AS revision`,
    [doc.workspace_id, doc.scope_id, item.id, input.assetId],
  );
  const updated = updRes.rows[0]!;
  const docUpdRes = await tx.client.query<{ revision: string }>(
    `UPDATE public.documents
     SET updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING revision::text AS revision`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );
  const documentRevision = BigInt(docUpdRes.rows[0]!.revision).toString(10);
  return {
    item: {
      id: updated.id,
      documentId: updated.document_id,
      lineNo: Number(updated.line_no),
      label: updated.label,
      quantityMilli: Number(updated.quantity_milli),
      grossMinor: BigInt(updated.gross_minor).toString(10),
      discountMinor: BigInt(updated.discount_minor).toString(10),
      amountMinor: BigInt(updated.amount_minor).toString(10),
      categoryId: updated.category_id,
      assetId: updated.asset_id,
      notes: updated.notes,
      createdAt: toIsoInstant(updated.created_at),
      updatedAt: toIsoInstant(updated.updated_at),
      revision: BigInt(updated.revision).toString(10),
    },
    documentRevision,
    scope: {
      workspace_id: doc.workspace_id,
      scope_id: doc.scope_id,
      owner_user_id: doc.owner_user_id,
      visibility: doc.visibility,
    },
  };
}

/**
 * Updates ONLY `scheduled_flows.asset_id` (plus `updated_at` and `revision`)
 * with optimistic revision checking and zero modification to schedule content.
 */
export async function assignScheduledFlowAsset(
  tx: Tx,
  flowId: Id,
  input: AssignAssetLinkBodyDto,
): Promise<{ readonly scheduledFlow: ScheduledFlowDto; readonly scope: Scope }> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  if (!isUuid(flowId)) {
    throw new NotFoundError("Scheduled flow not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const flowRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    revision: string;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, revision::text AS revision
     FROM public.scheduled_flows
     WHERE id = $1::uuid
     FOR UPDATE`,
    [flowId],
  );
  const flow = flowRes.rows[0];
  if (!flow) {
    throw new NotFoundError("Scheduled flow not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (BigInt(flow.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Scheduled flow revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: flow.revision,
      },
    });
  }

  if (input.assetId !== null) {
    await assertSameScopeAssetExists(
      tx,
      { workspaceId: flow.workspace_id, scopeId: flow.scope_id },
      [input.assetId],
    );
  }

  await tx.client.query(
    `UPDATE public.scheduled_flows
     SET asset_id = $4::uuid,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [flow.workspace_id, flow.scope_id, flow.id, input.assetId],
  );

  const reloaded = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    account_id: string | null;
    account_name: string | null;
    asset_id: string | null;
    label: string;
    kind: "income" | "expense";
    amount_minor: string;
    currency: string;
    cadence: "once" | "monthly" | "quarterly" | "yearly";
    anchor_day: number | null;
    start_on: string;
    end_on: string | null;
    status: "active" | "paused" | "completed";
    notes: string | null;
    created_at: Date | string;
    updated_at: Date | string;
    revision: string;
  }>(
    `SELECT
       sf.id, sf.workspace_id, sf.scope_id, sf.owner_user_id, sf.visibility,
       sf.account_id, a.name AS account_name, sf.asset_id,
       sf.label, sf.kind, sf.amount_minor::text AS amount_minor,
       sf.currency, sf.cadence, sf.anchor_day,
       to_char(sf.start_on, 'YYYY-MM-DD') AS start_on,
       to_char(sf.end_on, 'YYYY-MM-DD') AS end_on,
       sf.status, sf.notes, sf.created_at, sf.updated_at,
       sf.revision::text AS revision
     FROM public.scheduled_flows AS sf
     LEFT JOIN public.accounts AS a
       ON a.workspace_id = sf.workspace_id
      AND a.scope_id = sf.scope_id
      AND a.id = sf.account_id
     WHERE sf.id = $1::uuid
     LIMIT 1`,
    [flow.id],
  );
  const row = reloaded.rows[0]!;
  return {
    scheduledFlow: {
      id: row.id,
      workspaceId: row.workspace_id,
      scopeId: row.scope_id,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
      accountId: row.account_id,
      accountName: row.account_name,
      assetId: row.asset_id,
      label: row.label,
      kind: row.kind,
      amountMinor: BigInt(row.amount_minor).toString(10),
      currency: normalizeCurrency(row.currency),
      cadence: row.cadence,
      anchorDay:
        row.anchor_day !== null && row.anchor_day !== undefined
          ? Number(row.anchor_day)
          : null,
      startOn: assertIsoDay(row.start_on),
      endOn: row.end_on ? assertIsoDay(row.end_on) : null,
      status: row.status,
      notes: row.notes,
      createdAt: toIsoInstant(row.created_at),
      updatedAt: toIsoInstant(row.updated_at),
      revision: BigInt(row.revision).toString(10),
    },
    scope: {
      workspace_id: flow.workspace_id,
      scope_id: flow.scope_id,
      owner_user_id: flow.owner_user_id,
      visibility: flow.visibility,
    },
  };
}

// =============================================================================
// M3v2-29: Vehicle Cash Outflows, Financing & Economic TCO (`getAssetTco`)
// =============================================================================

export interface ResolvedHistoricalFx {
  readonly quote: Quote;
  readonly fromCurrency: SupportedCurrency;
  readonly toCurrency: SupportedCurrency;
  readonly effectiveDay: Day;
  readonly kind: "frozen_snapshot" | "historical_fixing";
  readonly inverted: boolean;
}

export interface SnapshotJoinFields {
  readonly snap_from_currency: string | null;
  readonly snap_to_currency: string | null;
  readonly snap_rate_n: string | null;
  readonly snap_rate_d: string | null;
  readonly snap_effective_day: string | null;
  readonly snap_source: string | null;
  readonly snap_basis: string | null;
}

export function resolveSnapshotFxForPair(
  row: SnapshotJoinFields,
  fromCurrency: SupportedCurrency,
  targetCurrency: SupportedCurrency,
): ResolvedHistoricalFx | null {
  if (
    !row.snap_from_currency ||
    !row.snap_to_currency ||
    !row.snap_rate_n ||
    !row.snap_rate_d ||
    !row.snap_effective_day ||
    !row.snap_source
  ) {
    return null;
  }
  const snapFrom = normalizeCurrency(row.snap_from_currency);
  const snapTo = normalizeCurrency(row.snap_to_currency);
  const effDay = assertIsoDay(String(row.snap_effective_day).slice(0, 10));
  const basis: Quote["basis"] =
    row.snap_basis === "raw" ||
    row.snap_basis === "adjusted" ||
    row.snap_basis === "fixing"
      ? row.snap_basis
      : "fixing";
  const rateN = BigInt(row.snap_rate_n);
  const rateD = BigInt(row.snap_rate_d);

  if (snapFrom === fromCurrency && snapTo === targetCurrency) {
    const value = reducePositiveRatio(rateN, rateD);
    return {
      quote: {
        instrument: `${fromCurrency}/${targetCurrency}`,
        currency: targetCurrency,
        value,
        at: `${effDay}T00:00:00.000Z`,
        source: row.snap_source,
        basis,
      },
      fromCurrency,
      toCurrency: targetCurrency,
      effectiveDay: effDay,
      kind: "frozen_snapshot",
      inverted: false,
    };
  }
  if (snapFrom === targetCurrency && snapTo === fromCurrency) {
    const value = reducePositiveRatio(rateD, rateN);
    return {
      quote: {
        instrument: `${fromCurrency}/${targetCurrency}`,
        currency: targetCurrency,
        value,
        at: `${effDay}T00:00:00.000Z`,
        source: row.snap_source,
        basis,
      },
      fromCurrency,
      toCurrency: targetCurrency,
      effectiveDay: effDay,
      kind: "frozen_snapshot",
      inverted: true,
    };
  }
  return null;
}

// Matches DEFAULT_LOOKBACK_DAYS in packages/providers/src/fx.ts (ledger mode)
const LEDGER_FX_LOOKBACK_DAYS = 14;

export function isInstallmentTxMonetarilyConsistent(params: {
  readonly installmentTotalMinor: bigint;
  readonly loanCurrency: SupportedCurrency;
  readonly txAmountMinor: string | null;
  readonly txCurrency: string | null;
  readonly txStatus: string | null;
  readonly txVoidedAt: Date | string | null;
  readonly txBaseAmountMinor: string | null;
  readonly txBaseCurrency: string | null;
  readonly snapshot: SnapshotJoinFields;
}): boolean {
  if (
    params.txAmountMinor === null ||
    params.txCurrency === null ||
    params.txStatus !== "posted" ||
    params.txVoidedAt !== null
  ) {
    return false;
  }
  const txAmount = assertPgBigInt(
    BigInt(params.txAmountMinor),
    "transactions.amount_minor",
  );
  if (txAmount >= 0n) {
    return false;
  }
  const absTx = -txAmount;
  const txCurrency = normalizeCurrency(params.txCurrency);
  if (txCurrency === params.loanCurrency) {
    return absTx === params.installmentTotalMinor;
  }
  const snapFx = resolveSnapshotFxForPair(
    params.snapshot,
    txCurrency,
    params.loanCurrency,
  );
  if (!snapFx) {
    return false;
  }
  let convertedMinor: bigint;
  if (
    !snapFx.inverted &&
    params.txBaseCurrency !== null &&
    normalizeCurrency(params.txBaseCurrency) === params.loanCurrency &&
    params.txBaseAmountMinor !== null
  ) {
    const rawBase = assertPgBigInt(
      BigInt(params.txBaseAmountMinor),
      "transactions.base_amount_minor",
    );
    convertedMinor = rawBase < 0n ? -rawBase : rawBase;
  } else {
    convertedMinor = convertMoney(
      { minor: absTx, currency: txCurrency },
      snapFx.quote,
    ).minor;
  }
  return convertedMinor === params.installmentTotalMinor;
}

export async function resolveHistoricalFixingForDay(
  tx: Tx,
  fromCurrency: SupportedCurrency,
  targetCurrency: SupportedCurrency,
  day: Day,
  workspaceCountry: string,
  cache: Map<string, ResolvedHistoricalFx | null>,
): Promise<ResolvedHistoricalFx | null> {
  if (fromCurrency === targetCurrency) return null;
  const country = workspaceCountry.trim().toUpperCase() || "PL";
  const cacheKey = `${country}\u0000${fromCurrency}\u0000${targetCurrency}\u0000${day}`;
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey) ?? null;
  }

  const windowStart = addCalendarDays(day, -LEDGER_FX_LOOKBACK_DAYS);
  const directInstruments = [
    fromCurrency,
    `${fromCurrency}/${targetCurrency}`,
    `FX:${fromCurrency}/${targetCurrency}`,
  ];
  const reciprocalInstruments = [
    targetCurrency,
    `${targetCurrency}/${fromCurrency}`,
    `FX:${targetCurrency}/${fromCurrency}`,
  ];

  // Enforce the exact ledger-mode fixing source eligibility, country precedence,
  // and 14-day lookback rules from `packages/providers/src/fx.ts:1043-1180`:
  // - PL: `nbp:a` primary, then `ecb:exr` / `ecb:fallback` tagged `ecb:fallback`
  // - non-PL: `ecb:exr` only
  // - Always `basis = 'fixing'`, `is_current = true`, `interval = '1day'`,
  //   `effective_day >= day - 14d AND effective_day <= day`, direct or exact reciprocal.
  const queryFixingForSources = async (
    sources: readonly string[],
    sourceOverride?: string,
  ): Promise<ResolvedHistoricalFx | null> => {
    const mqRes = await tx.client.query<{
      effective_day: string;
      value_n: string;
      value_d: string;
      source: string;
      is_direct: boolean;
    }>(
      `SELECT
         effective_day::text AS effective_day,
         value_n::text AS value_n,
         value_d::text AS value_d,
         source,
         (currency = $2::text) AS is_direct
       FROM public.market_quotes
       WHERE source = ANY($1::text[])
         AND basis = 'fixing'
         AND is_current = true
         AND interval = '1day'
         AND effective_day >= $6::date
         AND effective_day <= $7::date
         AND (
           (currency = $2::text AND upper(instrument) = ANY($3::text[]))
           OR
           (currency = $4::text AND upper(instrument) = ANY($5::text[]))
         )
       ORDER BY effective_day DESC, (currency = $2::text) DESC, revision DESC, quoted_at DESC
       LIMIT 1`,
      [
        [...sources],
        targetCurrency,
        directInstruments,
        fromCurrency,
        reciprocalInstruments,
        windowStart,
        day,
      ],
    );
    const mq = mqRes.rows[0];
    if (!mq) return null;
    const effDay = assertIsoDay(String(mq.effective_day).slice(0, 10));
    const rawN = BigInt(mq.value_n);
    const rawD = BigInt(mq.value_d);
    const value = mq.is_direct
      ? reducePositiveRatio(rawN, rawD)
      : reducePositiveRatio(rawD, rawN);
    return {
      quote: {
        instrument: `${fromCurrency}/${targetCurrency}`,
        currency: targetCurrency,
        value,
        at: `${effDay}T00:00:00.000Z`,
        source: sourceOverride ?? mq.source,
        basis: "fixing",
      },
      fromCurrency,
      toCurrency: targetCurrency,
      effectiveDay: effDay,
      kind: "historical_fixing",
      inverted: !mq.is_direct,
    };
  };

  let resolved: ResolvedHistoricalFx | null = null;
  if (country === "PL") {
    resolved = await queryFixingForSources([NBP_TABLE_A_SOURCE]);
    if (!resolved) {
      resolved = await queryFixingForSources(
        [ECB_EXR_SOURCE, ECB_FALLBACK_SOURCE],
        ECB_FALLBACK_SOURCE,
      );
    }
  } else {
    resolved = await queryFixingForSources([ECB_EXR_SOURCE]);
  }

  cache.set(cacheKey, resolved);
  return resolved;
}

export function recordAppliedFxRate(
  map: Map<string, VehicleTcoAppliedFxRateDto>,
  resolved: ResolvedHistoricalFx,
): void {
  const key = [
    resolved.fromCurrency,
    resolved.toCurrency,
    resolved.effectiveDay,
    resolved.quote.value.n.toString(10),
    resolved.quote.value.d.toString(10),
    resolved.quote.source,
    resolved.quote.basis,
    resolved.kind,
    resolved.inverted ? "1" : "0",
  ].join("\u0000");
  if (!map.has(key)) {
    map.set(key, {
      fromCurrency: resolved.fromCurrency,
      toCurrency: resolved.toCurrency,
      day: resolved.effectiveDay,
      rate: {
        n: resolved.quote.value.n.toString(10),
        d: resolved.quote.value.d.toString(10),
      },
      source: resolved.quote.source,
      basis: resolved.quote.basis,
      kind: resolved.kind,
      inverted: resolved.inverted,
    });
  }
}

interface EvaluatedVehicleTco {
  readonly report: CalculationReport<Tco>;
  readonly dto: VehicleTcoResponseDto;
}

async function evaluateVehicleTco(
  tx: Tx,
  assetId: Id,
  query: GetVehicleTcoQueryDto,
  options: {
    readonly now?: () => Instant;
    readonly excludeTransactionIds?: readonly Id[];
  } = {},
): Promise<EvaluatedVehicleTco> {
  if (!isUuid(assetId)) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((id) => isUuid(id)))]
      : [];

  const propRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    asset_kind: PropertyAssetKind;
    name: string;
    currency: string;
    acquired_on: string;
    acquisition_cost_minor: string;
    disposed_on: string | null;
    disposal_proceeds_minor: string | null;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       asset_kind,
       name,
       currency,
       to_char(acquired_on, 'YYYY-MM-DD') AS acquired_on,
       acquisition_cost_minor::text AS acquisition_cost_minor,
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on,
       disposal_proceeds_minor::text AS disposal_proceeds_minor
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (prop.asset_kind !== "vehicle") {
    throw new ValidationError(
      "Vehicle TCO analytics are only available for vehicle assets",
      {
        code: "VEHICLE_ONLY",
        details: { assetId: prop.id, assetKind: prop.asset_kind },
      },
    );
  }

  const wsRes = await tx.client.query<{ timezone: string; country: string }>(
    `SELECT timezone, country FROM public.workspaces WHERE id = $1::uuid LIMIT 1`,
    [prop.workspace_id],
  );
  const workspaceCountry = (wsRes.rows[0]?.country ?? "PL").trim().toUpperCase();
  const asOf: Day = options.now
    ? assertIsoDay(options.now().slice(0, 10))
    : getTodayInTimeZone(wsRes.rows[0]?.timezone ?? "Europe/Warsaw");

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

  const reqFrom: Day = query.from ? assertIsoDay(query.from) : acquiredOn;
  let reqTo: Day;
  if (query.to) {
    reqTo = assertIsoDay(query.to);
  } else {
    const defaultTo =
      disposedOn !== null
        ? addCalendarDays(disposedOn, 1)
        : addCalendarDays(asOf, 1);
    reqTo = defaultTo > reqFrom ? defaultTo : addCalendarDays(reqFrom, 1);
  }
  if (reqFrom >= reqTo) {
    throw new ValidationError(
      "Half-open period requires from strictly before to",
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const requestedPeriod: Period = { from: reqFrom, to: reqTo };
  const clippedPeriod = clipOwnershipPeriod(
    requestedPeriod,
    acquiredOn,
    disposedOn,
  );

  const fxCache = new Map<string, ResolvedHistoricalFx | null>();
  const appliedFxRatesMap = new Map<string, VehicleTcoAppliedFxRateDto>();

  // 1. Load appraisals (for latestAppraisal & start/end valuation resolution)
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

  const appraisals: VehicleTcoAppraisalInput[] = [];
  for (const row of appraisalsRes.rows) {
    const valuedOn = assertIsoDay(row.valued_on);
    const srcCcy = normalizeCurrency(row.currency);
    const rawMinor = assertPgBigInt(
      BigInt(row.value_minor),
      "appraisals.value_minor",
    );
    let convertedMinor: bigint | null = rawMinor;
    let fxMissing = false;
    if (srcCcy !== propCurrency) {
      const resolved = await resolveHistoricalFixingForDay(
        tx,
        srcCcy,
        propCurrency,
        valuedOn,
        workspaceCountry,
        fxCache,
      );
      if (!resolved) {
        convertedMinor = null;
        fxMissing = true;
      } else {
        recordAppliedFxRate(appliedFxRatesMap, resolved);
        convertedMinor = convertMoney(
          { minor: rawMinor, currency: srcCcy },
          resolved.quote,
        ).minor;
      }
    }
    appraisals.push({
      id: row.id,
      valuedOn,
      valueMinor: convertedMinor,
      sourceCurrency: srcCcy,
      method: row.method,
      fxMissing,
      createdAt: toIsoInstant(row.created_at),
      revision: BigInt(row.revision).toString(10),
    });
  }

  const parts: VehicleTcoPartInput[] = [];
  const installments: VehicleTcoInstallmentInput[] = [];
  const allVehicleInstallmentLinkedTxIds = new Set<Id>();
  const conflictingInstallmentLinkedTxIds = new Set<Id>();
  const mismatchedInstallmentLinkedTxIds = new Set<Id>();
  const energyFills: EnergyFill[] = [];

  if (clippedPeriod !== null) {
    // 2. Load ALL linked_transaction_ids across ALL loans in this scope (joining loans.property_id,
    //    transactions, and frozen fx_snapshots) so this vehicle's installment transactions are
    //    deduplicated, monetary discrepancies are surfaced (`installment_amount_mismatch:<txId>`),
    //    and contradictory links to OTHER loans' installment transactions are excluded & flagged.
    const linkedTxRes = await tx.client.query<{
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
      snap_from_currency: string | null;
      snap_to_currency: string | null;
      snap_rate_n: string | null;
      snap_rate_d: string | null;
      snap_effective_day: string | null;
      snap_source: string | null;
      snap_basis: string | null;
    }>(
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
    for (const r of linkedTxRes.rows) {
      if (r.property_id === prop.id) {
        allVehicleInstallmentLinkedTxIds.add(r.linked_transaction_id);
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

    // 3. Load actual loan installments in clipped period [clippedFrom, clippedTo)
    //    joining linked transaction + frozen fx_snapshot FIRST for historical ledger FX.
    const instRes = await tx.client.query<{
      id: string;
      loan_id: string;
      paid_on: string;
      principal_minor: string;
      interest_minor: string;
      extra_minor: string;
      total_minor: string;
      linked_transaction_id: string | null;
      loan_currency: string;
      revision: string;
      tx_amount_minor: string | null;
      tx_currency: string | null;
      tx_base_amount_minor: string | null;
      tx_base_currency: string | null;
      snap_from_currency: string | null;
      snap_to_currency: string | null;
      snap_rate_n: string | null;
      snap_rate_d: string | null;
      snap_effective_day: string | null;
      snap_source: string | null;
      snap_basis: string | null;
    }>(
      `SELECT
         ins.id,
         ins.loan_id,
         to_char(ins.paid_on, 'YYYY-MM-DD') AS paid_on,
         ins.principal_minor::text AS principal_minor,
         ins.interest_minor::text AS interest_minor,
         ins.extra_minor::text AS extra_minor,
         ins.total_minor::text AS total_minor,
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
         AND ins.paid_on >= $4::date
         AND ins.paid_on < $5::date${
           excludedTxIds.length > 0
             ? "\n         AND (ins.linked_transaction_id IS NULL OR NOT (ins.linked_transaction_id = ANY($6::uuid[])))"
             : ""
         }
       ORDER BY ins.paid_on ASC, ins.created_at ASC, ins.id ASC`,
      excludedTxIds.length > 0
        ? [
            prop.workspace_id,
            prop.scope_id,
            prop.id,
            clippedPeriod.from,
            clippedPeriod.to,
            excludedTxIds,
          ]
        : [
            prop.workspace_id,
            prop.scope_id,
            prop.id,
            clippedPeriod.from,
            clippedPeriod.to,
          ],
    );

    for (const row of instRes.rows) {
      const paidOn = assertIsoDay(row.paid_on);
      const srcCcy = normalizeCurrency(row.loan_currency);
      const rawPrincipal = assertPgBigInt(
        BigInt(row.principal_minor),
        "installments.principal_minor",
      );
      const rawInterest = assertPgBigInt(
        BigInt(row.interest_minor),
        "installments.interest_minor",
      );
      const rawExtra = assertPgBigInt(
        BigInt(row.extra_minor),
        "installments.extra_minor",
      );
      const rawTotal = assertPgBigInt(
        BigInt(row.total_minor),
        "installments.total_minor",
      );

      if (srcCcy === propCurrency) {
        installments.push({
          id: row.id,
          loanId: row.loan_id,
          paidOn,
          principalMinor: rawPrincipal,
          interestMinor: rawInterest,
          extraMinor: rawExtra,
          totalMinor: rawTotal,
          sourceCurrency: srcCcy,
          linkedTransactionId: row.linked_transaction_id,
          fxMissing: false,
          revision: BigInt(row.revision).toString(10),
        });
      } else {
        // Priority 2: frozen immutable ledger fx_snapshot_id on linked transaction
        const snapFx = resolveSnapshotFxForPair(row, srcCcy, propCurrency);
        // Priority 3: official historical fixing <= paidOn (direct or exact reciprocal)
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
          installments.push({
            id: row.id,
            loanId: row.loan_id,
            paidOn,
            principalMinor: null,
            interestMinor: null,
            extraMinor: null,
            totalMinor: null,
            sourceCurrency: srcCcy,
            linkedTransactionId: row.linked_transaction_id,
            fxMissing: true,
            revision: BigInt(row.revision).toString(10),
          });
        } else {
          recordAppliedFxRate(appliedFxRatesMap, resolvedFx);
          let convertedTotal = convertMoney(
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
              convertedTotal = absBase;
            }
          }

          // I8: Convert total_minor first, then allocate [principal, interest, extra]
          // via largest remainder so components ALWAYS sum strictly to convertedTotal.
          const [convPrincipal, convInterest, convExtra] =
            rawTotal === 0n
              ? [0n, 0n, 0n]
              : allocateLargestRemainder(convertedTotal, [
                  rawPrincipal,
                  rawInterest,
                  rawExtra,
                ]);

          installments.push({
            id: row.id,
            loanId: row.loan_id,
            paidOn,
            principalMinor: convPrincipal!,
            interestMinor: convInterest!,
            extraMinor: convExtra!,
            totalMinor: convertedTotal,
            sourceCurrency: srcCcy,
            linkedTransactionId: row.linked_transaction_id,
            fxMissing: false,
            revision: BigInt(row.revision).toString(10),
          });
        }
      }
    }

    // 4. Load ledger-sourced asset_cost_parts in clipped period with frozen transaction FX
    type RawTcoPartRow = {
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
      snap_from_currency: string | null;
      snap_to_currency: string | null;
      snap_rate_n: string | null;
      snap_rate_d: string | null;
      snap_effective_day: string | null;
      snap_source: string | null;
      snap_basis: string | null;
    };
    const partsRes = await tx.client.query<RawTcoPartRow>(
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
        ? [
            prop.workspace_id,
            prop.scope_id,
            prop.id,
            clippedPeriod.from,
            clippedPeriod.to,
            excludedTxIds,
          ]
        : [
            prop.workspace_id,
            prop.scope_id,
            prop.id,
            clippedPeriod.from,
            clippedPeriod.to,
          ],
    );

    // Pre-allocate foreign-currency parts per transaction using largest remainder
    // so partial allocations honor frozen ledger base_amount_minor without drift.
    const foreignPartsByTx = new Map<Id, RawTcoPartRow[]>();
    for (const row of partsRes.rows) {
      const srcCcy = normalizeCurrency(row.currency);
      if (
        srcCcy === propCurrency ||
        allVehicleInstallmentLinkedTxIds.has(row.transaction_id) ||
        conflictingInstallmentLinkedTxIds.has(row.transaction_id)
      ) {
        continue;
      }
      const list = foreignPartsByTx.get(row.transaction_id);
      if (list) {
        list.push(row);
      } else {
        foreignPartsByTx.set(row.transaction_id, [row]);
      }
    }

    // Load ALL asset_cost_parts across ALL assets in this scope for each foreign-currency
    // transaction (deterministically ordered by asset_id, split_id NULLS FIRST, id) so
    // largest-remainder allocation runs ONCE per transaction and strictly conserves total
    // frozen base_amount_minor across every asset sharing the transaction.
    const foreignTxIds = [...foreignPartsByTx.keys()];
    const allPartsByForeignTx = new Map<
      Id,
      Array<{ readonly id: Id; readonly minor: bigint }>
    >();
    if (foreignTxIds.length > 0) {
      const allForeignPartsRes = await tx.client.query<{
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
      for (const r of allForeignPartsRes.rows) {
        const entry = {
          id: r.id,
          minor: assertPgBigInt(BigInt(r.minor), "asset_cost_parts.minor"),
        };
        const list = allPartsByForeignTx.get(r.transaction_id);
        if (list) {
          list.push(entry);
        } else {
          allPartsByForeignTx.set(r.transaction_id, [entry]);
        }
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
      const rawTxAmt = assertPgBigInt(
        BigInt(first.tx_amount_minor),
        "transactions.amount_minor",
      );
      const absTx = rawTxAmt < 0n ? -rawTxAmt : rawTxAmt;
      const allTxParts =
        allPartsByForeignTx.get(txId) ??
        txPartRows.map((r) => ({
          id: r.id,
          minor: assertPgBigInt(BigInt(r.minor), "asset_cost_parts.minor"),
        }));
      const allPartMinors = allTxParts.map((p) => p.minor);
      let allPartSum = 0n;
      for (const m of allPartMinors) {
        allPartSum += m;
      }

      const useFrozenBaseAmount =
        resolvedFx.kind === "frozen_snapshot" &&
        !resolvedFx.inverted &&
        first.tx_base_currency !== null &&
        normalizeCurrency(first.tx_base_currency) === propCurrency &&
        first.tx_base_amount_minor !== null;

      let txConvertedBase: bigint;
      if (useFrozenBaseAmount) {
        const rawBase = assertPgBigInt(
          BigInt(first.tx_base_amount_minor!),
          "transactions.base_amount_minor",
        );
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

    for (const row of partsRes.rows) {
      const day = assertIsoDay(row.booked_on);
      const srcCcy = normalizeCurrency(row.currency);
      const rawMinor = assertPgBigInt(
        BigInt(row.minor),
        "asset_cost_parts.minor",
      );
      if (srcCcy === propCurrency) {
        parts.push({
          id: row.id,
          transactionId: row.transaction_id,
          splitId: row.split_id,
          day,
          minor: rawMinor,
          sourceMinor: rawMinor,
          sourceCurrency: srcCcy,
          kind: row.kind,
          fxMissing: false,
          revision: BigInt(row.revision).toString(10),
        });
      } else if (
        allVehicleInstallmentLinkedTxIds.has(row.transaction_id) ||
        conflictingInstallmentLinkedTxIds.has(row.transaction_id)
      ) {
        parts.push({
          id: row.id,
          transactionId: row.transaction_id,
          splitId: row.split_id,
          day,
          minor: null,
          sourceMinor: rawMinor,
          sourceCurrency: srcCcy,
          kind: row.kind,
          fxMissing: false,
          revision: BigInt(row.revision).toString(10),
        });
      } else {
        const convertedMinor = convertedPartMinorById.get(row.id) ?? null;
        parts.push({
          id: row.id,
          transactionId: row.transaction_id,
          splitId: row.split_id,
          day,
          minor: convertedMinor,
          sourceMinor: rawMinor,
          sourceCurrency: srcCcy,
          kind: row.kind,
          fxMissing: convertedMinor === null,
          revision: BigInt(row.revision).toString(10),
        });
      }
    }

    // 5. Load vehicle_energy rows in clipped period (for odometer distance & fuel/electric rates)
    const energyRes = await tx.client.query<{
      id: string;
      asset_id: string;
      day: string;
      odometer_km: string;
      carrier: EnergyCarrier;
      quantity_atoms: string;
      quantity_scale: number;
      full_fill: boolean;
      meter_reset: boolean;
      transaction_id: string;
      split_id: string | null;
      cost_minor: string;
      currency: string;
      revision: string;
    }>(
      `SELECT
         ve.id,
         ve.asset_id,
         to_char(ve.day, 'YYYY-MM-DD') AS day,
         ve.odometer_km::text AS odometer_km,
         ve.carrier,
         ve.quantity_atoms::text AS quantity_atoms,
         ve.quantity_scale,
         ve.full_fill,
         ve.meter_reset,
         ve.transaction_id,
         ve.split_id,
         ve.cost_minor::text AS cost_minor,
         ve.currency,
         ve.revision::text AS revision
       FROM public.vehicle_energy AS ve
       JOIN public.transactions AS t
         ON t.workspace_id = ve.workspace_id
        AND t.scope_id = ve.scope_id
        AND t.id = ve.transaction_id
       WHERE ve.workspace_id = $1::uuid
         AND ve.scope_id = $2::uuid
         AND ve.asset_id = $3::uuid
         AND t.status = 'posted'
         AND t.voided_at IS NULL
         AND ve.day >= $4::date
         AND ve.day < $5::date${
           excludedTxIds.length > 0
             ? "\n         AND NOT (ve.transaction_id = ANY($6::uuid[]))"
             : ""
         }
       ORDER BY ve.day ASC, ve.created_at ASC, ve.id ASC`,
      excludedTxIds.length > 0
        ? [
            prop.workspace_id,
            prop.scope_id,
            prop.id,
            clippedPeriod.from,
            clippedPeriod.to,
            excludedTxIds,
          ]
        : [
            prop.workspace_id,
            prop.scope_id,
            prop.id,
            clippedPeriod.from,
            clippedPeriod.to,
          ],
    );

    for (const row of energyRes.rows) {
      energyFills.push({
        id: row.id,
        assetId: row.asset_id,
        day: assertIsoDay(row.day),
        km: assertPgBigInt(
          BigInt(row.odometer_km),
          "vehicle_energy.odometer_km",
        ),
        carrier: row.carrier,
        quantity: {
          atoms: BigInt(row.quantity_atoms),
          scale: Number(row.quantity_scale),
        },
        full: Boolean(row.full_fill),
        reset: Boolean(row.meter_reset),
        cost: {
          minor: assertPgBigInt(
            BigInt(row.cost_minor),
            "vehicle_energy.cost_minor",
          ),
          currency: normalizeCurrency(row.currency),
        },
        transactionId: row.transaction_id,
        splitId: row.split_id,
        revision: BigInt(row.revision).toString(10),
      });
    }
  }

  const analysis = computeVehicleTco({
    period: requestedPeriod,
    asOf,
    currency: propCurrency,
    acquiredOn,
    acquisitionCostMinor,
    disposedOn,
    disposalProceedsMinor,
    parts,
    installments,
    allVehicleInstallmentLinkedTxIds,
    conflictingInstallmentLinkedTxIds,
    mismatchedInstallmentLinkedTxIds,
    appraisals,
    energyFills,
  });

  // 6. Load vehicle deadlines (Tasks 11 & 26: OC/AC, inspection, service, loan installments)
  const horizonEnd = addCalendarDays(asOf, 365);
  const deadlinePeriod: Period = {
    from: requestedPeriod.from < asOf ? requestedPeriod.from : asOf,
    to: requestedPeriod.to > horizonEnd ? requestedPeriod.to : horizonEnd,
  };
  const deadlines = await loadAssetDeadlines(
    tx,
    { workspace_id: prop.workspace_id, scope_id: prop.scope_id },
    prop.id,
    deadlinePeriod,
  );

  const reportPeriod = analysis.clippedPeriod ?? requestedPeriod;
  const report: CalculationReport<Tco> = {
    value: analysis.tco,
    period: reportPeriod,
    currency: propCurrency,
    complete: analysis.complete,
    missing: [...analysis.missing],
    sources: [...analysis.sources],
    asOf,
    version: VEHICLE_TCO_CALC_VERSION,
    assumptions: [...analysis.assumptions],
  };

  const latestRawAppraisal = appraisalsRes.rows[0] ?? null;

  const dto: VehicleTcoResponseDto = {
    assetId: prop.id,
    assetName: prop.name,
    currency: propCurrency,
    acquiredOn,
    disposedOn,
    requestedPeriod,
    clippedPeriod: analysis.clippedPeriod,
    report: {
      value: analysis.tco
        ? {
            cash: analysis.tco.cash.toString(10),
            operating: analysis.tco.operating.toString(10),
            financing: analysis.tco.financing.toString(10),
            valueChange:
              analysis.tco.valueChange !== null
                ? analysis.tco.valueChange.toString(10)
                : null,
            economic:
              analysis.tco.economic !== null
                ? analysis.tco.economic.toString(10)
                : null,
            perKm: analysis.tco.perKm
              ? {
                  n: analysis.tco.perKm.n.toString(10),
                  d: analysis.tco.perKm.d.toString(10),
                }
              : null,
          }
        : null,
      period: report.period,
      currency: propCurrency,
      complete: report.complete,
      missing: [...report.missing],
      sources: [...report.sources],
      asOf: report.asOf,
      version: report.version,
      assumptions: [...report.assumptions],
    },
    nullableTco: {
      cash:
        analysis.nullableTco.cash !== null
          ? analysis.nullableTco.cash.toString(10)
          : null,
      operating:
        analysis.nullableTco.operating !== null
          ? analysis.nullableTco.operating.toString(10)
          : null,
      financing:
        analysis.nullableTco.financing !== null
          ? analysis.nullableTco.financing.toString(10)
          : null,
      valueChange:
        analysis.nullableTco.valueChange !== null
          ? analysis.nullableTco.valueChange.toString(10)
          : null,
      economic:
        analysis.nullableTco.economic !== null
          ? analysis.nullableTco.economic.toString(10)
          : null,
      perKm: analysis.nullableTco.perKm
        ? {
            n: analysis.nullableTco.perKm.n.toString(10),
            d: analysis.nullableTco.perKm.d.toString(10),
          }
        : null,
    },
    partialTcoMinor:
      analysis.partialTcoMinor !== null
        ? analysis.partialTcoMinor.toString(10)
        : null,
    withoutAppreciation: analysis.withoutAppreciation
      ? {
          economicMinor:
            analysis.withoutAppreciation.economicMinor !== null
              ? analysis.withoutAppreciation.economicMinor.toString(10)
              : null,
          perKm: analysis.withoutAppreciation.perKm
            ? {
                n: analysis.withoutAppreciation.perKm.n.toString(10),
                d: analysis.withoutAppreciation.perKm.d.toString(10),
              }
            : null,
        }
      : null,
    valuation: {
      acquisitionCost: {
        minor: acquisitionCostMinor.toString(10),
        currency: propCurrency,
      },
      disposalProceeds:
        disposalProceedsMinor !== null
          ? {
              minor: disposalProceedsMinor.toString(10),
              currency: propCurrency,
            }
          : null,
      latestAppraisal: latestRawAppraisal
        ? {
            id: latestRawAppraisal.id,
            valuedOn: assertIsoDay(latestRawAppraisal.valued_on),
            value: {
              minor: assertPgBigInt(
                BigInt(latestRawAppraisal.value_minor),
                "appraisals.value_minor",
              ).toString(10),
              currency: normalizeCurrency(latestRawAppraisal.currency),
            },
            method: latestRawAppraisal.method,
          }
        : null,
      startValuation: analysis.startValuation
        ? {
            source: analysis.startValuation.source,
            day: analysis.startValuation.day,
            value: {
              minor: analysis.startValuation.valueMinor.toString(10),
              currency: propCurrency,
            },
            appraisalId: analysis.startValuation.appraisalId,
          }
        : null,
      endValuation: analysis.endValuation
        ? {
            source: analysis.endValuation.source,
            day: analysis.endValuation.day,
            value: {
              minor: analysis.endValuation.valueMinor.toString(10),
              currency: propCurrency,
            },
            appraisalId: analysis.endValuation.appraisalId,
          }
        : null,
      valueChangeMinor:
        analysis.nullableTco.valueChange !== null
          ? analysis.nullableTco.valueChange.toString(10)
          : null,
      appreciated: analysis.appreciated,
    },
    financingSummary: {
      installmentsTotalMinor:
        analysis.installmentsTotalMinor !== null
          ? analysis.installmentsTotalMinor.toString(10)
          : null,
      loanPrincipalMinor:
        analysis.loanPrincipalMinor !== null
          ? analysis.loanPrincipalMinor.toString(10)
          : null,
      loanInterestMinor:
        analysis.loanInterestMinor !== null
          ? analysis.loanInterestMinor.toString(10)
          : null,
      loanExtraMinor:
        analysis.loanExtraMinor !== null
          ? analysis.loanExtraMinor.toString(10)
          : null,
      financingFeesMinor:
        analysis.financingFeesMinor !== null
          ? analysis.financingFeesMinor.toString(10)
          : null,
      deduplicatedInstallmentTransactions:
        analysis.deduplicatedInstallmentTransactions,
    },
    mileage: {
      distanceKm:
        analysis.odometer.distanceKm !== null
          ? analysis.odometer.distanceKm.toString(10)
          : null,
      startOdometerKm:
        analysis.odometer.startKm !== null
          ? analysis.odometer.startKm.toString(10)
          : null,
      endOdometerKm:
        analysis.odometer.endKm !== null
          ? analysis.odometer.endKm.toString(10)
          : null,
      readingCount: analysis.odometer.readingCount,
      hasDecrease: analysis.odometer.hasDecrease,
      hasReset: analysis.odometer.hasReset,
      incomplete: analysis.odometer.incomplete,
    },
    energy: {
      fuel: {
        carrier: "fuel",
        metricKind: analysis.fuelAnalysis.metricKind,
        ratePer100Km: analysis.fuelAnalysis.ratePer100Km
          ? {
              n: analysis.fuelAnalysis.ratePer100Km.n.toString(10),
              d: analysis.fuelAnalysis.ratePer100Km.d.toString(10),
            }
          : null,
        validCycleCount: analysis.fuelAnalysis.validCycleCount,
        totalDistanceKm: analysis.fuelAnalysis.totalDistanceKm.toString(10),
        incompleteData: analysis.fuelAnalysis.incompleteData,
        entryCount: analysis.fuelAnalysis.entryCount,
      },
      electric: {
        carrier: "electric",
        metricKind: analysis.electricAnalysis.metricKind,
        ratePer100Km: analysis.electricAnalysis.ratePer100Km
          ? {
              n: analysis.electricAnalysis.ratePer100Km.n.toString(10),
              d: analysis.electricAnalysis.ratePer100Km.d.toString(10),
            }
          : null,
        validCycleCount: analysis.electricAnalysis.validCycleCount,
        totalDistanceKm: analysis.electricAnalysis.totalDistanceKm.toString(10),
        incompleteData: analysis.electricAnalysis.incompleteData,
        entryCount: analysis.electricAnalysis.entryCount,
      },
    },
    byCategory: analysis.byCategory.map((c) => ({
      category: c.category,
      group: c.group,
      totalMinor: c.totalMinor !== null ? c.totalMinor.toString(10) : null,
      count: c.count,
      fxMissing: c.fxMissing,
    })),
    monthly: analysis.monthly.map((m) => ({
      month: m.month,
      cashMinor: m.cashMinor !== null ? m.cashMinor.toString(10) : null,
      operatingMinor:
        m.operatingMinor !== null ? m.operatingMinor.toString(10) : null,
      financingMinor:
        m.financingMinor !== null ? m.financingMinor.toString(10) : null,
      installmentsTotalMinor:
        m.installmentsTotalMinor !== null
          ? m.installmentsTotalMinor.toString(10)
          : null,
      loanPrincipalExtraMinor:
        m.loanPrincipalExtraMinor !== null
          ? m.loanPrincipalExtraMinor.toString(10)
          : null,
      fuelMinor: m.fuelMinor !== null ? m.fuelMinor.toString(10) : null,
      chargingMinor:
        m.chargingMinor !== null ? m.chargingMinor.toString(10) : null,
      fxMissing: m.fxMissing,
    })),
    annual: analysis.annual.map((y) => ({
      year: y.year,
      cashMinor: y.cashMinor !== null ? y.cashMinor.toString(10) : null,
      operatingMinor:
        y.operatingMinor !== null ? y.operatingMinor.toString(10) : null,
      financingMinor:
        y.financingMinor !== null ? y.financingMinor.toString(10) : null,
      installmentsTotalMinor:
        y.installmentsTotalMinor !== null
          ? y.installmentsTotalMinor.toString(10)
          : null,
      loanPrincipalExtraMinor:
        y.loanPrincipalExtraMinor !== null
          ? y.loanPrincipalExtraMinor.toString(10)
          : null,
      fuelMinor: y.fuelMinor !== null ? y.fuelMinor.toString(10) : null,
      chargingMinor:
        y.chargingMinor !== null ? y.chargingMinor.toString(10) : null,
      fxMissing: y.fxMissing,
    })),
    upcomingDeadlines: deadlines.upcoming,
    closedDeadlines: deadlines.closed,
    appliedFxRates: [...appliedFxRatesMap.values()],
    businessTaxSummary: await (async () => {
      const effectivePeriod = analysis.clippedPeriod ?? requestedPeriod;
      const bcaRes = await tx.client.query<{
        cnt: string;
        net: string;
        vat: string;
        ded_vat: string;
        kup: string;
      }>(
        `SELECT
           COUNT(*)::text AS cnt,
           COALESCE(SUM(bca.net_minor), 0)::text AS net,
           COALESCE(SUM(bca.vat_minor), 0)::text AS vat,
           COALESCE(SUM(bca.deductible_vat_minor), 0)::text AS ded_vat,
           COALESCE(SUM(bca.kup_minor), 0)::text AS kup
         FROM public.business_cost_allocations AS bca
         JOIN public.transactions AS t
           ON t.workspace_id = bca.workspace_id
          AND t.scope_id = bca.scope_id
          AND t.id = bca.transaction_id
         WHERE bca.workspace_id = $1::uuid
           AND bca.scope_id = $2::uuid
           AND bca.asset_id = $3::uuid
           AND t.currency = $4::text
           AND t.status = 'posted'
           AND t.voided_at IS NULL
           AND t.booked_on >= $5::date
           AND t.booked_on < $6::date`,
        [
          prop.workspace_id,
          prop.scope_id,
          prop.id,
          propCurrency,
          effectivePeriod.from,
          effectivePeriod.to,
        ],
      );
      const row = bcaRes.rows[0];
      const count = Number(row?.cnt ?? "0");
      if (count === 0) return null;
      const netMinor = BigInt(row!.net);
      const vatMinor = BigInt(row!.vat);
      const deductibleVatMinor = BigInt(row!.ded_vat);
      const kupMinor = BigInt(row!.kup);
      const grossMinor = netMinor + vatMinor;
      const costBaseMinor = netMinor + (vatMinor - deductibleVatMinor);
      const economicAfterRecoveredVatMinor = grossMinor - deductibleVatMinor;
      return {
        allocationCount: count,
        cashflowMinor: (-grossMinor).toString(10),
        grossMinor: grossMinor.toString(10),
        netMinor: netMinor.toString(10),
        vatMinor: vatMinor.toString(10),
        deductibleVatMinor: deductibleVatMinor.toString(10),
        costBaseMinor: costBaseMinor.toString(10),
        kupMinor: kupMinor.toString(10),
        economicAfterRecoveredVatMinor:
          economicAfterRecoveredVatMinor.toString(10),
        currency: propCurrency,
      };
    })(),
  };

  return { report, dto };
}

/**
 * Brief domain interface:
 * `getAssetTco(tx: Tx, assetId: Id, period: Period): Promise<CalculationReport<Tco>>`
 */
export async function getAssetTco(
  tx: Tx,
  assetId: Id,
  period: Period,
  options: {
    readonly now?: () => Instant;
    readonly excludeTransactionIds?: readonly Id[];
  } = {},
): Promise<CalculationReport<Tco>> {
  const evaluated = await evaluateVehicleTco(
    tx,
    assetId,
    {
      from: assertIsoDay(period.from),
      to: assertIsoDay(period.to),
    },
    options,
  );
  return evaluated.report;
}

export async function getVehicleTcoResponse(
  tx: Tx,
  assetId: Id,
  query: GetVehicleTcoQueryDto = {},
  options: { readonly now?: () => Instant } = {},
): Promise<VehicleTcoResponseDto> {
  const evaluated = await evaluateVehicleTco(tx, assetId, query, options);
  return evaluated.dto;
}

export function registerAssetCostRoutes(
  app: FastifyInstance,
  options: RegisterAssetCostRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);

  registerV1Route<
    PropertyIdParamsDto,
    GetVehicleTcoQueryDto,
    unknown,
    VehicleTcoResponseDto
  >(app, {
    method: "GET",
    path: "/assets/:id/tco",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: false,
    summary:
      "Compute vehicle cash outflows vs economic TCO (excluding principal & acquisition cost), per-km cost, monthly/annual and §8.2 category breakdowns, appreciation variant, and upcoming/closed vehicle deadlines",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    querySchema: GetVehicleTcoQuerySchema,
    responseSchema: VehicleTcoResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getVehicleTcoResponse(
          tx,
          params.id,
          query,
          options.now ? { now: options.now } : {},
        ),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route<
    TransactionIdParamsDto,
    GetTransactionAssetPartsQueryDto,
    unknown,
    TransactionAssetPartsResponseDto
  >(app, {
    method: "GET",
    path: "/transactions/:id/asset-parts",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: false,
    summary: "Fetch ledger asset cost allocations for a transaction",
    tags: ["assets", "transactions"],
    paramsSchema: TransactionIdParamsSchema,
    querySchema: GetTransactionAssetPartsQuerySchema,
    responseSchema: TransactionAssetPartsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const view = parseViewParam(query.view, "all");
      const body = await runScoped((tx) =>
        getTransactionAssetParts(tx, params.id, { view }),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route<
    TransactionIdParamsDto,
    unknown,
    PutTransactionAssetPartsBodyDto,
    TransactionAssetPartsResponseDto
  >(app, {
    method: "PUT",
    path: "/transactions/:id/asset-parts",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Replace ledger asset cost allocations for a transaction (whole transaction OR splits, never both) with optimistic revision checking",
    tags: ["assets", "transactions"],
    paramsSchema: TransactionIdParamsSchema,
    bodySchema: PutTransactionAssetPartsBodySchema,
    responseSchema: TransactionAssetPartsResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const parts: AssetPart[] = body.parts.map((p) => ({
        assetId: p.assetId,
        transactionId: params.id,
        splitId: p.splitId ?? null,
        minor: BigInt(p.minor),
        kind: p.kind,
      }));
      await linkAssetParts(tx!, params.id, parts, BigInt(body.revision));
      const result = await getTransactionAssetParts(tx!, params.id);

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      const txScopeRes = await tx!.client.query<{
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
      }>(
        `SELECT workspace_id, scope_id, owner_user_id, visibility
         FROM public.transactions
         WHERE id = $1::uuid
         LIMIT 1`,
        [params.id],
      );
      const scopeRow = txScopeRes.rows[0];
      scheduleAssetCostAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: ASSET_PARTS_LINK_AUDIT_ACTION,
          result: "success",
          scope: scopeRow ?? null,
        },
      );

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route<
    PropertyIdParamsDto,
    GetAssetCostsQueryDto,
    unknown,
    AssetCostsResponseDto
  >(app, {
    method: "GET",
    path: "/assets/properties/:id/costs",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: false,
    summary:
      "Fetch ledger-sourced asset cost allocations alongside linked non-cost evidence (documents, items, warranties, scheduled flows, contracts, projects, loans)",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    querySchema: GetAssetCostsQuerySchema,
    responseSchema: AssetCostsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getAssetPropertyCosts(tx, params.id, query),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route<
    DocumentIdParamsDto,
    unknown,
    AssignAssetLinkBodyDto,
    DocumentResponseDto
  >(app, {
    method: "PATCH",
    path: "/documents/:id/asset",
    scope: "write:receipts",
    additionalScopes: ["write:transactions"],
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Assign or clear same-scope asset_id on a ready document without modifying content (propagating to inherited warranty alerts)",
    tags: ["assets", "documents"],
    paramsSchema: DocumentIdParamsSchema,
    bodySchema: AssignAssetLinkBodySchema,
    responseSchema: DocumentResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { document, scope } = await assignDocumentAsset(tx!, params.id, body);
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      scheduleAssetCostAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: DOCUMENT_ASSET_ASSIGN_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 200, body: { document } };
    },
  });

  registerV1Route<
    DocumentItemIdParamsDto,
    unknown,
    AssignAssetLinkBodyDto,
    ReceiptItemResponseDto
  >(app, {
    method: "PATCH",
    path: "/documents/:id/items/:itemId/asset",
    scope: "write:receipts",
    additionalScopes: ["write:transactions"],
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Assign or clear same-scope asset_id on a receipt line item without modifying item content",
    tags: ["assets", "documents"],
    paramsSchema: DocumentItemIdParamsSchema,
    bodySchema: AssignAssetLinkBodySchema,
    responseSchema: ReceiptItemResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { item, documentRevision, scope } = await assignReceiptItemAsset(
        tx!,
        params.id,
        params.itemId,
        body,
      );
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      scheduleAssetCostAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: RECEIPT_ITEM_ASSET_ASSIGN_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 200, body: { item, documentRevision } };
    },
  });

  registerV1Route<
    ScheduledFlowIdParamsDto,
    unknown,
    AssignAssetLinkBodyDto,
    ScheduledFlowResponseDto
  >(app, {
    method: "PATCH",
    path: "/scheduled-flows/:id/asset",
    scope: "write:transactions",
    additionalScopes: ["write:accounts"],
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Assign or clear same-scope asset_id on a scheduled flow without modifying schedule content",
    tags: ["assets", "forecast"],
    paramsSchema: ScheduledFlowIdParamsSchema,
    bodySchema: AssignAssetLinkBodySchema,
    responseSchema: ScheduledFlowResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { scheduledFlow, scope } = await assignScheduledFlowAsset(
        tx!,
        params.id,
        body,
      );
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      scheduleAssetCostAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: SCHEDULED_FLOW_ASSET_ASSIGN_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 200, body: { scheduledFlow } };
    },
  });
}
