import crypto from "node:crypto";
import type { Readable } from "node:stream";
import {
  API_PREFIX,
  DocumentIdParamsSchema,
  type DocumentResponseDto,
  DocumentResponseSchema,
  type DocumentSummaryDto,
  type DocumentTicketResponseDto,
  DocumentTicketResponseSchema,
  DownloadDocumentQuerySchema,
  ListDocumentsQuerySchema,
  type ListDocumentsResponseDto,
  ListDocumentsResponseSchema,
  NoContentResponseSchema,
  SanitizeDocumentFieldsSchema,
  validateInput,
  validateOutput,
  z,
} from "@tresorium/contracts";
import {
  assertNoForbiddenCardKeys,
  ConflictError,
  type Ctx,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  NotFoundError,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type ScopeDb, withScope } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { decodeProtectedHeader, jwtVerify, SignJWT } from "jose";
import { authorize } from "../access.js";
import { resolveTargetScope } from "../accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import {
  assertWorkspaceWritable,
  withStorageQuotaLock,
} from "../entitlements.js";
import {
  getV1RuntimeContext,
  registerV1CustomRouteMetadata,
  registerV1Route,
} from "../routes.js";
import {
  deriveDocumentTicketSigningKey,
  deriveDocumentTicketVerificationKeys,
  type KekKeyring,
} from "../vault.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  readActiveMembershipEpoch,
  rejectForeignScopeOverride,
  visibleScopes,
} from "../visibility.js";
import { parseDocumentMultipartUpload } from "./ingest.js";
import {
  type DocumentDbRow,
  type DocumentStorageBackend,
  loadReadyDocumentRow,
  mapDocumentRowToSummary,
  type PreparedDocumentDecryption,
  put,
  resolveDocumentStorageBackend,
  revokeAndDeleteDocument,
  unwrapDocumentFileKey,
  verifyAndPrepareDocumentDecryption,
} from "./store.js";

export const DOCUMENT_TICKET_TTL_SECONDS = 60 as const;
export const DOCUMENT_TICKET_AUDIENCE = "tresorium:document-download" as const;
const MAX_TICKET_LENGTH = 4096;

export interface DocumentAuthContext extends Ctx {
  readonly epoch?: bigint | string | number;
}

export interface IssueTicketOptions {
  readonly pool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly masterSecret?: Uint8Array | string;
  readonly ttlSeconds?: number;
  readonly now?: Date;
}

export interface DownloadDocumentOptions {
  readonly pool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly masterSecret?: Uint8Array | string;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly expectedDocumentId?: Id;
  readonly now?: Date;
  /**
   * Optional hook invoked strictly AFTER Pass 1 GCM verification completes and
   * BEFORE the live pre-send DB revocation check and Pass 2 streaming begin
   * (enables deterministic pre-send revocation race tests).
   */
  readonly onBeforeSend?: (documentId: Id) => Promise<void> | void;
}

export interface RegisterDocumentRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly onBeforeSend?: (documentId: Id) => Promise<void> | void;
}

interface VerifiedTicketClaims {
  readonly sub: Id;
  readonly wid: Id;
  readonly sid: Id;
  readonly did: Id;
  readonly ep: bigint;
  readonly ver: number;
  readonly jti: string;
}

function normalizeOptionalEpoch(
  raw: bigint | string | number | undefined,
): bigint | undefined {
  if (raw === undefined) return undefined;
  let value: bigint;
  if (typeof raw === "bigint") {
    value = raw;
  } else if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
    }
    value = BigInt(raw);
  } else if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw.trim())) {
    value = BigInt(raw.trim());
  } else {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  if (value < 1n) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  return value;
}

