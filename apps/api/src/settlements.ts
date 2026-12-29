import crypto from "node:crypto";
import {
  CreateSettlementBodySchema,
  type CreateSettlementResponseDto,
  CreateSettlementResponseSchema,
  type ListSharedSettlementsResponseDto,
  ListSharedSettlementsResponseSchema,
  type MySettlementLinkDto,
  NoContentResponseSchema,
  PreviewSettlementBodySchema,
  type PreviewSettlementResponseDto,
  PreviewSettlementResponseSchema,
  RepublishSettlementBodySchema,
  SettlementIdParamsSchema,
  type SharedSettlementItemDto,
  type SharedSettlementLinkDto,
  SharedSettlementLinkResponseSchema,
  SharedSettlementResponseSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  ConflictError,
  type Day,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  type Money,
  NotFoundError,
  normalizeCurrency,
  type Role,
  type Scope,
  ValidationError,
} from "@tresorium/core";
import { registerAfterCommit, type Tx, withScope } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  copyDocumentToScope,
  type DocumentStorageBackend,
  loadReadyDocumentRow,
  resolveDocumentStorageBackend,
  revokeAndDeleteDocument,
} from "./documents/store.js";
import type { LockedAccountStorageBudget } from "./entitlements.js";
import {
  enqueue,
  getJobHandler,
  type JobHandler,
  type JobRuntime,
  registerJobHandler,
} from "./jobs.js";
import { registerV1Route } from "./routes.js";
import {
  AuthFailedError,
  type Envelope,
  type KekKeyring,
  type NonceGuard,
  open,
  seal,
} from "./vault.js";
import { visibleScopes } from "./visibility.js";

export const SETTLEMENT_CLEANUP_JOB_KIND = "settlements.cleanup";

const SHARE_LINK_TOKEN_PREFIX = "trs_shl_";
const SEALED_PAYLOAD_VERSION = 1;
const MAX_LABEL_LENGTH = 240;
const FALLBACK_SETTLEMENT_LABEL = "Shared expense";

export interface PendingSettlementAuditEvent {
  readonly actor: Id;
  readonly action: string;
  readonly result: AuditResult;
  readonly scope: Scope;
}

export interface SettlementAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  /**
   * Optional post-commit collector. When provided, mutating settlement helpers
   * hand the minimal audit descriptor to this callback instead of touching the
   * separate `tresorium_audit` pool while `tx` is open.
   */
  readonly onAuditEvent?: (event: PendingSettlementAuditEvent) => void;
}

export interface SettlementVaultOptions {
  readonly keyring?: KekKeyring;
  readonly nonceGuard?: NonceGuard;
}

export interface ExpectedSettlementPreviewSnapshot {
  readonly day: string;
  readonly minor: string;
  readonly currency: string;
  readonly label: string;
}

export interface ShareSettlementOptions
  extends SettlementVaultOptions,
    SettlementAuditOptions {
  readonly label?: string;
  /** Optional confirmed shareable portion (same currency & sign, |minor| <= |sourceTx.amount_minor|). */
  readonly amount?: Money;
  readonly sourceDocumentId?: Id;
  /** When true, requires sourceDocumentId to be explicitly linked to the source transaction in document_transaction_links. */
  readonly requireLinkedDocument?: boolean;
  /** Optional preview snapshot approved by the user; rejects with 409 SETTLEMENT_PREVIEW_STALE if source changed. */
  readonly expectedPreview?: ExpectedSettlementPreviewSnapshot;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly storageQuotaBudget?: LockedAccountStorageBudget | null;
}

export interface UnshareSettlementOptions extends SettlementAuditOptions {
  readonly storage?: DocumentStorageBackend;
  readonly runtime?: JobRuntime | null;
}

export interface OpenSettlementOptions extends SettlementVaultOptions {}

export interface RegisterSettlementRoutesOptions {
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly getJobRuntime?: () => JobRuntime | null;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

interface ScopeRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
}

interface SourceTxRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
  readonly booked_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly status: "posted" | "voided";
  readonly revision: string;
}

interface SharedSettlementDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "shared";
  readonly shared_by_user_id: string;
  readonly day: string;
  readonly payload_key_id: string;
  readonly payload_key_version: number;
  readonly payload_nonce: Buffer;
  readonly payload_tag: Buffer;
  readonly payload_ciphertext: Buffer;
  readonly shared_document_id: string | null;
  readonly share_link_token_hash: string;
  readonly published_at: Date | string;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface MySourceLinkJoinRow {
  readonly shared_settlement_id: string;
  readonly source_transaction_id: string;
  readonly published_source_revision: string;
  readonly published_at: Date | string;
  readonly current_source_revision: string | null;
  readonly current_source_status: "posted" | "voided" | null;
}

