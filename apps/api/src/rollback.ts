import crypto from "node:crypto";
import {
  ImportBatchIdParamsSchema,
  type ImportBatchDto,
  type ImportReversalRecordDto,
  type ImportRollbackBlockedItemDto,
  type ImportRollbackBlockerReasonDto,
  ImportRollbackBodySchema,
  type ImportRollbackEffectKindDto,
  type ImportRollbackExecuteResponseDto,
  ImportRollbackExecuteResponseSchema,
  type ImportRollbackModeDto,
  type ImportRollbackPlanResponseDto,
  ImportRollbackPlanResponseSchema,
  type ImportRollbackSafeItemDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  computeOpeningEffectDigest,
  computeProposalEffectDigest,
  ConflictError,
  type Ctx,
  type Day,
  type EffectKind,
  ForbiddenError,
  type Id,
  isUuid,
  loadTransactionSnapshotsWithDigests,
  lockImport,
  NotFoundError,
  type OpeningState,
  ROLLBACK_REJECTED_PROPOSAL_REVERSAL_REVISION,
  type Scope,
  ValidationError,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { recalculateScopeWealthFromDays } from "./backfill.js";
import { refreshScopeBudgetsAfterRollback } from "./budgets.js";
import { type ImportBatchDbRow, mapImportBatchDto } from "./imports.js";
import { cancelPendingJobsForResources } from "./jobs.js";
import { registerV1Route } from "./routes.js";

export interface RollbackPlan {
  readonly digest: string;
  readonly safe: Id[];
  readonly blocked: Array<{ readonly id: Id; readonly reason: string }>;
}

export interface ReverseBatchOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterRollbackRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

const HEX64_RE = /^[0-9a-f]{64}$/;

interface ImportEffectDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly batch_id: string;
  readonly row_id: string | null;
  readonly kind: EffectKind;
  readonly transaction_id: string | null;
  readonly pair_id: string | null;
  readonly account_id: string | null;
  readonly before_source_id: string | null;
  readonly before_fingerprint: string | null;
  readonly before_opening_minor: string | null;
  readonly before_opening_on: string | null;
  readonly before_opening_state: OpeningState | null;
  readonly after_revision: string;
  readonly after_digest: string;
  readonly created_at: Date | string;
}

interface ImportReversalDbRow {
  readonly id: string;
  readonly batch_id: string;
  readonly actor_id: string;
  readonly mode: ImportRollbackModeDto;
  readonly digest: string;
  readonly reversed_count: number;
  readonly blocked_count: number;
  readonly reason_counts: Record<string, number>;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface AccountDbRow {
  readonly id: string;
  readonly opening_state: OpeningState;
  readonly opening_balance_minor: string;
  readonly opening_balance_on: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

interface TransactionLockDbRow {
  readonly id: string;
  readonly account_id: string;
  readonly booked_on: Date | string;
  readonly occurred_on: Date | string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly base_amount_minor: string | null;
  readonly base_currency: string | null;
  readonly fx_snapshot_id: string | null;
  readonly payee: string;
  readonly title: string;
  readonly category_id: string | null;
  readonly payment_method_id: string | null;
  readonly source: string;
  readonly source_id: string | null;
  readonly fingerprint: string | null;
  readonly status: "posted" | "voided";
  readonly voided_at: Date | string | null;
  readonly posting_kind: "ordinary" | "balance_adjustment";
  readonly owner_transfer: boolean;
  readonly revision: string;
}

interface TransferPairLockDbRow {
  readonly id: string;
  readonly left_transaction_id: string;
  readonly right_transaction_id: string;
  readonly status: "proposed" | "confirmed" | "rejected";
  readonly fee_minor: string | null;
  readonly revision: string;
}

interface InternalRollbackPlan extends ImportRollbackPlanResponseDto {
  readonly batchRow: ImportBatchDbRow;
  readonly accountRow: AccountDbRow;
  readonly scope: Scope;
  readonly totalEffects: readonly ImportEffectDbRow[];
  readonly settledEffectIds: ReadonlySet<Id>;
  readonly unreversedEffectsById: ReadonlyMap<Id, ImportEffectDbRow>;
  readonly safeEffectIds: readonly Id[];
  readonly alreadyRejectedProposalEffects: readonly {
    readonly effect: ImportEffectDbRow;
    readonly pairRevision: bigint;
  }[];
  readonly txById: ReadonlyMap<Id, TransactionLockDbRow>;
  readonly pairById: ReadonlyMap<Id, TransferPairLockDbRow>;
  readonly reversalRows: readonly ImportReversalDbRow[];
  readonly coverageOnly: boolean;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function compareUuidAsc(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : 0;
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return assertIsoDay(value.toISOString().slice(0, 10));
  }
  return assertIsoDay(String(value).slice(0, 10));
}

function toIsoInstant(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoInstantOrNull(
  value: Date | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return toIsoInstant(value);
}

function mapReversalDto(row: ImportReversalDbRow): ImportReversalRecordDto {
  const reasonCounts: Record<string, number> = {};
  if (row.reason_counts && typeof row.reason_counts === "object") {
    for (const [k, v] of Object.entries(row.reason_counts)) {
      if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
        reasonCounts[k] = v;
      }
    }
  }
  return {
    id: row.id,
    batchId: row.batch_id,
    actorId: row.actor_id,
    mode: row.mode,
    digest: row.digest,
    reversedCount: Number(row.reversed_count),
    blockedCount: Number(row.blocked_count),
    reasonCounts,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function addReason(
  map: Map<Id, ImportRollbackBlockerReasonDto[]>,
  id: Id,
  reason: ImportRollbackBlockerReasonDto,
): void {
  let list = map.get(id);
  if (!list) {
    list = [];
    map.set(id, list);
  }
  if (!list.includes(reason)) {
    list.push(reason);
  }
}

function countReasons(
  blocked: readonly { readonly reason: string }[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of blocked) {
    counts[item.reason] = (counts[item.reason] ?? 0) + 1;
  }
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) {
    sorted[key] = counts[key]!;
  }
  return sorted;
}

async function assertLiveWriterMembership(tx: Tx, ctx: Ctx): Promise<void> {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Only active workspace owners and members may roll back imports",
      { code: "FORBIDDEN_ROLE" },
    );
  }

  const res = await tx.client.query<{
    ok: boolean;
    ctx_workspace_id: string | null;
    ctx_user_id: string | null;
    live_role: string;
    live_status: string;
    live_epoch: string;
  }>(
    `SELECT
       app_rls.verify_context(ARRAY['owner', 'member']) AS ok,
       app_rls.ctx_workspace_id()::text AS ctx_workspace_id,
       app_rls.ctx_user_id()::text AS ctx_user_id,
       m.role AS live_role,
       m.status AS live_status,
       m.epoch::text AS live_epoch
     FROM public.memberships AS m
     WHERE m.workspace_id = $1::uuid
       AND m.user_id = $2::uuid
     LIMIT 1`,
    [ctx.workspace_id, ctx.user_id],
  );
  const maybeEpoch =
    "membershipEpoch" in ctx &&
    typeof (ctx as { membershipEpoch?: unknown }).membershipEpoch === "bigint"
      ? (ctx as { membershipEpoch: bigint }).membershipEpoch
      : undefined;

  const row = res.rows[0];
  if (
    !row ||
    row.ok !== true ||
    row.live_status !== "active" ||
    (row.live_role !== "owner" && row.live_role !== "member") ||
    row.live_role !== ctx.role ||
    (maybeEpoch !== undefined && BigInt(row.live_epoch) !== maybeEpoch) ||
    row.ctx_workspace_id?.toLowerCase() !== ctx.workspace_id.toLowerCase() ||
    row.ctx_user_id?.toLowerCase() !== ctx.user_id.toLowerCase()
  ) {
    throw new ForbiddenError(
      "Active owner or member workspace membership is required to roll back imports",
      { code: "FORBIDDEN_MEMBERSHIP" },
    );
  }
}

interface CollectBlockersOptions {
  readonly scope?: Pick<Scope, "workspace_id" | "scope_id">;
  readonly batchId?: Id;
  readonly ownedProposalPairIds?: ReadonlySet<Id>;
}

/**
 * Inspects all downstream relations and foreign-key dependencies for the given
 * transaction IDs within visible scopes (or a specific batch scope).
 */
async function collectTransactionBlockers(
  tx: Tx,
  ids: readonly Id[],
  options: CollectBlockersOptions = {},
): Promise<Map<Id, ImportRollbackBlockerReasonDto[]>> {
  const uniqueIds = Array.from(new Set(ids.filter((id) => isUuid(id)))).sort(
    compareUuidAsc,
  );
  const result = new Map<Id, ImportRollbackBlockerReasonDto[]>();
  for (const id of uniqueIds) {
    result.set(id, []);
  }
  if (uniqueIds.length === 0) {
    return result;
  }

  const scopeFilterSql = options.scope
    ? "AND workspace_id = $2::uuid AND scope_id = $3::uuid"
    : "";
  const baseParams: unknown[] = options.scope
    ? [uniqueIds, options.scope.workspace_id, options.scope.scope_id]
    : [uniqueIds];

  // When called standalone (without batchId), resolve each transaction's active
  // owning 'created'/'restored' batch and its unreversed owned 'proposal' pairs so
  // a clean freshly imported/restored transaction is not falsely flagged for its own
  // commit confirmation or proposal, while voided transactions never ignore active proposals.
  const originatingBatchByTxId = new Map<Id, Id>();
  const ownedProposalPairIds = new Set<Id>(options.ownedProposalPairIds ?? []);
  if (!options.batchId) {
    const origRes = await tx.client.query<{
      transaction_id: string;
      batch_id: string;
      is_unreversed: boolean;
    }>(
      `SELECT
         e.transaction_id,
         e.batch_id,
         (re.id IS NULL) AS is_unreversed
       FROM public.import_effects AS e
       LEFT JOIN public.reversal_effects AS re
         ON re.workspace_id = e.workspace_id
        AND re.scope_id = e.scope_id
        AND re.effect_id = e.id
       WHERE e.transaction_id = ANY($1::uuid[])
         AND e.kind IN ('created', 'restored')
         ${options.scope ? "AND e.workspace_id = $2::uuid AND e.scope_id = $3::uuid" : ""}
       ORDER BY (re.id IS NULL) DESC, e.after_revision DESC, e.created_at DESC, e.id DESC`,
      baseParams,
    );
    const activeOwningBatchIds = new Set<Id>();
    for (const r of origRes.rows) {
      if (!originatingBatchByTxId.has(r.transaction_id)) {
        originatingBatchByTxId.set(r.transaction_id, r.batch_id);
      }
      if (r.is_unreversed) {
        activeOwningBatchIds.add(r.batch_id);
      }
    }
    if (activeOwningBatchIds.size > 0) {
      const propRes = await tx.client.query<{ pair_id: string }>(
        `SELECT pair_id
         FROM public.import_effects
         WHERE batch_id = ANY($1::uuid[])
           AND kind = 'proposal'
           AND pair_id IS NOT NULL`,
        [[...activeOwningBatchIds]],
      );
      for (const r of propRes.rows) {
        ownedProposalPairIds.add(r.pair_id);
      }
    }
  }

  // 1. Confirmed transfer pairs (blocks BOTH legs!) & external transfer proposals
  const pairsRes = await tx.client.query<{
    id: string;
    left_transaction_id: string;
    right_transaction_id: string;
    status: "proposed" | "confirmed" | "rejected";
  }>(
    `SELECT id, left_transaction_id, right_transaction_id, status
     FROM public.transfer_pairs
     WHERE (left_transaction_id = ANY($1::uuid[]) OR right_transaction_id = ANY($1::uuid[]))
       AND status IN ('confirmed', 'proposed')
       ${scopeFilterSql}
     ORDER BY id ASC`,
    baseParams,
  );
  const idSet = new Set(uniqueIds);
  for (const pair of pairsRes.rows) {
    if (pair.status === "confirmed") {
      if (idSet.has(pair.left_transaction_id)) {
        addReason(result, pair.left_transaction_id, "CONFIRMED_TRANSFER_PAIR");
      }
      if (idSet.has(pair.right_transaction_id)) {
        addReason(result, pair.right_transaction_id, "CONFIRMED_TRANSFER_PAIR");
      }
    } else if (
      pair.status === "proposed" &&
      !ownedProposalPairIds.has(pair.id)
    ) {
      if (idSet.has(pair.left_transaction_id)) {
        addReason(
          result,
          pair.left_transaction_id,
          "EXTERNAL_TRANSFER_PROPOSAL",
        );
      }
      if (idSet.has(pair.right_transaction_id)) {
        addReason(
          result,
          pair.right_transaction_id,
          "EXTERNAL_TRANSFER_PROPOSAL",
        );
      }
    }
  }

  // 2. Shared settlements (M2 private source link + shared copy)
  const settlementsRes = await tx.client.query<{
    source_transaction_id: string;
  }>(
    `SELECT ssl.source_transaction_id
     FROM public.settlement_source_links AS ssl
     LEFT JOIN public.shared_settlements AS ss
       ON ss.workspace_id = ssl.workspace_id
      AND ss.id = ssl.shared_settlement_id
     WHERE ssl.source_transaction_id = ANY($1::uuid[])
       ${options.scope ? "AND ssl.workspace_id = $2::uuid AND ssl.scope_id = $3::uuid" : ""}`,
    baseParams,
  );
  for (const r of settlementsRes.rows) {
    addReason(result, r.source_transaction_id, "SHARED_SETTLEMENT");
  }

  // 3. Splits
  const splitsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.splits
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of splitsRes.rows) {
    addReason(result, r.transaction_id, "HAS_SPLITS");
  }