function assertValidAuthContext(ctx: DocumentAuthContext): {
  readonly workspace_id: Id;
  readonly user_id: Id;
  readonly role: Ctx["role"];
  readonly expectedEpoch?: bigint;
} {
  if (
    !ctx ||
    !isUuid(ctx.workspace_id) ||
    !isUuid(ctx.user_id) ||
    !isRole(ctx.role)
  ) {
    throw new ForbiddenError("Invalid workspace scope context", {
      code: "INVALID_SCOPE_CONTEXT",
    });
  }
  const expectedEpoch = normalizeOptionalEpoch(ctx.epoch);
  return {
    workspace_id: ctx.workspace_id,
    user_id: ctx.user_id,
    role: ctx.role,
    ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
  };
}

/**
 * Issues a 60-second HS256 JWS download ticket bound strictly to:
 * `sub` (userId), `wid` (workspaceId), `sid` (scopeId), `did` (documentId),
 * `ep` (live active membership epoch), and `ver` (document version).
 *
 * Verifies live document existence, `status = 'ready'`, and RLS visibility
 * before minting. Returns `404 NotFoundError` if invisible, missing, or deleted.
 */
export async function issueTicket(
  ctx: DocumentAuthContext,
  id: Id,
  options: IssueTicketOptions = {},
): Promise<string> {
  const safeCtx = assertValidAuthContext(ctx);
  if (!isUuid(id)) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  let target: {
    readonly id: Id;
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly version: number;
    readonly epoch: bigint;
  };

  try {
    target = await withScope(
      {
        workspace_id: safeCtx.workspace_id,
        user_id: safeCtx.user_id,
        role: safeCtx.role,
      },
      async (tx) => {
        const liveEpoch = await readActiveMembershipEpoch(tx);
        if (
          safeCtx.expectedEpoch !== undefined &&
          liveEpoch !== safeCtx.expectedEpoch
        ) {
          throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
        }

        const res = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          version: number;
        }>(
          `SELECT id, workspace_id, scope_id, version
           FROM public.documents
           WHERE id = $1::uuid
             AND status = 'ready'
             AND deleted_at IS NULL
             AND (staging_state = 'committed' OR $2::text <> 'viewer')
           LIMIT 1`,
          [id, safeCtx.role],
        );
        const row = res.rows[0];
        if (!row) {
          throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
        }
        return {
          id: row.id,
          workspaceId: row.workspace_id,
          scopeId: row.scope_id,
          version: Number(row.version),
          epoch: liveEpoch,
        };
      },
      {
        ...(options.pool ? { pool: options.pool } : {}),
        ...(safeCtx.expectedEpoch !== undefined
          ? { expectedEpoch: safeCtx.expectedEpoch }
          : {}),
      },
    );
  } catch (err) {
    if (err instanceof ForbiddenError) {
      throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
    }
    throw err;
  }

  const ttlSeconds = Math.max(
    1,
    Math.min(
      DOCUMENT_TICKET_TTL_SECONDS,
      Math.trunc(options.ttlSeconds ?? DOCUMENT_TICKET_TTL_SECONDS),
    ),
  );
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const { keyVersion, key } = deriveDocumentTicketSigningKey({
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.masterSecret !== undefined
      ? { masterSecret: options.masterSecret }
      : {}),
  });

  try {
    return await new SignJWT({
      wid: target.workspaceId,
      sid: target.scopeId,
      did: target.id,
      ep: target.epoch.toString(10),
      ver: target.version,
    })
      .setProtectedHeader({
        alg: "HS256",
        typ: "JWT",
        kid: String(keyVersion),
      })
      .setSubject(safeCtx.user_id)
      .setAudience(DOCUMENT_TICKET_AUDIENCE)
      .setJti(crypto.randomUUID())
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + ttlSeconds)
      .sign(key);
  } finally {
    key.fill(0);
  }
}