interface SealedSettlementPayloadV1 {
  readonly v: 1;
  readonly id: Id;
  readonly day: Day;
  readonly amount: {
    readonly minor: string;
    readonly currency: string;
  };
  readonly label: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function generateShareLinkTokenHash(): string {
  const token = `${SHARE_LINK_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
  return sha256Hex(token);
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(
      getHeaderSingle(request.headers["user-agent"]),
    ),
  };
}

function parseExpectedSettlementPreviewHeader(
  request: FastifyRequest,
): ExpectedSettlementPreviewSnapshot | undefined {
  const raw = getHeaderSingle(
    request.headers["x-settlement-preview-snapshot"],
  )?.trim();
  if (!raw || raw.length > 2048) return undefined;
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (
      typeof parsed.day === "string" &&
      typeof parsed.minor === "string" &&
      typeof parsed.currency === "string" &&
      typeof parsed.label === "string"
    ) {
      return {
        day: parsed.day,
        minor: parsed.minor,
        currency: parsed.currency.toUpperCase(),
        label: parsed.label,
      };
    }
  } catch {
    throw new ValidationError("Invalid x-settlement-preview-snapshot header", {
      code: "VALIDATION_ERROR",
    });
  }
  throw new ValidationError("Invalid x-settlement-preview-snapshot header", {
    code: "VALIDATION_ERROR",
  });
}

function assertExpectedSettlementPreviewMatches(
  expected: ExpectedSettlementPreviewSnapshot | undefined,
  actual: {
    readonly day: string;
    readonly amount: { readonly minor: string; readonly currency: string };
    readonly label: string;
  },
): void {
  if (!expected) return;
  if (
    expected.day !== actual.day ||
    expected.minor !== actual.amount.minor ||
    expected.currency.toUpperCase() !== actual.amount.currency.toUpperCase() ||
    expected.label !== actual.label
  ) {
    throw new ConflictError(
      "Source transaction changed since preview; refresh preview before publishing",
      { code: "SETTLEMENT_PREVIEW_STALE" },
    );
  }
}

async function loadPrivateSourceDocument(
  tx: Tx,
  sourceDocumentId: Id | undefined,
): Promise<{ readonly id: Id }> {
  if (!sourceDocumentId) {
    throw new ValidationError(
      "sourceDocumentId is required when includeReceipt is true",
      { code: "SOURCE_DOCUMENT_REQUIRED" },
    );
  }
  if (!isUuid(sourceDocumentId)) {
    throw new ValidationError("Invalid sourceDocumentId: expected UUID", {
      code: "INVALID_DOCUMENT_ID",
    });
  }

  const mineScopeIds = await visibleScopes(tx, "mine");
  if (mineScopeIds.length > 0) {
    const privRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.documents
       WHERE id = $1::uuid
         AND scope_id = ANY($2::uuid[])
         AND visibility = 'private'
         AND owner_user_id = app_rls.ctx_user_id()
         AND status = 'ready'
         AND deleted_at IS NULL
       LIMIT 1`,
      [sourceDocumentId, mineScopeIds],
    );
    if (privRes.rows[0]) {
      return { id: privRes.rows[0].id };
    }
  }

  // Distinguish already-shared document (422) from absent/inaccessible private document (404)
  const oursScopeIds = await visibleScopes(tx, "ours");
  if (oursScopeIds.length > 0) {
    const sharedCheck = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.documents
       WHERE id = $1::uuid
         AND scope_id = ANY($2::uuid[])
         AND visibility = 'shared'
         AND status = 'ready'
         AND deleted_at IS NULL
       LIMIT 1`,
      [sourceDocumentId, oursScopeIds],
    );
    if (sharedCheck.rows[0]) {
      throw new ValidationError(
        "Only private documents can be copied as a shared settlement receipt",
        { code: "PRIVATE_DOCUMENT_REQUIRED" },
      );
    }
  }

  throw new NotFoundError("Private receipt document not found in caller scope", {
    code: "NOT_FOUND",
  });
}

function deriveSettlementLabel(
  payee: string,
  title: string,
  explicitLabel?: string,
): string {
  if (explicitLabel !== undefined) {
    const trimmed = explicitLabel.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_LABEL_LENGTH) {
      throw new ValidationError(
        `Settlement label must be between 1 and ${MAX_LABEL_LENGTH} characters`,
        { code: "INVALID_LABEL" },
      );
    }
    return trimmed;
  }

  const cleanPayee = payee.trim();
  const cleanTitle = title.trim();
  if (cleanPayee.length > 0 && cleanTitle.length > 0) {
    if (cleanPayee.toLowerCase() === cleanTitle.toLowerCase()) {
      return cleanPayee.slice(0, MAX_LABEL_LENGTH);
    }
    return `${cleanPayee} — ${cleanTitle}`.slice(0, MAX_LABEL_LENGTH);
  }
  if (cleanPayee.length > 0) {
    return cleanPayee.slice(0, MAX_LABEL_LENGTH);
  }
  if (cleanTitle.length > 0) {
    return cleanTitle.slice(0, MAX_LABEL_LENGTH);
  }
  return FALLBACK_SETTLEMENT_LABEL;
}

function isPgUniqueViolation(err: unknown, constraint?: string): boolean {
  if (!err || typeof err !== "object") return false;
  const pgErr = err as { code?: unknown; constraint?: unknown };
  if (pgErr.code !== "23505") return false;
  if (constraint !== undefined) {
    return pgErr.constraint === constraint;
  }
  return true;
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

async function assertWriterRole(tx: Tx): Promise<CallerContext> {
  const caller = await readCallerContext(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError(
      "Viewers cannot publish, republish, or revoke shared settlements",
      { code: "FORBIDDEN" },
    );
  }
  const verifyRes = await tx.client.query<{ ok: boolean | null }>(
    "SELECT app_rls.verify_context(ARRAY['owner', 'member']) AS ok",
  );
  if (verifyRes.rows[0]?.ok !== true) {
    throw new ForbiddenError(
      "Write access is denied for the active workspace membership",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

async function resolveSharedScope(tx: Tx): Promise<Scope> {
  const oursScopeIds = await visibleScopes(tx, "ours");
  if (oursScopeIds.length === 0) {
    throw new ForbiddenError(
      "Workspace shared scope is not accessible in current context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  const res = await tx.client.query<ScopeRow>(
    `SELECT id, workspace_id, owner_user_id, visibility
     FROM public.scopes
     WHERE id = ANY($1::uuid[])
       AND visibility = 'shared'
     ORDER BY id ASC
     LIMIT 1`,
    [oursScopeIds],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError(
      "Workspace shared scope is not accessible in current context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: "shared",
  };
}

async function resolvePrivateScope(tx: Tx): Promise<Scope> {
  const mineScopeIds = await visibleScopes(tx, "mine");
  if (mineScopeIds.length === 0) {
    throw new ForbiddenError(
      "Caller private scope is not accessible in current context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  const res = await tx.client.query<ScopeRow>(
    `SELECT id, workspace_id, owner_user_id, visibility
     FROM public.scopes
     WHERE id = ANY($1::uuid[])
       AND visibility = 'private'
       AND owner_user_id = app_rls.ctx_user_id()
     ORDER BY id ASC
     LIMIT 1`,
    [mineScopeIds],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError(
      "Caller private scope is not accessible in current context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: "private",
  };
}

async function loadPrivateSourceTransaction(
  tx: Tx,
  transactionId: Id,
  lockMode: "none" | "for_share",
): Promise<SourceTxRow> {
  if (!isUuid(transactionId)) {
    throw new ValidationError("Invalid transactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }

  const mineScopeIds = await visibleScopes(tx, "mine");
  const lockClause = lockMode === "for_share" ? "FOR SHARE" : "";

  if (mineScopeIds.length > 0) {
    const privRes = await tx.client.query<SourceTxRow>(
      `SELECT
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         booked_on::text AS booked_on,
         amount_minor::text AS amount_minor,
         currency,
         payee,
         title,
         status,
         revision::text AS revision
       FROM public.transactions
       WHERE id = $1::uuid
         AND scope_id = ANY($2::uuid[])
         AND visibility = 'private'
         AND owner_user_id = app_rls.ctx_user_id()
       ${lockClause}`,
      [transactionId, mineScopeIds],
    );
    const privRow = privRes.rows[0];
    if (privRow) {
      if (privRow.status === "voided") {
        throw new ConflictError("Cannot share a voided transaction", {
          code: "TRANSACTION_VOIDED",
        });
      }
      return privRow;
    }
  }

  // Distinguish an already-shared transaction (422) from an absent/inaccessible transaction (404)
  const oursScopeIds = await visibleScopes(tx, "ours");
  if (oursScopeIds.length > 0) {
    const sharedCheck = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.transactions
       WHERE id = $1::uuid
         AND scope_id = ANY($2::uuid[])
         AND visibility = 'shared'
       LIMIT 1`,
      [transactionId, oursScopeIds],
    );
    if (sharedCheck.rows[0]) {
      throw new ValidationError(
        "Only private transactions can be shared as a settlement snapshot",
        { code: "PRIVATE_TRANSACTION_REQUIRED" },
      );
    }
  }

  throw new NotFoundError("Private transaction not found in caller scope", {
    code: "NOT_FOUND",
  });
}

function encodeSealedPayload(payload: SealedSettlementPayloadV1): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
}

