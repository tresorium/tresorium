import {
  type DeleteAccountResponseDto,
  DeleteAccountResponseSchema,
  type OperatorDeleteAccountResponseDto,
} from "@tresorium/contracts";
import {
  ConflictError,
  type Ctx,
  DomainError,
  type Id,
  isUuid,
  NotFoundError,
} from "@tresorium/core";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  authorizeAccountSession,
  CSRF_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  WORKSPACE_COOKIE_NAME,
} from "./access.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  appendSetCookie,
  getAuthRuntime,
  requireFreshSession,
} from "./auth.js";
import {
  type BootstrapDb,
  completePendingStorageDelete,
  failPendingStorageDelete,
  listDuePendingStorageDeletes,
  withBootstrapTx,
} from "./bootstrap.js";
import {
  type DocumentStorageBackend,
  DocumentStorageError,
  resolveDocumentStorageBackend,
} from "./documents/store.js";
import { registerV1CustomRouteMetadata } from "./routes.js";

const SESSION_COOKIE_PLAIN = "better-auth.session_token";
const SESSION_COOKIE_SECURE = "__Secure-better-auth.session_token";

export interface AccountDeletionDeps {
  readonly bootstrapDb?: BootstrapDb;
  readonly storage?: DocumentStorageBackend;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly now?: () => Date;
  readonly logger?: FastifyBaseLogger;
}

export interface RegisterAccountDeletionRoutesOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly documentStorage?: DocumentStorageBackend;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly secureCookies?: boolean;
  readonly now?: () => string;
}

interface SelfDeleteRow {
  status: string;
  blocking_workspace_ids: string[] | null;
  deleted_workspace_ids: string[] | null;
  departed_workspace_ids: string[] | null;
  storage_keys: string[] | null;
}