async function verifyTicketClaims(
  ticket: string,
  ctx: {
    readonly workspace_id: Id;
    readonly user_id: Id;
    readonly expectedEpoch?: bigint;
  },
  options: {
    readonly keyring?: KekKeyring;
    readonly masterSecret?: Uint8Array | string;
    readonly expectedDocumentId?: Id;
    readonly now?: Date;
  },
): Promise<VerifiedTicketClaims> {
  if (
    typeof ticket !== "string" ||
    ticket.length < 16 ||
    ticket.length > MAX_TICKET_LENGTH
  ) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  let preferredKid: string | undefined;
  try {
    const header = decodeProtectedHeader(ticket);
    if (header.alg !== "HS256") {
      throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
    }
    if (typeof header.kid === "string" && header.kid.length > 0) {
      preferredKid = header.kid;
    }
  } catch {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  const candidateKeys = deriveDocumentTicketVerificationKeys({
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.masterSecret !== undefined
      ? { masterSecret: options.masterSecret }
      : {}),
  });

  // Prioritize key matching header.kid so key rotation stays constant-time on happy path
  if (preferredKid !== undefined) {
    candidateKeys.sort((a, b) => {
      const aMatch = String(a.keyVersion) === preferredKid ? 0 : 1;
      const bMatch = String(b.keyVersion) === preferredKid ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  let verifiedPayload: Record<string, unknown> | null = null;
  try {
    for (const candidate of candidateKeys) {
      try {
        const res = await jwtVerify(ticket, candidate.key, {
          algorithms: ["HS256"],
          audience: DOCUMENT_TICKET_AUDIENCE,
          currentDate: options.now ?? new Date(),
          clockTolerance: 0,
        });
        verifiedPayload = res.payload as Record<string, unknown>;
        break;
      } catch {
        // Try next historical key version if present
      }
    }
  } finally {
    for (const candidate of candidateKeys) {
      candidate.key.fill(0);
    }
  }

  if (!verifiedPayload) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  const sub = verifiedPayload.sub;
  const wid = verifiedPayload.wid;
  const sid = verifiedPayload.sid;
  const did = verifiedPayload.did;
  const epRaw = verifiedPayload.ep;
  const ver = verifiedPayload.ver;
  const jti = verifiedPayload.jti;

  if (
    typeof sub !== "string" ||
    !isUuid(sub) ||
    typeof wid !== "string" ||
    !isUuid(wid) ||
    typeof sid !== "string" ||
    !isUuid(sid) ||
    typeof did !== "string" ||
    !isUuid(did) ||
    typeof epRaw !== "string" ||
    !/^[1-9][0-9]*$/.test(epRaw) ||
    typeof ver !== "number" ||
    !Number.isSafeInteger(ver) ||
    ver < 1 ||
    typeof jti !== "string" ||
    jti.length === 0
  ) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  const ep = BigInt(epRaw);

  // Strict caller binding: any mismatch returns 404 (never 403, never leaks existence)
  if (
    sub.toLowerCase() !== ctx.user_id.toLowerCase() ||
    wid.toLowerCase() !== ctx.workspace_id.toLowerCase()
  ) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  if (
    options.expectedDocumentId !== undefined &&
    did.toLowerCase() !== options.expectedDocumentId.toLowerCase()
  ) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  if (ctx.expectedEpoch !== undefined && ep !== ctx.expectedEpoch) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }

  return { sub, wid, sid, did, ep, ver, jti };
}

/**
 * Full two-pass verified document download returning stream + verified metadata
 * + deterministic cleanup handle:
 * 1. Verifies HS256 60s JWS ticket & strict caller/epoch/id binding (else 404).
 * 2. Re-authorizes live membership + epoch + `status='ready'` + `version` in PG
 *    under `FORCE RLS` and unwraps per-file key with scope DEK + wrap AAD.
 * 3. Pass 1 streams ciphertext from storage into a `0o600` non-symlink private
 *    buffer (ciphertext ONLY) while authenticating full AES-256-GCM tag,
 *    ciphertext/plaintext lengths, and SHA-256 into a zeroed null sink.
 *    Any corruption throws `DocumentIntegrityError` with `bytesSent === 0`.
 * 4. Re-checks live DB revocation & membership epoch strictly BETWEEN Pass 1
 *    and Pass 2 (returns `404` with `bytesSent === 0` if revoked mid-verify!).
 * 5. Pass 2 stream-decrypts the exact verified `FileHandle` fd from offset 0
 *    and deletes the buffer + zeroes `fileKey` on finish, error, or abort.
 */
export async function downloadDocumentStream(
  ctx: DocumentAuthContext,
  ticket: string,
  options: DownloadDocumentOptions = {},
): Promise<PreparedDocumentDecryption> {
  const safeCtx = assertValidAuthContext(ctx);
  const claims = await verifyTicketClaims(ticket, safeCtx, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.masterSecret !== undefined
      ? { masterSecret: options.masterSecret }
      : {}),
    ...(options.expectedDocumentId !== undefined
      ? { expectedDocumentId: options.expectedDocumentId }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  const storage = resolveDocumentStorageBackend(options.storage);
  const scopedCtx: Ctx = {
    workspace_id: safeCtx.workspace_id,
    user_id: safeCtx.user_id,
    role: safeCtx.role,
  };

  let loaded: { readonly row: DocumentDbRow; readonly fileKey: Buffer };
  try {
    loaded = await withScope(
      scopedCtx,
      async (tx) => {
        const res = await tx.client.query<DocumentDbRow>(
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
             vendor_name,
             notes,
             to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
             to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
             uploaded_by_user_id,
             source_document_id, source_settlement_id, asset_id,
             status, staging_state, storage_backend, storage_key,
             cipher_size_bytes::text AS cipher_size_bytes,
             plain_sha256,
             wrapped_file_key, wrap_nonce, wrap_tag,
             content_nonce, content_tag,
             key_version, version,
             created_at, updated_at, deleted_at,
             revision::text AS revision
           FROM public.documents
           WHERE id = $1::uuid
             AND workspace_id = $2::uuid
             AND scope_id = $3::uuid
             AND status = 'ready'
             AND deleted_at IS NULL
             AND version = $4::integer
             AND (staging_state = 'committed' OR $5::text <> 'viewer')
           LIMIT 1`,
          [claims.did, claims.wid, claims.sid, claims.ver, safeCtx.role],
        );

        const row = res.rows[0];
        if (!row) {
          throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
        }

        const fileKey = await unwrapDocumentFileKey(tx, row, {
          ...(options.keyring ? { keyring: options.keyring } : {}),
        });
        return { row, fileKey };
      },
      {
        ...(options.pool ? { pool: options.pool } : {}),
        expectedEpoch: claims.ep,
      },
    );
  } catch (err) {
    if (err instanceof ForbiddenError) {
      throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
    }
    throw err;
  }

  try {
    return await verifyAndPrepareDocumentDecryption({
      row: loaded.row,
      fileKey: loaded.fileKey,
      storage,
      ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
      onAfterPass1BeforePass2: async () => {
        if (options.onBeforeSend) {
          await options.onBeforeSend(loaded.row.id);
        }
        // Live pre-send revocation & membership epoch re-verification
        try {
          const stillValid = await withScope(
            scopedCtx,
            async (tx) => {
              const checkRes = await tx.client.query<{ ok: number }>(
                `SELECT 1 AS ok
                 FROM public.documents
                 WHERE id = $1::uuid
                   AND workspace_id = $2::uuid
                   AND scope_id = $3::uuid
                   AND status = 'ready'
                   AND deleted_at IS NULL
                   AND version = $4::integer
                   AND (staging_state = 'committed' OR $5::text <> 'viewer')
                 LIMIT 1`,
                [claims.did, claims.wid, claims.sid, claims.ver, safeCtx.role],
              );
              return checkRes.rows.length === 1;
            },
            {
              ...(options.pool ? { pool: options.pool } : {}),
              expectedEpoch: claims.ep,
            },
          );
          if (!stillValid) {
            throw new NotFoundError("Document not found", {
              code: "NOT_FOUND",
            });
          }
        } catch (err) {
          if (err instanceof ForbiddenError || err instanceof NotFoundError) {
            throw new NotFoundError("Document not found", {
              code: "NOT_FOUND",
            });
          }
          throw err;
        }
      },
    });
  } finally {
    loaded.fileKey.fill(0);
  }
}

/**
 * Brief domain interface: `download(ctx: Ctx, ticket: string): Promise<Readable>`.
 * Completes full Pass 1 verification & pre-send revocation re-check before
 * returning the Pass 2 streaming plaintext `Readable` (0 bytes emitted on error).
 */
export async function download(
  ctx: DocumentAuthContext,
  ticket: string,
  options: DownloadDocumentOptions = {},
): Promise<Readable> {
  const prepared = await downloadDocumentStream(ctx, ticket, options);
  return prepared.stream;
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

async function emitDocumentAudit(
  options: RegisterDocumentRoutesOptions,
  request: FastifyRequest,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
  },
): Promise<void> {
  if (!options.auditDb && !options.auditEnabled) return;
  const meta = getRequestAuditMeta(request);
  try {
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
        at: new Date().toISOString(),
        scope: null,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never break responses
  }
}

function extractDownloadTicket(
  request: FastifyRequest,
  queryTicket: string | undefined,
): string {
  const rawHeader = request.headers["x-download-ticket"];
  const headerTicket =
    typeof rawHeader === "string" && rawHeader.trim().length > 0
      ? rawHeader.trim()
      : undefined;
  const cleanQueryTicket =
    typeof queryTicket === "string" && queryTicket.trim().length > 0
      ? queryTicket.trim()
      : undefined;

  if (headerTicket && cleanQueryTicket && headerTicket !== cleanQueryTicket) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  const ticket = headerTicket ?? cleanQueryTicket;
  if (!ticket) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  return ticket;
}

export function registerDocumentRoutes(
  app: FastifyInstance,
  options: RegisterDocumentRoutesOptions = {},
): void {
  // 1. GET /api/v1/documents (view-narrowed list, readable even when module disabled)
  registerV1Route(app, {
    method: "GET",
    path: "/documents",
    scope: "read:receipts",
    idempotent: false,
    summary:
      "List visible ready documents in active scope view without exposing storage keys, storage URLs, or cryptographic envelope fields",
    tags: ["documents"],
    querySchema: ListDocumentsQuerySchema,
    responseSchema: ListDocumentsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view = parseViewParam(query.view, DEFAULT_VIEW);
      const limit = query.limit ?? 50;

      const documents = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) return [] as DocumentSummaryDto[];

        const res = await tx.client.query<DocumentDbRow>(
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
             vendor_name,
             notes,
             to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
             to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
             uploaded_by_user_id,
             source_document_id, source_settlement_id, asset_id,
             status, staging_state, storage_backend, storage_key,
             cipher_size_bytes::text AS cipher_size_bytes,
             plain_sha256,
             wrapped_file_key, wrap_nonce, wrap_tag,
             content_nonce, content_tag,
             key_version, version,
             created_at, updated_at, deleted_at,
             revision::text AS revision
           FROM public.documents
           WHERE scope_id = ANY($1::uuid[])
             AND status = 'ready'
             AND deleted_at IS NULL
             AND staging_state = 'committed'
             AND ($2::text IS NULL OR doc_type = $2::text)
           ORDER BY created_at DESC, id DESC
           LIMIT $3::integer`,
          [scopeIds, query.docType ?? null, limit],
        );

        return res.rows.map(mapDocumentRowToSummary);
      });

      const body: ListDocumentsResponseDto = { documents };
      return {
        statusCode: 200,
        body,
      };
    },
  });

  // 2. POST /api/v1/documents (multipart upload -> sanitize -> stream-encrypt -> store)
  const uploadFullPath = `${API_PREFIX}/documents`;
  const uploadSummary =
    "Sanitize, stream-encrypt with a per-file random key wrapped under the scope DEK (AES-256-GCM + record AAD), and store a private/shared document";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/documents",
    fullPath: uploadFullPath,
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: false,
    requestContentType: "multipart/form-data",
    bodySchema: SanitizeDocumentFieldsSchema,
    responseSchema: DocumentResponseSchema,
    responseContentType: "application/json",
    summary: uploadSummary,
    tags: ["documents"],
  });

  app.route({
    method: "POST",
    url: uploadFullPath,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath: uploadFullPath,
        scope: "write:receipts",
        moduleKey: "receipts_invoices",
        idempotent: false,
        requestContentType: "multipart/form-data",
        bodySchema: SanitizeDocumentFieldsSchema,
        responseSchema: DocumentResponseSchema,
        responseContentType: "application/json",
        summary: uploadSummary,
        tags: ["documents"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      const ctx = await authorize(request, "write:receipts");
      rejectForeignScopeOverride(request.query);
      assertNoForbiddenCardKeys(request.query);

      const v1Runtime = getV1RuntimeContext(app);
      const grant = v1Runtime.entitlementProvider
        ? await assertWorkspaceWritable(
            ctx.workspace_id,
            v1Runtime.entitlementProvider,
            v1Runtime.now ? new Date(v1Runtime.now()) : undefined,
          )
        : null;

      const moduleIsEnabled = await withScope(
        ctx,
        (tx) => enabled(tx, "receipts_invoices"),
        options.scopePool ? { pool: options.scopePool } : {},
      );
      if (!moduleIsEnabled) {
        throw new ForbiddenError(
          "Module 'receipts_invoices' is disabled for this workspace",
          { code: "MODULE_DISABLED" },
        );
      }

      const parsed = await parseDocumentMultipartUpload(request, {
        keepStream: true,
      });

      const { sanitized, fields, uploadedFilename } = parsed;
      const requestedVisibility: Visibility = fields.visibility ?? "private";
      const vatRateBpsNum =
        fields.vatRateBps !== undefined
          ? Number.parseInt(fields.vatRateBps, 10)
          : null;

      let summaryDto: DocumentSummaryDto;
      try {
        summaryDto = await withStorageQuotaLock(
          {
            ...(v1Runtime.bootstrapDb
              ? { bootstrapDb: v1Runtime.bootstrapDb }
              : {}),
            ...(grant?.ownerUserId ? { ownerUserId: grant.ownerUserId } : {}),
            incomingBytes: BigInt(sanitized.sizeBytes),
            limitBytes: grant?.limits.storageBytes ?? null,
          },
          () =>
            withScope(
              ctx,
              async (tx) => {
                const targetScope = await resolveTargetScope(
                  tx,
                  ctx,
                  requestedVisibility,
                );
                const docId = await put(tx, targetScope, sanitized.stream, {
                  ...(options.storage ? { storage: options.storage } : {}),
                  ...(options.keyring ? { keyring: options.keyring } : {}),
                  docType: fields.docType ?? "receipt",
                  originalFilename:
                    fields.originalFilename ?? uploadedFilename ?? null,
                  capturedOn: fields.capturedOn ?? null,
                  currency: fields.currency ?? null,
                  totalMinor: fields.totalMinor ?? null,
                  vendorName: fields.vendorName ?? null,
                  notes: fields.notes ?? null,
                  warrantyUntil: fields.warrantyUntil ?? null,
                  statutoryWarrantyUntil: fields.statutoryWarrantyUntil ?? null,
                  counterpartyTaxId: fields.counterpartyTaxId ?? null,
                  netMinor: fields.netMinor ?? null,
                  vatMinor: fields.vatMinor ?? null,
                  vatRateBps: vatRateBpsNum,
                  uploadedByUserId: ctx.user_id,
                  preSanitized: {
                    mime: sanitized.mime,
                    ...(sanitized.width !== undefined
                      ? { width: sanitized.width }
                      : {}),
                    ...(sanitized.height !== undefined
                      ? { height: sanitized.height }
                      : {}),
                    sizeBytes: sanitized.sizeBytes,
                    sha256: sanitized.sha256,
                  },
                });

                const storedRow = await loadReadyDocumentRow(tx, docId);
                if (!storedRow) {
                  throw new NotFoundError(
                    "Stored document not found after publish",
                    {
                      code: "NOT_FOUND",
                    },
                  );
                }
                return mapDocumentRowToSummary(storedRow);
              },
              options.scopePool ? { pool: options.scopePool } : {},
            ),
        );
      } catch (err) {
        sanitized.stream.destroy();
        await emitDocumentAudit(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.DOCUMENT_UPLOAD,
          result: "denied",
        });
        throw err;
      }

      const responseBody: DocumentResponseDto = validateOutput(
        DocumentResponseSchema,
        { document: summaryDto },
      );

      await emitDocumentAudit(options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_UPLOAD,
        result: "success",
      });

      return reply.code(201).send(responseBody);
    },
  });

  // 3. DELETE /api/v1/documents/:id
  registerV1Route(app, {
    method: "DELETE",
    path: "/documents/:id",
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Revoke and delete a document (bumping version to invalidate active tickets immediately) and remove its encrypted storage object",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      const existingRes = await tx!.client.query<{
        id: string;
        source_settlement_id: string | null;
      }>(
        `SELECT id, source_settlement_id
         FROM public.documents
         WHERE id = $1::uuid
           AND status <> 'deleted'
         FOR UPDATE`,
        [params.id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
      }
      if (existing.source_settlement_id !== null) {
        throw new ConflictError(
          "Shared settlement receipt documents cannot be deleted directly; revoke or republish the settlement instead",
          { code: "SETTLEMENT_MANAGED_DOCUMENT" },
        );
      }

      const revoked = await revokeAndDeleteDocument(tx!, params.id, {
        ...(options.storage ? { storage: options.storage } : {}),
      });
      if (!revoked) {
        throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
      }
      const registered = registerAfterCommit(tx!, () =>
        emitDocumentAudit(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.DOCUMENT_DELETE,
          result: "success",
        }),
      );
      if (!registered) {
        await emitDocumentAudit(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.DOCUMENT_DELETE,
          result: "success",
        });
      }
      return { statusCode: 204 };
    },
  });

  // 4. POST /api/v1/documents/:id/ticket (60s JWS download ticket)
  registerV1Route(app, {
    method: "POST",
    path: "/documents/:id/ticket",
    scope: "read:receipts",
    idempotent: false,
    summary:
      "Issue a 60-second HS256 JWS download ticket bound to user, workspace, scope, document id, membership epoch, and document version",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    responseSchema: DocumentTicketResponseSchema,
    handler: async ({ request, reply, ctx, params }) => {
      const now = new Date();
      let ticket: string;
      try {
        ticket = await issueTicket(ctx, params.id, {
          ...(options.scopePool ? { pool: options.scopePool } : {}),
          ...(options.keyring ? { keyring: options.keyring } : {}),
          now,
        });
      } catch (err) {
        await emitDocumentAudit(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.DOCUMENT_TICKET_ISSUE,
          result: "denied",
        });
        throw err;
      }

      reply.header("cache-control", "no-store");
      await emitDocumentAudit(options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_TICKET_ISSUE,
        result: "success",
      });

      const body: DocumentTicketResponseDto = {
        ticket,
        expiresInSeconds: DOCUMENT_TICKET_TTL_SECONDS,
        expiresAt: new Date(
          now.getTime() + DOCUMENT_TICKET_TTL_SECONDS * 1000,
        ).toISOString(),
      };
      return {
        statusCode: 200,
        body,
      };
    },
  });

  // 5. GET /api/v1/documents/:id/download (two-pass verified streaming attachment)
  const downloadFullPath = `${API_PREFIX}/documents/:id/download`;
  const downloadSummary =
    "Stream a verified two-pass decrypted document using an authenticated session and 60s JWS ticket with sandbox CSP, nosniff, no-store, no-referrer, and no Range support";
  const binaryResponseSchema = z
    .string()
    .describe("Verified decrypted binary document attachment");

  registerV1CustomRouteMetadata(app, {
    method: "GET",
    path: "/documents/:id/download",
    fullPath: downloadFullPath,
    scope: "read:receipts",
    idempotent: false,
    paramsSchema: DocumentIdParamsSchema,
    querySchema: DownloadDocumentQuerySchema,
    responseSchema: binaryResponseSchema,
    responseContentType: "application/octet-stream",
    summary: downloadSummary,
    tags: ["documents"],
  });

  app.route({
    method: "GET",
    url: downloadFullPath,
    helmet: {
      contentSecurityPolicy: false,
      referrerPolicy: { policy: "no-referrer" },
    },
    config: {
      v1OpenApi: {
        method: "GET",
        fullPath: downloadFullPath,
        scope: "read:receipts",
        idempotent: false,
        paramsSchema: DocumentIdParamsSchema,
        querySchema: DownloadDocumentQuerySchema,
        responseContentType: "application/octet-stream",
        summary: downloadSummary,
        tags: ["documents"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);
      reply.header("content-security-policy", "sandbox");
      reply.header("x-content-type-options", "nosniff");

      // 1. Require active authenticated session / PAT with read:receipts
      const ctx = await authorize(request, "read:receipts");
      rejectForeignScopeOverride(request.query);
      assertNoForbiddenCardKeys(request.query);

      // 2. Strictly reject HTTP byte-range requests (416, 0 bytes sent)
      if (request.headers.range !== undefined) {
        reply.header("accept-ranges", "none");
        reply.header("cache-control", "no-store");
        throw new DomainError(
          "Byte-range requests are not supported for encrypted documents",
          { statusCode: 416, code: "RANGE_NOT_SUPPORTED" },
        );
      }

      const params = validateInput(DocumentIdParamsSchema, request.params);
      const query = validateInput(DownloadDocumentQuerySchema, request.query);
      const ticket = extractDownloadTicket(request, query.ticket);

      // 3. Complete Pass 1 full GCM verify + live pre-send revocation check BEFORE writing any 200 headers or bytes!
      let prepared: PreparedDocumentDecryption;
      try {
        prepared = await downloadDocumentStream(ctx, ticket, {
          ...(options.scopePool ? { pool: options.scopePool } : {}),
          ...(options.keyring ? { keyring: options.keyring } : {}),
          ...(options.storage ? { storage: options.storage } : {}),
          ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
          expectedDocumentId: params.id,
          ...(options.onBeforeSend
            ? { onBeforeSend: options.onBeforeSend }
            : {}),
        });
      } catch (err) {
        await emitDocumentAudit(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.DOCUMENT_DOWNLOAD,
          result: err instanceof NotFoundError ? "denied" : "error",
        });
        throw err;
      }

      if (
        request.raw.destroyed ||
        reply.raw.destroyed ||
        reply.raw.closed ||
        reply.raw.writableEnded
      ) {
        prepared.stream.destroy();
        await prepared.cleanup();
        return reply;
      }

      reply.code(200);
      reply.header("content-type", prepared.mime);
      reply.header(
        "content-disposition",
        `attachment; filename="${prepared.safeFilename}"`,
      );
      reply.header("content-security-policy", "sandbox");
      reply.header("x-content-type-options", "nosniff");
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      reply.header("accept-ranges", "none");
      reply.header("content-length", String(prepared.sizeBytes));

      reply.raw.once("close", () => {
        if (!reply.raw.writableEnded) {
          prepared.stream.destroy();
          void prepared.cleanup();
        }
      });

      await emitDocumentAudit(options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_DOWNLOAD,
        result: "success",
      });

      if (
        request.raw.destroyed ||
        reply.raw.destroyed ||
        reply.raw.closed ||
        reply.raw.writableEnded
      ) {
        prepared.stream.destroy();
        await prepared.cleanup();
        return reply;
      }

      return reply.send(prepared.stream);
    },
  });
}