function decodeSealedPayload(
  bytes: Uint8Array,
  expectedId: Id,
  expectedDay: Day,
): SharedSettlementItemDto {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (err) {
    throw new AuthFailedError("AUTH_FAILED: Corrupted settlement payload", {
      cause: err,
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthFailedError("AUTH_FAILED: Malformed settlement payload");
  }

  const obj = parsed as Record<string, unknown>;
  const amount = obj.amount as Record<string, unknown> | undefined;
  if (
    obj.v !== SEALED_PAYLOAD_VERSION ||
    typeof obj.id !== "string" ||
    obj.id.toLowerCase() !== expectedId.toLowerCase() ||
    typeof obj.day !== "string" ||
    assertIsoDay(obj.day) !== expectedDay ||
    typeof obj.label !== "string" ||
    obj.label.trim().length === 0 ||
    !amount ||
    typeof amount !== "object" ||
    typeof amount.minor !== "string" ||
    typeof amount.currency !== "string"
  ) {
    throw new AuthFailedError(
      "AUTH_FAILED: Settlement payload failed integrity checks",
    );
  }

  // Strictly project ONLY the 4 minimal keys: amount, day, id, label
  return {
    amount: {
      minor: assertPgBigInt(
        BigInt(amount.minor),
        "settlement.amount.minor",
      ).toString(10),
      currency: normalizeCurrency(amount.currency),
    },
    day: expectedDay,
    id: expectedId,
    label: obj.label,
  };
}

function buildSettlementLink(row: {
  readonly id: Id;
  readonly shared_document_id: string | null;
}): SharedSettlementLinkDto {
  return {
    settlementId: row.id,
    copyUrl: `/api/v1/settlements/${row.id}`,
    hasReceipt: row.shared_document_id !== null,
    sharedDocumentId: row.shared_document_id,
    attachmentUrl: row.shared_document_id
      ? `/api/v1/documents/${row.shared_document_id}/download`
      : null,
  };
}

async function openSettlementRow(
  tx: Tx,
  sharedScope: Scope,
  row: SharedSettlementDbRow,
  options: OpenSettlementOptions = {},
): Promise<SharedSettlementItemDto> {
  const envelope: Envelope = {
    keyId: row.payload_key_id,
    version: Number(row.payload_key_version),
    nonce: new Uint8Array(row.payload_nonce),
    tag: new Uint8Array(row.payload_tag),
    ciphertext: new Uint8Array(row.payload_ciphertext),
  };

  const plaintext = await open(
    tx,
    sharedScope,
    row.id,
    envelope,
    options.keyring ? { keyring: options.keyring } : {},
  );
  const expectedDay = assertIsoDay(String(row.day).slice(0, 10));
  return decodeSealedPayload(plaintext, row.id, expectedDay);
}

export async function emitSettlementAuditEvent(
  event: PendingSettlementAuditEvent,
  options: SettlementAuditOptions = {},
): Promise<void> {
  if (!options.auditDb && !options.auditEnabled) return;
  try {
    await audit(
      {
        actor: event.actor,
        action: event.action,
        result: event.result,
        ip: options.auditIp ?? null,
        userAgent: options.auditUserAgent ?? null,
        at: new Date().toISOString(),
        // Strictly bind audit scope to the workspace shared scope — NEVER private scope or private IDs
        scope: event.scope,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never mask domain mutations or revocations
  }
}

async function scheduleSettlementAudit(
  tx: Tx,
  options: SettlementAuditOptions,
  event: PendingSettlementAuditEvent,
): Promise<void> {
  if (options.onAuditEvent) {
    options.onAuditEvent(event);
    return;
  }
  if (!options.auditDb && !options.auditEnabled) {
    return;
  }
  // Defer emission until AFTER `withScope()` commits and releases its pooled DB client
  // so rolled-back transactions never record false `"result": "success"` entries and
  // row/advisory locks are never held across external audit DB round-trips.
  const registered = registerAfterCommit(tx, () =>
    emitSettlementAuditEvent(event, options),
  );
  if (!registered) {
    await emitSettlementAuditEvent(event, options);
  }
}

export async function findSharedSettlementIdsByTransactionIds(
  tx: Tx,
  transactionIds: readonly Id[],
): Promise<Map<Id, Id>> {
  const result = new Map<Id, Id>();
  const validIds = Array.from(new Set(transactionIds.filter((id) => isUuid(id))));
  if (validIds.length === 0) {
    return result;
  }

  const res = await tx.client.query<{
    source_transaction_id: string;
    shared_settlement_id: string;
  }>(
    `SELECT source_transaction_id, shared_settlement_id
     FROM public.settlement_source_links
     WHERE source_transaction_id = ANY($1::uuid[])
       AND visibility = 'private'
       AND owner_user_id = app_rls.ctx_user_id()`,
    [validIds],
  );
  for (const row of res.rows) {
    result.set(row.source_transaction_id, row.shared_settlement_id);
  }
  return result;
}

export async function findSharedSettlementIdForTransaction(
  tx: Tx,
  transactionId: Id,
): Promise<Id | null> {
  const map = await findSharedSettlementIdsByTransactionIds(tx, [transactionId]);
  return map.get(transactionId) ?? null;
}

function resolveValidatedSharedAmount(
  sourceTxAmountMinor: bigint,
  sourceTxCurrency: string,
  overrideAmount: Money,
): { readonly minor: string; readonly currency: string } {
  const normSourceCurrency = normalizeCurrency(sourceTxCurrency);
  const overrideCurrency = normalizeCurrency(overrideAmount.currency);
  const overrideMinor = assertPgBigInt(
    overrideAmount.minor,
    "share options.amount.minor",
  );
  if (overrideCurrency !== normSourceCurrency) {
    throw new ValidationError(
      "Shared settlement amount currency must match source transaction currency",
      { code: "CURRENCY_MISMATCH" },
    );
  }
  const absSource =
    sourceTxAmountMinor < 0n ? -sourceTxAmountMinor : sourceTxAmountMinor;
  const absOverride = overrideMinor < 0n ? -overrideMinor : overrideMinor;
  const sameSign =
    (sourceTxAmountMinor < 0n && overrideMinor < 0n) ||
    (sourceTxAmountMinor > 0n && overrideMinor > 0n);
  if (overrideMinor === 0n || !sameSign || absOverride > absSource) {
    throw new ValidationError(
      "Shared settlement amount must match source sign and cannot exceed source transaction amount",
      { code: "INVALID_SHARE_AMOUNT" },
    );
  }
  return {
    minor: overrideMinor.toString(10),
    currency: overrideCurrency,
  };
}

/**
 * Generates the exact minimal 4-field preview `{ amount, day, id: null, label }`
 * for a single private transaction without creating any shared record.
 */
export async function previewShare(
  tx: Tx,
  transactionId: Id,
  includeReceipt = false,
  options: {
    readonly label?: string;
    readonly sourceDocumentId?: Id;
    readonly keyring?: KekKeyring;
  } = {},
): Promise<PreviewSettlementResponseDto> {
  await assertWriterRole(tx);
  const privateScope = await resolvePrivateScope(tx);
  const sourceTx = await loadPrivateSourceTransaction(tx, transactionId, "none");
  if (includeReceipt) {
    await loadPrivateSourceDocument(tx, options.sourceDocumentId);
  }

  const existingLinkRes = await tx.client.query<{
    shared_settlement_id: string;
    has_custom_label: boolean;
    has_custom_amount: boolean;
  }>(
    `SELECT shared_settlement_id, has_custom_label, has_custom_amount
     FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source_transaction_id = $3::uuid
     LIMIT 1`,
    [privateScope.workspace_id, privateScope.scope_id, sourceTx.id],
  );
  const existingLink = existingLinkRes.rows[0] ?? null;
  const existingShareId = existingLink?.shared_settlement_id ?? null;

  const day = assertIsoDay(String(sourceTx.booked_on).slice(0, 10));
  const sourceTxAmountMinor = assertPgBigInt(
    BigInt(sourceTx.amount_minor),
    "transactions.amount_minor",
  );
  const sourceTxCurrency = normalizeCurrency(sourceTx.currency);

  let existingSnapshot: SharedSettlementItemDto | null = null;
  if (
    existingShareId !== null &&
    ((options.label === undefined && existingLink?.has_custom_label === true) ||
      existingLink?.has_custom_amount === true)
  ) {
    existingSnapshot = await getSharedSettlement(tx, existingShareId, {
      ...(options.keyring ? { keyring: options.keyring } : {}),
    });
  }

  const preservedCustomLabel =
    options.label === undefined && existingLink?.has_custom_label === true
      ? existingSnapshot?.label
      : undefined;

  const amount =
    existingLink?.has_custom_amount === true && existingSnapshot
      ? resolveValidatedSharedAmount(sourceTxAmountMinor, sourceTxCurrency, {
          minor: BigInt(existingSnapshot.amount.minor),
          currency: existingSnapshot.amount.currency,
        })
      : {
          minor: sourceTxAmountMinor.toString(10),
          currency: sourceTxCurrency,
        };

  const label = deriveSettlementLabel(
    sourceTx.payee,
    sourceTx.title,
    options.label ?? preservedCustomLabel,
  );

  return {
    preview: {
      amount,
      day,
      id: null,
      label,
    },
    includeReceipt,
    receiptSupported: true,
    alreadyShared: existingShareId !== null,
    existingShareId,
  };
}

/**
 * Publishes a minimal 4-field shared settlement snapshot from a single private
 * transaction under a brand-new UUID, sealed with the workspace `shared` DEK.
 * When `includeReceipt` is true, copies ONLY the explicitly named private
 * receipt (`options.sourceDocumentId`) into a brand-new encrypted document
 * sealed under the workspace `shared` DEK.
 * The mapping back to `source_transaction_id` is stored strictly in the caller's
 * `private`-scoped `public.settlement_source_links` table.
 */
export async function share(
  tx: Tx,
  transaction: Id,
  includeReceipt = false,
  options: ShareSettlementOptions = {},
): Promise<Id> {
  const caller = await assertWriterRole(tx);
  const sharedScope = await resolveSharedScope(tx);
  const privateScope = await resolvePrivateScope(tx);

  const sourceTx = await loadPrivateSourceTransaction(
    tx,
    transaction,
    "for_share",
  );
  const sourceDoc = includeReceipt
    ? await loadPrivateSourceDocument(tx, options.sourceDocumentId)
    : null;
  if (sourceDoc !== null && options.requireLinkedDocument) {
    const linkRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.document_transaction_links
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
         AND transaction_id = $4::uuid
       LIMIT 1`,
      [privateScope.workspace_id, privateScope.scope_id, sourceDoc.id, sourceTx.id],
    );
    if (!linkRes.rows[0]) {
      throw new ValidationError(
        "Receipt document must be explicitly associated with the shared transaction",
        { code: "DOCUMENT_NOT_LINKED_TO_TRANSACTION" },
      );
    }
  }

  const existingRes = await tx.client.query<{ shared_settlement_id: string }>(
    `SELECT shared_settlement_id
     FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source_transaction_id = $3::uuid
     LIMIT 1`,
    [privateScope.workspace_id, privateScope.scope_id, sourceTx.id],
  );
  if (existingRes.rows[0]) {
    throw new ConflictError(
      "Transaction is already shared; republish or revoke the existing settlement snapshot",
      { code: "ALREADY_SHARED" },
    );
  }

  let shareId: Id = crypto.randomUUID();
  while (shareId.toLowerCase() === sourceTx.id.toLowerCase()) {
    shareId = crypto.randomUUID();
  }

  const day = assertIsoDay(String(sourceTx.booked_on).slice(0, 10));
  const sourceTxAmountMinor = assertPgBigInt(
    BigInt(sourceTx.amount_minor),
    "transactions.amount_minor",
  );
  const sourceTxCurrency = normalizeCurrency(sourceTx.currency);

  const amount =
    options.amount !== undefined
      ? resolveValidatedSharedAmount(
          sourceTxAmountMinor,
          sourceTxCurrency,
          options.amount,
        )
      : {
          minor: sourceTxAmountMinor.toString(10),
          currency: sourceTxCurrency,
        };
  const hasCustomAmount = options.amount !== undefined;
  const label = deriveSettlementLabel(
    sourceTx.payee,
    sourceTx.title,
    options.label,
  );

  assertExpectedSettlementPreviewMatches(options.expectedPreview, {
    day,
    amount,
    label,
  });

  const sealedPayloadBytes = encodeSealedPayload({
    v: SEALED_PAYLOAD_VERSION,
    id: shareId,
    day,
    amount,
    label,
  });

  // ALWAYS seal with the workspace `shared` scope DEK — NEVER the sharer's private DEK
  const envelope = await seal(tx, sharedScope, shareId, sealedPayloadBytes, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.nonceGuard ? { nonceGuard: options.nonceGuard } : {}),
  });

  const shareLinkTokenHash = generateShareLinkTokenHash();

  const hasCustomLabel = options.label !== undefined;

  let sharedDocumentId: Id | null = null;
  if (sourceDoc !== null) {
    sharedDocumentId = await copyDocumentToScope(
      tx,
      sourceDoc.id,
      sharedScope,
      {
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.keyring ? { keyring: options.keyring } : {}),
        ...(options.nonceGuard ? { nonceGuard: options.nonceGuard } : {}),
        ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
        ...(options.storageQuotaBudget
          ? { storageQuotaBudget: options.storageQuotaBudget }
          : {}),
        sourceSettlementId: shareId,
        uploadedByUserId: caller.userId,
      },
    );
  }

  try {
    await tx.client.query(
      `INSERT INTO public.shared_settlements (
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         shared_by_user_id,
         day,
         payload_key_id,
         payload_key_version,
         payload_nonce,
         payload_tag,
         payload_ciphertext,
         shared_document_id,
         share_link_token_hash
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::uuid,
         'shared',
         $5::uuid,
         $6::date,
         $7::uuid,
         $8::integer,
         $9::bytea,
         $10::bytea,
         $11::bytea,
         $12::uuid,
         $13::text
       )`,
      [
        shareId,
        sharedScope.workspace_id,
        sharedScope.scope_id,
        sharedScope.owner_user_id,
        caller.userId,
        day,
        envelope.keyId,
        envelope.version,
        Buffer.from(envelope.nonce),
        Buffer.from(envelope.tag),
        Buffer.from(envelope.ciphertext),
        sharedDocumentId,
        shareLinkTokenHash,
      ],
    );

    await tx.client.query(
      `INSERT INTO public.settlement_source_links (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         source_transaction_id,
         shared_settlement_id,
         published_source_revision,
         has_custom_label,
         has_custom_amount,
         include_receipt
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         'private',
         $4::uuid,
         $5::uuid,
         $6::bigint,
         $7::boolean,
         $8::boolean,
         $9::boolean
       )`,
      [
        privateScope.workspace_id,
        privateScope.scope_id,
        privateScope.owner_user_id,
        sourceTx.id,
        shareId,
        sourceTx.revision,
        hasCustomLabel,
        hasCustomAmount,
        sharedDocumentId !== null,
      ],
    );
  } catch (err) {
    if (isPgUniqueViolation(err, "settlement_source_links_ws_scope_tx_unique")) {
      throw new ConflictError(
        "Transaction is already shared; republish or revoke the existing settlement snapshot",
        { code: "ALREADY_SHARED", cause: err },
      );
    }
    if (
      err &&
      typeof err === "object" &&
      (err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "enforce_posted_transaction_link"
    ) {
      throw new ConflictError("Cannot share a voided transaction", {
        code: "TRANSACTION_VOIDED",
        cause: err,
      });
    }
    throw err;
  }

  await scheduleSettlementAudit(tx, options, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SETTLEMENT_SHARE,
    result: "success",
    scope: sharedScope,
  });

  return shareId;
}

/**
 * Explicitly re-publishes a shared settlement snapshot from the sharer's updated
 * private source transaction, sealing a fresh envelope under the workspace shared DEK.
 *
 * Receipt semantics:
 * - `includeReceipt === undefined`: preserves any existing ready receipt attachment.
 * - `includeReceipt === false`: explicitly detaches and revokes any attached receipt.
 * - `includeReceipt === true`: attaches/replaces receipt via `sourceDocumentId`, or
 *   verifies and keeps an existing ready receipt when `sourceDocumentId` is omitted.
 */
export async function republishSharedSettlement(
  tx: Tx,
  shareId: Id,
  includeReceipt?: boolean,
  options: ShareSettlementOptions = {},
): Promise<SharedSettlementItemDto> {
  if (!isUuid(shareId)) {
    throw new ValidationError("Invalid settlement id: expected UUID", {
      code: "INVALID_SETTLEMENT_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  const sharedScope = await resolveSharedScope(tx);
  const privateScope = await resolvePrivateScope(tx);

  const visibleRes = await tx.client.query<{
    id: string;
    shared_by_user_id: string;
  }>(
    `SELECT id, shared_by_user_id
     FROM public.shared_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [sharedScope.workspace_id, sharedScope.scope_id, shareId],
  );
  const visibleRow = visibleRes.rows[0];
  if (!visibleRow) {
    throw new NotFoundError("Shared settlement not found", {
      code: "NOT_FOUND",
    });
  }
  if (
    visibleRow.shared_by_user_id.toLowerCase() !== caller.userId.toLowerCase()
  ) {
    throw new ForbiddenError(
      "Only the member who shared this item can republish it",
      { code: "FORBIDDEN_SETTLEMENT_OWNER" },
    );
  }

  // Acquire row lock under strict rls_update policy (shared_by_user_id = ctx_user_id())
  const sharedRes = await tx.client.query<SharedSettlementDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       shared_by_user_id,
       day::text AS day,
       payload_key_id,
       payload_key_version,
       payload_nonce,
       payload_tag,
       payload_ciphertext,
       shared_document_id,
       share_link_token_hash,
       published_at,
       created_at,
       revision::text AS revision
     FROM public.shared_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
       AND shared_by_user_id = $4::uuid
     FOR UPDATE`,
    [sharedScope.workspace_id, sharedScope.scope_id, shareId, caller.userId],
  );
  const lockedSharedRow = sharedRes.rows[0];
  if (!lockedSharedRow) {
    throw new NotFoundError("Shared settlement not found", {
      code: "NOT_FOUND",
    });
  }

  const linkRes = await tx.client.query<{
    id: string;
    source_transaction_id: string;
    has_custom_label: boolean;
    has_custom_amount: boolean;
  }>(
    `SELECT id, source_transaction_id, has_custom_label, has_custom_amount
     FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND shared_settlement_id = $3::uuid
     FOR UPDATE`,
    [privateScope.workspace_id, privateScope.scope_id, shareId],
  );
  const linkRow = linkRes.rows[0];
  if (!linkRow) {
    throw new NotFoundError("Private source link for settlement not found", {
      code: "NOT_FOUND",
    });
  }

  const sourceTx = await loadPrivateSourceTransaction(
    tx,
    linkRow.source_transaction_id,
    "for_share",
  );

  const day = assertIsoDay(String(sourceTx.booked_on).slice(0, 10));
  const sourceTxAmountMinor = assertPgBigInt(
    BigInt(sourceTx.amount_minor),
    "transactions.amount_minor",
  );
  const sourceTxCurrency = normalizeCurrency(sourceTx.currency);

  // Preserve explicit custom/redacted label AND partial/custom confirmed amount
  // whenever omitted on republish so editing private metadata never silently
  // leaks raw private `payee — title` or the unshared portion of `sourceTx.amount_minor`.
  let existingSnapshot: SharedSettlementItemDto | null = null;
  if (
    (options.label === undefined && linkRow.has_custom_label) ||
    (options.amount === undefined && linkRow.has_custom_amount)
  ) {
    existingSnapshot = await openSettlementRow(
      tx,
      sharedScope,
      lockedSharedRow,
      options,
    );
  }

  const preservedCustomLabel =
    options.label === undefined && linkRow.has_custom_label
      ? existingSnapshot?.label
      : undefined;

  const amount =
    options.amount !== undefined
      ? resolveValidatedSharedAmount(
          sourceTxAmountMinor,
          sourceTxCurrency,
          options.amount,
        )
      : linkRow.has_custom_amount && existingSnapshot
        ? resolveValidatedSharedAmount(sourceTxAmountMinor, sourceTxCurrency, {
            minor: BigInt(existingSnapshot.amount.minor),
            currency: existingSnapshot.amount.currency,
          })
        : {
            minor: sourceTxAmountMinor.toString(10),
            currency: sourceTxCurrency,
          };

  const nextHasCustomLabel =
    linkRow.has_custom_label || options.label !== undefined;
  const nextHasCustomAmount =
    linkRow.has_custom_amount || options.amount !== undefined;

  const label = deriveSettlementLabel(
    sourceTx.payee,
    sourceTx.title,
    options.label ?? preservedCustomLabel,
  );

  assertExpectedSettlementPreviewMatches(options.expectedPreview, {
    day,
    amount,
    label,
  });

  const sealedPayloadBytes = encodeSealedPayload({
    v: SEALED_PAYLOAD_VERSION,
    id: shareId,
    day,
    amount,
    label,
  });

  const envelope = await seal(tx, sharedScope, shareId, sealedPayloadBytes, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.nonceGuard ? { nonceGuard: options.nonceGuard } : {}),
  });

  let nextSharedDocumentId: Id | null = lockedSharedRow.shared_document_id;
  if (includeReceipt === true) {
    if (options.sourceDocumentId !== undefined) {
      const sourceDoc = await loadPrivateSourceDocument(
        tx,
        options.sourceDocumentId,
      );
      let replacedBytes = 0n;
      if (
        options.storageQuotaBudget &&
        lockedSharedRow.shared_document_id !== null
      ) {
        const prevDocRes = await tx.client.query<{ sz: string }>(
          `SELECT COALESCE(cipher_size_bytes, plain_size_bytes, 0::bigint)::text AS sz
           FROM public.documents
           WHERE id = $1::uuid
             AND status <> 'deleted'
             AND deleted_at IS NULL`,
          [lockedSharedRow.shared_document_id],
        );
        replacedBytes = BigInt(prevDocRes.rows[0]?.sz ?? "0");
      }
      nextSharedDocumentId = await copyDocumentToScope(
        tx,
        sourceDoc.id,
        sharedScope,
        {
          ...(options.storage ? { storage: options.storage } : {}),
          ...(options.keyring ? { keyring: options.keyring } : {}),
          ...(options.nonceGuard ? { nonceGuard: options.nonceGuard } : {}),
          ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
          ...(options.storageQuotaBudget
            ? {
                storageQuotaBudget: options.storageQuotaBudget,
                replacedBytes,
              }
            : {}),
          sourceSettlementId: shareId,
          uploadedByUserId: caller.userId,
        },
      );
      if (lockedSharedRow.shared_document_id !== null) {
        await revokeAndDeleteDocument(tx, lockedSharedRow.shared_document_id, {
          ...(options.storage ? { storage: options.storage } : {}),
        });
      }
    } else if (lockedSharedRow.shared_document_id === null) {
      throw new ValidationError(
        "sourceDocumentId is required when includeReceipt is true",
        { code: "SOURCE_DOCUMENT_REQUIRED" },
      );
    } else {
      const existingDoc = await loadReadyDocumentRow(
        tx,
        lockedSharedRow.shared_document_id,
      );
      if (
        !existingDoc ||
        existingDoc.workspace_id !== sharedScope.workspace_id ||
        existingDoc.scope_id !== sharedScope.scope_id
      ) {
        throw new ConflictError(
          "Attached shared receipt is no longer ready; provide sourceDocumentId to re-attach or set includeReceipt: false to detach",
          { code: "SHARED_DOCUMENT_UNAVAILABLE" },
        );
      }
    }
  } else if (includeReceipt === false) {
    if (options.sourceDocumentId !== undefined) {
      throw new ValidationError(
        "sourceDocumentId cannot be provided when includeReceipt is false",
        { code: "VALIDATION_ERROR" },
      );
    }
    if (lockedSharedRow.shared_document_id !== null) {
      await revokeAndDeleteDocument(tx, lockedSharedRow.shared_document_id, {
        ...(options.storage ? { storage: options.storage } : {}),
      });
      nextSharedDocumentId = null;
    }
  } else {
    // includeReceipt omitted: preserve existing receipt attachment if present and still ready
    if (options.sourceDocumentId !== undefined) {
      throw new ValidationError(
        "includeReceipt must be true when providing sourceDocumentId",
        { code: "VALIDATION_ERROR" },
      );
    }
    if (lockedSharedRow.shared_document_id !== null) {
      const existingDoc = await loadReadyDocumentRow(
        tx,
        lockedSharedRow.shared_document_id,
      );
      if (
        !existingDoc ||
        existingDoc.workspace_id !== sharedScope.workspace_id ||
        existingDoc.scope_id !== sharedScope.scope_id
      ) {
        throw new ConflictError(
          "Attached shared receipt is no longer ready; provide sourceDocumentId with includeReceipt: true to re-attach or set includeReceipt: false to detach",
          { code: "SHARED_DOCUMENT_UNAVAILABLE" },
        );
      }
    }
  }

  const updRes = await tx.client.query(
    `UPDATE public.shared_settlements
     SET day = $1::date,
         payload_key_id = $2::uuid,
         payload_key_version = $3::integer,
         payload_nonce = $4::bytea,
         payload_tag = $5::bytea,
         payload_ciphertext = $6::bytea,
         shared_document_id = $7::uuid,
         published_at = now(),
         revision = revision + 1
     WHERE workspace_id = $8::uuid
       AND scope_id = $9::uuid
       AND id = $10::uuid
       AND shared_by_user_id = $11::uuid`,
    [
      day,
      envelope.keyId,
      envelope.version,
      Buffer.from(envelope.nonce),
      Buffer.from(envelope.tag),
      Buffer.from(envelope.ciphertext),
      nextSharedDocumentId,
      sharedScope.workspace_id,
      sharedScope.scope_id,
      shareId,
      caller.userId,
    ],
  );
  if ((updRes.rowCount ?? 0) !== 1) {
    throw new ForbiddenError(
      "Only the member who shared this item can republish it",
      { code: "FORBIDDEN_SETTLEMENT_OWNER" },
    );
  }

  await tx.client.query(
    `UPDATE public.settlement_source_links
     SET published_source_revision = $1::bigint,
         has_custom_label = $2::boolean,
         has_custom_amount = $3::boolean,
         include_receipt = $4::boolean,
         published_at = now(),
         revision = revision + 1
     WHERE id = $5::uuid`,
    [
      sourceTx.revision,
      nextHasCustomLabel,
      nextHasCustomAmount,
      nextSharedDocumentId !== null,
      linkRow.id,
    ],
  );

  await scheduleSettlementAudit(tx, options, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SETTLEMENT_REPUBLISH,
    result: "success",
    scope: sharedScope,
  });

  return {
    amount,
    day,
    id: shareId,
    label,
  };
}

/**
 * Revokes a shared settlement snapshot: queues deletion of any shared copy/link
 * artifact (M2-12 seam), deletes the private source link and the shared projection,
 * invalidates all share links, and writes minimal tamper-evident audit.
 */
export async function unshare(
  tx: Tx,
  shareId: Id,
  options: UnshareSettlementOptions = {},
): Promise<void> {
  if (!isUuid(shareId)) {
    throw new ValidationError("Invalid settlement id: expected UUID", {
      code: "INVALID_SETTLEMENT_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  const sharedScope = await resolveSharedScope(tx);

  const visibleRes = await tx.client.query<{
    id: string;
    shared_by_user_id: string;
  }>(
    `SELECT id, shared_by_user_id
     FROM public.shared_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [sharedScope.workspace_id, sharedScope.scope_id, shareId],
  );

  const visibleRow = visibleRes.rows[0];
  if (!visibleRow) {
    throw new NotFoundError("Shared settlement not found", {
      code: "NOT_FOUND",
    });
  }

  if (
    visibleRow.shared_by_user_id.toLowerCase() !== caller.userId.toLowerCase()
  ) {
    throw new ForbiddenError(
      "Only the member who shared this item can revoke it",
      { code: "FORBIDDEN_SETTLEMENT_OWNER" },
    );
  }

  // Acquire row lock under strict rls_update/rls_delete policy (shared_by_user_id = ctx_user_id())
  const res = await tx.client.query<{
    id: string;
    shared_by_user_id: string;
    shared_document_id: string | null;
    share_link_token_hash: string;
  }>(
    `SELECT id, shared_by_user_id, shared_document_id, share_link_token_hash
     FROM public.shared_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
       AND shared_by_user_id = $4::uuid
     FOR UPDATE`,
    [sharedScope.workspace_id, sharedScope.scope_id, shareId, caller.userId],
  );

  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Shared settlement not found", {
      code: "NOT_FOUND",
    });
  }

  // 1. Immediately revoke & delete any copied shared receipt inside the SAME tx
  //    (bumps document version & marks status='deleted' so active 60s tickets fail 404 BEFORE send,
  //     and schedules post-commit storage object deletion while leaving sharer's private original untouched!)
  if (row.shared_document_id !== null) {
    await revokeAndDeleteDocument(tx, row.shared_document_id, {
      ...(options.storage ? { storage: options.storage } : {}),
    });
  }

  // 2. Queue durable cleanup of any shared copy / attachment / link artifact (M2-12 retry seam)
  const queueInsertRes = await tx.client.query<{ id: string }>(
    `INSERT INTO public.settlement_cleanup_queue (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       revoked_by_user_id,
       shared_settlement_id,
       shared_document_id,
       share_link_token_hash,
       status
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       'shared',
       $4::uuid,
       $5::uuid,
       $6::uuid,
       $7::text,
       'pending'
     )
     ON CONFLICT (workspace_id, shared_settlement_id) DO NOTHING
     RETURNING id`,
    [
      sharedScope.workspace_id,
      sharedScope.scope_id,
      sharedScope.owner_user_id,
      caller.userId,
      row.id,
      row.shared_document_id,
      row.share_link_token_hash,
    ],
  );
  let cleanupRowId = queueInsertRes.rows[0]?.id ?? null;
  if (!cleanupRowId) {
    const existingCleanupRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.settlement_cleanup_queue
       WHERE workspace_id = $1::uuid
         AND shared_settlement_id = $2::uuid
       LIMIT 1`,
      [sharedScope.workspace_id, row.id],
    );
    cleanupRowId = existingCleanupRes.rows[0]?.id ?? null;
  }
  if (cleanupRowId) {
    await enqueue(SETTLEMENT_CLEANUP_JOB_KIND, cleanupRowId, cleanupRowId, {
      tx,
      scope: sharedScope,
      moduleKey: null,
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    });
  }

  // 2. Lock the private source link and its source transaction (FOR SHARE) before deleting
  //    so concurrent import rollback sees a serialized before/after boundary without races.
  const privateLinkRes = await tx.client.query<{
    id: string;
    scope_id: string;
    source_transaction_id: string;
  }>(
    `SELECT id, scope_id, source_transaction_id
     FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid
       AND shared_settlement_id = $2::uuid
       AND visibility = 'private'
       AND owner_user_id = $3::uuid
     FOR UPDATE`,
    [sharedScope.workspace_id, row.id, caller.userId],
  );
  const privateLink = privateLinkRes.rows[0];
  if (privateLink) {
    await tx.client.query(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       FOR SHARE`,
      [
        sharedScope.workspace_id,
        privateLink.scope_id,
        privateLink.source_transaction_id,
      ],
    );
  }

  // Delete the caller's private source link first (ON DELETE RESTRICT on shared_settlements)
  await tx.client.query(
    `DELETE FROM public.settlement_source_links
     WHERE workspace_id = $1::uuid
       AND shared_settlement_id = $2::uuid
       AND visibility = 'private'
       AND owner_user_id = $3::uuid`,
    [sharedScope.workspace_id, row.id, caller.userId],
  );

  // 3. Delete the shared settlement snapshot (invalidates both copy and link immediately)
  const delRes = await tx.client.query(
    `DELETE FROM public.shared_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
       AND shared_by_user_id = $4::uuid`,
    [sharedScope.workspace_id, sharedScope.scope_id, row.id, caller.userId],
  );
  if ((delRes.rowCount ?? 0) !== 1) {
    throw new ForbiddenError(
      "Only the member who shared this item can revoke it",
      { code: "FORBIDDEN_SETTLEMENT_OWNER" },
    );
  }

  // 4. Schedule minimal tamper-evident audit strictly post-commit (zero private payload)
  await scheduleSettlementAudit(tx, options, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SETTLEMENT_REVOKE,
    result: "success",
    scope: sharedScope,
  });
}

