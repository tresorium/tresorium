import type { LedgerTx } from "./ledger.js";
import type { SqlQueryClient } from "./modules.js";
import { assertIsoDay, assertPgBigInt } from "./money.js";
import type { Opening, OpeningState } from "./opening.js";
import type {
  ConfirmedAnonymousMeta,
  ReconcileResult,
  TransferPairRecord,
} from "./reconcile.js";
import {
  ConflictError,
  type Day,
  type Id,
  isUuid,
  NotFoundError,
  type Scope,
  ValidationError,
  type Visibility,
} from "./types.js";

export const EFFECT_KINDS = [
  "created",
  "source_backfill",
  "proposal",
  "opening",
  "restored",
  "bank_match",
] as const;

export type EffectKind = (typeof EFFECT_KINDS)[number];

const EFFECT_KIND_SET: ReadonlySet<string> = new Set(EFFECT_KINDS);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PASS_SCOPED_PAGE_REF_RE =
  /^pass:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const TEXT_ENCODER = new TextEncoder();
const SQL_CHUNK_SIZE = 1_000;

export function isEffectKind(value: unknown): value is EffectKind {
  return typeof value === "string" && EFFECT_KIND_SET.has(value);
}

export interface CommitEffect {
  readonly kind: EffectKind;
  readonly rowIndex: number | null;
  readonly transactionId: Id | null;
  readonly pairId: Id | null;
  readonly beforeSource: string | null;
  readonly beforeFingerprint: string | null;
  readonly beforeOpening: Opening | null;
  readonly afterRevision: bigint;
  readonly digest: string;
}

export interface LockedImportBatch {
  readonly accountId: Id;
  readonly scope: Scope;
  readonly revision: bigint;
}

export interface TransactionSnapshotDigest {
  readonly revision: bigint;
  readonly digest: string;
}

export interface RecordBookingConfirmationsParams {
  readonly accountId: Id;
  readonly batchId: Id | null;
  readonly source: string;
  readonly result: ReconcileResult;
  readonly confirmedAt?: string;
  readonly pageRef?: string | null;
  readonly excludeTransactionIds?: readonly Id[];
  readonly onBeforePersistReview?: () => Promise<void> | void;
}

export interface RestoredTransactionEffectInput {
  readonly rowIndex: number;
  readonly transactionId: Id;
  readonly beforeSource: string | null;
  readonly beforeFingerprint: string | null;
}

