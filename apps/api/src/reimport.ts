import type {
  ImportCommitRestoreItemDto,
  ImportRowDecisionDto,
  ImportVoidedSourceProposalDto,
  VoidedSourceRejectionReasonDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  buildRestoredCommitEffects,
  collectReconcilePreLockTransactionIds,
  type CommitEffect,
  computeProposalEffectDigest,
  computeTransactionFingerprint,
  ConflictError,
  createTxLockOrderGuard,
  type Day,
  detectTransfers,
  type EffectKind,
  type Id,
  isUuid,
  lockImport,
  type LockedImportBatch,
  maskCardSecretsInImportedText,
  NotFoundError,
  normalizeCurrency,
  recordEffects,
  recordLockedTransactionIds,
  type Scope,
  type SupportedCurrency,
  type TxLockOrderGuard,
  ValidationError,
  wouldInvertTxLockOrder,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import {
  recalculateScopeWealthFromDays,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import { refreshScopeBudgetsAfterRollback } from "./budgets.js";
import { blockers, planRollback } from "./rollback.js";

export interface VoidedSourceCandidateInput {
  readonly rowIndex: number;
  readonly sourceId: string;
  readonly bookedOn: Day;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly fingerprint: string;
  readonly transactionId: Id;
}

export interface StagedImportRowForRestore {
  readonly id: Id;
  readonly row_index: number;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly source_id: string | null;
  readonly fingerprint: string;
  readonly decision: ImportRowDecisionDto;
  readonly error_code: string | null;
  readonly transaction_id: string | null;
}

export interface RestoredSourceExecution {
  readonly rowId: Id;
  readonly rowIndex: number;
  readonly transactionId: Id;
  readonly sourceId: string;
  readonly fingerprint: string;
  readonly beforeSource: string | null;
  readonly beforeFingerprint: string | null;
  readonly bookedOn: Day;
  readonly afterRevision: bigint;
}

interface VoidedTxDbRow {
  readonly id: string;
  readonly account_id: string;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly source: string;
  readonly source_id: string | null;
  readonly fingerprint: string | null;
  readonly status: "posted" | "voided";
  readonly voided_at: Date | string | null;
  readonly posting_kind: "ordinary" | "balance_adjustment";
  readonly revision: string;
}

interface TxEffectHistoryDbRow {
  readonly effect_id: string;
  readonly batch_id: string;
  readonly batch_account_id: string;
  readonly batch_status: string;
  readonly kind: EffectKind;
  readonly transaction_id: string;
  readonly reversal_effect_id: string | null;
  readonly reversal_id: string | null;
  readonly void_revision: string | null;
}

interface ResolvedProvenanceDbRow {
  readonly effect_id: string;
  readonly prev_batch_id: string;
  readonly prev_account_id: string;
  readonly prev_batch_status: string;
  readonly effect_kind: EffectKind;
  readonly transaction_id: string | null;
  readonly reversal_effect_id: string | null;
  readonly reversal_id: string | null;
  readonly void_revision: string | null;
}

function compareUuidAsc(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : 0;
}

/**
 * Inspects incoming preview rows that collided with a `voided` transaction on
 * `source_id`, verifying rollback provenance (`import_effects` + `reversal_effects`
 * + `planRollback`), exact payload/fingerprint/revision match, and zero blockers
 * via `blockers(tx, ids)`.
 */
export async function inspectVoidedSourceCandidates(
  tx: Tx,
  params: {
    readonly scope: Pick<Scope, "workspace_id" | "scope_id">;
    readonly accountId: Id;
    readonly candidates: readonly VoidedSourceCandidateInput[];
  },
): Promise<Map<number, ImportVoidedSourceProposalDto>> {
  const out = new Map<number, ImportVoidedSourceProposalDto>();
  if (params.candidates.length === 0) {
    return out;
  }

  const uniqueTxIds = Array.from(
    new Set(params.candidates.map((c) => c.transactionId)),
  ).sort(compareUuidAsc);

  const txRes = await tx.client.query<VoidedTxDbRow>(
    `SELECT
       id,
       account_id,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       source,
       source_id,
       fingerprint,
       status,
       voided_at,
       posting_kind,
       revision::text AS revision
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC`,
    [params.scope.workspace_id, params.scope.scope_id, uniqueTxIds],
  );
  const txById = new Map<Id, VoidedTxDbRow>(txRes.rows.map((r) => [r.id, r]));

  const historyRes = await tx.client.query<TxEffectHistoryDbRow>(
    `SELECT
       e.id AS effect_id,
       e.batch_id,
       ib.account_id AS batch_account_id,
       ib.status AS batch_status,
       e.kind,
       e.transaction_id,
       re.id AS reversal_effect_id,
       re.reversal_id,
       re.void_revision::text AS void_revision
     FROM public.import_effects AS e
     JOIN public.import_batches AS ib
       ON ib.workspace_id = e.workspace_id
      AND ib.scope_id = e.scope_id
      AND ib.id = e.batch_id
     LEFT JOIN public.reversal_effects AS re
       ON re.workspace_id = e.workspace_id
      AND re.scope_id = e.scope_id
      AND re.effect_id = e.id
     WHERE e.workspace_id = $1::uuid
       AND e.scope_id = $2::uuid
       AND e.transaction_id = ANY($3::uuid[])
     ORDER BY e.transaction_id ASC, e.after_revision DESC, e.created_at DESC, e.id DESC`,
    [params.scope.workspace_id, params.scope.scope_id, uniqueTxIds],
  );
  const historyByTxId = new Map<Id, TxEffectHistoryDbRow[]>();
  for (const row of historyRes.rows) {
    const list = historyByTxId.get(row.transaction_id) ?? [];
    list.push(row);
    historyByTxId.set(row.transaction_id, list);
  }

  const blockerMap = await blockers(tx, uniqueTxIds);
  const rollbackPlanCache = new Map<
    Id,
    Awaited<ReturnType<typeof planRollback>>
  >();

  for (const cand of params.candidates) {
    const txRow = txById.get(cand.transactionId);
    const txBlockers = blockerMap.get(cand.transactionId) ?? [];

    if (!txRow || txRow.status !== "voided" || txRow.voided_at === null) {
      out.set(cand.rowIndex, {
        transactionId: cand.transactionId,
        sourceId: cand.sourceId,
        currentRevision: txRow ? BigInt(txRow.revision).toString(10) : "0",
        eligible: false,
        effectId: null,
        expectedRevision: null,
        previousBatchId: null,
        previousReversalId: null,
        rejectionReason: "NOT_VOIDED",
        blockerReasons: [...txBlockers],
      });
      continue;
    }

    const currentRev = assertPgBigInt(
      BigInt(txRow.revision),
      "transactions.revision",
    );
    const currentRevStr = currentRev.toString(10);

    // 1. Check rollback provenance: latest created/restored effect MUST have a reversal_effects row
    //    whose void_revision matches current tx.revision, and zero unreversed effects may exist on this tx.
    const history = historyByTxId.get(txRow.id) ?? [];
    const hasUnreversedEffect = history.some(
      (h) => h.reversal_effect_id === null,
    );
    const latestLifecycle = history.find(
      (h) => h.kind === "created" || h.kind === "restored",
    );

    const hasValidReversalRow =
      !hasUnreversedEffect &&
      latestLifecycle !== undefined &&
      latestLifecycle.reversal_effect_id !== null &&
      latestLifecycle.reversal_id !== null &&
      latestLifecycle.void_revision !== null &&
      (latestLifecycle.batch_status === "reversed" ||
        latestLifecycle.batch_status === "partially_reversed");

    let rejectionReason: VoidedSourceRejectionReasonDto | null = null;
    let provenEffectId: Id | null = null;
    let provenExpectedRev: string | null = null;
    let provenBatchId: Id | null = null;
    let provenReversalId: Id | null = null;

    if (!hasValidReversalRow || !latestLifecycle) {
      rejectionReason = "MANUAL_VOID_NOT_PROVEN";
    } else if (latestLifecycle.batch_account_id !== params.accountId) {
      rejectionReason = "ACCOUNT_MISMATCH";
    } else if (BigInt(latestLifecycle.void_revision!) !== currentRev) {
      rejectionReason = "REVISION_MISMATCH";
    } else {
      // Confirm via planRollback() on the previous batch (same account & scope -> deadlock-free)
      let prevPlan = rollbackPlanCache.get(latestLifecycle.batch_id);
      if (!prevPlan) {
        prevPlan = await planRollback(tx, latestLifecycle.batch_id);
        rollbackPlanCache.set(latestLifecycle.batch_id, prevPlan);
      }
      const stillPendingInPrevBatch =
        prevPlan.safe.includes(txRow.id) ||
        prevPlan.blocked.some((b) => b.id === txRow.id);
      if (stillPendingInPrevBatch) {
        rejectionReason = "MANUAL_VOID_NOT_PROVEN";
      } else {
        provenEffectId = latestLifecycle.effect_id;
        provenExpectedRev = BigInt(latestLifecycle.void_revision!).toString(10);
        provenBatchId = latestLifecycle.batch_id;
        provenReversalId = latestLifecycle.reversal_id;
      }
    }

    // 2. Check exact account, source_id, currency, booked date, amount, fingerprint, and blockers
    if (rejectionReason === null) {
      const txCurrency = normalizeCurrency(txRow.currency);
      const txBookedOn = assertIsoDay(String(txRow.booked_on).slice(0, 10));
      const txAmountMinor = assertPgBigInt(
        BigInt(txRow.amount_minor),
        "transactions.amount_minor",
      );
      const txComputedFp = await computeTransactionFingerprint({
        accountId: txRow.account_id,
        currency: txCurrency,
        amountMinor: txAmountMinor,
        payee: txRow.payee,
        title: txRow.title,
      });

      if (txRow.account_id !== params.accountId) {
        rejectionReason = "ACCOUNT_MISMATCH";
      } else if (txRow.source_id !== cand.sourceId) {
        rejectionReason = "SOURCE_ID_MISMATCH";
      } else if (txCurrency !== cand.currency) {
        rejectionReason = "CURRENCY_MISMATCH";
      } else if (txBookedOn !== cand.bookedOn) {
        rejectionReason = "BOOKED_DATE_MISMATCH";
      } else if (txAmountMinor !== cand.amountMinor) {
        rejectionReason = "AMOUNT_MISMATCH";
      } else if (
        txComputedFp !== cand.fingerprint ||
        (txRow.fingerprint !== null && txRow.fingerprint !== cand.fingerprint)
      ) {
        rejectionReason = "FINGERPRINT_MISMATCH";
      } else if (txBlockers.length > 0) {
        rejectionReason = "HAS_BLOCKERS";
      }
    }

    const eligible = rejectionReason === null;
    out.set(cand.rowIndex, {
      transactionId: txRow.id,
      sourceId: cand.sourceId,
      currentRevision: currentRevStr,
      eligible,
      effectId: eligible ? provenEffectId : null,
      expectedRevision: eligible ? provenExpectedRev : null,
      previousBatchId: provenBatchId,
      previousReversalId: provenReversalId,
      rejectionReason,
      blockerReasons: [...txBlockers],
    });
  }

  return out;
}

/**
 * Validates and executes explicit controlled restorations for one or more staged
 * rows inside a caller-held `lockImport(tx, batchId, ...)` transaction.
 *
 * Acquires row locks on `public.transactions` strictly in deterministic UUID ASC
 * order, verifies proven reversal provenance (`import_effects` + `reversal_effects`
 * + `planRollback`), exact account/currency/date/amount/fingerprint/revision match,
 * and zero blockers via `blockers(tx, ids)` BEFORE mutating any row.
 */
export interface RestoreSourcesUnderLockOptions {
  /**
   * Additional existing transaction IDs (e.g. reconciliation duplicate/backfill
   * candidates and cross-account transfer candidates) to lock in the SAME
   * `ORDER BY id ASC FOR UPDATE` pass as the voided restore targets.
   */
  readonly extraLockTransactionIds?: readonly Id[];
  /**
   * Optional monotonic lock guard populated with every transaction ID locked
   * `FOR UPDATE` by this pass so subsequent reconcile / transfer phases never
   * invert UUID-ASC lock order.
   */
  readonly txLockGuard?: TxLockOrderGuard;
}

export async function restoreSourcesUnderLock(
  tx: Tx,
  locked: LockedImportBatch,
  batchId: Id,
  stagedRows: readonly StagedImportRowForRestore[],
  restores: readonly ImportCommitRestoreItemDto[],
  options: RestoreSourcesUnderLockOptions = {},
): Promise<RestoredSourceExecution[]> {
  if (restores.length === 0) {
    return [];
  }

  const rowByOriginalIndex = new Map<number, StagedImportRowForRestore>(
    stagedRows.map((r) => [r.row_index, r]),
  );

  interface NormalizedRestoreRequest {
    readonly row: StagedImportRowForRestore;
    readonly effectId: Id;
    readonly expectedRevision: bigint;
  }

  const seenRowIndices = new Set<number>();
  const seenEffectIds = new Set<string>();
  const requests: NormalizedRestoreRequest[] = [];

  for (const item of restores) {
    if (seenRowIndices.has(item.rowIndex)) {
      throw new ValidationError(
        `Duplicate restore entry for rowIndex ${item.rowIndex}`,
        { code: "DUPLICATE_RESTORE_INDEX" },
      );
    }
    const row = rowByOriginalIndex.get(item.rowIndex);
    if (!row || row.decision === "error") {
      throw new ValidationError(
        `Restore rowIndex ${item.rowIndex} does not match a valid row in this batch`,
        { code: "INVALID_RESTORE_INDEX" },
      );
    }
    if (!isUuid(item.effectId)) {
      throw new ValidationError("Restore effectId must be a valid UUID", {
        code: "INVALID_EFFECT_ID",
      });
    }
    const effKey = item.effectId.toLowerCase();
    if (seenEffectIds.has(effKey)) {
      throw new ValidationError(
        `Duplicate restore request for effectId ${item.effectId}`,
        { code: "DUPLICATE_RESTORE_EFFECT" },
      );
    }
    const expectedRevision = assertPgBigInt(
      BigInt(item.expectedRevision),
      "expectedRevision",
    );
    if (expectedRevision < 1n) {
      throw new ValidationError("expectedRevision must be >= 1", {
        code: "INVALID_REVISION",
      });
    }
    if (row.source_id === null || row.source_id.trim().length === 0) {
      throw new ConflictError(
        `Row ${row.row_index} has no source_id and cannot restore a voided source`,
        { code: "RESTORE_SOURCE_MISMATCH" },
      );
    }

    seenRowIndices.add(item.rowIndex);
    seenEffectIds.add(effKey);
    requests.push({ row, effectId: item.effectId, expectedRevision });
  }

  // 1. Resolve provenance rows in import_effects + reversal_effects
  const requestedEffectIds = requests
    .map((r) => r.effectId)
    .sort(compareUuidAsc);
  const provRes = await tx.client.query<ResolvedProvenanceDbRow>(
    `SELECT
       e.id AS effect_id,
       e.batch_id AS prev_batch_id,
       pb.account_id AS prev_account_id,
       pb.status AS prev_batch_status,
       e.kind AS effect_kind,
       e.transaction_id,
       re.id AS reversal_effect_id,
       re.reversal_id,
       re.void_revision::text AS void_revision
     FROM public.import_effects AS e
     JOIN public.import_batches AS pb
       ON pb.workspace_id = e.workspace_id
      AND pb.scope_id = e.scope_id
      AND pb.id = e.batch_id
     LEFT JOIN public.reversal_effects AS re
       ON re.workspace_id = e.workspace_id
      AND re.scope_id = e.scope_id
      AND re.effect_id = e.id
     WHERE e.workspace_id = $1::uuid
       AND e.scope_id = $2::uuid
       AND e.id = ANY($3::uuid[])
     ORDER BY e.id ASC`,
    [locked.scope.workspace_id, locked.scope.scope_id, requestedEffectIds],
  );
  const provByEffectId = new Map<Id, ResolvedProvenanceDbRow>(
    provRes.rows.map((r) => [r.effect_id, r]),
  );

  interface VerifiedTarget {
    readonly req: NormalizedRestoreRequest;
    readonly prov: ResolvedProvenanceDbRow;
    readonly txId: Id;
  }

  const verifiedTargets: VerifiedTarget[] = [];
  const seenTxIds = new Set<string>();

  for (const req of requests) {
    const prov = provByEffectId.get(req.effectId);
    if (!prov) {
      throw new ConflictError(
        "Controlled restoration requires a proven import rollback effect in active scope",
        {
          code: "RESTORE_PROVENANCE_REQUIRED",
          details: { rowIndex: req.row.row_index, effectId: req.effectId },
        },
      );
    }
    if (
      (prov.effect_kind !== "created" && prov.effect_kind !== "restored") ||
      prov.transaction_id === null ||
      prov.prev_batch_id === batchId
    ) {
      throw new ConflictError(
        "Only previously created or restored transactions from an earlier rolled-back batch can be restored",
        {
          code: "RESTORE_PROVENANCE_REQUIRED",
          details: { rowIndex: req.row.row_index, effectId: req.effectId },
        },
      );
    }
    if (prov.prev_account_id !== locked.accountId) {
      throw new ConflictError(
        "Rollback effect belongs to a different account than the target import batch",
        {
          code: "RESTORE_ACCOUNT_MISMATCH",
          details: { rowIndex: req.row.row_index, effectId: req.effectId },
        },
      );
    }
    if (
      prov.reversal_effect_id === null ||
      prov.reversal_id === null ||
      prov.void_revision === null ||
      (prov.prev_batch_status !== "reversed" &&
        prov.prev_batch_status !== "partially_reversed")
    ) {
      throw new ConflictError(
        "Transaction was not voided by a verified import rollback; manual voids cannot be auto-restored",
        {
          code: "RESTORE_PROVENANCE_REQUIRED",
          details: { rowIndex: req.row.row_index, effectId: req.effectId },
        },
      );
    }
    if (BigInt(prov.void_revision) !== req.expectedRevision) {
      throw new ConflictError(
        "Expected revision does not match the rollback void revision",
        {
          code: "RESTORE_REVISION_MISMATCH",
          details: {
            rowIndex: req.row.row_index,
            expectedRevision: req.expectedRevision.toString(10),
            voidRevision: prov.void_revision,
          },
        },
      );
    }

    const txKey = prov.transaction_id.toLowerCase();
    if (seenTxIds.has(txKey)) {
      throw new ConflictError(
        "Cannot restore the same voided transaction more than once in a single batch",
        { code: "DUPLICATE_RESTORE_TARGET" },
      );
    }
    seenTxIds.add(txKey);
    verifiedTargets.push({ req, prov, txId: prov.transaction_id });
  }

  // Sort strictly by transaction UUID ASC to obey global lock hierarchy
  verifiedTargets.sort((a, b) => compareUuidAsc(a.txId, b.txId));
  const sortedTxIds = verifiedTargets.map((t) => t.txId);

  // Merge restore targets with any caller-supplied reconcile / transfer candidates
  // so ALL existing transactions touched by a mixed commit (or standalone restore +
  // transfer detection) are locked FOR UPDATE in ONE global UUID ASC pass BEFORE
  // any transaction row is mutated.
  const allLockTxIds = Array.from(
    new Set([
      ...sortedTxIds,
      ...(options.extraLockTransactionIds ?? []).filter((id) => isUuid(id)),
    ]),
  ).sort(compareUuidAsc);

  if (options.txLockGuard) {
    for (const id of allLockTxIds) {
      if (wouldInvertTxLockOrder(options.txLockGuard, id, "update")) {
        throw new ConflictError(
          "Concurrent transaction changed commit lock order; retry import commit",
          {
            code: "IMPORT_COMMIT_RETRY_REQUIRED",
            details: { transactionId: id },
          },
        );
      }
    }
  }

  // 2. Lock ALL target + candidate transactions in deterministic UUID ASC order (FOR UPDATE)
  const lockedTxRes = await tx.client.query<VoidedTxDbRow>(
    `SELECT
       id,
       account_id,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       source,
       source_id,
       fingerprint,
       status,
       voided_at,
       posting_kind,
       revision::text AS revision
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [locked.scope.workspace_id, locked.scope.scope_id, allLockTxIds],
  );
  if (options.txLockGuard) {
    recordLockedTransactionIds(
      options.txLockGuard,
      lockedTxRes.rows.map((r) => r.id),
      "update",
    );
  }
  const lockedTxById = new Map<Id, VoidedTxDbRow>(
    lockedTxRes.rows.map((r) => [r.id, r]),
  );

  // 3. Verify each effectId is the LATEST lifecycle effect and ZERO unreversed effects exist on each target tx
  const txHistoryRes = await tx.client.query<{
    effect_id: string;
    transaction_id: string;
    kind: EffectKind;
    is_reversed: boolean;
  }>(
    `SELECT
       e.id AS effect_id,
       e.transaction_id,
       e.kind,
       (re.id IS NOT NULL) AS is_reversed
     FROM public.import_effects AS e
     LEFT JOIN public.reversal_effects AS re
       ON re.workspace_id = e.workspace_id
      AND re.scope_id = e.scope_id
      AND re.effect_id = e.id
     WHERE e.workspace_id = $1::uuid
       AND e.scope_id = $2::uuid
       AND e.transaction_id = ANY($3::uuid[])
     ORDER BY e.transaction_id ASC, e.after_revision DESC, e.created_at DESC, e.id DESC`,
    [locked.scope.workspace_id, locked.scope.scope_id, sortedTxIds],
  );
  const historyByTx = new Map<
    Id,
    Array<{ effect_id: string; kind: EffectKind; is_reversed: boolean }>
  >();
  for (const row of txHistoryRes.rows) {
    const list = historyByTx.get(row.transaction_id) ?? [];
    list.push(row);
    historyByTx.set(row.transaction_id, list);
  }

  // 4. Consume planRollback() on every referenced previous batch (same account & scope -> deadlock-free)
  const uniquePrevBatchIds = Array.from(
    new Set(verifiedTargets.map((t) => t.prov.prev_batch_id)),
  ).sort(compareUuidAsc);
  const prevPlanByBatchId = new Map<
    Id,
    Awaited<ReturnType<typeof planRollback>>
  >();
  for (const prevBatchId of uniquePrevBatchIds) {
    prevPlanByBatchId.set(prevBatchId, await planRollback(tx, prevBatchId));
  }

  // 5. Consume blockers(tx, sortedTxIds) to guarantee zero new dependencies
  const blockerMap = await blockers(tx, sortedTxIds);

  // 6. Enforce ALL invariants across ALL targets BEFORE applying ANY mutation
  for (const target of verifiedTargets) {
    const { req, prov, txId } = target;
    const txRow = lockedTxById.get(txId);
    if (!txRow || txRow.posting_kind !== "ordinary") {
      throw new ConflictError(
        "Target voided transaction was not found in active scope",
        {
          code: "RESTORE_TARGET_NOT_FOUND",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }
    if (txRow.status !== "voided" || txRow.voided_at === null) {
      throw new ConflictError(
        "Target transaction is no longer voided and cannot be restored again",
        {
          code: "RESTORE_NOT_VOIDED",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }
    const currentRev = assertPgBigInt(
      BigInt(txRow.revision),
      "transactions.revision",
    );
    if (currentRev !== req.expectedRevision) {
      throw new ConflictError(
        "Voided transaction revision changed concurrently; preview again before restoring",
        {
          code: "RESTORE_REVISION_MISMATCH",
          details: {
            rowIndex: req.row.row_index,
            expectedRevision: req.expectedRevision.toString(10),
            currentRevision: currentRev.toString(10),
          },
        },
      );
    }

    const hist = historyByTx.get(txId) ?? [];
    if (hist.some((h) => !h.is_reversed)) {
      throw new ConflictError(
        "Target transaction still has an active unreversed import effect",
        {
          code: "RESTORE_PROVENANCE_REQUIRED",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }
    const latestLifecycle = hist.find(
      (h) => h.kind === "created" || h.kind === "restored",
    );
    if (!latestLifecycle || latestLifecycle.effect_id !== req.effectId) {
      throw new ConflictError(
        "Stale rollback effectId supplied; use the latest reversal effect for this transaction",
        {
          code: "RESTORE_PROVENANCE_STALE",
          details: { rowIndex: req.row.row_index, effectId: req.effectId },
        },
      );
    }

    const prevPlan = prevPlanByBatchId.get(prov.prev_batch_id)!;
    if (
      prevPlan.safe.includes(txId) ||
      prevPlan.blocked.some((b) => b.id === txId)
    ) {
      throw new ConflictError(
        "Previous batch rollback has not settled this transaction effect",
        {
          code: "RESTORE_PROVENANCE_REQUIRED",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }

    if (txRow.account_id !== locked.accountId) {
      throw new ConflictError(
        "Voided transaction belongs to a different account",
        {
          code: "RESTORE_ACCOUNT_MISMATCH",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }
    const stagedSourceId = req.row.source_id!.trim();
    if (txRow.source_id !== stagedSourceId) {
      throw new ConflictError(
        "Incoming row source_id does not match the voided transaction",
        {
          code: "RESTORE_SOURCE_MISMATCH",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }

    const txCurrency = normalizeCurrency(txRow.currency);
    const stagedCurrency = normalizeCurrency(req.row.currency);
    if (txCurrency !== stagedCurrency) {
      throw new ConflictError(
        "Incoming row currency does not match the voided transaction",
        {
          code: "RESTORE_CURRENCY_MISMATCH",
          details: {
            rowIndex: req.row.row_index,
            expectedCurrency: txCurrency,
            incomingCurrency: stagedCurrency,
          },
        },
      );
    }

    const txBookedOn = assertIsoDay(String(txRow.booked_on).slice(0, 10));
    const stagedBookedOn = assertIsoDay(String(req.row.booked_on).slice(0, 10));
    if (txBookedOn !== stagedBookedOn) {
      throw new ConflictError(
        "Incoming row booking date does not match the voided transaction",
        {
          code: "RESTORE_DATE_MISMATCH",
          details: {
            rowIndex: req.row.row_index,
            expectedDate: txBookedOn,
            incomingDate: stagedBookedOn,
          },
        },
      );
    }

    const txAmountMinor = assertPgBigInt(
      BigInt(txRow.amount_minor),
      "transactions.amount_minor",
    );
    const stagedAmountMinor = assertPgBigInt(
      BigInt(req.row.amount_minor),
      "import_rows.amount_minor",
    );
    if (txAmountMinor !== stagedAmountMinor) {
      throw new ConflictError(
        "Incoming row amount does not match the voided transaction",
        {
          code: "RESTORE_AMOUNT_MISMATCH",
          details: {
            rowIndex: req.row.row_index,
            expectedAmountMinor: txAmountMinor.toString(10),
            incomingAmountMinor: stagedAmountMinor.toString(10),
          },
        },
      );
    }

    const incomingComputedFp = await computeTransactionFingerprint({
      accountId: locked.accountId,
      currency: stagedCurrency,
      amountMinor: stagedAmountMinor,
      payee: maskCardSecretsInImportedText(req.row.payee),
      title: maskCardSecretsInImportedText(req.row.title),
    });
    const txComputedFp = await computeTransactionFingerprint({
      accountId: txRow.account_id,
      currency: txCurrency,
      amountMinor: txAmountMinor,
      payee: txRow.payee,
      title: txRow.title,
    });
    if (
      incomingComputedFp !== req.row.fingerprint ||
      txComputedFp !== incomingComputedFp ||
      (txRow.fingerprint !== null && txRow.fingerprint !== incomingComputedFp)
    ) {
      throw new ConflictError(
        "Incoming row fingerprint does not match the voided transaction",
        {
          code: "RESTORE_FINGERPRINT_MISMATCH",
          details: { rowIndex: req.row.row_index, transactionId: txId },
        },
      );
    }

    const txBlockers = blockerMap.get(txId) ?? [];
    if (txBlockers.length > 0) {
      throw new ConflictError(
        "Voided transaction has blocking dependencies and cannot be restored",
        {
          code: "RESTORE_BLOCKED",
          details: {
            rowIndex: req.row.row_index,
            transactionId: txId,
            blockers: txBlockers,
          },
        },
      );
    }
  }

  // 7. Reactivate each verified transaction in UUID ASC order without modifying source or source_id
  const executed: RestoredSourceExecution[] = [];
  for (const target of verifiedTargets) {
    const { req, txId } = target;
    const txRow = lockedTxById.get(txId)!;

    const updRes = await tx.client.query<{
      id: string;
      revision: string;
      booked_on: string;
    }>(
      `UPDATE public.transactions
       SET status = 'posted',
           voided_at = NULL,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'voided'
         AND revision = $4::bigint
       RETURNING id, revision::text AS revision, booked_on::text AS booked_on`,
      [
        locked.scope.workspace_id,
        locked.scope.scope_id,
        txId,
        req.expectedRevision.toString(10),
      ],
    );
    const updated = updRes.rows[0];
    if (!updated) {
      throw new ConflictError(
        "Voided transaction state changed concurrently during restoration",
        { code: "RESTORE_CONCURRENT_CONFLICT" },
      );
    }

    // Transaction is now 'posted' with voided_at = NULL -> safe for enforce_posted_tx_import_rows_trg
    await tx.client.query(
      `UPDATE public.import_rows
       SET decision = 'import',
           error_code = NULL,
           transaction_id = $4::uuid,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND batch_id = $3::uuid
         AND id = $5::uuid`,
      [
        locked.scope.workspace_id,
        locked.scope.scope_id,
        batchId,
        txId,
        req.row.id,
      ],
    );

    executed.push({
      rowId: req.row.id,
      rowIndex: req.row.row_index,
      transactionId: txId,
      sourceId: txRow.source_id!,
      fingerprint: req.row.fingerprint,
      beforeSource: txRow.source_id,
      beforeFingerprint: txRow.fingerprint,
      bookedOn: assertIsoDay(String(updated.booked_on).slice(0, 10)),
      afterRevision: assertPgBigInt(
        BigInt(updated.revision),
        "transactions.revision",
      ),
    });
  }

  return executed;
}

/**
 * Required M3v2-09 interface: restores a single rollback-voided transaction
 * under Task 7 lock hierarchy (`lockImport`), preserving exact UUID and
 * `source_id`, recording a `'restored'` effect in `batchId`, re-running transfer
 * detection, and recalculating budgets & wealth history.
 */
export async function restoreSource(
  tx: Tx,
  batchId: Id,
  rowId: Id,
  effectId: Id,
  expectedRevision: bigint,
): Promise<Id> {
  if (!isUuid(batchId)) {
    throw new ValidationError("Invalid batchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }
  if (!isUuid(rowId)) {
    throw new ValidationError("Invalid rowId: expected UUID", {
      code: "INVALID_IMPORT_ROW",
    });
  }
  if (!isUuid(effectId)) {
    throw new ValidationError("Invalid effectId: expected UUID", {
      code: "INVALID_EFFECT_ID",
    });
  }
  const rev = assertPgBigInt(expectedRevision, "expectedRevision");
  if (rev < 1n) {
    throw new ValidationError("expectedRevision must be >= 1", {
      code: "INVALID_REVISION",
    });
  }

  const locked = await lockImport(tx, batchId, false);

  const accRes = await tx.client.query<{
    archived_at: Date | string | null;
    opening_state: "known" | "unknown";
    opening_balance_on: string;
  }>(
    `SELECT
       archived_at,
       opening_state,
       opening_balance_on::text AS opening_balance_on
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, locked.accountId],
  );
  const accRow = accRes.rows[0];
  if (!accRow) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (accRow.archived_at !== null) {
    throw new ConflictError("Cannot restore source on an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const batchRes = await tx.client.query<{
    status: string;
    is_expired: boolean;
  }>(
    `SELECT status, (expires_at <= now()) AS is_expired
     FROM public.import_batches
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (batch.status !== "preview" || batch.is_expired) {
    throw new ConflictError(
      "Import batch must be an active preview batch to restore a voided source",
      {
        code:
          batch.status === "committed"
            ? "IMPORT_BATCH_COMMITTED"
            : batch.is_expired || batch.status === "expired"
              ? "IMPORT_BATCH_EXPIRED"
              : "IMPORT_BATCH_NOT_EDITABLE",
      },
    );
  }

  const rowRes = await tx.client.query<StagedImportRowForRestore>(
    `SELECT
       id,
       row_index,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       source_id,
       fingerprint,
       decision,
       error_code,
       transaction_id
     FROM public.import_rows
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
       AND id = $4::uuid
     LIMIT 1
     FOR UPDATE`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId, rowId],
  );
  const stagedRow = rowRes.rows[0];
  if (!stagedRow) {
    throw new NotFoundError("Import row not found in batch", {
      code: "NOT_FOUND",
    });
  }

  const existingRowEffectRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.import_effects
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
       AND row_id = $4::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId, stagedRow.id],
  );
  if (existingRowEffectRes.rows[0]) {
    throw new ConflictError(
      "This staged import row already has a recorded effect in this batch",
      {
        code: "RESTORE_ROW_ALREADY_EFFECTED",
        details: { batchId, rowId: stagedRow.id },
      },
    );
  }

  const stagedBookedOn = assertIsoDay(String(stagedRow.booked_on).slice(0, 10));
  const accountOpeningOn = assertIsoDay(
    String(accRow.opening_balance_on).slice(0, 10),
  );
  if (accRow.opening_state === "known" && stagedBookedOn < accountOpeningOn) {
    throw new ConflictError(
      "Cannot restore a transaction booked before account opening_balance_on via standalone restoreSource; use batch commit with opening-balance rebase acceptance",
      {
        code: "RESTORE_REQUIRES_OPENING_REBASE",
        details: {
          batchId,
          rowId: stagedRow.id,
          bookedOn: stagedBookedOn,
          openingBalanceOn: accountOpeningOn,
        },
      },
    );
  }

  // Pre-collect cross-account transfer candidates for this restored day so
  // restoreSourcesUnderLock locks [restoreTxId ∪ transferCandidates] in ONE
  // global UUID ASC FOR UPDATE pass before mutating the voided row.
  const transferLockCandidateIds = await collectReconcilePreLockTransactionIds(
    tx,
    {
      workspaceId: locked.scope.workspace_id,
      scopeId: locked.scope.scope_id,
    },
    {
      accountId: locked.accountId,
      transferSeedDays: [stagedBookedOn],
    },
  );

  const txLockGuard = createTxLockOrderGuard();
  const [executed] = await restoreSourcesUnderLock(
    tx,
    locked,
    batchId,
    [stagedRow],
    [
      {
        rowIndex: stagedRow.row_index,
        effectId,
        expectedRevision: rev.toString(10),
      },
    ],
    {
      extraLockTransactionIds: transferLockCandidateIds,
      txLockGuard,
    },
  );
  const restored = executed!;

  const transferPairs = await detectTransfers(
    tx,
    { workspaceId: locked.scope.workspace_id, scopeId: locked.scope.scope_id },
    { seedTransactionIds: [restored.transactionId], txLockGuard },
  );

  const restoredEffects = await buildRestoredCommitEffects(
    tx,
    locked.scope,
    batchId,
    [
      {
        rowIndex: restored.rowIndex,
        transactionId: restored.transactionId,
        beforeSource: restored.beforeSource,
        beforeFingerprint: restored.beforeFingerprint,
      },
    ],
  );
  const proposalEffects: CommitEffect[] = [];
  const proposedPairs = transferPairs
    .filter((pair) => pair.status === "proposed")
    .sort((a, b) => compareUuidAsc(a.id, b.id));
  for (const pair of proposedPairs) {
    proposalEffects.push({
      kind: "proposal",
      rowIndex: null,
      transactionId: null,
      pairId: pair.id,
      beforeSource: null,
      beforeFingerprint: null,
      beforeOpening: null,
      afterRevision: pair.revision,
      digest: await computeProposalEffectDigest(pair),
    });
  }

  await recordEffects(tx, batchId, {
    accountId: locked.accountId,
    batchId,
    decisions: [],
    postedIds: [],
    duplicateIds: [],
    conflicts: [],
    transferPairs,
    effects: [...restoredEffects, ...proposalEffects],
  });

  // Auto-finalize the batch cleanly to 'committed' when zero un-processed staging
  // rows ('import' / 'conflict' without a recorded import_effects row) remain.
  const remainingUnprocessedRes = await tx.client.query<{ id: string }>(
    `SELECT ir.id
     FROM public.import_rows AS ir
     WHERE ir.workspace_id = $1::uuid
       AND ir.scope_id = $2::uuid
       AND ir.batch_id = $3::uuid
       AND ir.decision IN ('import', 'conflict')
       AND NOT EXISTS (
         SELECT 1
         FROM public.import_effects AS ie
         WHERE ie.workspace_id = ir.workspace_id
           AND ie.scope_id = ir.scope_id
           AND ie.batch_id = ir.batch_id
           AND ie.row_id = ir.id
       )
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );

  if (remainingUnprocessedRes.rows.length === 0) {
    // Clear any preview-only unconfirmed 'duplicate' rows before transitioning to
    // 'committed' so no stale preview transaction_id triggers LATER_BATCH_REFERENCE,
    // while preserving any 'duplicate' rows backed by persisted booking_confirmations.
    await tx.client.query(
      `UPDATE public.import_rows AS ir
       SET decision = 'skip',
           error_code = NULL,
           transaction_id = NULL,
           revision = ir.revision + 1
       WHERE ir.workspace_id = $1::uuid
         AND ir.scope_id = $2::uuid
         AND ir.batch_id = $3::uuid
         AND ir.decision = 'duplicate'
         AND NOT EXISTS (
           SELECT 1
           FROM public.import_effects AS ie
           WHERE ie.workspace_id = ir.workspace_id
             AND ie.scope_id = ir.scope_id
             AND ie.batch_id = ir.batch_id
             AND ie.row_id = ir.id
         )
         AND (
           ir.transaction_id IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM public.booking_confirmations AS bc
             WHERE bc.workspace_id = ir.workspace_id
               AND bc.scope_id = ir.scope_id
               AND bc.batch_id = ir.batch_id
               AND bc.transaction_id = ir.transaction_id
           )
         )`,
      [locked.scope.workspace_id, locked.scope.scope_id, batchId],
    );
    await tx.client.query(
      `UPDATE public.import_batches
       SET status = 'committed',
           committed_at = COALESCE(committed_at, now()),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [locked.scope.workspace_id, locked.scope.scope_id, batchId],
    );
  } else {
    await tx.client.query(
      `UPDATE public.import_batches
       SET revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [locked.scope.workspace_id, locked.scope.scope_id, batchId],
    );
  }

  await refreshScopeBudgetsAfterRollback(tx, locked.scope.scope_id, [
    restored.bookedOn,
  ]);
  const callerCtx = await resolveCallerCtxFromTx(tx);
  if (callerCtx) {
    await recalculateScopeWealthFromDays(tx, callerCtx, locked.scope, [
      restored.bookedOn,
    ]);
  }

  return restored.transactionId;
}

/**
 * Cleanly finalizes a multi-row preview batch that has one or more standalone
 * `restoreSource()` effects into `status = 'committed'`, marking any remaining
 * un-processed staging rows as `'skip'` so the batch is immediately eligible for
 * `planRollback` / `reverseBatch` without manual SQL status overrides.
 */
export async function finalizeRestoredBatch(
  tx: Tx,
  batchId: Id,
): Promise<void> {
  if (!isUuid(batchId)) {
    throw new ValidationError("Invalid batchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }

  const locked = await lockImport(tx, batchId, false);

  const batchRes = await tx.client.query<{
    status: string;
    is_expired: boolean;
  }>(
    `SELECT status, (expires_at <= now()) AS is_expired
     FROM public.import_batches
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const existingEffRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.import_effects
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );
  const hasRecordedEffects = existingEffRes.rows.length > 0;
  if (!hasRecordedEffects) {
    if (batch.status === "expired" || (batch.status === "preview" && batch.is_expired)) {
      throw new ConflictError(
        "Import preview batch has expired without recorded effects",
        { code: "IMPORT_BATCH_EXPIRED" },
      );
    }
    throw new ConflictError(
      "Cannot finalize a batch without recorded restored effects",
      { code: "RESTORE_BATCH_NO_EFFECTS" },
    );
  }

  if (batch.status === "committed") {
    return;
  }
  // Once a preview batch ALREADY has persisted import_effects from standalone
  // restoreSource(), allow finalizing it to 'committed' even after expires_at
  // has passed (or status='expired') so applied effects are never stranded and
  // immediately become rollback-eligible.
  if (batch.status !== "preview" && batch.status !== "expired") {
    throw new ConflictError(
      "Import batch cannot be finalized from its current status",
      {
        code:
          batch.status === "reversed" || batch.status === "partially_reversed"
            ? "IMPORT_BATCH_REVERSED"
            : "IMPORT_BATCH_NOT_EDITABLE",
      },
    );
  }

  await tx.client.query(
    `UPDATE public.import_rows AS ir
     SET decision = 'skip',
         error_code = NULL,
         transaction_id = NULL,
         revision = ir.revision + 1
     WHERE ir.workspace_id = $1::uuid
       AND ir.scope_id = $2::uuid
       AND ir.batch_id = $3::uuid
       AND ir.decision IN ('import', 'conflict', 'duplicate')
       AND NOT EXISTS (
         SELECT 1
         FROM public.import_effects AS ie
         WHERE ie.workspace_id = ir.workspace_id
           AND ie.scope_id = ir.scope_id
           AND ie.batch_id = ir.batch_id
           AND ie.row_id = ir.id
       )
       AND (
         ir.transaction_id IS NULL
         OR NOT EXISTS (
           SELECT 1
           FROM public.booking_confirmations AS bc
           WHERE bc.workspace_id = ir.workspace_id
             AND bc.scope_id = ir.scope_id
             AND bc.batch_id = ir.batch_id
             AND bc.transaction_id = ir.transaction_id
         )
       )`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );

  await tx.client.query(
    `UPDATE public.import_batches
     SET status = 'committed',
         committed_at = COALESCE(committed_at, now()),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );
}