/**
 * Reads a single shared settlement snapshot and returns strictly the 4 minimal keys
 * `["amount", "day", "id", "label"]`, or `null` when revoked/missing.
 */
export async function getSharedSettlement(
  tx: Tx,
  shareId: Id,
  options: OpenSettlementOptions = {},
): Promise<SharedSettlementItemDto | null> {
  if (!isUuid(shareId)) {
    throw new ValidationError("Invalid settlement id: expected UUID", {
      code: "INVALID_SETTLEMENT_ID",
    });
  }

  const oursScopeIds = await visibleScopes(tx, "ours");
  if (oursScopeIds.length === 0) {
    return null;
  }

  const sharedScope = await resolveSharedScope(tx);
  const res = await tx.client.query<SharedSettlementDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       shared_by_user_id,
       day::text AS day,
       payload_key_id,
       payload_key_version,
       payload_nonce,
       payload_tag,
       payload_ciphertext,
       shared_document_id,
       share_link_token_hash,
       published_at,
       created_at,
       revision::text AS revision
     FROM public.shared_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND id = $3::uuid
     LIMIT 1`,
    [sharedScope.workspace_id, oursScopeIds, shareId],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return await openSettlementRow(tx, sharedScope, row, options);
}

/**
 * Resolves the active share access handle (and M2-12 attachment slot) for a shared
 * settlement snapshot, returning `null` once revoked.
 */
export async function getSharedSettlementLink(
  tx: Tx,
  shareId: Id,
): Promise<SharedSettlementLinkDto | null> {
  if (!isUuid(shareId)) {
    throw new ValidationError("Invalid settlement id: expected UUID", {
      code: "INVALID_SETTLEMENT_ID",
    });
  }

  const oursScopeIds = await visibleScopes(tx, "ours");
  if (oursScopeIds.length === 0) {
    return null;
  }

  const res = await tx.client.query<{
    id: string;
    shared_document_id: string | null;
  }>(
    `SELECT id, shared_document_id
     FROM public.shared_settlements
     WHERE scope_id = ANY($1::uuid[])
       AND id = $2::uuid
     LIMIT 1`,
    [oursScopeIds, shareId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return buildSettlementLink(row);
}

/**
 * Lists all active minimal 4-key shared settlement snapshots in the workspace's
 * shared scope, plus ONLY the caller's own private source-transaction links (via RLS).
 */
export async function listSharedSettlements(
  tx: Tx,
  options: OpenSettlementOptions = {},
): Promise<ListSharedSettlementsResponseDto> {
  const oursScopeIds = await visibleScopes(tx, "ours");
  const settlements: SharedSettlementItemDto[] = [];

  if (oursScopeIds.length > 0) {
    const sharedScope = await resolveSharedScope(tx);
    const rowsRes = await tx.client.query<SharedSettlementDbRow>(
      `SELECT
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         shared_by_user_id,
         day::text AS day,
         payload_key_id,
         payload_key_version,
         payload_nonce,
         payload_tag,
         payload_ciphertext,
         shared_document_id,
         share_link_token_hash,
         published_at,
         created_at,
         revision::text AS revision
       FROM public.shared_settlements
       WHERE workspace_id = $1::uuid
         AND scope_id = ANY($2::uuid[])
       ORDER BY day DESC, created_at DESC, id DESC`,
      [sharedScope.workspace_id, oursScopeIds],
    );

    for (const row of rowsRes.rows) {
      settlements.push(await openSettlementRow(tx, sharedScope, row, options));
    }
  }

  const mineScopeIds = await visibleScopes(tx, "mine");
  const myLinks: MySettlementLinkDto[] = [];

  if (mineScopeIds.length > 0) {
    const linksRes = await tx.client.query<MySourceLinkJoinRow>(
      `SELECT
         l.shared_settlement_id,
         l.source_transaction_id,
         l.published_source_revision::text AS published_source_revision,
         l.published_at,
         t.revision::text AS current_source_revision,
         t.status AS current_source_status
       FROM public.settlement_source_links AS l
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = l.workspace_id
        AND t.scope_id = l.scope_id
        AND t.id = l.source_transaction_id
       WHERE l.scope_id = ANY($1::uuid[])
         AND l.visibility = 'private'
         AND l.owner_user_id = app_rls.ctx_user_id()
       ORDER BY l.published_at DESC, l.id DESC`,
      [mineScopeIds],
    );

    for (const row of linksRes.rows) {
      const sourceDeleted = row.current_source_revision === null;
      const sourceVoided = row.current_source_status === "voided";
      const outdated =
        sourceDeleted ||
        sourceVoided ||
        BigInt(row.current_source_revision!) !==
          BigInt(row.published_source_revision);

      myLinks.push({
        shareId: row.shared_settlement_id,
        sourceTransactionId: row.source_transaction_id,
        publishedSourceRevision: BigInt(row.published_source_revision).toString(
          10,
        ),
        currentSourceRevision:
          row.current_source_revision !== null
            ? BigInt(row.current_source_revision).toString(10)
            : null,
        sourceVoided,
        sourceDeleted,
        outdated,
        publishedAt: toIsoInstant(row.published_at),
      });
    }
  }

  return {
    settlements,
    myLinks,
  };
}

/**
 * Worker reconciliation helper for `public.settlement_cleanup_queue`:
 * idempotently deletes any remaining encrypted storage object referenced by
 * `shared_document_id` and marks the queue item `completed` (or records error).
 */
export async function processSettlementCleanupQueue(
  tx: Tx,
  options: { readonly storage?: DocumentStorageBackend; readonly limit?: number } = {},
): Promise<number> {
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 50)));
  const storage = resolveDocumentStorageBackend(options.storage);
  const pendingRes = await tx.client.query<{
    id: string;
    shared_document_id: string | null;
  }>(
    `SELECT id, shared_document_id
     FROM public.settlement_cleanup_queue
     WHERE status = 'pending'
     ORDER BY queued_at ASC, id ASC
     LIMIT $1::integer
     FOR UPDATE SKIP LOCKED`,
    [limit],
  );

  let processed = 0;
  for (const item of pendingRes.rows) {
    try {
      if (item.shared_document_id !== null) {
        const docRes = await tx.client.query<{
          storage_backend: "disk" | "s3";
          storage_key: string;
        }>(
          `SELECT storage_backend, storage_key
           FROM public.documents
           WHERE id = $1::uuid
           LIMIT 1`,
          [item.shared_document_id],
        );
        const docRow = docRes.rows[0];
        if (docRow) {
          if (docRow.storage_backend !== storage.backend) {
            throw new Error(
              `Storage backend mismatch: document requires '${docRow.storage_backend}' backend, worker configured with '${storage.backend}'`,
            );
          }
          await storage.deleteObject(docRow.storage_key);
        }
      }
      await tx.client.query(
        `UPDATE public.settlement_cleanup_queue
         SET status = 'completed',
             attempts = attempts + 1,
             last_error = NULL,
             processed_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [item.id],
      );
      processed += 1;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message.slice(0, 480) : "Cleanup failed";
      await tx.client.query(
        `UPDATE public.settlement_cleanup_queue
         SET attempts = attempts + 1,
             last_error = $2::text,
             revision = revision + 1
         WHERE id = $1::uuid`,
        [item.id, msg],
      );
    }
  }
  return processed;
}