  // 4. Tags
  const tagsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.transaction_tags
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of tagsRes.rows) {
    addReason(result, r.transaction_id, "HAS_TAGS");
  }

  // 5. Document links
  const docsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.document_transaction_links
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of docsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_DOCUMENT");
  }

  // 6. External or subsequent booking confirmations (PSD2 / other batches)
  //    Timestamp comparison is performed directly in PostgreSQL (microsecond precision).
  const batchParamIdx = baseParams.length + 1;
  const batchParams: unknown[] = [...baseParams, options.batchId ?? null];
  const confRes = await tx.client.query<{
    transaction_id: string;
    batch_id: string | null;
    confirmed_not_after_effect: boolean;
  }>(
    `SELECT
       bc.transaction_id,
       bc.batch_id,
       (
         cur_e.id IS NOT NULL
         AND cur_e.kind = 'source_backfill'
         AND bc.confirmed_at <= cur_e.created_at
       ) AS confirmed_not_after_effect
     FROM public.booking_confirmations AS bc
     LEFT JOIN public.import_effects AS cur_e
       ON $${batchParamIdx}::uuid IS NOT NULL
      AND cur_e.workspace_id = bc.workspace_id
      AND cur_e.scope_id = bc.scope_id
      AND cur_e.batch_id = $${batchParamIdx}::uuid
      AND cur_e.transaction_id = bc.transaction_id
     WHERE bc.transaction_id = ANY($1::uuid[])
       AND bc.state = 'confirmed'
       ${options.scope ? "AND bc.workspace_id = $2::uuid AND bc.scope_id = $3::uuid" : ""}`,
    batchParams,
  );
  for (const r of confRes.rows) {
    const excludedBatchId =
      options.batchId ?? originatingBatchByTxId.get(r.transaction_id) ?? null;

    if (r.batch_id === null) {
      // PSD2 or standalone external confirmation always blocks
      addReason(result, r.transaction_id, "EXTERNAL_BOOKING_CONFIRMATION");
      continue;
    }
    if (excludedBatchId !== null && r.batch_id === excludedBatchId) {
      // Own batch's commit confirmation does not block
      continue;
    }
    if (r.confirmed_not_after_effect === true) {
      // For source_backfill on an older batch's tx, only LATER confirmations block
      continue;
    }
    addReason(result, r.transaction_id, "EXTERNAL_BOOKING_CONFIRMATION");
  }

  // 7. Loan installments
  const instRes = await tx.client.query<{ linked_transaction_id: string }>(
    `SELECT DISTINCT linked_transaction_id
     FROM public.installments
     WHERE linked_transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of instRes.rows) {
    addReason(result, r.linked_transaction_id, "LINKED_INSTALLMENT");
  }

  // 8. Investment trades
  const tradesRes = await tx.client.query<{ linked_transaction_id: string }>(
    `SELECT DISTINCT linked_transaction_id
     FROM public.trades
     WHERE linked_transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of tradesRes.rows) {
    addReason(result, r.linked_transaction_id, "LINKED_TRADE");
  }

  // 9. Active or approved AI drafts referencing transaction
  const draftsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.ai_drafts
     WHERE transaction_id = ANY($1::uuid[])
       AND status IN ('pending', 'approved')
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of draftsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_AI_DRAFT");
  }

  // 10. Later active unreversed import_effects on the same transaction (microsecond SQL compare)
  const otherEffectsRes = await tx.client.query<{
    transaction_id: string;
    batch_id: string;
    not_after_effect: boolean;
  }>(
    `SELECT
       e.transaction_id,
       e.batch_id,
       (
         cur_e.id IS NOT NULL
         AND cur_e.kind = 'source_backfill'
         AND e.created_at <= cur_e.created_at
       ) AS not_after_effect
     FROM public.import_effects AS e
     LEFT JOIN public.reversal_effects AS re
       ON re.workspace_id = e.workspace_id
      AND re.scope_id = e.scope_id
      AND re.effect_id = e.id
     LEFT JOIN public.import_effects AS cur_e
       ON $${batchParamIdx}::uuid IS NOT NULL
      AND cur_e.workspace_id = e.workspace_id
      AND cur_e.scope_id = e.scope_id
      AND cur_e.batch_id = $${batchParamIdx}::uuid
      AND cur_e.transaction_id = e.transaction_id
     WHERE e.transaction_id = ANY($1::uuid[])
       AND re.id IS NULL
       ${options.scope ? "AND e.workspace_id = $2::uuid AND e.scope_id = $3::uuid" : ""}`,
    batchParams,
  );
  for (const r of otherEffectsRes.rows) {
    const excludedBatchId =
      options.batchId ?? originatingBatchByTxId.get(r.transaction_id) ?? null;
    if (excludedBatchId !== null && r.batch_id === excludedBatchId) {
      continue;
    }
    if (r.not_after_effect === true) {
      continue;
    }
    if (excludedBatchId !== null) {
      addReason(result, r.transaction_id, "LATER_BATCH_EFFECT");
    }
  }

  // 11. Later committed import_rows referencing the transaction (microsecond SQL compare)
  const otherRowsRes = await tx.client.query<{
    transaction_id: string;
    batch_id: string;
    not_after_batch: boolean;
  }>(
    `SELECT DISTINCT
       ir.transaction_id,
       ir.batch_id,
       (
         cur_e.id IS NOT NULL
         AND cur_e.kind = 'source_backfill'
         AND ib.committed_at IS NOT NULL
         AND ib.committed_at <= COALESCE(cur_b.committed_at, cur_e.created_at)
       ) AS not_after_batch
     FROM public.import_rows AS ir
     JOIN public.import_batches AS ib
       ON ib.workspace_id = ir.workspace_id
      AND ib.scope_id = ir.scope_id
      AND ib.id = ir.batch_id
     LEFT JOIN public.import_effects AS cur_e
       ON $${batchParamIdx}::uuid IS NOT NULL
      AND cur_e.workspace_id = ir.workspace_id
      AND cur_e.scope_id = ir.scope_id
      AND cur_e.batch_id = $${batchParamIdx}::uuid
      AND cur_e.transaction_id = ir.transaction_id
     LEFT JOIN public.import_batches AS cur_b
       ON $${batchParamIdx}::uuid IS NOT NULL
      AND cur_b.workspace_id = ir.workspace_id
      AND cur_b.scope_id = ir.scope_id
      AND cur_b.id = $${batchParamIdx}::uuid
     WHERE ir.transaction_id = ANY($1::uuid[])
       AND ib.status IN ('committed', 'partially_reversed')
       AND NOT EXISTS (
         SELECT 1
         FROM public.import_effects AS rev_e
         JOIN public.reversal_effects AS rev_re
           ON rev_re.workspace_id = rev_e.workspace_id
          AND rev_re.scope_id = rev_e.scope_id
          AND rev_re.effect_id = rev_e.id
         WHERE rev_e.workspace_id = ir.workspace_id
           AND rev_e.scope_id = ir.scope_id
           AND rev_e.batch_id = ir.batch_id
           AND rev_e.transaction_id = ir.transaction_id
           AND rev_e.kind IN ('created', 'restored')
       )
       ${options.scope ? "AND ir.workspace_id = $2::uuid AND ir.scope_id = $3::uuid" : ""}`,
    batchParams,
  );
  for (const r of otherRowsRes.rows) {
    const excludedBatchId =
      options.batchId ?? originatingBatchByTxId.get(r.transaction_id) ?? null;
    if (excludedBatchId !== null && r.batch_id === excludedBatchId) {
      continue;
    }
    if (r.not_after_batch === true) {
      continue;
    }
    if (excludedBatchId !== null) {
      addReason(result, r.transaction_id, "LATER_BATCH_REFERENCE");
    }
  }

  // 12. Matched forecast flow occurrences (protects matched payment links even when subscriptions_cards is disabled)
  const occRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.flow_occurrences
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of occRes.rows) {
    addReason(result, r.transaction_id, "LINKED_FLOW_OCCURRENCE");
  }

  // 13. Confirmed OKI cash events referencing transaction (protects OKI statutory evidence even when investments_net_worth is disabled)
  const okiEvRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.oki_cash_events
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of okiEvRes.rows) {
    addReason(result, r.transaction_id, "LINKED_OKI_CASH_EVENT");
  }

  // 14. Accepted/matched inbox bookings referencing transaction (always active even when inbox module is disabled)
  const inboxBookingsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.inbox_bookings
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of inboxBookingsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_INBOX_BOOKING");
  }

  // 15. Project expense/refund allocations referencing transaction (always active even when projects module is disabled)
  const projectPartsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.project_parts
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of projectPartsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_PROJECT_PART");
  }

  // 16. Personal loans / shared expense claims referencing transaction (always active even when personal_loans module is disabled)
  const personalLoansRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.personal_loans
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of personalLoansRes.rows) {
    addReason(result, r.transaction_id, "LINKED_PERSONAL_LOAN");
  }

  // 17. Personal debt settlements referencing transaction (always active even when personal_loans module is disabled)
  const personalSettlementsRes = await tx.client.query<{
    transaction_id: string;
  }>(
    `SELECT DISTINCT transaction_id
     FROM public.personal_settlements
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of personalSettlementsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_PERSONAL_SETTLEMENT");
  }

  // 18. Asset cost allocations referencing transaction (always active even when asset_costs module is disabled)
  const assetCostPartsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.asset_cost_parts
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of assetCostPartsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_ASSET_COST_PART");
  }

  // 19. Vehicle energy log entries referencing transaction (always active even when asset_costs module is disabled)
  const vehicleEnergyRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.vehicle_energy
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of vehicleEnergyRes.rows) {
    addReason(result, r.transaction_id, "LINKED_VEHICLE_ENERGY");
  }

  // 20. Rent receipts referencing transaction (always active even when asset_costs module is disabled)
  const rentReceiptsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.rent_receipts
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of rentReceiptsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_RENT_RECEIPT");
  }

  // 21. Rental deposits referencing transaction (always active even when asset_costs module is disabled)
  const rentalDepositsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.rental_deposits
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of rentalDepositsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_RENTAL_DEPOSIT");
  }

  // 22. Reconciled family allowance entries referencing transaction (sanitized cross-guardian check;
  //     always active even when family_allowances module is disabled or caller is not an assigned guardian)
  const allowanceEntriesRes = await tx.client.query<{ linked_ids: string[] | null }>(
    `SELECT CASE
       WHEN pg_catalog.to_regprocedure('app_rls.has_reconciled_allowance_links(uuid, uuid[])') IS NOT NULL
       THEN app_rls.has_reconciled_allowance_links($1::uuid, $2::uuid[])
       ELSE ARRAY[]::uuid[]
     END AS linked_ids`,
    [options.scope?.scope_id ?? null, uniqueIds],
  );
  for (const txId of allowanceEntriesRes.rows[0]?.linked_ids ?? []) {
    addReason(result, txId, "LINKED_ALLOWANCE_ENTRY");
  }

  // 23. Explicitly marked owner transfers must not be blindly voided by import rollback
  const ownerTransferRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.transactions
     WHERE id = ANY($1::uuid[])
       AND owner_transfer = true
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of ownerTransferRes.rows) {
    addReason(result, r.id, "OWNER_TRANSFER_MARKED");
  }

  // 24. Business reserve payments referencing transaction (always active even when business module is disabled)
  const reservePaymentsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.reserve_payments
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of reservePaymentsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_RESERVE_PAYMENT");
  }

  // 25. Business cost allocations referencing transaction (always active even when business module is disabled)
  const costAllocationsRes = await tx.client.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id
     FROM public.business_cost_allocations
     WHERE transaction_id = ANY($1::uuid[])
       ${scopeFilterSql}`,
    baseParams,
  );
  for (const r of costAllocationsRes.rows) {
    addReason(result, r.transaction_id, "LINKED_BUSINESS_COST_ALLOCATION");
  }

  return result;
}