function getQueryClient(tx: LedgerTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

function toIsoInstantOrNull(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoDayOrNull(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function compareUuidAsc(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : 0;
}

function compareTextAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toBigIntString(value: bigint | string): string {
  return typeof value === "bigint" ? value.toString(10) : value;
}

function toNullableBigIntString(value: bigint | string | null): string | null {
  if (value === null || value === undefined) return null;
  return toBigIntString(value);
}

async function sha256Hex(payload: string): Promise<string> {
  const bytes = TEXT_ENCODER.encode(payload);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Deterministic lock hierarchy for import commit and rollback:
 * 1. Preliminary unlocked read of `import_batches` -> `(account_id, scope)`
 * 2. `pg_advisory_xact_lock('tresorium:reconcile:<accountId>')`
 * 3. `accounts FOR SHARE` (or immediately `accounts FOR UPDATE` when `writeOpening === true`)
 * 4. `pg_advisory_xact_lock('tresorium:transfers:<workspaceId>:<scopeId>')`
 * 5. `import_batches FOR UPDATE` (re-verifying account and scope under lock)
 */
export interface LockImportOptions {
  /**
   * When `true` (used by read-only rollback previews), acquires shared advisory
   * locks (`pg_advisory_xact_lock_shared`) in the exact same global hierarchy and
   * omits `FOR SHARE` / `FOR UPDATE` row clauses (which in PostgreSQL evaluate
   * `rls_update` policies and hide shared rows from `viewer` sessions).
   * Requires `writeOpening === false`.
   */
  readonly readOnly?: boolean;
}

export async function lockImport(
  tx: LedgerTx,
  batchId: Id,
  writeOpening: boolean,
  options: LockImportOptions = {},
): Promise<LockedImportBatch> {
  if (!isUuid(batchId)) {
    throw new ValidationError("Invalid batchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }
  const readOnly = options.readOnly === true;
  if (readOnly && writeOpening) {
    throw new ValidationError(
      "lockImport cannot combine readOnly=true with writeOpening=true",
      { code: "INVALID_LOCK_OPTIONS" },
    );
  }

  const client = getQueryClient(tx);

  // 1. Preliminary unlocked read to resolve account and scope
  const probeRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, account_id
     FROM public.import_batches
     WHERE id = $1::uuid
     LIMIT 1`,
    [batchId],
  );
  const probe = probeRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        account_id: string;
      }
    | undefined;
  if (!probe) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const advisoryLockFn = readOnly
    ? "pg_advisory_xact_lock_shared"
    : "pg_advisory_xact_lock";

  // 2. Account-scoped reconcile advisory lock
  await client.query(
    `SELECT pg_catalog.${advisoryLockFn}(
       pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
     )`,
    [probe.account_id.toLowerCase()],
  );

  // 3. Read/lock account row (omit row locking clause in readOnly mode so PostgreSQL
  //    evaluates rls_select instead of rls_update, allowing viewer previews; for writers,
  //    lock immediately at target strength to avoid FOR SHARE -> FOR UPDATE upgrades).
  const accLockClause = readOnly
    ? ""
    : writeOpening
      ? "FOR UPDATE"
      : "FOR SHARE";
  const accRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1
     ${accLockClause}`,
    [probe.workspace_id, probe.scope_id, probe.account_id],
  );
  const acc = accRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
      }
    | undefined;
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  // 4. Scope-wide transfers advisory lock
  await client.query(
    `SELECT pg_catalog.${advisoryLockFn}(
       pg_catalog.hashtextextended('tresorium:transfers:' || $1::text || ':' || $2::text, 0)
     )`,
    [acc.workspace_id.toLowerCase(), acc.scope_id.toLowerCase()],
  );

  // 5. Read/lock import batch row (FOR UPDATE for writers; unlocked SELECT under shared
  //    advisory locks for readOnly previews so viewer sessions pass rls_select)
  //    and re-verify binding under lock
  const batchRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, account_id, revision::text AS revision
     FROM public.import_batches
     WHERE id = $1::uuid
     LIMIT 1
     ${readOnly ? "" : "FOR UPDATE"}`,
    [batchId],
  );
  const batch = batchRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        account_id: string;
        revision: string;
      }
    | undefined;
  if (!batch) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    batch.account_id !== acc.id ||
    batch.workspace_id !== acc.workspace_id ||
    batch.scope_id !== acc.scope_id
  ) {
    throw new ConflictError("Import batch account binding changed concurrently", {
      code: "IMPORT_BATCH_CONCURRENT_SCOPE_MISMATCH",
    });
  }

  return {
    accountId: batch.account_id,
    scope: {
      workspace_id: batch.workspace_id,
      scope_id: batch.scope_id,
      owner_user_id: batch.owner_user_id,
      visibility: batch.visibility,
    },
    revision: assertPgBigInt(BigInt(batch.revision), "import_batches.revision"),
  };
}

/**
 * Computes a deterministic SHA-256 hex digest of a transfer proposal's post-commit state.
 */
export async function computeProposalEffectDigest(
  pair: Pick<
    TransferPairRecord,
    | "id"
    | "leftTransactionId"
    | "rightTransactionId"
    | "status"
    | "feeMinor"
    | "revision"
  >,
): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      "tresorium:import-effect-digest:v1",
      "proposal",
      pair.id.toLowerCase(),
      pair.leftTransactionId.toLowerCase(),
      pair.rightTransactionId.toLowerCase(),
      pair.status,
      pair.feeMinor !== null ? pair.feeMinor.toString(10) : null,
      pair.revision.toString(10),
    ]),
  );
}

/**
 * Computes a deterministic SHA-256 hex digest of an account's post-commit opening state.
 */
export async function computeOpeningEffectDigest(params: {
  readonly accountId: Id;
  readonly openingState: OpeningState;
  readonly openingMinor: bigint | null;
  readonly openingOn: Day;
  readonly revision: bigint;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      "tresorium:import-effect-digest:v1",
      "opening",
      params.accountId.toLowerCase(),
      params.openingState,
      params.openingMinor !== null ? params.openingMinor.toString(10) : null,
      assertIsoDay(params.openingOn),
      params.revision.toString(10),
    ]),
  );
}

export interface TransactionEffectDigestInput {
  readonly transaction: {
    readonly id: Id;
    readonly accountId: Id;
    readonly bookedOn: Day | Date | string | null;
    readonly occurredOn: Day | Date | string | null;
    readonly amountMinor: bigint | string;
    readonly currency: string;
    readonly baseAmountMinor: bigint | string | null;
    readonly baseCurrency: string | null;
    readonly fxSnapshotId: Id | null;
    readonly payee: string;
    readonly title: string;
    readonly categoryId: Id | null;
    readonly paymentMethodId: Id | null;
    readonly source: string;
    readonly sourceId: string | null;
    readonly fingerprint: string | null;
    readonly status: string;
    readonly voidedAt: Date | string | null;
    readonly postingKind: string;
    readonly revision: bigint | string;
  };
  readonly splits: ReadonlyArray<{
    readonly id: Id;
    readonly revision: bigint | string;
  }>;
  readonly tags: ReadonlyArray<{
    readonly id: Id;
    readonly tagId: Id;
    readonly revision: bigint | string;
  }>;
  readonly transferPairs: ReadonlyArray<{
    readonly id: Id;
    readonly leftTransactionId: Id;
    readonly rightTransactionId: Id;
    readonly status: string;
    readonly feeMinor: bigint | string | null;
    readonly revision: bigint | string;
  }>;
  readonly documents: ReadonlyArray<{
    readonly id: Id;
    readonly documentId: Id;
    readonly allocatedMinor: bigint | string;
    readonly revision: bigint | string;
  }>;
  readonly settlements: ReadonlyArray<{
    readonly id: Id;
    readonly sharedSettlementId: Id;
    readonly revision: bigint | string;
  }>;
  readonly trades: ReadonlyArray<{
    readonly id: Id;
    readonly status: string;
    readonly revision: bigint | string;
  }>;
  readonly installments: ReadonlyArray<{
    readonly id: Id;
    readonly loanId: Id;
    readonly revision: bigint | string;
  }>;
  readonly categoryOrigins: ReadonlyArray<{
    readonly id: Id;
    readonly ruleId: Id | null;
    readonly categoryId: Id;
    readonly assignedRevision: bigint | string;
    readonly revision: bigint | string;
  }>;
  readonly confirmations: ReadonlyArray<{
    readonly id: Id;
    readonly batchId: Id | null;
    readonly source: string;
    readonly sourceRef: string;
  }>;
}

/**
 * Computes the canonical SHA-256 hex digest of a transaction and its
 * dependency snapshot in deterministic UUID / key ASC order.
 */
export async function computeTransactionEffectDigest(
  input: TransactionEffectDigestInput,
): Promise<string> {
  const { transaction: row } = input;
  const rev = assertPgBigInt(
    typeof row.revision === "bigint" ? row.revision : BigInt(row.revision),
    "transactions.revision",
  );

  const sortedSplits = [...input.splits].sort((a, b) =>
    compareUuidAsc(a.id, b.id),
  );
  const sortedTags = [...input.tags].sort((a, b) => compareUuidAsc(a.id, b.id));
  const sortedPairs = input.transferPairs
    .filter((p) => p.status === "proposed" || p.status === "confirmed")
    .sort((a, b) => compareUuidAsc(a.id, b.id));
  const sortedDocs = [...input.documents].sort((a, b) =>
    compareUuidAsc(a.id, b.id),
  );
  const sortedSettlements = [...input.settlements].sort((a, b) =>
    compareUuidAsc(a.id, b.id),
  );
  const sortedTrades = [...input.trades].sort((a, b) =>
    compareUuidAsc(a.id, b.id),
  );
  const sortedInstallments = [...input.installments].sort((a, b) =>
    compareUuidAsc(a.id, b.id),
  );
  const sortedOrigins = [...input.categoryOrigins].sort((a, b) =>
    compareUuidAsc(a.id, b.id),
  );
  const sortedConfirmations = [...input.confirmations].sort((a, b) => {
    const srcCmp = compareTextAsc(a.source, b.source);
    if (srcCmp !== 0) return srcCmp;
    const refCmp = compareTextAsc(a.sourceRef, b.sourceRef);
    if (refCmp !== 0) return refCmp;
    return compareUuidAsc(a.id, b.id);
  });

  const payload = JSON.stringify([
    "tresorium:import-effect-digest:v1",
    "transaction",
    {
      id: row.id.toLowerCase(),
      accountId: row.accountId.toLowerCase(),
      bookedOn: toIsoDayOrNull(row.bookedOn),
      occurredOn: toIsoDayOrNull(row.occurredOn),
      amountMinor: toBigIntString(row.amountMinor),
      currency: row.currency,
      baseAmountMinor: toNullableBigIntString(row.baseAmountMinor),
      baseCurrency: row.baseCurrency,
      fxSnapshotId: row.fxSnapshotId?.toLowerCase() ?? null,
      payee: row.payee,
      title: row.title,
      categoryId: row.categoryId?.toLowerCase() ?? null,
      paymentMethodId: row.paymentMethodId?.toLowerCase() ?? null,
      source: row.source,
      sourceId: row.sourceId,
      fingerprint: row.fingerprint,
      status: row.status,
      voidedAt: toIsoInstantOrNull(row.voidedAt),
      postingKind: row.postingKind,
      revision: rev.toString(10),
    },
    {
      splits: sortedSplits.map((s) => [
        s.id.toLowerCase(),
        toBigIntString(s.revision),
      ]),
      tags: sortedTags.map((t) => [
        t.id.toLowerCase(),
        t.tagId.toLowerCase(),
        toBigIntString(t.revision),
      ]),
      transferPairs: sortedPairs.map((p) => [
        p.id.toLowerCase(),
        p.leftTransactionId.toLowerCase(),
        p.rightTransactionId.toLowerCase(),
        p.status,
        toNullableBigIntString(p.feeMinor),
        toBigIntString(p.revision),
      ]),
      documents: sortedDocs.map((d) => [
        d.id.toLowerCase(),
        d.documentId.toLowerCase(),
        toBigIntString(d.allocatedMinor),
        toBigIntString(d.revision),
      ]),
      settlements: sortedSettlements.map((s) => [
        s.id.toLowerCase(),
        s.sharedSettlementId.toLowerCase(),
        toBigIntString(s.revision),
      ]),
      trades: sortedTrades.map((tr) => [
        tr.id.toLowerCase(),
        tr.status,
        toBigIntString(tr.revision),
      ]),
      installments: sortedInstallments.map((ins) => [
        ins.id.toLowerCase(),
        ins.loanId.toLowerCase(),
        toBigIntString(ins.revision),
      ]),
      categoryOrigins: sortedOrigins.map((o) => [
        o.id.toLowerCase(),
        o.ruleId?.toLowerCase() ?? null,
        o.categoryId.toLowerCase(),
        toBigIntString(o.assignedRevision),
        toBigIntString(o.revision),
      ]),
      confirmations: sortedConfirmations.map((c) => [
        c.batchId?.toLowerCase() ?? null,
        c.source,
        c.sourceRef,
      ]),
    },
  ]);

  return sha256Hex(payload);
}

/**
 * Loads committed transaction revisions and computes deterministic SHA-256
 * dependency digests for a set of transactions in UUID ASC order.
 *
 * When `excludeBatchId` is provided, confirmations belonging to that batch
 * (`booking_confirmations.batch_id = excludeBatchId`) are excluded so a batch's
 * own booking confirmation is never treated as a later dependency.
 */
export async function loadTransactionSnapshotsWithDigests(
  tx: LedgerTx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  transactionIds: readonly Id[],
  excludeBatchId: Id | null = null,
): Promise<Map<Id, TransactionSnapshotDigest>> {
  const uniqueIds = [...new Set(transactionIds)].sort(compareUuidAsc);
  const out = new Map<Id, TransactionSnapshotDigest>();
  if (uniqueIds.length === 0) {
    return out;
  }

  for (const id of uniqueIds) {
    if (!isUuid(id)) {
      throw new ValidationError("Invalid transactionId: expected UUID", {
        code: "INVALID_TRANSACTION_ID",
      });
    }
  }
  if (excludeBatchId !== null && !isUuid(excludeBatchId)) {
    throw new ValidationError("Invalid excludeBatchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }

  const client = getQueryClient(tx);
  const wsId = scope.workspace_id;
  const scopeId = scope.scope_id;

  const txRes = await client.query(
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
       revision::text AS revision
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const splitsRes = await client.query(
    `SELECT transaction_id, id, revision::text AS revision
     FROM public.splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const tagsRes = await client.query(
    `SELECT transaction_id, id, tag_id, revision::text AS revision
     FROM public.transaction_tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const pairsRes = await client.query(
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
       AND status IN ('proposed', 'confirmed')
       AND (
         left_transaction_id = ANY($3::uuid[])
         OR right_transaction_id = ANY($3::uuid[])
       )
     ORDER BY id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const docsRes = await client.query(
    `SELECT
       transaction_id,
       id,
       document_id,
       allocated_minor::text AS allocated_minor,
       revision::text AS revision
     FROM public.document_transaction_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const settlementsRes = await client.query(
    `SELECT
       source_transaction_id AS transaction_id,
       id,
       shared_settlement_id,
       revision::text AS revision
     FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source_transaction_id = ANY($3::uuid[])
     ORDER BY source_transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const tradesRes = await client.query(
    `SELECT
       linked_transaction_id AS transaction_id,
       id,
       status,
       revision::text AS revision
     FROM public.trades
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND linked_transaction_id = ANY($3::uuid[])
     ORDER BY linked_transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const installmentsRes = await client.query(
    `SELECT
       linked_transaction_id AS transaction_id,
       id,
       loan_id,
       revision::text AS revision
     FROM public.installments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND linked_transaction_id = ANY($3::uuid[])
     ORDER BY linked_transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const originsRes = await client.query(
    `SELECT
       transaction_id,
       id,
       rule_id,
       category_id,
       assigned_revision::text AS assigned_revision,
       revision::text AS revision
     FROM public.category_origins
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC`,
    [wsId, scopeId, uniqueIds],
  );
  const confirmationsRes = await client.query(
    `SELECT
       transaction_id,
       id,
       batch_id,
       source,
       source_ref
     FROM public.booking_confirmations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND state = 'confirmed'
       AND transaction_id = ANY($3::uuid[])
       AND ($4::uuid IS NULL OR batch_id IS DISTINCT FROM $4::uuid)
     ORDER BY transaction_id ASC, source ASC, source_ref ASC, id ASC`,
    [wsId, scopeId, uniqueIds, excludeBatchId],
  );

  const groupByTx = <T extends { transaction_id: string }>(
    rows: readonly unknown[],
  ): Map<Id, T[]> => {
    const map = new Map<Id, T[]>();
    for (const raw of rows as T[]) {
      const list = map.get(raw.transaction_id) ?? [];
      list.push(raw);
      map.set(raw.transaction_id, list);
    }
    return map;
  };

  const splitsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    revision: string;
  }>(splitsRes.rows);
  const tagsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    tag_id: string;
    revision: string;
  }>(tagsRes.rows);
  const docsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    document_id: string;
    allocated_minor: string;
    revision: string;
  }>(docsRes.rows);
  const settlementsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    shared_settlement_id: string;
    revision: string;
  }>(settlementsRes.rows);
  const tradesByTx = groupByTx<{
    transaction_id: string;
    id: string;
    status: string;
    revision: string;
  }>(tradesRes.rows);
  const installmentsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    loan_id: string;
    revision: string;
  }>(installmentsRes.rows);
  const originsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    rule_id: string | null;
    category_id: string;
    assigned_revision: string;
    revision: string;
  }>(originsRes.rows);
  const confirmationsByTx = groupByTx<{
    transaction_id: string;
    id: string;
    batch_id: string | null;
    source: string;
    source_ref: string;
  }>(confirmationsRes.rows);

  const pairsByTx = new Map<
    Id,
    Array<{
      id: string;
      left_transaction_id: string;
      right_transaction_id: string;
      status: string;
      fee_minor: string | null;
      revision: string;
    }>
  >();
  const targetIdSet = new Set(uniqueIds);
  for (const raw of pairsRes.rows as Array<{
    id: string;
    left_transaction_id: string;
    right_transaction_id: string;
    status: string;
    fee_minor: string | null;
    revision: string;
  }>) {
    if (targetIdSet.has(raw.left_transaction_id)) {
      const list = pairsByTx.get(raw.left_transaction_id) ?? [];
      list.push(raw);
      pairsByTx.set(raw.left_transaction_id, list);
    }
    if (targetIdSet.has(raw.right_transaction_id)) {
      const list = pairsByTx.get(raw.right_transaction_id) ?? [];
      list.push(raw);
      pairsByTx.set(raw.right_transaction_id, list);
    }
  }

  for (const row of txRes.rows as Array<{
    id: string;
    account_id: string;
    booked_on: Date | string;
    occurred_on: Date | string | null;
    amount_minor: string;
    currency: string;
    base_amount_minor: string | null;
    base_currency: string | null;
    fx_snapshot_id: string | null;
    payee: string;
    title: string;
    category_id: string | null;
    payment_method_id: string | null;
    source: string;
    source_id: string | null;
    fingerprint: string | null;
    status: string;
    voided_at: Date | string | null;
    posting_kind: string;
    revision: string;
  }>) {
    const rev = assertPgBigInt(BigInt(row.revision), "transactions.revision");
    const digest = await computeTransactionEffectDigest({
      transaction: {
        id: row.id,
        accountId: row.account_id,
        bookedOn: row.booked_on,
        occurredOn: row.occurred_on,
        amountMinor: row.amount_minor,
        currency: row.currency,
        baseAmountMinor: row.base_amount_minor,
        baseCurrency: row.base_currency,
        fxSnapshotId: row.fx_snapshot_id,
        payee: row.payee,
        title: row.title,
        categoryId: row.category_id,
        paymentMethodId: row.payment_method_id,
        source: row.source,
        sourceId: row.source_id,
        fingerprint: row.fingerprint,
        status: row.status,
        voidedAt: row.voided_at,
        postingKind: row.posting_kind,
        revision: rev,
      },
      splits: (splitsByTx.get(row.id) ?? []).map((s) => ({
        id: s.id,
        revision: s.revision,
      })),
      tags: (tagsByTx.get(row.id) ?? []).map((t) => ({
        id: t.id,
        tagId: t.tag_id,
        revision: t.revision,
      })),
      transferPairs: (pairsByTx.get(row.id) ?? []).map((p) => ({
        id: p.id,
        leftTransactionId: p.left_transaction_id,
        rightTransactionId: p.right_transaction_id,
        status: p.status,
        feeMinor: p.fee_minor,
        revision: p.revision,
      })),
      documents: (docsByTx.get(row.id) ?? []).map((d) => ({
        id: d.id,
        documentId: d.document_id,
        allocatedMinor: d.allocated_minor,
        revision: d.revision,
      })),
      settlements: (settlementsByTx.get(row.id) ?? []).map((s) => ({
        id: s.id,
        sharedSettlementId: s.shared_settlement_id,
        revision: s.revision,
      })),
      trades: (tradesByTx.get(row.id) ?? []).map((tr) => ({
        id: tr.id,
        status: tr.status,
        revision: tr.revision,
      })),
      installments: (installmentsByTx.get(row.id) ?? []).map((ins) => ({
        id: ins.id,
        loanId: ins.loan_id,
        revision: ins.revision,
      })),
      categoryOrigins: (originsByTx.get(row.id) ?? []).map((o) => ({
        id: o.id,
        ruleId: o.rule_id,
        categoryId: o.category_id,
        assignedRevision: o.assigned_revision,
        revision: o.revision,
      })),
      confirmations: (confirmationsByTx.get(row.id) ?? []).map((c) => ({
        id: c.id,
        batchId: c.batch_id,
        source: c.source,
        sourceRef: c.source_ref,
      })),
    });

    out.set(row.id, {
      revision: rev,
      digest,
    });
  }

  return out;
}

/**
 * Computes deterministic SHA-256 dependency digests for a set of transactions,
 * excluding any `booking_confirmations` belonging to `excludeBatchId`.
 */
export async function computeTransactionDependencyDigests(
  tx: LedgerTx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  transactionIds: readonly Id[],
  excludeBatchId: Id | null = null,
): Promise<Map<Id, string>> {
  const snapshots = await loadTransactionSnapshotsWithDigests(
    tx,
    scope,
    transactionIds,
    excludeBatchId,
  );
  const digests = new Map<Id, string>();
  for (const [id, snap] of snapshots.entries()) {
    digests.set(id, snap.digest);
  }
  return digests;
}

/**
 * Builds deterministic `'restored'` `CommitEffect` entries for transactions
 * reactivated by `batchId`, capturing their fresh post-transfer `afterRevision`
 * and SHA-256 `afterDigest` in UUID ASC order.
 */
export async function buildRestoredCommitEffects(
  tx: LedgerTx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  batchId: Id | null,
  restored: readonly RestoredTransactionEffectInput[],
): Promise<CommitEffect[]> {
  if (restored.length === 0) {
    return [];
  }
  const sorted = [...restored].sort((a, b) => {
    const cmp = compareUuidAsc(a.transactionId, b.transactionId);
    return cmp !== 0 ? cmp : a.rowIndex - b.rowIndex;
  });
  const snapshots = await loadTransactionSnapshotsWithDigests(
    tx,
    scope,
    sorted.map((item) => item.transactionId),
    batchId,
  );
  const seen = new Set<string>();
  const effects: CommitEffect[] = [];
  for (const item of sorted) {
    const key = item.transactionId.toLowerCase();
    if (seen.has(key)) continue;
    const snap = snapshots.get(item.transactionId);
    if (!snap) {
      throw new Error(
        `Restored transaction ${item.transactionId} not found when capturing commit effects`,
      );
    }
    seen.add(key);
    effects.push({
      kind: "restored",
      rowIndex: item.rowIndex,
      transactionId: item.transactionId,
      pairId: null,
      beforeSource: item.beforeSource,
      beforeFingerprint: item.beforeFingerprint,
      beforeOpening: null,
      afterRevision: snap.revision,
      digest: snap.digest,
    });
  }
  return effects;
}

function effectSortKey(effect: CommitEffect): [number, string] {
  if (effect.transactionId !== null) {
    return [0, effect.transactionId.toLowerCase()];
  }
  if (effect.pairId !== null) {
    return [1, effect.pairId.toLowerCase()];
  }
  return [2, effect.kind];
}

/**
 * Persists all actual commit effects from `result.effects` into append-only
 * `public.import_effects` in deterministic target UUID ASC order within the
 * active transaction.
 */
export async function recordEffects(
  tx: LedgerTx,
  batchId: Id,
  result: ReconcileResult,
): Promise<void> {
  if (!isUuid(batchId)) {
    throw new ValidationError("Invalid batchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }
  if (!result || !isUuid(result.accountId)) {
    throw new ValidationError("Invalid ReconcileResult accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }

  const client = getQueryClient(tx);

  const batchRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, account_id
     FROM public.import_batches
     WHERE id = $1::uuid
     LIMIT 1`,
    [batchId],
  );
  const batch = batchRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        account_id: string;
      }
    | undefined;
  if (!batch) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (batch.account_id !== result.accountId) {
    throw new ValidationError("Import batch belongs to a different account", {
      code: "IMPORT_BATCH_ACCOUNT_MISMATCH",
    });
  }

  const effects = result.effects;
  if (!effects || effects.length === 0) {
    return;
  }

  const rowIndices = [
    ...new Set(
      effects
        .map((e) => e.rowIndex)
        .filter((idx): idx is number => idx !== null),
    ),
  ];

  const rowIdByIndex = new Map<number, Id>();
  if (rowIndices.length > 0) {
    for (const idx of rowIndices) {
      if (!Number.isInteger(idx) || idx < 0) {
        throw new ValidationError(`Invalid effect rowIndex: ${String(idx)}`, {
          code: "INVALID_EFFECT_ROW_INDEX",
        });
      }
    }
    const rowsRes = await client.query(
      `SELECT id, row_index
       FROM public.import_rows
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND batch_id = $3::uuid
         AND row_index = ANY($4::integer[])`,
      [batch.workspace_id, batch.scope_id, batch.id, rowIndices],
    );
    for (const row of rowsRes.rows as Array<{ id: string; row_index: number }>) {
      rowIdByIndex.set(Number(row.row_index), row.id);
    }
  }

  interface PreparedEffectInsert {
    readonly rowId: Id | null;
    readonly kind: EffectKind;
    readonly transactionId: Id | null;
    readonly pairId: Id | null;
    readonly accountId: Id | null;
    readonly beforeSourceId: string | null;
    readonly beforeFingerprint: string | null;
    readonly beforeOpeningMinor: string | null;
    readonly beforeOpeningOn: Day | null;
    readonly beforeOpeningState: OpeningState | null;
    readonly afterRevision: string;
    readonly afterDigest: string;
  }

  const orderedEffects = [...effects].sort((a, b) => {
    const [ga, ka] = effectSortKey(a);
    const [gb, kb] = effectSortKey(b);
    if (ga !== gb) return ga - gb;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const rowsToInsert: PreparedEffectInsert[] = [];
  for (const effect of orderedEffects) {
    if (!isEffectKind(effect.kind)) {
      throw new ValidationError(`Invalid effect kind: "${String(effect.kind)}"`, {
        code: "INVALID_EFFECT_KIND",
      });
    }
    const afterRevision = assertPgBigInt(
      effect.afterRevision,
      "import_effects.after_revision",
    );
    if (afterRevision < 1n) {
      throw new ValidationError("Effect afterRevision must be >= 1", {
        code: "INVALID_EFFECT_REVISION",
      });
    }
    if (typeof effect.digest !== "string" || !SHA256_HEX_RE.test(effect.digest)) {
      throw new ValidationError(
        "Effect digest must be a 64-character lowercase SHA-256 hex string",
        { code: "INVALID_EFFECT_DIGEST" },
      );
    }

    let rowId: Id | null = null;
    if (effect.rowIndex !== null) {
      const mapped = rowIdByIndex.get(effect.rowIndex);
      if (!mapped) {
        throw new ValidationError(
          `Import row index ${effect.rowIndex} not found in batch ${batch.id}`,
          { code: "IMPORT_EFFECT_ROW_NOT_FOUND" },
        );
      }
      rowId = mapped;
    }

    let transactionId: Id | null = null;
    let pairId: Id | null = null;
    let accountId: Id | null = null;
    let beforeSourceId: string | null = null;
    let beforeFingerprint: string | null = null;
    let beforeOpeningMinor: string | null = null;
    let beforeOpeningOn: Day | null = null;
    let beforeOpeningState: OpeningState | null = null;

    if (effect.kind === "opening") {
      if (effect.beforeOpening === null) {
        throw new ValidationError("Opening effect requires beforeOpening state", {
          code: "INVALID_OPENING_EFFECT",
        });
      }
      if (
        effect.transactionId !== null ||
        effect.pairId !== null ||
        rowId !== null ||
        effect.beforeSource !== null ||
        effect.beforeFingerprint !== null
      ) {
        throw new ValidationError(
          "Opening effect must not reference transactionId, pairId, rowId, beforeSource, or beforeFingerprint",
          { code: "INVALID_OPENING_EFFECT" },
        );
      }
      accountId = batch.account_id;
      beforeOpeningOn = assertIsoDay(effect.beforeOpening.on);
      if (effect.beforeOpening.minor === null) {
        beforeOpeningState = "unknown";
        beforeOpeningMinor = null;
      } else {
        beforeOpeningState = "known";
        beforeOpeningMinor = assertPgBigInt(
          effect.beforeOpening.minor,
          "import_effects.before_opening_minor",
        ).toString(10);
      }
    } else if (effect.kind === "proposal") {
      if (effect.pairId === null || !isUuid(effect.pairId)) {
        throw new ValidationError("Proposal effect requires a valid pairId UUID", {
          code: "INVALID_PROPOSAL_EFFECT",
        });
      }
      if (
        effect.transactionId !== null ||
        effect.beforeOpening !== null ||
        effect.beforeSource !== null ||
        effect.beforeFingerprint !== null
      ) {
        throw new ValidationError(
          "Proposal effect must not reference transactionId, beforeOpening, beforeSource, or beforeFingerprint",
          { code: "INVALID_PROPOSAL_EFFECT" },
        );
      }
      pairId = effect.pairId;
    } else {
      // 'created' | 'source_backfill' | 'restored' | 'bank_match'
      if (effect.transactionId === null || !isUuid(effect.transactionId)) {
        throw new ValidationError(
          `Effect kind "${effect.kind}" requires a valid transactionId UUID`,
          { code: "INVALID_TRANSACTION_EFFECT" },
        );
      }
      if (effect.pairId !== null || effect.beforeOpening !== null) {
        throw new ValidationError(
          `Effect kind "${effect.kind}" must not reference pairId or beforeOpening`,
          { code: "INVALID_TRANSACTION_EFFECT" },
        );
      }
      if (
        effect.kind === "created" &&
        (effect.beforeSource !== null || effect.beforeFingerprint !== null)
      ) {
        throw new ValidationError(
          "Created effect must not specify beforeSource or beforeFingerprint",
          { code: "INVALID_TRANSACTION_EFFECT" },
        );
      }
      transactionId = effect.transactionId;
      if (effect.kind !== "created") {
        beforeSourceId =
          effect.beforeSource !== null && effect.beforeSource.trim().length > 0
            ? effect.beforeSource.trim()
            : null;
        beforeFingerprint =
          effect.beforeFingerprint !== null &&
          effect.beforeFingerprint.trim().length > 0
            ? effect.beforeFingerprint.trim()
            : null;
      }
    }

    rowsToInsert.push({
      rowId,
      kind: effect.kind,
      transactionId,
      pairId,
      accountId,
      beforeSourceId,
      beforeFingerprint,
      beforeOpeningMinor,
      beforeOpeningOn,
      beforeOpeningState,
      afterRevision: afterRevision.toString(10),
      afterDigest: effect.digest,
    });
  }

  for (let offset = 0; offset < rowsToInsert.length; offset += SQL_CHUNK_SIZE) {
    const chunk = rowsToInsert.slice(offset, offset + SQL_CHUNK_SIZE);
    await client.query(
      `INSERT INTO public.import_effects (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         batch_id,
         row_id,
         kind,
         transaction_id,
         pair_id,
         account_id,
         before_source_id,
         before_fingerprint,
         before_opening_minor,
         before_opening_on,
         before_opening_state,
         after_revision,
         after_digest
       )
       SELECT
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         t.row_id,
         t.kind,
         t.transaction_id,
         t.pair_id,
         t.account_id,
         t.before_source_id,
         t.before_fingerprint,
         t.before_opening_minor,
         t.before_opening_on,
         t.before_opening_state,
         t.after_revision,
         t.after_digest
       FROM unnest(
         $6::uuid[],
         $7::text[],
         $8::uuid[],
         $9::uuid[],
         $10::uuid[],
         $11::text[],
         $12::text[],
         $13::bigint[],
         $14::date[],
         $15::text[],
         $16::bigint[],
         $17::text[]
       ) AS t(
         row_id,
         kind,
         transaction_id,
         pair_id,
         account_id,
         before_source_id,
         before_fingerprint,
         before_opening_minor,
         before_opening_on,
         before_opening_state,
         after_revision,
         after_digest
       )`,
      [
        batch.workspace_id,
        batch.scope_id,
        batch.owner_user_id,
        batch.visibility,
        batch.id,
        chunk.map((r) => r.rowId),
        chunk.map((r) => r.kind),
        chunk.map((r) => r.transactionId),
        chunk.map((r) => r.pairId),
        chunk.map((r) => r.accountId),
        chunk.map((r) => r.beforeSourceId),
        chunk.map((r) => r.beforeFingerprint),
        chunk.map((r) => r.beforeOpeningMinor),
        chunk.map((r) => r.beforeOpeningOn),
        chunk.map((r) => r.beforeOpeningState),
        chunk.map((r) => r.afterRevision),
        chunk.map((r) => r.afterDigest),
      ],
    );
  }
}

/**
 * Persists idempotent `booking_confirmations` rows for existing transactions
 * matched as duplicates during import commit, PSD2 bank sync (`batchId = null`),
 * or standalone `/reconcile` (`batchId = null`), even when zero transaction
 * columns changed.
 *
 * Newly created transactions in the same call (`result.postedIds`) are skipped
 * so only confirmations of pre-existing entries are recorded.
 */
export async function recordBookingConfirmations(
  tx: LedgerTx,
  params: RecordBookingConfirmationsParams,
): Promise<number> {
  if (!isUuid(params.accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  if (params.batchId !== null && !isUuid(params.batchId)) {
    throw new ValidationError("Invalid batchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }
  const source = params.source.trim().slice(0, 64);
  if (source.length === 0) {
    throw new ValidationError("Confirmation source must be non-empty", {
      code: "INVALID_SOURCE",
    });
  }

  const postedIdSet = new Set<Id>(params.result.postedIds);
  const explicitExcludeSet = new Set<Id>(params.excludeTransactionIds ?? []);
  const bookingIdByTxId = new Map<Id, Id>();
  for (const match of params.result.inboxMatches ?? []) {
    bookingIdByTxId.set(match.transactionId, match.bookingId);
  }

  const anonMetaByRowIndex = new Map<number, ConfirmedAnonymousMeta>();
  for (const meta of params.result.confirmedAnonymousMeta ?? []) {
    anonMetaByRowIndex.set(meta.rowIndex, meta);
  }

  const rawPageRef =
    params.pageRef !== undefined &&
    params.pageRef !== null &&
    params.pageRef.trim().length > 0
      ? params.pageRef.trim()
      : null;
  let pageRef: string | null = null;
  if (rawPageRef !== null) {
    const passMatch = PASS_SCOPED_PAGE_REF_RE.exec(rawPageRef);
    if (passMatch) {
      const passId = passMatch[1]!.toLowerCase();
      const pageKey = passMatch[2]!.trim();
      pageRef =
        rawPageRef.length <= 512
          ? `pass:${passId}:${pageKey}`
          : `pass:${passId}:cursor:${await sha256Hex(pageKey)}`;
    } else {
      pageRef =
        rawPageRef.length <= 512
          ? rawPageRef
          : `cursor:${await sha256Hex(rawPageRef)}`;
    }
  }

  const seenKeys = new Set<string>();
  const confirmations: Array<{
    readonly transactionId: Id;
    readonly bookingId: Id | null;
    readonly sourceRef: string;
    readonly rowRef: string | null;
    readonly pageRef: string | null;
    readonly bankRowVersion: number | null;
    readonly bankRowPayloadJson: string | null;
  }> = [];

  for (const decision of params.result.decisions) {
    if (
      decision.transactionId === null ||
      explicitExcludeSet.has(decision.transactionId)
    ) {
      continue;
    }
    const isCreatedAnonymous =
      decision.decision === "import" &&
      decision.sourceId === null &&
      postedIdSet.has(decision.transactionId);
    const isCreatedInPaginatedSync =
      pageRef !== null &&
      decision.decision === "import" &&
      postedIdSet.has(decision.transactionId);
    const isPreExistingDuplicate =
      decision.decision === "duplicate" &&
      !postedIdSet.has(decision.transactionId);
    if (
      !isCreatedAnonymous &&
      !isCreatedInPaginatedSync &&
      !isPreExistingDuplicate
    ) {
      continue;
    }
    const rawRef =
      decision.sourceId !== null && decision.sourceId.trim().length > 0
        ? decision.sourceId.trim()
        : decision.fingerprint.trim();
    const sourceRef = rawRef.slice(0, 256);
    if (sourceRef.length === 0) continue;

    const dedupeKey = `${decision.transactionId.toLowerCase()}|${sourceRef}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    let rowRef: string | null = null;
    const confPageRef: string | null = pageRef;
    let bankRowVersion: number | null = null;
    let bankRowPayloadJson: string | null = null;
    if (decision.sourceId === null) {
      const anonMeta = anonMetaByRowIndex.get(decision.rowIndex);
      if (anonMeta) {
        if (pageRef !== null && anonMeta.rowRef !== null) {
          rowRef = anonMeta.rowRef.trim().slice(0, 256);
        }
        const payload: Record<string, string | null> = {
          sourceId: null,
          booked: assertIsoDay(anonMeta.bankRow.booked),
          amountMinor: assertPgBigInt(
            anonMeta.bankRow.amount.minor,
            "bank_row_payload.amountMinor",
          ).toString(10),
          currency: anonMeta.bankRow.amount.currency,
          payee: anonMeta.bankRow.payee ?? "",
          title: anonMeta.bankRow.title ?? "",
          fingerprint: anonMeta.fingerprint,
        };
        if (anonMeta.bankRow.occurred) {
          payload.occurred = assertIsoDay(anonMeta.bankRow.occurred);
        }
        bankRowVersion = 1;
        bankRowPayloadJson = JSON.stringify(payload);
      }
    }

    confirmations.push({
      transactionId: decision.transactionId,
      bookingId: bookingIdByTxId.get(decision.transactionId) ?? null,
      sourceRef,
      rowRef,
      pageRef: confPageRef,
      bankRowVersion,
      bankRowPayloadJson,
    });
  }

  const seenReviewKeys = new Set<string>();
  const reviews: Array<{
    readonly sourceRef: string;
    readonly rowRef: string;
    readonly bankRowPayloadJson: string;
  }> = [];
  for (const review of params.result.inboxReviews ?? []) {
    if (review.alreadyPersisted === true) continue;
    const sourceRef = review.sourceRef.trim().slice(0, 256);
    const rowRef = review.rowRef.trim().slice(0, 256);
    if (sourceRef.length === 0 || rowRef.length === 0) continue;
    const reviewKey = `${sourceRef}|${rowRef}`;
    if (seenReviewKeys.has(reviewKey)) continue;
    seenReviewKeys.add(reviewKey);

    const payload: Record<string, string | null> = {
      sourceId:
        review.bankRow.sourceId && review.bankRow.sourceId.trim().length > 0
          ? review.bankRow.sourceId.trim()
          : null,
      booked: assertIsoDay(review.bankRow.booked),
      amountMinor: assertPgBigInt(
        review.bankRow.amount.minor,
        "bank_row_payload.amountMinor",
      ).toString(10),
      currency: review.bankRow.amount.currency,
      payee: review.bankRow.payee ?? "",
      title: review.bankRow.title ?? "",
      fingerprint: review.fingerprint,
    };
    if (review.bankRow.occurred) {
      payload.occurred = assertIsoDay(review.bankRow.occurred);
    }

    reviews.push({
      sourceRef,
      rowRef,
      bankRowPayloadJson: JSON.stringify(payload),
    });
  }

  if (confirmations.length === 0 && reviews.length === 0) {
    return 0;
  }

  // Deterministic UUID ASC order to align FK FOR KEY SHARE locks with global lock hierarchy
  confirmations.sort((a, b) => {
    const txCmp = compareUuidAsc(a.transactionId, b.transactionId);
    if (txCmp !== 0) return txCmp;
    return a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0;
  });
  reviews.sort((a, b) => {
    const srcCmp = compareTextAsc(a.sourceRef, b.sourceRef);
    if (srcCmp !== 0) return srcCmp;
    return compareTextAsc(a.rowRef, b.rowRef);
  });

  const client = getQueryClient(tx);
  const accRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1`,
    [params.accountId],
  );
  const acc = accRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
      }
    | undefined;
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const confirmedAt = params.confirmedAt ?? null;
  let insertedTotal = 0;

  for (let offset = 0; offset < confirmations.length; offset += SQL_CHUNK_SIZE) {
    const chunk = confirmations.slice(offset, offset + SQL_CHUNK_SIZE);
    if (params.batchId !== null) {
      const res = await client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           transaction_id,
           booking_id,
           state,
           account_id,
           batch_id,
           source,
           source_ref,
           row_ref,
           page_ref,
           bank_row_version,
           bank_row_payload,
           confirmed_at
         )
         SELECT
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           t.transaction_id,
           t.booking_id,
           'confirmed',
           $5::uuid,
           $6::uuid,
           $7::text,
           t.source_ref,
           t.row_ref,
           t.page_ref,
           t.bank_row_version,
           t.bank_row_payload::jsonb,
           COALESCE($8::timestamptz, now())
         FROM unnest(
           $9::uuid[],
           $10::uuid[],
           $11::text[],
           $12::text[],
           $13::text[],
           $14::integer[],
           $15::text[]
         ) AS t(transaction_id, booking_id, source_ref, row_ref, page_ref, bank_row_version, bank_row_payload)
         ON CONFLICT (workspace_id, scope_id, transaction_id, batch_id, source, source_ref)
           WHERE batch_id IS NOT NULL
           DO NOTHING
         RETURNING id`,
        [
          acc.workspace_id,
          acc.scope_id,
          acc.owner_user_id,
          acc.visibility,
          acc.id,
          params.batchId,
          source,
          confirmedAt,
          chunk.map((c) => c.transactionId),
          chunk.map((c) => c.bookingId),
          chunk.map((c) => c.sourceRef),
          chunk.map((c) => c.rowRef),
          chunk.map((c) => c.pageRef),
          chunk.map((c) => c.bankRowVersion),
          chunk.map((c) => c.bankRowPayloadJson),
        ],
      );
      insertedTotal += res.rows.length;
    } else {
      const res = await client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           transaction_id,
           booking_id,
           state,
           account_id,
           batch_id,
           source,
           source_ref,
           row_ref,
           page_ref,
           bank_row_version,
           bank_row_payload,
           confirmed_at
         )
         SELECT
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           t.transaction_id,
           t.booking_id,
           'confirmed',
           $5::uuid,
           NULL::uuid,
           $6::text,
           t.source_ref,
           t.row_ref,
           t.page_ref,
           t.bank_row_version,
           t.bank_row_payload::jsonb,
           COALESCE($7::timestamptz, now())
         FROM unnest(
           $8::uuid[],
           $9::uuid[],
           $10::text[],
           $11::text[],
           $12::text[],
           $13::integer[],
           $14::text[]
         ) AS t(transaction_id, booking_id, source_ref, row_ref, page_ref, bank_row_version, bank_row_payload)
         ON CONFLICT (workspace_id, scope_id, transaction_id, source, source_ref)
           WHERE batch_id IS NULL
           DO NOTHING
         RETURNING id`,
        [
          acc.workspace_id,
          acc.scope_id,
          acc.owner_user_id,
          acc.visibility,
          acc.id,
          source,
          confirmedAt,
          chunk.map((c) => c.transactionId),
          chunk.map((c) => c.bookingId),
          chunk.map((c) => c.sourceRef),
          chunk.map((c) => c.rowRef),
          chunk.map((c) => c.pageRef),
          chunk.map((c) => c.bankRowVersion),
          chunk.map((c) => c.bankRowPayloadJson),
        ],
      );
      insertedTotal += res.rows.length;
    }
  }

  if (reviews.length > 0 && params.onBeforePersistReview) {
    await params.onBeforePersistReview();
  }

  for (let offset = 0; offset < reviews.length; offset += SQL_CHUNK_SIZE) {
    const chunk = reviews.slice(offset, offset + SQL_CHUNK_SIZE);
    if (params.batchId !== null) {
      const res = await client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           transaction_id,
           booking_id,
           state,
           account_id,
           batch_id,
           source,
           source_ref,
           row_ref,
           page_ref,
           bank_row_version,
           bank_row_payload,
           confirmed_at
         )
         SELECT
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           NULL::uuid,
           NULL::uuid,
           'review_required',
           $5::uuid,
           $6::uuid,
           $7::text,
           t.source_ref,
           t.row_ref,
           $8::text,
           1,
           t.bank_row_payload::jsonb,
           COALESCE($9::timestamptz, now())
         FROM unnest($10::text[], $11::text[], $12::text[]) AS t(source_ref, row_ref, bank_row_payload)
         ON CONFLICT (workspace_id, scope_id, account_id, batch_id, source, source_ref, row_ref)
           WHERE state = 'review_required' AND batch_id IS NOT NULL
           DO NOTHING
         RETURNING id`,
        [
          acc.workspace_id,
          acc.scope_id,
          acc.owner_user_id,
          acc.visibility,
          acc.id,
          params.batchId,
          source,
          pageRef,
          confirmedAt,
          chunk.map((r) => r.sourceRef),
          chunk.map((r) => r.rowRef),
          chunk.map((r) => r.bankRowPayloadJson),
        ],
      );
      insertedTotal += res.rows.length;
    } else {
      const res = await client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           transaction_id,
           booking_id,
           state,
           account_id,
           batch_id,
           source,
           source_ref,
           row_ref,
           page_ref,
           bank_row_version,
           bank_row_payload,
           confirmed_at
         )
         SELECT
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           NULL::uuid,
           NULL::uuid,
           'review_required',
           $5::uuid,
           NULL::uuid,
           $6::text,
           t.source_ref,
           t.row_ref,
           $7::text,
           1,
           t.bank_row_payload::jsonb,
           COALESCE($8::timestamptz, now())
         FROM unnest($9::text[], $10::text[], $11::text[]) AS t(source_ref, row_ref, bank_row_payload)
         ON CONFLICT (workspace_id, scope_id, account_id, source, source_ref, row_ref)
           WHERE state = 'review_required' AND batch_id IS NULL
           DO NOTHING
         RETURNING id`,
        [
          acc.workspace_id,
          acc.scope_id,
          acc.owner_user_id,
          acc.visibility,
          acc.id,
          source,
          pageRef,
          confirmedAt,
          chunk.map((r) => r.sourceRef),
          chunk.map((r) => r.rowRef),
          chunk.map((r) => r.bankRowPayloadJson),
        ],
      );
      insertedTotal += res.rows.length;
    }
  }

  return insertedTotal;
}