interface PreparedSettlementCleanup {
  readonly cleanupId: Id;
  readonly alreadyCompleted: boolean;
}

export function createSettlementCleanupJobHandler(
  options: { readonly storage?: DocumentStorageBackend } = {},
): JobHandler<PreparedSettlementCleanup> {
  return {
    moduleKey: null,
    allowedRoles: ["owner", "member"],
    prepare: async (exec) => {
      const storage = resolveDocumentStorageBackend(options.storage);
      const target = await withScope(
        exec.ctx,
        async (tx) => {
          const itemRes = await tx.client.query<{
            id: string;
            status: string;
            shared_document_id: string | null;
          }>(
            `SELECT id, status, shared_document_id
             FROM public.settlement_cleanup_queue
             WHERE id = $1::uuid
             LIMIT 1`,
            [exec.resourceId],
          );
          const item = itemRes.rows[0];
          if (!item || item.status === "completed") {
            return { alreadyCompleted: true as const, doc: null };
          }
          if (item.shared_document_id === null) {
            return { alreadyCompleted: false as const, doc: null };
          }
          const docRes = await tx.client.query<{
            storage_backend: "disk" | "s3";
            storage_key: string;
          }>(
            `SELECT storage_backend, storage_key
             FROM public.documents
             WHERE id = $1::uuid
             LIMIT 1`,
            [item.shared_document_id],
          );
          return {
            alreadyCompleted: false as const,
            doc: docRes.rows[0] ?? null,
          };
        },
        {
          pool: exec.pool,
          role: "tresorium_worker",
          expectedEpoch: exec.actorEpoch,
        },
      );

      if (target.alreadyCompleted) {
        return { cleanupId: exec.resourceId, alreadyCompleted: true };
      }

      if (target.doc !== null) {
        try {
          if (target.doc.storage_backend !== storage.backend) {
            throw new Error(
              `Storage backend mismatch: document requires '${target.doc.storage_backend}' backend, worker configured with '${storage.backend}'`,
            );
          }
          await storage.deleteObject(target.doc.storage_key);
        } catch (err) {
          const msg =
            err instanceof Error ? err.message.slice(0, 480) : "Cleanup failed";
          await withScope(
            exec.ctx,
            async (tx) => {
              await tx.client.query(
                `UPDATE public.settlement_cleanup_queue
                 SET attempts = attempts + 1,
                     last_error = $2::text,
                     revision = revision + 1
                 WHERE id = $1::uuid
                   AND status = 'pending'`,
                [exec.resourceId, msg],
              );
            },
            {
              pool: exec.pool,
              role: "tresorium_worker",
              expectedEpoch: exec.actorEpoch,
            },
          ).catch(() => undefined);
          throw err;
        }
      }

      return { cleanupId: exec.resourceId, alreadyCompleted: false };
    },
    commit: async (tx, _exec, prepared) => {
      if (prepared.alreadyCompleted) {
        return;
      }
      await tx.client.query(
        `UPDATE public.settlement_cleanup_queue
         SET status = 'completed',
             attempts = attempts + 1,
             last_error = NULL,
             processed_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid
           AND status = 'pending'`,
        [prepared.cleanupId],
      );
    },
  };
}