interface OperatorDeleteRow {
  status: string;
  deleted_workspace_ids: string[] | null;
  departed_workspace_ids: string[] | null;
  deleted_user_ids: string[] | null;
  storage_keys: string[] | null;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isMissingStorageObjectError(err: unknown): boolean {
  if (isErrnoCode(err, "ENOENT")) return true;
  if (err instanceof DocumentStorageError) {
    if (err.code === "STORAGE_OBJECT_NOT_FOUND") return true;
    // Disk storage root directory may not exist yet if no real files were written to disk
    if (err.code === "STORAGE_READ_FAILED" && isErrnoCode(err.cause, "ENOENT")) {
      return true;
    }
  }
  return false;
}

function sanitizeStorageDeleteError(err: unknown): string {
  const raw =
    err instanceof DocumentStorageError
      ? `${err.code}: ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err ?? "storage_delete_failed");
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 500) : "storage_delete_failed";
}

export interface DrainPendingStorageDeletesOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly storage?: DocumentStorageBackend;
  readonly storageKeys?: readonly string[];
  readonly limit?: number;
  readonly now?: Date;
  readonly logger?: {
    warn?: (obj: unknown, msg?: string) => void;
    error?: (obj: unknown, msg?: string) => void;
  };
}

export interface DrainPendingStorageDeletesResult {
  readonly processed: number;
  readonly deleted: number;
  readonly alreadyMissing: number;
  readonly failed: number;
}

/**
 * Drains due rows from `public.pending_storage_deletes`:
 * - On successful unlink or missing-object (`ENOENT` / `STORAGE_OBJECT_NOT_FOUND`),
 *   removes the queue row permanently.
 * - On storage failure or unavailable backend, increments `attempts`, stores a
 *   sanitized error string, and schedules exponential backoff (`next_attempt_at`).
 */
export async function drainPendingStorageDeletes(
  options: DrainPendingStorageDeletesOptions = {},
): Promise<DrainPendingStorageDeletesResult> {
  if (options.storageKeys && options.storageKeys.length === 0) {
    return { processed: 0, deleted: 0, alreadyMissing: 0, failed: 0 };
  }

  const now = options.now ?? new Date();
  const pendingRows = await listDuePendingStorageDeletes({
    ...(options.bootstrapDb ? { db: options.bootstrapDb } : {}),
    ...(options.storageKeys ? { storageKeys: options.storageKeys } : {}),
    limit: options.limit ?? 100,
    now,
  });

  if (pendingRows.length === 0) {
    return { processed: 0, deleted: 0, alreadyMissing: 0, failed: 0 };
  }

  let storage: DocumentStorageBackend;
  try {
    storage = resolveDocumentStorageBackend(options.storage);
  } catch (err) {
    const errMsg = sanitizeStorageDeleteError(err);
    options.logger?.warn?.(
      { count: pendingRows.length },
      "Document storage backend unavailable while draining pending GDPR file deletions",
    );
    for (const item of pendingRows) {
      await failPendingStorageDelete(
        { id: item.id, error: errMsg, now },
        options.bootstrapDb,
      ).catch(() => undefined);
    }
    return {
      processed: pendingRows.length,
      deleted: 0,
      alreadyMissing: 0,
      failed: pendingRows.length,
    };
  }

  let deleted = 0;
  let alreadyMissing = 0;
  let failed = 0;

  for (const item of pendingRows) {
    const key = item.storageKey.trim();
    if (key.length === 0) {
      await completePendingStorageDelete(item.id, options.bootstrapDb).catch(
        () => undefined,
      );
      alreadyMissing += 1;
      continue;
    }
    try {
      await storage.deleteObject(key);
      await completePendingStorageDelete(item.id, options.bootstrapDb);
      deleted += 1;
    } catch (err) {
      if (isMissingStorageObjectError(err)) {
        await completePendingStorageDelete(item.id, options.bootstrapDb).catch(
          () => undefined,
        );
        alreadyMissing += 1;
        continue;
      }
      failed += 1;
      const errMsg = sanitizeStorageDeleteError(err);
      await failPendingStorageDelete(
        { id: item.id, error: errMsg, now },
        options.bootstrapDb,
      ).catch(() => undefined);
      options.logger?.error?.(
        { err, pendingId: item.id, attempts: item.attempts + 1 },
        "Failed to unlink encrypted document object after GDPR DB commit; scheduled retry",
      );
    }
  }

  return {
    processed: pendingRows.length,
    deleted,
    alreadyMissing,
    failed,
  };
}

async function recordAccountDeletionAudit(
  deps: AccountDeletionDeps,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
  },
): Promise<void> {
  if (deps.auditEnabled === false) return;
  try {
    const at = (deps.now ? deps.now() : new Date()).toISOString();
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: sanitizeAuditIp(deps.ip),
        userAgent: sanitizeAuditUserAgent(deps.userAgent),
        at,
      },
      deps.auditDb ? { db: deps.auditDb } : {},
    );
  } catch (err) {
    deps.logger?.error(
      { err, action: params.action },
      "Failed to write GDPR account deletion audit event",
    );
  }
}

function extractRequestMeta(request: FastifyRequest): {
  readonly ip: string | null;
  readonly userAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    ip: sanitizeAuditIp(request.ip),
    userAgent: sanitizeAuditUserAgent(userAgent),
  };
}

function isRequestSecure(
  request: FastifyRequest,
  secureCookies?: boolean,
): boolean {
  if (secureCookies !== undefined) return secureCookies;
  const proto = request.protocol?.toLowerCase();
  return proto === "https";
}

function formatClearCookie(
  name: string,
  options: { readonly httpOnly: boolean; readonly secure: boolean },
): string {
  const parts = [
    `${name}=`,
    "Path=/",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "SameSite=Lax",
  ];
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearAccountAuthCookies(
  request: FastifyRequest,
  reply: FastifyReply,
  secureCookies?: boolean,
): void {
  const secure = isRequestSecure(request, secureCookies);
  appendSetCookie(
    reply,
    formatClearCookie(SESSION_COOKIE_PLAIN, { httpOnly: true, secure }),
  );
  appendSetCookie(
    reply,
    formatClearCookie(SESSION_COOKIE_SECURE, { httpOnly: true, secure: true }),
  );
  appendSetCookie(
    reply,
    formatClearCookie(REFRESH_COOKIE_NAME, { httpOnly: true, secure }),
  );
  appendSetCookie(
    reply,
    formatClearCookie(CSRF_COOKIE_NAME, { httpOnly: false, secure }),
  );
  appendSetCookie(
    reply,
    formatClearCookie(WORKSPACE_COOKIE_NAME, { httpOnly: true, secure }),
  );
}

/**
 * Self-service GDPR hard-deletion (`DELETE /api/v1/account`):
 * - Atomically checks shared household sole-owner invariant (`409 OWNERSHIP_TRANSFER_REQUIRED`)
 *   before touching a single DB row or disk file.
 * - Purges private data & departs shared workspaces where other active members remain.
 * - Hard-deletes all solo/owned workspaces, `account_entitlements`, `pending_signup_metadata`,
 *   and `auth.*` rows for `ctx.user_id`.
 * - Preserves `public.audit_events` hash chain and `public.entitlement_hook_events`.
 * - Unlinks collected encrypted document objects strictly AFTER Postgres COMMIT.
 */
export async function deleteSelfAccount(
  ctx: Pick<Ctx, "user_id">,
  deps: AccountDeletionDeps = {},
): Promise<DeleteAccountResponseDto> {
  if (!ctx || !isUuid(ctx.user_id)) {
    throw new DomainError("Invalid user context for account deletion", {
      statusCode: 400,
      code: "INVALID_USER_ID",
    });
  }

  const row = await withBootstrapTx(deps.bootstrapDb, async (client) => {
    const res = await client.query<SelfDeleteRow>(
      `SELECT
         status,
         blocking_workspace_ids::text[] AS blocking_workspace_ids,
         deleted_workspace_ids::text[] AS deleted_workspace_ids,
         departed_workspace_ids::text[] AS departed_workspace_ids,
         storage_keys
       FROM app_bootstrap.hard_delete_self_account($1::uuid)`,
      [ctx.user_id],
    );
    return res.rows[0] ?? null;
  });

  if (!row || row.status === "not_found") {
    throw new NotFoundError("Account not found", {
      code: "ACCOUNT_NOT_FOUND",
    });
  }

  if (row.status === "ownership_transfer_required") {
    await recordAccountDeletionAudit(deps, {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.ACCOUNT_DELETE,
      result: "denied",
    });
    throw new ConflictError(
      "Transfer ownership of shared household workspaces before deleting your account",
      {
        code: "OWNERSHIP_TRANSFER_REQUIRED",
        details: {
          workspaceIds: row.blocking_workspace_ids ?? [],
        },
      },
    );
  }

  // DB transaction is committed (and storage_keys durably enqueued in pending_storage_deletes)
  // — record success audit FIRST, then attempt best-effort immediate storage drain.
  // Post-commit drain errors must never fail the deletion response or skip audit because
  // the periodic pg-boss schedule will drain remaining rows from pending_storage_deletes.
  await recordAccountDeletionAudit(deps, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.ACCOUNT_DELETE,
    result: "success",
  });

  const storageKeys = row.storage_keys ?? [];
  let deletedDocumentObjects = 0;
  try {
    const drainResult = await drainPendingStorageDeletes({
      ...(deps.bootstrapDb ? { bootstrapDb: deps.bootstrapDb } : {}),
      ...(deps.storage ? { storage: deps.storage } : {}),
      storageKeys,
      ...(deps.now ? { now: deps.now() } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
    deletedDocumentObjects = drainResult.deleted;
  } catch (err) {
    deps.logger?.warn?.(
      {
        err,
        userId: ctx.user_id,
        pendingStorageKeyCount: storageKeys.length,
      },
      "Immediate post-commit GDPR storage delete drain failed; background retry schedule will drain queued objects",
    );
  }

  return {
    deleted: true,
    userId: ctx.user_id,
    deletedWorkspaceIds: row.deleted_workspace_ids ?? [],
    departedWorkspaceIds: row.departed_workspace_ids ?? [],
    deletedDocumentObjects,
  };
}

/**
 * Operator GDPR hard-deletion (`DELETE /api/v1/operator/accounts/:userId`):
 * - Hard-deletes all workspaces owned by `ownerUserId`, departs any other workspaces
 *   where `ownerUserId` was a member, removes `account_entitlements` (freeing the slot
 *   in `usedAccounts`), deletes `ownerUserId`'s `auth."user"` and any orphaned household
 *   members with zero remaining memberships/workspaces/entitlements elsewhere.
 * - Preserves `public.entitlement_hook_events` tombstones and `public.audit_events` chain.
 * - Unlinks collected encrypted document objects strictly AFTER Postgres COMMIT.
 */
export async function hardDeleteAccountForOperator(
  ownerUserId: Id,
  deps: AccountDeletionDeps = {},
): Promise<OperatorDeleteAccountResponseDto> {
  if (!isUuid(ownerUserId)) {
    throw new DomainError("Invalid operator target userId (UUID required)", {
      statusCode: 400,
      code: "INVALID_OPERATOR_USER_ID",
    });
  }

  const row = await withBootstrapTx(deps.bootstrapDb, async (client) => {
    const res = await client.query<OperatorDeleteRow>(
      `SELECT
         status,
         deleted_workspace_ids::text[] AS deleted_workspace_ids,
         departed_workspace_ids::text[] AS departed_workspace_ids,
         deleted_user_ids::text[] AS deleted_user_ids,
         storage_keys
       FROM app_bootstrap.hard_delete_operator_account($1::uuid)`,
      [ownerUserId],
    );
    return res.rows[0] ?? null;
  });

  if (!row || row.status === "not_found") {
    throw new NotFoundError("Account not found", {
      code: "ACCOUNT_NOT_FOUND",
    });
  }

  // DB transaction is committed (and storage_keys durably enqueued in pending_storage_deletes)
  // — record success audit FIRST, then attempt best-effort immediate storage drain.
  // Post-commit drain errors must never fail the deletion response or skip audit because
  // the periodic pg-boss schedule will drain remaining rows from pending_storage_deletes.
  await recordAccountDeletionAudit(deps, {
    actor: ownerUserId,
    action: AUDIT_ACTIONS.OPERATOR_ACCOUNT_DELETE,
    result: "success",
  });

  const storageKeys = row.storage_keys ?? [];
  let deletedDocumentObjects = 0;
  try {
    const drainResult = await drainPendingStorageDeletes({
      ...(deps.bootstrapDb ? { bootstrapDb: deps.bootstrapDb } : {}),
      ...(deps.storage ? { storage: deps.storage } : {}),
      storageKeys,
      ...(deps.now ? { now: deps.now() } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
    deletedDocumentObjects = drainResult.deleted;
  } catch (err) {
    deps.logger?.warn?.(
      {
        err,
        ownerUserId,
        pendingStorageKeyCount: storageKeys.length,
      },
      "Immediate post-commit operator GDPR storage delete drain failed; background retry schedule will drain queued objects",
    );
  }

  return {
    deleted: true,
    userId: ownerUserId,
    deletedWorkspaceIds: row.deleted_workspace_ids ?? [],
    departedWorkspaceIds: row.departed_workspace_ids ?? [],
    deletedUserIds: row.deleted_user_ids ?? [],
    deletedDocumentObjects,
  };
}

export function registerAccountDeletionRoutes(
  app: FastifyInstance,
  options: RegisterAccountDeletionRoutesOptions = {},
): void {
  const resolveBootstrapDb = (): BootstrapDb | undefined =>
    options.bootstrapDb ?? getAuthRuntime(app)?.bootstrapDb;
  const resolveAuditDb = (): AuditDb | undefined =>
    options.auditDb ?? getAuthRuntime(app)?.auditDb;
  const resolveSecureCookies = (): boolean | undefined =>
    options.secureCookies ?? getAuthRuntime(app)?.secureCookies;

  const summary =
    "Hard-delete the caller's account, owned workspaces, private household data, and encrypted documents (GDPR; requires fresh re-authentication; preserves append-only audit chain)";

  // Register account-scoped DELETE /api/v1/account directly (WITHOUT requiring an active
  // workspace membership in authorize()) so invited-only members removed from their last
  // household can still self-delete cleanly.
  registerV1CustomRouteMetadata(app, {
    method: "DELETE",
    path: "/account",
    fullPath: "/api/v1/account",
    scope: "read:workspace",
    authMode: "session_only",
    idempotent: false,
    summary,
    tags: ["workspace"],
    responseSchema: DeleteAccountResponseSchema,
  });

  app.delete(
    "/api/v1/account",
    {
      config: {
        v1OpenApi: {
          method: "DELETE",
          fullPath: "/api/v1/account",
          scope: "read:workspace",
          authMode: "session_only",
          idempotent: false,
          summary,
          tags: ["workspace"],
          responseSchema: DeleteAccountResponseSchema,
          responseContentType: "application/json",
        },
      },
    },
    async (request, reply) => {
      reply.header("x-request-id", request.id);
      reply.header("cache-control", "no-store");

      const { userId } = await authorizeAccountSession(request);
      const authRuntime = getAuthRuntime(app) ?? undefined;
      await requireFreshSession(request, {
        ...(authRuntime ? { runtime: authRuntime } : {}),
        expectedUserId: userId,
        auditAction: AUDIT_ACTIONS.ACCOUNT_DELETE,
      });

      const meta = extractRequestMeta(request);
      const result = await deleteSelfAccount(
        { user_id: userId },
        {
          ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
          ...(options.documentStorage
            ? { storage: options.documentStorage }
            : {}),
          ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ...(options.now ? { now: () => new Date(options.now!()) } : {}),
          logger: request.log,
          ...meta,
        },
      );

      clearAccountAuthCookies(request, reply, resolveSecureCookies());
      reply.header("cache-control", "no-store");

      return reply.code(200).send(DeleteAccountResponseSchema.parse(result));
    },
  );
}