/**
 * Public blocker inspection contract for transaction IDs.
 * Returns a map from each requested transaction ID to its ordered list of
 * blocker reason codes (empty array when the transaction has no blockers).
 */
export async function blockers(
  tx: Tx,
  ids: Id[],
): Promise<Map<Id, string[]>> {
  const detected = await collectTransactionBlockers(tx, ids);
  const out = new Map<Id, string[]>();
  for (const id of ids) {
    out.set(id, [...(detected.get(id) ?? [])]);
  }
  return out;
}

/**
 * Cryptographically verifies whether a transaction's digest drift is explained
 * SOLELY by batch-owned transfer proposal(s) having been explicitly rejected
 * (unpaired) since commit, while every single transaction column, revision,
 * category origin, split, tag, document, settlement, trade, installment, and
 * external confirmation matches `expectedAfterDigest` bit-for-bit.
 */
async function matchesDigestRestoringRejectedPairs(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  batchId: Id,
  effectId: Id,
  txRow: TransactionLockDbRow,
  expectedAfterDigest: string,
  rejectedPairs: readonly {
    readonly pair: TransferPairLockDbRow;
    readonly commitStatus: "proposed" | "confirmed";
    readonly commitRevision: string;
    readonly isOwnedProposal: boolean;
  }[],
): Promise<boolean> {
  if (rejectedPairs.length === 0) {
    return false;
  }

  const splitsRes = await tx.client.query<{ id: string; revision: string }>(
    `SELECT id, revision::text AS revision
     FROM public.splits
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const tagsRes = await tx.client.query<{
    id: string;
    tag_id: string;
    revision: string;
  }>(
    `SELECT id, tag_id, revision::text AS revision
     FROM public.transaction_tags
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const activePairsRes = await tx.client.query<TransferPairLockDbRow>(
    `SELECT id, left_transaction_id, right_transaction_id, status,
            fee_minor::text AS fee_minor, revision::text AS revision
     FROM public.transfer_pairs
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid
       AND status IN ('proposed', 'confirmed')
       AND (left_transaction_id = $3::uuid OR right_transaction_id = $3::uuid)
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const docsRes = await tx.client.query<{
    id: string;
    document_id: string;
    allocated_minor: string;
    revision: string;
  }>(
    `SELECT id, document_id, allocated_minor::text AS allocated_minor, revision::text AS revision
     FROM public.document_transaction_links
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const settlementsRes = await tx.client.query<{
    id: string;
    shared_settlement_id: string;
    revision: string;
  }>(
    `SELECT id, shared_settlement_id, revision::text AS revision
     FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND source_transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const tradesRes = await tx.client.query<{
    id: string;
    status: string;
    revision: string;
  }>(
    `SELECT id, status, revision::text AS revision
     FROM public.trades
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND linked_transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const installmentsRes = await tx.client.query<{
    id: string;
    loan_id: string;
    revision: string;
  }>(
    `SELECT id, loan_id, revision::text AS revision
     FROM public.installments
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND linked_transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  const originsRes = await tx.client.query<{
    id: string;
    rule_id: string | null;
    category_id: string;
    assigned_revision: string;
    revision: string;
  }>(
    `SELECT id, rule_id, category_id,
            assigned_revision::text AS assigned_revision,
            revision::text AS revision
     FROM public.category_origins
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND transaction_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id],
  );
  // Match packages/core/src/importEffects.ts:479 exact ORDER BY (source ASC, source_ref ASC, id ASC)
  const confirmationsRes = await tx.client.query<{
    batch_id: string | null;
    source: string;
    source_ref: string;
  }>(
    `SELECT batch_id, source, source_ref
     FROM public.booking_confirmations
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND transaction_id = $3::uuid
       AND state = 'confirmed'
       AND batch_id IS DISTINCT FROM $4::uuid
     ORDER BY source ASC, source_ref ASC, id ASC`,
    [scope.workspace_id, scope.scope_id, txRow.id, batchId],
  );

  // Identify rejected pairs created at or before this effect's commit (microsecond SQL precision)
  const commitTimePairIdsRes = await tx.client.query<{ id: string }>(
    `SELECT tp.id
     FROM public.transfer_pairs AS tp
     JOIN public.import_effects AS cur_e
       ON cur_e.workspace_id = tp.workspace_id
      AND cur_e.scope_id = tp.scope_id
      AND cur_e.id = $4::uuid
     WHERE tp.workspace_id = $1::uuid
       AND tp.scope_id = $2::uuid
       AND tp.id = ANY($3::uuid[])
       AND tp.created_at <= cur_e.created_at`,
    [
      scope.workspace_id,
      scope.scope_id,
      rejectedPairs.map((r) => r.pair.id),
      effectId,
    ],
  );
  const commitTimePairIdSet = new Set(commitTimePairIdsRes.rows.map((r) => r.id));

  const txMeta = {
    id: txRow.id.toLowerCase(),
    accountId: txRow.account_id.toLowerCase(),
    bookedOn: toIsoDayOrNull(txRow.booked_on),
    occurredOn: toIsoDayOrNull(txRow.occurred_on),
    amountMinor: txRow.amount_minor,
    currency: txRow.currency,
    baseAmountMinor: txRow.base_amount_minor,
    baseCurrency: txRow.base_currency,
    fxSnapshotId: txRow.fx_snapshot_id?.toLowerCase() ?? null,
    payee: txRow.payee,
    title: txRow.title,
    categoryId: txRow.category_id?.toLowerCase() ?? null,
    paymentMethodId: txRow.payment_method_id?.toLowerCase() ?? null,
    source: txRow.source,
    sourceId: txRow.source_id,
    fingerprint: txRow.fingerprint,
    status: txRow.status,
    voidedAt: toIsoInstantOrNull(txRow.voided_at),
    postingKind: txRow.posting_kind,
    revision: BigInt(txRow.revision).toString(10),
  };

  const staticRelations = {
    splits: splitsRes.rows.map((s) => [s.id.toLowerCase(), s.revision]),
    tags: tagsRes.rows.map((t) => [
      t.id.toLowerCase(),
      t.tag_id.toLowerCase(),
      t.revision,
    ]),
    documents: docsRes.rows.map((d) => [
      d.id.toLowerCase(),
      d.document_id.toLowerCase(),
      d.allocated_minor,
      d.revision,
    ]),
    settlements: settlementsRes.rows.map((s) => [
      s.id.toLowerCase(),
      s.shared_settlement_id.toLowerCase(),
      s.revision,
    ]),
    trades: tradesRes.rows.map((tr) => [
      tr.id.toLowerCase(),
      tr.status,
      tr.revision,
    ]),
    installments: installmentsRes.rows.map((ins) => [
      ins.id.toLowerCase(),
      ins.loan_id.toLowerCase(),
      ins.revision,
    ]),
    categoryOrigins: originsRes.rows.map((o) => [
      o.id.toLowerCase(),
      o.rule_id?.toLowerCase() ?? null,
      o.category_id.toLowerCase(),
      o.assigned_revision,
      o.revision,
    ]),
    confirmations: confirmationsRes.rows.map((c) => [
      c.batch_id?.toLowerCase() ?? null,
      c.source,
      c.source_ref,
    ]),
  };

  const activePairEntries = activePairsRes.rows.map((p) => ({
    id: p.id.toLowerCase(),
    tuple: [
      p.id.toLowerCase(),
      p.left_transaction_id.toLowerCase(),
      p.right_transaction_id.toLowerCase(),
      p.status,
      p.fee_minor,
      p.revision,
    ],
  }));

  type RejectedPairCandidate = (typeof rejectedPairs)[number];

  const matchesSubset = (subset: readonly RejectedPairCandidate[]): boolean => {
    const hasNonOwned = subset.some((c) => !c.isOwnedProposal);
    const nonOwnedVariants: ReadonlyArray<{
      readonly status: "proposed" | "confirmed";
      readonly revision: string;
    }> = hasNonOwned
      ? [
          { status: "confirmed", revision: "1" },
          { status: "proposed", revision: "1" },
          { status: "confirmed", revision: "2" },
        ]
      : [{ status: "confirmed", revision: "1" }];
    const candidateModes: Array<"current_fee" | "null_fee"> = [
      "current_fee",
      "null_fee",
    ];
    for (const nonOwnedVariant of nonOwnedVariants) {
      for (const feeMode of candidateModes) {
        const mergedPairs = [
          ...activePairEntries,
          ...subset.map(
            ({ pair, commitStatus, commitRevision, isOwnedProposal }) => ({
              id: pair.id.toLowerCase(),
              tuple: [
                pair.id.toLowerCase(),
                pair.left_transaction_id.toLowerCase(),
                pair.right_transaction_id.toLowerCase(),
                isOwnedProposal ? commitStatus : nonOwnedVariant.status,
                feeMode === "current_fee" ? pair.fee_minor : null,
                isOwnedProposal ? commitRevision : nonOwnedVariant.revision,
              ],
            }),
          ),
        ].sort((a, b) => compareUuidAsc(a.id, b.id));

        const payload = JSON.stringify([
          "tresorium:import-effect-digest:v1",
          "transaction",
          txMeta,
          {
            splits: staticRelations.splits,
            tags: staticRelations.tags,
            transferPairs: mergedPairs.map((p) => p.tuple),
            documents: staticRelations.documents,
            settlements: staticRelations.settlements,
            trades: staticRelations.trades,
            installments: staticRelations.installments,
            categoryOrigins: staticRelations.categoryOrigins,
            confirmations: staticRelations.confirmations,
          },
        ]);

        if (sha256Hex(payload) === expectedAfterDigest) {
          return true;
        }
      }
    }
    return false;
  };

  // 1. Fast path: test pairs created at or before effect commit (handles commit-time P1 + later P2)
  const commitTimePairs = rejectedPairs.filter((r) =>
    commitTimePairIdSet.has(r.pair.id),
  );
  if (commitTimePairs.length > 0 && matchesSubset(commitTimePairs)) {
    return true;
  }

  // 2. Exhaustive non-empty subset check up to 8 rejected pairs (at most 255 subsets),
  //    or bounded fallback (full + singletons) if > 8 rejected pairs exist on one tx.
  const MAX_EXHAUSTIVE_SUBSETS = 8;
  if (rejectedPairs.length <= MAX_EXHAUSTIVE_SUBSETS) {
    const totalMasks = 1 << rejectedPairs.length;
    for (let mask = 1; mask < totalMasks; mask += 1) {
      const subset: RejectedPairCandidate[] = [];
      for (let i = 0; i < rejectedPairs.length; i += 1) {
        if ((mask & (1 << i)) !== 0) {
          subset.push(rejectedPairs[i]!);
        }
      }
      if (matchesSubset(subset)) {
        return true;
      }
    }
  } else {
    if (matchesSubset(rejectedPairs)) {
      return true;
    }
    for (const single of rejectedPairs) {
      if (matchesSubset([single])) {
        return true;
      }
    }
  }

  return false;
}

async function computeRollbackPlanUnderLocks(
  tx: Tx,
  locked: { readonly accountId: Id; readonly scope: Scope; readonly revision: bigint },
  batchId: Id,
  lockRowsForWrite: boolean,
): Promise<InternalRollbackPlan> {
  const { scope } = locked;

  const batchRes = await tx.client.query<ImportBatchDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       format,
       parser_id,
       input_hash,
       status,
       row_count,
       expires_at,
       committed_at,
       created_at,
       revision::text AS revision
     FROM public.import_batches
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, batchId],
  );
  const accountRes = await tx.client.query<AccountDbRow>(
    `SELECT
       id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       to_char(opening_balance_on, 'YYYY-MM-DD') AS opening_balance_on,
       archived_at,
       revision::text AS revision
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, locked.accountId],
  );
  const effectsRes = await tx.client.query<ImportEffectDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       batch_id,
       row_id,
       kind,
       transaction_id,
       pair_id,
       account_id,
       before_source_id,
       before_fingerprint,
       before_opening_minor::text AS before_opening_minor,
       to_char(before_opening_on, 'YYYY-MM-DD') AS before_opening_on,
       before_opening_state,
       after_revision::text AS after_revision,
       after_digest,
       created_at
     FROM public.import_effects
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id, batchId],
  );
  const reversalsRes = await tx.client.query<ImportReversalDbRow>(
    `SELECT
       id,
       batch_id,
       actor_id,
       mode,
       digest,
       reversed_count,
       blocked_count,
       reason_counts,
       created_at,
       revision::text AS revision
     FROM public.import_reversals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
     ORDER BY created_at DESC, id DESC`,
    [scope.workspace_id, scope.scope_id, batchId],
  );
  const revEffectsRes = await tx.client.query<{ effect_id: string }>(
    `SELECT re.effect_id
     FROM public.reversal_effects AS re
     JOIN public.import_reversals AS r
       ON r.workspace_id = re.workspace_id
      AND r.scope_id = re.scope_id
      AND r.id = re.reversal_id
     WHERE re.workspace_id = $1::uuid
       AND re.scope_id = $2::uuid
       AND r.batch_id = $3::uuid
     ORDER BY re.effect_id ASC`,
    [scope.workspace_id, scope.scope_id, batchId],
  );

  const batchRow = batchRes.rows[0];
  if (!batchRow) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const accountRow = accountRes.rows[0];
  if (!accountRow) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    batchRow.status !== "committed" &&
    batchRow.status !== "partially_reversed" &&
    batchRow.status !== "reversed"
  ) {
    throw new ConflictError(
      "Only committed or reversed import batches can be rolled back",
      {
        code: "IMPORT_BATCH_NOT_COMMITTED",
        details: { status: batchRow.status },
      },
    );
  }

  const totalEffects = effectsRes.rows;
  const reversalRows = reversalsRes.rows;
  const settledEffectIds = new Set<Id>(revEffectsRes.rows.map((r) => r.effect_id));
  const batchDto: ImportBatchDto = mapImportBatchDto(batchRow);
  const reversalsDto = reversalRows.map(mapReversalDto);

  // When a committed batch has zero import_effects rows, distinguish:
  // (a) Modern duplicate-only batch holding confirmed statement_coverage -> safe coverage retraction!
  // (b) Modern duplicate-only batch with booking_confirmations (no coverage) -> not legacy, nothing reversible.
  // (c) True legacy batch (0 effects, 0 coverage, 0 confirmations) -> LEGACY_NO_PROVENANCE!
  if (totalEffects.length === 0) {
    const [coverageRes, confirmationsProbeRes] = await Promise.all([
      tx.client.query<{
        id: string;
        from_day: string;
        to_day: string;
        closing_minor: string | null;
        revision: string;
      }>(
        `SELECT
           id,
           to_char(from_day, 'YYYY-MM-DD') AS from_day,
           to_char(to_day, 'YYYY-MM-DD') AS to_day,
           closing_minor::text AS closing_minor,
           revision::text AS revision
         FROM public.statement_coverage
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND batch_id = $3::uuid
           AND confirmed = true
         ORDER BY id ASC`,
        [scope.workspace_id, scope.scope_id, batchId],
      ),
      tx.client.query<{ id: string }>(
        `SELECT id
         FROM public.booking_confirmations
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND batch_id = $3::uuid
         LIMIT 1`,
        [scope.workspace_id, scope.scope_id, batchId],
      ),
    ]);

    const coverageRows = coverageRes.rows;
    const hasBookingConfirmations = confirmationsProbeRes.rows.length > 0;

    if (coverageRows.length > 0) {
      if (batchRow.status === "reversed") {
        const latestDigest =
          reversalRows[0]?.digest ??
          sha256Hex(
            JSON.stringify([
              "tresorium:import-rollback-plan:v1",
              "coverage_reversed",
              [batchRow.id.toLowerCase(), batchRow.status, batchRow.revision],
              coverageRows.map((c) => [
                c.id.toLowerCase(),
                c.from_day,
                c.to_day,
                c.closing_minor,
                c.revision,
              ]),
            ]),
          );
        return {
          batch: batchDto,
          digest: latestDigest,
          safe: [],
          blocked: [],
          safeItems: [],
          reasonCounts: {},
          canFullRollback: false,
          canSafeRollback: false,
          alreadyReversed: true,
          legacyWithoutProvenance: false,
          remainingEffectCount: 0,
          reversedEffectCount: 0,
          reversals: reversalsDto,
          batchRow,
          accountRow,
          scope,
          totalEffects,
          settledEffectIds,
          unreversedEffectsById: new Map(),
          safeEffectIds: [],
          alreadyRejectedProposalEffects: [],
          txById: new Map(),
          pairById: new Map(),
          reversalRows,
          coverageOnly: true,
        };
      }

      const safeCoverageIds = coverageRows.map((c) => c.id);
      const digest = sha256Hex(
        JSON.stringify([
          "tresorium:import-rollback-plan:v1",
          "coverage_only",
          [batchRow.id.toLowerCase(), batchRow.status, batchRow.revision],
          [
            accountRow.id.toLowerCase(),
            accountRow.opening_state,
            accountRow.opening_balance_minor,
            accountRow.opening_balance_on,
            accountRow.archived_at !== null,
            accountRow.revision,
          ],
          coverageRows.map((c) => [
            c.id.toLowerCase(),
            c.from_day,
            c.to_day,
            c.closing_minor,
            c.revision,
          ]),
        ]),
      );
      return {
        batch: batchDto,
        digest,
        safe: safeCoverageIds,
        blocked: [],
        safeItems: [],
        reasonCounts: {},
        canFullRollback: true,
        canSafeRollback: true,
        alreadyReversed: false,
        legacyWithoutProvenance: false,
        remainingEffectCount: 0,
        reversedEffectCount: 0,
        reversals: reversalsDto,
        batchRow,
        accountRow,
        scope,
        totalEffects,
        settledEffectIds,
        unreversedEffectsById: new Map(),
        safeEffectIds: [],
        alreadyRejectedProposalEffects: [],
        txById: new Map(),
        pairById: new Map(),
        reversalRows,
        coverageOnly: true,
      };
    }

    if (hasBookingConfirmations) {
      const isAlreadyReversed = batchRow.status === "reversed";
      const digest =
        (isAlreadyReversed ? reversalRows[0]?.digest : undefined) ??
        sha256Hex(
          JSON.stringify([
            "tresorium:import-rollback-plan:v1",
            isAlreadyReversed ? "reversed" : "confirmations_only",
            [batchRow.id.toLowerCase(), batchRow.status, batchRow.revision],
          ]),
        );
      return {
        batch: batchDto,
        digest,
        safe: [],
        blocked: [],
        safeItems: [],
        reasonCounts: {},
        canFullRollback: false,
        canSafeRollback: false,
        alreadyReversed: isAlreadyReversed,
        legacyWithoutProvenance: false,
        remainingEffectCount: 0,
        reversedEffectCount: 0,
        reversals: reversalsDto,
        batchRow,
        accountRow,
        scope,
        totalEffects,
        settledEffectIds,
        unreversedEffectsById: new Map(),
        safeEffectIds: [],
        alreadyRejectedProposalEffects: [],
        txById: new Map(),
        pairById: new Map(),
        reversalRows,
        coverageOnly: false,
      };
    }

    const legacyBlocked: ImportRollbackBlockedItemDto[] = [
      {
        id: batchRow.id,
        reason: "LEGACY_NO_PROVENANCE",
        reasons: ["LEGACY_NO_PROVENANCE"],
        effectId: null,
        kind: null,
      },
    ];
    const reasonCounts = countReasons(legacyBlocked);
    const digest = sha256Hex(
      JSON.stringify([
        "tresorium:import-rollback-plan:v1",
        "legacy",
        [batchRow.id.toLowerCase(), batchRow.status, batchRow.revision],
        [
          accountRow.id.toLowerCase(),
          accountRow.opening_state,
          accountRow.opening_balance_minor,
          accountRow.opening_balance_on,
          accountRow.archived_at !== null,
          accountRow.revision,
        ],
      ]),
    );
    return {
      batch: batchDto,
      digest,
      safe: [],
      blocked: legacyBlocked,
      safeItems: [],
      reasonCounts,
      canFullRollback: false,
      canSafeRollback: false,
      alreadyReversed: false,
      legacyWithoutProvenance: true,
      remainingEffectCount: 0,
      reversedEffectCount: 0,
      reversals: reversalsDto,
      batchRow,
      accountRow,
      scope,
      totalEffects,
      settledEffectIds,
      unreversedEffectsById: new Map(),
      safeEffectIds: [],
      alreadyRejectedProposalEffects: [],
      txById: new Map(),
      pairById: new Map(),
      reversalRows,
      coverageOnly: false,
    };
  }

  // Filter strictly to unsettled effects (subsequent previews ignore already-settled effects)
  const unreversedEffects = totalEffects.filter(
    (e) => !settledEffectIds.has(e.id),
  );
  const unreversedEffectsById = new Map<Id, ImportEffectDbRow>(
    unreversedEffects.map((e) => [e.id, e]),
  );

  if (batchRow.status === "reversed" || unreversedEffects.length === 0) {
    const latestDigest =
      reversalRows[0]?.digest ??
      sha256Hex(
        JSON.stringify([
          "tresorium:import-rollback-plan:v1",
          "reversed",
          [batchRow.id.toLowerCase(), batchRow.status, batchRow.revision],
          [...settledEffectIds].sort(compareUuidAsc),
        ]),
      );
    return {
      batch: batchDto,
      digest: latestDigest,
      safe: [],
      blocked: [],
      safeItems: [],
      reasonCounts: {},
      canFullRollback: false,
      canSafeRollback: false,
      alreadyReversed: true,
      legacyWithoutProvenance: false,
      remainingEffectCount: 0,
      reversedEffectCount: settledEffectIds.size,
      reversals: reversalsDto,
      batchRow,
      accountRow,
      scope,
      totalEffects,
      settledEffectIds,
      unreversedEffectsById,
      safeEffectIds: [],
      alreadyRejectedProposalEffects: [],
      txById: new Map(),
      pairById: new Map(),
      reversalRows,
      coverageOnly: false,
    };
  }

  const txEffects = unreversedEffects.filter(
    (e) =>
      e.transaction_id !== null &&
      (e.kind === "created" ||
        e.kind === "source_backfill" ||
        e.kind === "restored" ||
        e.kind === "bank_match"),
  );
  const proposalEffects = unreversedEffects.filter(
    (e) => e.kind === "proposal" && e.pair_id !== null,
  );
  const openingEffects = unreversedEffects.filter(
    (e) => e.kind === "opening" && e.account_id !== null,
  );

  // Lock affected batch transactions in deterministic UUID ASC order (strict global hierarchy!)
  const batchTxIds = Array.from(
    new Set(txEffects.map((e) => e.transaction_id!)),
  ).sort(compareUuidAsc);

  const txById = new Map<Id, TransactionLockDbRow>();
  if (batchTxIds.length > 0) {
    const txRes = await tx.client.query<TransactionLockDbRow>(
      `SELECT
         id,
         account_id,
         booked_on::text AS booked_on,
         occurred_on::text AS occurred_on,
         amount_minor::text AS amount_minor,
         currency,
         base_amount_minor::text AS base_amount_minor,
         base_currency,
         fx_snapshot_id,
         payee,
         title,
         category_id,
         payment_method_id,
         source,
         source_id,
         fingerprint,
         status,
         voided_at,
         posting_kind,
         owner_transfer,
         revision::text AS revision
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
       ORDER BY id ASC
       ${lockRowsForWrite ? "FOR UPDATE" : ""}`,
      [scope.workspace_id, scope.scope_id, batchTxIds],
    );
    for (const row of txRes.rows) {
      txById.set(row.id, row);
    }
  }

  // Lock ALL transfer_pairs touching batch transactions OR batch proposals (UUID ASC)
  const batchProposalPairIds = Array.from(
    new Set(proposalEffects.map((e) => e.pair_id!)),
  ).sort(compareUuidAsc);
  const allOwnedProposalPairIds = new Set<Id>(
    totalEffects
      .filter((e) => e.kind === "proposal" && e.pair_id !== null)
      .map((e) => e.pair_id!),
  );

  const pairById = new Map<Id, TransferPairLockDbRow>();
  if (batchTxIds.length > 0 || batchProposalPairIds.length > 0) {
    const pairsRes = await tx.client.query<TransferPairLockDbRow>(
      `SELECT
         id,
         left_transaction_id,
         right_transaction_id,
         status,
         fee_minor::text AS fee_minor,
         revision::text AS revision
       FROM public.transfer_pairs
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND (
           id = ANY($3::uuid[])
           OR left_transaction_id = ANY($4::uuid[])
           OR right_transaction_id = ANY($4::uuid[])
         )
       ORDER BY id ASC
       ${lockRowsForWrite ? "FOR UPDATE" : ""}`,
      [scope.workspace_id, scope.scope_id, batchProposalPairIds, batchTxIds],
    );
    for (const row of pairsRes.rows) {
      pairById.set(row.id, row);
    }
  }

  // Also load any rejected batch-owned proposals from totalEffects for digest verification
  const allOwnedProposalEffectByPairId = new Map<Id, ImportEffectDbRow>();
  for (const e of totalEffects) {
    if (e.kind === "proposal" && e.pair_id !== null) {
      allOwnedProposalEffectByPairId.set(e.pair_id, e);
    }
  }

  // Compute fresh transaction snapshots & digests excluding THIS batch's own confirmations
  const snapshotsByTxId =
    batchTxIds.length > 0
      ? await loadTransactionSnapshotsWithDigests(
          tx,
          scope,
          batchTxIds,
          batchId,
        )
      : new Map<Id, { readonly revision: bigint; readonly digest: string }>();

  const relationBlockersByTxId = await collectTransactionBlockers(
    tx,
    batchTxIds,
    {
      scope,
      batchId,
      ownedProposalPairIds: allOwnedProposalPairIds,
    },
  );

  // Also query settlement link + shared settlement revisions for digest freshness
  const settlementDigestTuples: Array<[string, string, string, string | null]> =
    [];
  if (batchTxIds.length > 0) {
    const sslRes = await tx.client.query<{
      id: string;
      source_transaction_id: string;
      link_revision: string;
      shared_revision: string | null;
    }>(
      `SELECT
         ssl.id,
         ssl.source_transaction_id,
         ssl.revision::text AS link_revision,
         ss.revision::text AS shared_revision
       FROM public.settlement_source_links AS ssl
       LEFT JOIN public.shared_settlements AS ss
         ON ss.workspace_id = ssl.workspace_id
        AND ss.id = ssl.shared_settlement_id
       WHERE ssl.workspace_id = $1::uuid
         AND ssl.scope_id = $2::uuid
         AND ssl.source_transaction_id = ANY($3::uuid[])
       ORDER BY ssl.id ASC`,
      [scope.workspace_id, scope.scope_id, batchTxIds],
    );
    for (const r of sslRes.rows) {
      settlementDigestTuples.push([
        r.id.toLowerCase(),
        r.source_transaction_id.toLowerCase(),
        r.link_revision,
        r.shared_revision,
      ]);
    }
  }

  const safeItems: ImportRollbackSafeItemDto[] = [];
  const blockedItems: ImportRollbackBlockedItemDto[] = [];
  const blockedTxIds = new Set<Id>();
  const safeTxIds = new Set<Id>();

  // 1. Evaluate transaction effects ('created', 'source_backfill', 'restored', 'bank_match')
  for (const effect of txEffects) {
    const txId = effect.transaction_id!;
    const txRow = txById.get(txId);
    const reasons: ImportRollbackBlockerReasonDto[] = [
      ...(relationBlockersByTxId.get(txId) ?? []),
    ];

    if (effect.kind === "bank_match") {
      if (!reasons.includes("EFFECT_NOT_REVERSIBLE")) {
        reasons.push("EFFECT_NOT_REVERSIBLE");
      }
    }

    if (!txRow || txRow.status !== "posted" || txRow.voided_at !== null) {
      if (!reasons.includes("TRANSACTION_VOIDED")) {
        reasons.push("TRANSACTION_VOIDED");
      }
    } else {
      const snap = snapshotsByTxId.get(txId);
      const revChanged = BigInt(txRow.revision) !== BigInt(effect.after_revision);
      const digestChanged = !snap || snap.digest !== effect.after_digest;

      if (revChanged) {
        if (!reasons.includes("TRANSACTION_MODIFIED")) {
          reasons.push("TRANSACTION_MODIFIED");
        }
      } else if (digestChanged && reasons.length === 0) {
        // Check if drift is cryptographically explained ONLY by explicitly rejecting/unpairing
        // transfer pair(s) that existed on this transaction at commit time (either a batch-owned
        // 'proposed' pair or an auto-confirmed transfer pair detected during commit).
        const rejectedPairsForTx: Array<{
          readonly pair: TransferPairLockDbRow;
          readonly commitStatus: "proposed" | "confirmed";
          readonly commitRevision: string;
          readonly isOwnedProposal: boolean;
        }> = [];
        for (const pair of pairById.values()) {
          if (
            pair.status === "rejected" &&
            (pair.left_transaction_id === txId ||
              pair.right_transaction_id === txId)
          ) {
            const propEff = allOwnedProposalEffectByPairId.get(pair.id);
            if (propEff) {
              rejectedPairsForTx.push({
                pair,
                commitStatus: "proposed",
                commitRevision: BigInt(propEff.after_revision).toString(10),
                isOwnedProposal: true,
              });
            } else {
              rejectedPairsForTx.push({
                pair,
                commitStatus: "confirmed",
                commitRevision: "1",
                isOwnedProposal: false,
              });
            }
          }
        }
        const onlyRejectedCommitPair =
          await matchesDigestRestoringRejectedPairs(
            tx,
            scope,
            batchId,
            effect.id,
            txRow,
            effect.after_digest,
            rejectedPairsForTx,
          );
        if (!onlyRejectedCommitPair) {
          reasons.push("TRANSACTION_MODIFIED");
        }
      }
    }

    if (reasons.length > 0) {
      blockedTxIds.add(txId);
      blockedItems.push({
        id: txId,
        reason: reasons[0]!,
        reasons,
        effectId: effect.id,
        kind: effect.kind as ImportRollbackEffectKindDto,
      });
    } else {
      safeTxIds.add(txId);
      safeItems.push({
        id: txId,
        effectId: effect.id,
        kind: effect.kind as ImportRollbackEffectKindDto,
      });
    }
  }

  // 2. Evaluate batch-owned transfer proposal effects
  const alreadyRejectedProposalEffects: Array<{
    readonly effect: ImportEffectDbRow;
    readonly pairRevision: bigint;
  }> = [];

  for (const effect of proposalEffects) {
    const pairId = effect.pair_id!;
    const pair = pairById.get(pairId);
    if (!pair) {
      blockedItems.push({
        id: pairId,
        reason: "PROPOSAL_MODIFIED",
        reasons: ["PROPOSAL_MODIFIED"],
        effectId: effect.id,
        kind: "proposal",
      });
      continue;
    }

    if (pair.status === "confirmed") {
      blockedItems.push({
        id: pairId,
        reason: "CONFIRMED_TRANSFER_PAIR",
        reasons: ["CONFIRMED_TRANSFER_PAIR"],
        effectId: effect.id,
        kind: "proposal",
      });
      continue;
    }

    if (pair.status === "rejected") {
      // User already explicitly unpaired/rejected this batch's proposal.
      // No rollback mutation is needed; settle silently when all batch legs of this pair are settled/safe.
      const leftBlocked = blockedTxIds.has(pair.left_transaction_id);
      const rightBlocked = blockedTxIds.has(pair.right_transaction_id);
      if (!leftBlocked && !rightBlocked) {
        alreadyRejectedProposalEffects.push({
          effect,
          pairRevision: BigInt(pair.revision),
        });
      }
      continue;
    }

    // status === 'proposed': verify untouched since commit AND neither batch-owned leg is blocked
    const currentProposalDigest = await computeProposalEffectDigest({
      id: pair.id,
      leftTransactionId: pair.left_transaction_id,
      rightTransactionId: pair.right_transaction_id,
      status: pair.status,
      feeMinor: pair.fee_minor !== null ? BigInt(pair.fee_minor) : null,
      revision: BigInt(pair.revision),
    });

    const pairReasons: ImportRollbackBlockerReasonDto[] = [];
    if (
      BigInt(pair.revision) !== BigInt(effect.after_revision) ||
      currentProposalDigest !== effect.after_digest
    ) {
      pairReasons.push("PROPOSAL_MODIFIED");
    }
    if (
      blockedTxIds.has(pair.left_transaction_id) ||
      blockedTxIds.has(pair.right_transaction_id)
    ) {
      pairReasons.push("PROPOSAL_MODIFIED");
    }

    if (pairReasons.length > 0) {
      const deduped = Array.from(new Set(pairReasons));
      blockedItems.push({
        id: pairId,
        reason: deduped[0]!,
        reasons: deduped,
        effectId: effect.id,
        kind: "proposal",
      });
    } else {
      safeItems.push({
        id: pairId,
        effectId: effect.id,
        kind: "proposal",
      });
    }
  }

  // 3. Evaluate opening balance effect(s) — blocked if account archived, opening modified,
  //    later active opening effect exists on this account, OR ANY batch entry is blocked/retained!
  for (const effect of openingEffects) {
    const openingReasons: ImportRollbackBlockerReasonDto[] = [];
    if (accountRow.archived_at !== null) {
      openingReasons.push("ACCOUNT_ARCHIVED");
    }

    const currentOpeningDigest = await computeOpeningEffectDigest({
      accountId: accountRow.id,
      openingState: accountRow.opening_state,
      openingMinor:
        accountRow.opening_state === "known"
          ? BigInt(accountRow.opening_balance_minor)
          : null,
      openingOn: assertIsoDay(accountRow.opening_balance_on),
      revision: BigInt(accountRow.revision),
    });

    if (
      BigInt(accountRow.revision) !== BigInt(effect.after_revision) ||
      currentOpeningDigest !== effect.after_digest
    ) {
      openingReasons.push("OPENING_MODIFIED");
    }

    // Check for any later unreversed opening effect on the same account from another batch
    // directly in SQL at full microsecond timestamptz precision (zero JS Date truncation).
    const laterOpeningRes = await tx.client.query<{ id: string }>(
      `SELECT e.id
       FROM public.import_effects AS e
       JOIN public.import_effects AS cur_e
         ON cur_e.workspace_id = e.workspace_id
        AND cur_e.scope_id = e.scope_id
        AND cur_e.id = $5::uuid
       LEFT JOIN public.reversal_effects AS re
         ON re.workspace_id = e.workspace_id
        AND re.scope_id = e.scope_id
        AND re.effect_id = e.id
       WHERE e.workspace_id = $1::uuid
         AND e.scope_id = $2::uuid
         AND e.account_id = $3::uuid
         AND e.kind = 'opening'
         AND e.batch_id <> $4::uuid
         AND e.created_at > cur_e.created_at
         AND re.id IS NULL
       LIMIT 1`,
      [
        scope.workspace_id,
        scope.scope_id,
        accountRow.id,
        batchId,
        effect.id,
      ],
    );
    if (laterOpeningRes.rows.length > 0) {
      openingReasons.push("OPENING_MODIFIED");
    }

    // Prevent reverting opening_balance_on forward past ANY posted transaction outside
    // this batch's safe 'created' rows (which would orphan those transactions from balance & wealth_days).
    const targetOpeningOn = assertIsoDay(
      effect.before_opening_on ?? accountRow.opening_balance_on,
    );
    const currentOpeningOn = assertIsoDay(accountRow.opening_balance_on);
    if (targetOpeningOn > currentOpeningOn) {
      const safeCreatedTxIds = safeItems
        .filter((item) => item.kind === "created" || item.kind === "restored")
        .map((item) => item.id);
      const orphanedTxRes = await tx.client.query<{ id: string }>(
        `SELECT id
         FROM public.transactions
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND account_id = $3::uuid
           AND status = 'posted'
           AND voided_at IS NULL
           AND booked_on < $4::date
           AND NOT (id = ANY($5::uuid[]))
         LIMIT 1`,
        [
          scope.workspace_id,
          scope.scope_id,
          accountRow.id,
          targetOpeningOn,
          safeCreatedTxIds,
        ],
      );
      if (orphanedTxRes.rows.length > 0) {
        openingReasons.push("OPENING_DEPENDENT_ON_RETAINED");
      }
    }

    // Block opening whenever ANY entry in the batch is retained/blocked
    if (blockedItems.length > 0) {
      openingReasons.push("OPENING_DEPENDENT_ON_RETAINED");
    }

    if (openingReasons.length > 0) {
      const deduped = Array.from(new Set(openingReasons));
      blockedItems.push({
        id: accountRow.id,
        reason: deduped[0]!,
        reasons: deduped,
        effectId: effect.id,
        kind: "opening",
      });
    } else {
      safeItems.push({
        id: accountRow.id,
        effectId: effect.id,
        kind: "opening",
      });
    }
  }

  // Deterministic ordering
  safeItems.sort((a, b) => {
    const idCmp = compareUuidAsc(a.id, b.id);
    if (idCmp !== 0) return idCmp;
    return compareUuidAsc(a.effectId, b.effectId);
  });
  blockedItems.sort((a, b) => {
    const idCmp = compareUuidAsc(a.id, b.id);
    if (idCmp !== 0) return idCmp;
    return compareUuidAsc(a.effectId ?? "", b.effectId ?? "");
  });

  const safe = safeItems.map((i) => i.id);
  const safeEffectIds = safeItems.map((i) => i.effectId);
  const reasonCounts = countReasons(blockedItems);

  // Digest covers batch rev, account rev, settled effects, unreversed effects,
  // transaction revs & digests, ALL transfer pairs touching batch (incl. rejected!),
  // settlement links, and the exact safe/blocked sets.
  const digestPayload = JSON.stringify([
    "tresorium:import-rollback-plan:v1",
    {
      batch: [batchRow.id.toLowerCase(), batchRow.status, batchRow.revision],
      account: [
        accountRow.id.toLowerCase(),
        accountRow.opening_state,
        accountRow.opening_balance_minor,
        accountRow.opening_balance_on,
        accountRow.archived_at !== null,
        accountRow.revision,
      ],
      settledEffectIds: [...settledEffectIds].sort(compareUuidAsc),
      unreversedEffects: unreversedEffects.map((e) => [
        e.id.toLowerCase(),
        e.kind,
        e.transaction_id?.toLowerCase() ?? null,
        e.pair_id?.toLowerCase() ?? null,
        e.account_id?.toLowerCase() ?? null,
        e.after_revision,
        e.after_digest,
      ]),
      transactions: batchTxIds.map((txId) => {
        const row = txById.get(txId);
        const snap = snapshotsByTxId.get(txId);
        return [
          txId.toLowerCase(),
          row?.status ?? "missing",
          row?.voided_at !== null,
          row?.revision ?? "0",
          snap?.digest ?? null,
        ];
      }),
      transferPairs: [...pairById.values()]
        .sort((a, b) => compareUuidAsc(a.id, b.id))
        .map((p) => [
          p.id.toLowerCase(),
          p.left_transaction_id.toLowerCase(),
          p.right_transaction_id.toLowerCase(),
          p.status,
          p.fee_minor,
          p.revision,
        ]),
      settlements: settlementDigestTuples,
      safe: safeItems.map((s) => [s.id.toLowerCase(), s.effectId.toLowerCase(), s.kind]),
      blocked: blockedItems.map((b) => [
        b.id.toLowerCase(),
        b.effectId?.toLowerCase() ?? null,
        b.reason,
        b.reasons,
      ]),
    },
  ]);

  const digest = sha256Hex(digestPayload);
  const canFullRollback =
    blockedItems.length === 0 &&
    (safeItems.length > 0 || alreadyRejectedProposalEffects.length > 0);
  const canSafeRollback = safeItems.length > 0;

  return {
    batch: batchDto,
    digest,
    safe,
    blocked: blockedItems,
    safeItems,
    reasonCounts,
    canFullRollback,
    canSafeRollback,
    alreadyReversed: false,
    legacyWithoutProvenance: false,
    remainingEffectCount: unreversedEffects.length,
    reversedEffectCount: settledEffectIds.size,
    reversals: reversalsDto,
    batchRow,
    accountRow,
    scope,
    totalEffects,
    settledEffectIds,
    unreversedEffectsById,
    safeEffectIds,
    alreadyRejectedProposalEffects,
    txById,
    pairById,
    reversalRows,
    coverageOnly: false,
  };
}

function toPublicPlanResponse(
  internal: InternalRollbackPlan,
): ImportRollbackPlanResponseDto {
  return {
    batch: internal.batch,
    digest: internal.digest,
    safe: internal.safe,
    blocked: internal.blocked,
    safeItems: internal.safeItems,
    reasonCounts: internal.reasonCounts,
    canFullRollback: internal.canFullRollback,
    canSafeRollback: internal.canSafeRollback,
    alreadyReversed: internal.alreadyReversed,
    legacyWithoutProvenance: internal.legacyWithoutProvenance,
    remainingEffectCount: internal.remainingEffectCount,
    reversedEffectCount: internal.reversedEffectCount,
    reversals: internal.reversals,
  };
}

/**
 * Produces a detailed rollback preview under `lockImport(..., false, { readOnly: true })`
 * so `viewer` sessions can preview shared batches under `rls_select` while maintaining
 * the exact global lock hierarchy.
 */
export async function planRollbackDetailed(
  tx: Tx,
  batchId: Id,
): Promise<ImportRollbackPlanResponseDto> {
  if (!isUuid(batchId)) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const locked = await lockImport(tx, batchId, false, { readOnly: true });
  const internal = await computeRollbackPlanUnderLocks(tx, locked, batchId, false);
  return toPublicPlanResponse(internal);
}

/**
 * Required interface: computes a locked rollback plan `{ digest, safe, blocked }`.
 */
export async function planRollback(tx: Tx, batchId: Id): Promise<RollbackPlan> {
  const detailed = await planRollbackDetailed(tx, batchId);
  return {
    digest: detailed.digest,
    safe: [...detailed.safe],
    blocked: detailed.blocked.map((b) => ({ id: b.id, reason: b.reason })),
  };
}

async function emitRollbackAudit(
  actor: Id,
  scope: Scope,
  options: ReverseBatchOptions,
): Promise<void> {
  if (!options.auditDb && !options.auditEnabled) {
    return;
  }
  try {
    await audit(
      {
        actor,
        action: AUDIT_ACTIONS.IMPORT_ROLLBACK,
        result: "success",
        ip: options.auditIp ?? null,
        userAgent: options.auditUserAgent ?? null,
        at: new Date().toISOString(),
        scope,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Best-effort audit write must not break an already committed rollback
  }
}

/**
 * Executes either an atomic `full` rollback or a digest-confirmed `safe` subset
 * rollback under `lockImport` with zero cascades and full projection updates.
 */
export async function reverseBatchDetailed(
  tx: Tx,
  ctx: Ctx,
  batchId: Id,
  digest: string,
  mode: ImportRollbackModeDto,
  options: ReverseBatchOptions = {},
): Promise<ImportRollbackExecuteResponseDto> {
  if (!isUuid(batchId)) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const normalizedDigest = digest.trim().toLowerCase();
  if (!HEX64_RE.test(normalizedDigest)) {
    throw new ValidationError("Expected 64-character SHA-256 hex digest", {
      code: "INVALID_DIGEST",
    });
  }
  if (mode !== "full" && mode !== "safe") {
    throw new ValidationError("Rollback mode must be 'full' or 'safe'", {
      code: "INVALID_ROLLBACK_MODE",
    });
  }

  // Re-verify live membership BEFORE acquiring locks so revoked/demoted roles
  // deterministically receive 403 rather than RLS-masked 404.
  await assertLiveWriterMembership(tx, ctx);

  // Probe whether the batch has an unsettled opening effect so lockImport acquires
  // accounts FOR UPDATE upfront (never upgrading FOR SHARE -> FOR UPDATE!).
  const probeOpeningRes = await tx.client.query<{ id: string }>(
    `SELECT e.id
     FROM public.import_effects AS e
     LEFT JOIN public.reversal_effects AS re
       ON re.workspace_id = e.workspace_id
      AND re.scope_id = e.scope_id
      AND re.effect_id = e.id
     WHERE e.batch_id = $1::uuid
       AND e.kind = 'opening'
       AND re.id IS NULL
     LIMIT 1`,
    [batchId],
  );
  const writeOpening = probeOpeningRes.rows.length > 0;

  const locked = await lockImport(tx, batchId, writeOpening);

  // Re-verify live membership AGAIN under lockImport to close concurrent revocation window
  await assertLiveWriterMembership(tx, ctx);

  const plan = await computeRollbackPlanUnderLocks(tx, locked, batchId, true);

  if (plan.legacyWithoutProvenance) {
    throw new ConflictError(
      "Cannot roll back legacy import batch without recorded commit provenance",
      { code: "LEGACY_NO_PROVENANCE" },
    );
  }

  // Idempotent direct retry ONLY against the latest reversal when both digest and mode match
  if (plan.alreadyReversed) {
    const latestReversal = plan.reversalRows[0];
    const matching =
      latestReversal &&
      latestReversal.digest.toLowerCase() === normalizedDigest &&
      latestReversal.mode === mode
        ? latestReversal
        : undefined;
    if (!matching) {
      throw new ConflictError(
        "Import batch has already been reversed with a different digest or mode",
        { code: "ROLLBACK_DIGEST_MISMATCH" },
      );
    }
    return {
      batch: plan.batch,
      reversalId: matching.id,
      mode: matching.mode,
      digest: matching.digest,
      safe: [],
      blocked: [],
      reasonCounts: mapReversalDto(matching).reasonCounts,
      voidedIds: [],
      revertedBackfillIds: [],
      rejectedProposalIds: [],
      revertedOpening: false,
      reversedCount: Number(matching.reversed_count),
      blockedCount: 0,
      alreadyReversed: true,
    };
  }

  if (plan.digest !== normalizedDigest) {
    throw new ConflictError(
      "Rollback preview digest is stale because batch state changed concurrently; preview again",
      {
        code: "ROLLBACK_DIGEST_MISMATCH",
        details: {
          expectedDigest: normalizedDigest,
          currentDigest: plan.digest,
        },
      },
    );
  }

  if (mode === "full") {
    if (plan.blocked.length > 0) {
      throw new ConflictError(
        "Full atomic rollback is blocked because one or more batch items were edited or linked; inspect blockers or confirm safe subset rollback",
        {
          code: "ROLLBACK_BLOCKED",
          details: {
            blockedCount: plan.blocked.length,
            reasonCounts: plan.reasonCounts,
          },
        },
      );
    }
    if (
      !plan.coverageOnly &&
      plan.safeItems.length === 0 &&
      plan.alreadyRejectedProposalEffects.length === 0
    ) {
      throw new ConflictError(
        "No reversible effects remain in this import batch",
        { code: "ROLLBACK_NOTHING_TO_REVERSE" },
      );
    }
  } else {
    if (!plan.coverageOnly && plan.safeItems.length === 0) {
      throw new ConflictError(
        "No safe reversible effects remain in this import batch",
        { code: "ROLLBACK_NOTHING_SAFE" },
      );
    }
  }

  const voidedIds: Id[] = [];
  const revertedBackfillIds: Id[] = [];
  const rejectedProposalIds: Id[] = [];
  let revertedOpening = false;
  const dirtyDays: Day[] = [];
  const DEFAULT_REVERSAL_EFFECT_REVISION = 1n;
  const settledRecords: Array<{
    readonly effectId: Id;
    readonly voidRevision: bigint;
    readonly revision: bigint;
  }> = [];

  const safeEffects = plan.safeEffectIds
    .map((id) => plan.unreversedEffectsById.get(id)!)
    .filter(Boolean);

  // 1. Void safe 'created' and 'restored' transactions (NO cascades!)
  const createdEffects = safeEffects
    .filter(
      (e) =>
        (e.kind === "created" || e.kind === "restored") &&
        e.transaction_id !== null,
    )
    .sort((a, b) => compareUuidAsc(a.transaction_id!, b.transaction_id!));

  for (const eff of createdEffects) {
    const txId = eff.transaction_id!;
    const upd = await tx.client.query<{
      revision: string;
      booked_on: Date | string;
    }>(
      `UPDATE public.transactions
       SET status = 'voided',
           voided_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'posted'
       RETURNING revision::text AS revision, booked_on`,
      [locked.scope.workspace_id, locked.scope.scope_id, txId],
    );
    const updated = upd.rows[0];
    if (!updated) {
      throw new ConflictError(
        "Transaction state changed concurrently during rollback",
        { code: "ROLLBACK_CONCURRENT_CONFLICT" },
      );
    }
    voidedIds.push(txId);
    const bookedDay = toIsoDayOrNull(updated.booked_on);
    if (bookedDay) {
      dirtyDays.push(bookedDay);
    }
    settledRecords.push({
      effectId: eff.id,
      voidRevision: assertPgBigInt(BigInt(updated.revision), "void_revision"),
      revision: DEFAULT_REVERSAL_EFFECT_REVISION,
    });
  }

  // 2. Revert ONLY untouched 'source_backfill' effects back to before_source_id / before_fingerprint
  const backfillEffects = safeEffects
    .filter((e) => e.kind === "source_backfill" && e.transaction_id !== null)
    .sort((a, b) => compareUuidAsc(a.transaction_id!, b.transaction_id!));

  for (const eff of backfillEffects) {
    const txId = eff.transaction_id!;
    const upd = await tx.client.query<{ revision: string }>(
      `UPDATE public.transactions
       SET source_id = $4::text,
           fingerprint = $5::text,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'posted'
       RETURNING revision::text AS revision`,
      [
        locked.scope.workspace_id,
        locked.scope.scope_id,
        txId,
        eff.before_source_id,
        eff.before_fingerprint,
      ],
    );
    const updated = upd.rows[0];
    if (!updated) {
      throw new ConflictError(
        "Backfilled transaction state changed concurrently during rollback",
        { code: "ROLLBACK_CONCURRENT_CONFLICT" },
      );
    }
    revertedBackfillIds.push(txId);
    settledRecords.push({
      effectId: eff.id,
      voidRevision: assertPgBigInt(BigInt(updated.revision), "void_revision"),
      revision: DEFAULT_REVERSAL_EFFECT_REVISION,
    });
  }

  // 3. Reject ONLY untouched batch-owned 'proposal' transfer pairs
  const proposalEffects = safeEffects
    .filter((e) => e.kind === "proposal" && e.pair_id !== null)
    .sort((a, b) => compareUuidAsc(a.pair_id!, b.pair_id!));

  for (const eff of proposalEffects) {
    const pairId = eff.pair_id!;
    const upd = await tx.client.query<{ revision: string }>(
      `UPDATE public.transfer_pairs
       SET status = 'rejected',
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'proposed'
       RETURNING revision::text AS revision`,
      [locked.scope.workspace_id, locked.scope.scope_id, pairId],
    );
    const updated = upd.rows[0];
    if (!updated) {
      throw new ConflictError(
        "Transfer proposal state changed concurrently during rollback",
        { code: "ROLLBACK_CONCURRENT_CONFLICT" },
      );
    }
    rejectedProposalIds.push(pairId);
    settledRecords.push({
      effectId: eff.id,
      voidRevision: assertPgBigInt(BigInt(updated.revision), "void_revision"),
      // Explicit append-only provenance marker (revision = 2) proving rollback
      // itself transitioned this pair from 'proposed' -> 'rejected' (distinct
      // from revision = 1 user-rejected settlements and pre-provenance history).
      revision: ROLLBACK_REJECTED_PROPOSAL_REVERSAL_REVISION,
    });
  }

  // Settle any batch-owned proposals that the user already explicitly rejected.
  // Record revision = 1 and voidRevision = after_revision (< pair.revision) so
  // detectTransfers strictly keeps explicit user rejections (and any historical
  // revision = 1 rows) permanently suppressed fail-closed.
  for (const item of plan.alreadyRejectedProposalEffects) {
    settledRecords.push({
      effectId: item.effect.id,
      voidRevision: assertPgBigInt(
        BigInt(item.effect.after_revision),
        "void_revision",
      ),
      revision: DEFAULT_REVERSAL_EFFECT_REVISION,
    });
  }

  // 4. Revert safe 'opening' balance effect back to pre-import opening state
  const openingEffects = safeEffects.filter(
    (e) => e.kind === "opening" && e.account_id !== null,
  );
  for (const eff of openingEffects) {
    if (!writeOpening) {
      throw new ConflictError(
        "Opening balance effect appeared concurrently; retry rollback",
        { code: "ROLLBACK_RETRY_REQUIRED" },
      );
    }
    const targetState: OpeningState = eff.before_opening_state ?? "unknown";
    const targetMinor =
      targetState === "unknown"
        ? 0n
        : assertPgBigInt(
            BigInt(eff.before_opening_minor ?? "0"),
            "before_opening_minor",
          );
    const targetOn = assertIsoDay(
      eff.before_opening_on ?? plan.accountRow.opening_balance_on,
    );

    const upd = await tx.client.query<{ revision: string }>(
      `UPDATE public.accounts
       SET opening_state = $4::text,
           opening_balance_minor = $5::bigint,
           opening_balance_on = $6::date,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       RETURNING revision::text AS revision`,
      [
        locked.scope.workspace_id,
        locked.scope.scope_id,
        plan.accountRow.id,
        targetState,
        targetMinor.toString(10),
        targetOn,
      ],
    );
    const updated = upd.rows[0];
    if (!updated) {
      throw new ConflictError(
        "Account state changed concurrently during rollback",
        { code: "ROLLBACK_CONCURRENT_CONFLICT" },
      );
    }
    revertedOpening = true;
    dirtyDays.push(assertIsoDay(plan.accountRow.opening_balance_on));
    dirtyDays.push(targetOn);
    settledRecords.push({
      effectId: eff.id,
      voidRevision: assertPgBigInt(BigInt(updated.revision), "void_revision"),
      revision: DEFAULT_REVERSAL_EFFECT_REVISION,
    });
  }

  // 5. Update import_batches status ('reversed' when all effects are settled, else 'partially_reversed')
  const totalSettledCount = plan.settledEffectIds.size + settledRecords.length;
  const nextStatus =
    totalSettledCount >= plan.totalEffects.length && plan.blocked.length === 0
      ? "reversed"
      : "partially_reversed";

  const updatedBatchRes = await tx.client.query<ImportBatchDbRow>(
    `UPDATE public.import_batches
     SET status = $4::text,
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       format,
       parser_id,
       input_hash,
       status,
       row_count,
       expires_at,
       committed_at,
       created_at,
       revision::text AS revision`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId, nextStatus],
  );
  const updatedBatch = updatedBatchRes.rows[0]!;

  // 6. Append immutable import_reversals + reversal_effects rows (zero PII/descriptions/documents)
  const reversalIns = await tx.client.query<{ id: string }>(
    `INSERT INTO public.import_reversals (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       batch_id,
       actor_id,
       mode,
       digest,
       reversed_count,
       blocked_count,
       reason_counts
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::text,
       $8::text,
       $9::integer,
       $10::integer,
       $11::jsonb
     )
     RETURNING id`,
    [
      locked.scope.workspace_id,
      locked.scope.scope_id,
      locked.scope.owner_user_id,
      locked.scope.visibility,
      batchId,
      ctx.user_id,
      mode,
      plan.digest,
      settledRecords.length,
      plan.blocked.length,
      JSON.stringify(plan.reasonCounts),
    ],
  );
  const reversalId = reversalIns.rows[0]!.id;

  const sortedSettled = [...settledRecords].sort((a, b) =>
    compareUuidAsc(a.effectId, b.effectId),
  );
  for (const item of sortedSettled) {
    await tx.client.query(
      `INSERT INTO public.reversal_effects (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         reversal_id,
         effect_id,
         void_revision,
         revision
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::uuid,
         $7::bigint,
         $8::bigint
       )`,
      [
        locked.scope.workspace_id,
        locked.scope.scope_id,
        locked.scope.owner_user_id,
        locked.scope.visibility,
        reversalId,
        item.effectId,
        item.voidRevision.toString(10),
        item.revision.toString(10),
      ],
    );
  }

  // 7. Atomically synchronize downstream projections inside the same transaction:
  //    - Cancel pending background jobs targeting voided transactions
  //    - Reconcile persisted budget alerts for affected periods
  //    - Recalculate & atomically republish active wealth_days generation from earliest change
  if (voidedIds.length > 0) {
    await cancelPendingJobsForResources(
      tx,
      locked.scope,
      voidedIds,
      "import_rollback",
    );
  }
  if (dirtyDays.length > 0) {
    await refreshScopeBudgetsAfterRollback(
      tx,
      locked.scope.scope_id,
      dirtyDays,
    );
    await recalculateScopeWealthFromDays(tx, ctx, locked.scope, dirtyDays);
  }

  // 8. Schedule tamper-evident audit strictly post-commit (zero descriptions/docs/PII)
  const registered = registerAfterCommit(tx, () =>
    emitRollbackAudit(ctx.user_id, locked.scope, options),
  );
  if (!registered) {
    await emitRollbackAudit(ctx.user_id, locked.scope, options);
  }

  return {
    batch: mapImportBatchDto(updatedBatch),
    reversalId,
    mode,
    digest: plan.digest,
    safe: [...plan.safe],
    blocked: [...plan.blocked],
    reasonCounts: { ...plan.reasonCounts },
    voidedIds,
    revertedBackfillIds,
    rejectedProposalIds,
    revertedOpening,
    reversedCount: settledRecords.length,
    blockedCount: plan.blocked.length,
    alreadyReversed: false,
  };
}

/**
 * Required interface: executes rollback and returns `{ digest, safe, blocked }`.
 */
export async function reverseBatch(
  tx: Tx,
  ctx: Ctx,
  batchId: Id,
  digest: string,
  mode: "full" | "safe",
): Promise<RollbackPlan> {
  const executed = await reverseBatchDetailed(tx, ctx, batchId, digest, mode);
  return {
    digest: executed.digest,
    safe: [...executed.safe],
    blocked: executed.blocked.map((b) => ({ id: b.id, reason: b.reason })),
  };
}

export function registerRollbackRoutes(
  app: FastifyInstance,
  options: RegisterRollbackRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/imports/:id/rollback",
    scope: "read:transactions",
    summary:
      "Preview safe and blocked effects with a locked state digest for rolling back a committed import batch",
    tags: ["imports"],
    paramsSchema: ImportBatchIdParamsSchema,
    responseSchema: ImportRollbackPlanResponseSchema,
    handler: async ({ params, withScope: runScoped }) => {
      const plan = await runScoped((tx) =>
        planRollbackDetailed(tx, params.id),
      );
      return {
        statusCode: 200,
        body: plan,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/imports/:id/rollback",
    scope: "write:transactions",
    idempotent: true,
    summary:
      "Atomically roll back an import batch (full) or confirm rollback of only untouched safe effects (safe) against a verified preview digest",
    tags: ["imports"],
    paramsSchema: ImportBatchIdParamsSchema,
    bodySchema: ImportRollbackBodySchema,
    responseSchema: ImportRollbackExecuteResponseSchema,
    handler: async ({ ctx, params, body, tx, request }) => {
      const executed = await reverseBatchDetailed(
        tx!,
        ctx,
        params.id,
        body.digest,
        body.mode,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: sanitizeAuditIp(request.ip),
          auditUserAgent: sanitizeAuditUserAgent(
            request.headers["user-agent"],
          ),
        },
      );
      return {
        statusCode: 200,
        body: executed,
      };
    },
  });
}