export function registerSettlementRoutes(
  app: FastifyInstance,
  options: RegisterSettlementRoutesOptions = {},
): void {
  const previousCleanupHandler = getJobHandler(SETTLEMENT_CLEANUP_JOB_KIND);
  const cleanupHandler = createSettlementCleanupJobHandler({
    ...(options.storage ? { storage: options.storage } : {}),
  });
  const unregisterCleanupHandler = registerJobHandler(
    SETTLEMENT_CLEANUP_JOB_KIND,
    cleanupHandler,
  );
  app.addHook("onClose", async () => {
    unregisterCleanupHandler();
    if (previousCleanupHandler && !getJobHandler(SETTLEMENT_CLEANUP_JOB_KIND)) {
      registerJobHandler(SETTLEMENT_CLEANUP_JOB_KIND, previousCleanupHandler);
    }
  });

  const vaultOpts: SettlementVaultOptions = options.keyring
    ? { keyring: options.keyring }
    : {};
  const storageOpts = {
    ...(options.storage ? { storage: options.storage } : {}),
    ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
  };

  const buildAuditOpts = (request: FastifyRequest): SettlementAuditOptions => ({
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...getRequestAuditMeta(request),
  });

  registerV1Route(app, {
    method: "GET",
    path: "/settlements",
    scope: "read:transactions",
    idempotent: false,
    summary:
      "List minimal shared settlement snapshots and caller's own private source links (always available for revocation visibility)",
    tags: ["household", "settlements"],
    responseSchema: ListSharedSettlementsResponseSchema,
    handler: async ({ withScope: runScoped }) => {
      const data = await runScoped((tx) =>
        listSharedSettlements(tx, vaultOpts),
      );
      return {
        statusCode: 200,
        body: data,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/settlements/preview",
    scope: "write:transactions",
    moduleKey: "household",
    idempotent: false,
    summary:
      "Preview the exact minimal 4-field shared settlement snapshot for a single private transaction before publishing",
    tags: ["household", "settlements"],
    bodySchema: PreviewSettlementBodySchema,
    responseSchema: PreviewSettlementResponseSchema,
    handler: async ({ body, withScope: runScoped }) => {
      const result = await runScoped((tx) =>
        previewShare(tx, body.transactionId, body.includeReceipt ?? false, {
          ...vaultOpts,
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.sourceDocumentId !== undefined
            ? { sourceDocumentId: body.sourceDocumentId }
            : {}),
        }),
      );
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/settlements",
    scope: "write:transactions",
    moduleKey: "household",
    idempotent: true,
    acquireStorageQuotaLock: ({ body }) => body.includeReceipt === true,
    summary:
      "Publish a minimal 4-field shared settlement snapshot with a brand-new UUID sealed under the workspace shared DEK",
    tags: ["household", "settlements"],
    bodySchema: CreateSettlementBodySchema,
    responseSchema: CreateSettlementResponseSchema,
    handler: async ({ request, body, tx, storageQuotaBudget }) => {
      const expectedPreview = parseExpectedSettlementPreviewHeader(request);
      const shareId = await share(
        tx!,
        body.transactionId,
        body.includeReceipt ?? false,
        {
          ...vaultOpts,
          ...storageOpts,
          ...buildAuditOpts(request),
          ...(storageQuotaBudget ? { storageQuotaBudget } : {}),
          ...(expectedPreview ? { expectedPreview } : {}),
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.sourceDocumentId !== undefined
            ? { sourceDocumentId: body.sourceDocumentId }
            : {}),
        },
      );
      const settlement = await getSharedSettlement(tx!, shareId, vaultOpts);
      const link = await getSharedSettlementLink(tx!, shareId);
      if (!settlement || !link) {
        throw new NotFoundError("Shared settlement not found after creation", {
          code: "NOT_FOUND",
        });
      }
      const response: CreateSettlementResponseDto = {
        settlement,
        link,
      };
      return {
        statusCode: 201,
        body: response,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/settlements/:id",
    scope: "read:transactions",
    idempotent: false,
    summary:
      "Read a single minimal 4-field shared settlement snapshot (returns 404 after revocation)",
    tags: ["household", "settlements"],
    paramsSchema: SettlementIdParamsSchema,
    responseSchema: SharedSettlementResponseSchema,
    handler: async ({ params, withScope: runScoped }) => {
      const settlement = await runScoped((tx) =>
        getSharedSettlement(tx, params.id, vaultOpts),
      );
      if (!settlement) {
        throw new NotFoundError("Shared settlement not found", {
          code: "NOT_FOUND",
        });
      }
      return {
        statusCode: 200,
        body: { settlement },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/settlements/:id/link",
    scope: "read:transactions",
    idempotent: false,
    summary:
      "Resolve the share access handle and M2-12 attachment slot for a shared settlement snapshot (returns 404 after revocation)",
    tags: ["household", "settlements"],
    paramsSchema: SettlementIdParamsSchema,
    responseSchema: SharedSettlementLinkResponseSchema,
    handler: async ({ params, withScope: runScoped }) => {
      const link = await runScoped((tx) =>
        getSharedSettlementLink(tx, params.id),
      );
      if (!link) {
        throw new NotFoundError("Shared settlement link not found", {
          code: "NOT_FOUND",
        });
      }
      return {
        statusCode: 200,
        body: { link },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/settlements/:id/republish",
    scope: "write:transactions",
    moduleKey: "household",
    idempotent: true,
    acquireStorageQuotaLock: ({ body }) =>
      body.includeReceipt === true && body.sourceDocumentId !== undefined,
    summary:
      "Explicitly re-publish an updated minimal shared settlement snapshot from the sharer's original private transaction",
    tags: ["household", "settlements"],
    paramsSchema: SettlementIdParamsSchema,
    bodySchema: RepublishSettlementBodySchema,
    responseSchema: SharedSettlementResponseSchema,
    handler: async ({ request, params, body, tx, storageQuotaBudget }) => {
      const expectedPreview = parseExpectedSettlementPreviewHeader(request);
      const settlement = await republishSharedSettlement(
        tx!,
        params.id,
        body.includeReceipt,
        {
          ...vaultOpts,
          ...storageOpts,
          ...buildAuditOpts(request),
          ...(storageQuotaBudget ? { storageQuotaBudget } : {}),
          ...(expectedPreview ? { expectedPreview } : {}),
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.sourceDocumentId !== undefined
            ? { sourceDocumentId: body.sourceDocumentId }
            : {}),
        },
      );
      return {
        statusCode: 200,
        body: { settlement },
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/settlements/:id",
    scope: "write:transactions",
    capability: "consent_revocation",
    idempotent: true,
    summary:
      "Revoke a shared settlement snapshot, invalidate links, queue copy cleanup, and record minimal audit (always available even when household module is disabled)",
    tags: ["household", "settlements"],
    paramsSchema: SettlementIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, params, tx }) => {
      await unshare(tx!, params.id, {
        ...buildAuditOpts(request),
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.getJobRuntime ? { runtime: options.getJobRuntime() } : {}),
      });
      return {
        statusCode: 204,
      };
    },
  });
}
