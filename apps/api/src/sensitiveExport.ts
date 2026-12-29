import crypto from "node:crypto";
import {
  AccountantPackSelectionSchema,
  EmergencyVaultBundleSelectionSchema,
  EmergencyVaultExportSelectionSchema,
  validateInput,
} from "@tresorium/contracts";
import {
  ConflictError,
  type Ctx,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  parseBusinessPeriodParam,
  UnauthorizedError,
  ValidationError,
  type View,
} from "@tresorium/core";
import { getDefaultScopePool, type ScopeDb, type Tx, withScope } from "@tresorium/db";
import type { FastifyRequest } from "fastify";
import { validateAgePublicRecipient } from "./age.js";
import { AUDIT_ACTIONS } from "./audit.js";
import {
  type AuthRuntime,
  getAuthRuntime,
  getSessionFromRequest,
  requireFreshSession,
} from "./auth.js";
import {
  type BootstrapClient,
  type BootstrapDb,
  resolveMembershipWithEpoch,
  resolveMembershipWithEpochOnClient,
} from "./bootstrap.js";

const WORKSPACE_COOKIE_KEY = "tresorium.workspace_id" as const;

export interface NormalizedEmergencyExportParams {
  readonly view: View;
  readonly amounts: "none" | "approximate" | "full";
  readonly locations: boolean;
  readonly addresses: boolean;
  readonly selectionMode: "explicit" | "all_in_view";
  readonly ids: readonly Id[];
  readonly inventoryIds: readonly Id[];
}

export interface NormalizedEmergencyBundleParams
  extends NormalizedEmergencyExportParams {
  readonly recipient: string;
}

function normalizeUniqueSortedUuids(values: readonly string[] | undefined): Id[] {
  if (!values || values.length === 0) return [];
  const unique = new Set<string>();
  for (const v of values) {
    unique.add(v.trim().toLowerCase());
  }
  return [...unique].sort();
}

/**
 * Canonicalizes and validates Emergency Vault export selection rules (§7.3 & C2):
 * - Explicit `ids` / `inventoryIds` CANNOT be combined with `selectionMode: "all_in_view"` (422)
 * - Combined `view: "all"` with empty `ids` AND empty `inventoryIds` requires explicit
 *   `selectionMode: "all_in_view"` (otherwise 422 — prevents accidental over-disclosure)
 * - Explicit `selectionMode: "explicit"` with empty `ids` AND empty `inventoryIds` fails (422)
 * - Single-scope `view: "mine" | "ours"` with empty `ids` & `inventoryIds` resolves to
 *   `selectionMode: "all_in_view"` unless `selectionMode: "explicit"` was requested.
 */
export function normalizeEmergencyVaultSelection(
  raw: unknown,
): NormalizedEmergencyExportParams {
  const dto = validateInput(EmergencyVaultExportSelectionSchema, raw);
  const ids = normalizeUniqueSortedUuids(dto.ids);
  const inventoryIds = normalizeUniqueSortedUuids(dto.inventoryIds);
  const hasExplicitIds = ids.length > 0 || inventoryIds.length > 0;

  if (hasExplicitIds && dto.selectionMode === "all_in_view") {
    throw new ValidationError(
      'Ambiguous Emergency Vault selection: cannot combine selectionMode "all_in_view" with explicit ids or inventoryIds',
      { code: "AMBIGUOUS_VAULT_SELECTION" },
    );
  }

  let selectionMode: "explicit" | "all_in_view";
  if (hasExplicitIds) {
    selectionMode = "explicit";
  } else if (dto.selectionMode === "explicit") {
    throw new ValidationError(
      "Explicit Emergency Vault selection requires at least one item ID or inventory ID",
      { code: "EMPTY_VAULT_SELECTION" },
    );
  } else if (dto.view === "all" && dto.selectionMode !== "all_in_view") {
    throw new ValidationError(
      'Combined Emergency Vault export (view="all") requires explicit ids/inventoryIds or explicit selectionMode="all_in_view"',
      { code: "EXPLICIT_SELECTION_REQUIRED" },
    );
  } else {
    selectionMode = "all_in_view";
  }

  return {
    view: dto.view,
    amounts: dto.amounts,
    locations: dto.locations,
    addresses: dto.addresses,
    selectionMode,
    ids,
    inventoryIds,
  };
}

/**
 * Strict purpose-specific parameter validation & canonicalization shared by
 * BOTH grant issuance (`POST /api/security/reauthenticate`) and grant
 * consumption (`POST /api/v1/emergency/export`, `/emergency/bundle`, etc.) so
 * clients can never supply an unverified digest or mismatched defaults.
 */
export function normalizeSensitiveExportParams(
  purpose: SensitiveExportPurpose,
  rawParams: unknown,
): unknown {
  if (purpose === "emergency_export") {
    return normalizeEmergencyVaultSelection(rawParams);
  }
  if (purpose === "emergency_bundle") {
    const dto = validateInput(EmergencyVaultBundleSelectionSchema, rawParams);
    const validatedRecipient = validateAgePublicRecipient(dto.recipient);
    const base = normalizeEmergencyVaultSelection({
      view: dto.view,
      amounts: dto.amounts,
      locations: dto.locations,
      addresses: dto.addresses,
      ...(dto.selectionMode !== undefined
        ? { selectionMode: dto.selectionMode }
        : {}),
      ids: dto.ids,
      inventoryIds: dto.inventoryIds,
    });
    return {
      ...base,
      recipient: validatedRecipient.recipient,
    } satisfies NormalizedEmergencyBundleParams;
  }
  if (purpose === "accountant_pack") {
    const dto = validateInput(AccountantPackSelectionSchema, rawParams);
    const period = parseBusinessPeriodParam(dto.period);
    const recipient =
      dto.recipient !== undefined && dto.recipient !== null
        ? validateAgePublicRecipient(dto.recipient).recipient
        : null;
    return {
      period,
      view: dto.view ?? "all",
      recipient,
    };
  }
  if (rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    throw new ValidationError(
      `Sensitive export purpose '${purpose}' requires explicit request parameters`,
      { code: "INVALID_EXPORT_PARAMS" },
    );
  }
  return rawParams;
}

function parseSimpleCookies(headerValue: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!headerValue) return map;
  for (const part of headerValue.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      map.set(k, decodeURIComponent(v));
    } catch {
      map.set(k, v);
    }
  }
  return map;
}

/**
 * Resolves the target workspace ID consistently across reauthentication and
 * API authorization:
 * - Reads `x-workspace-id` header and `tresorium.workspace_id` cookie
 * - Rejects malformed explicit workspace IDs (403)
 * - Rejects conflicting `bodyWorkspaceId` vs `x-workspace-id` header (403)
 */
export function resolveSensitiveRequestWorkspaceId(
  request: FastifyRequest,
  explicitBodyWorkspaceId?: unknown,
): Id | null {
  const rawHeader = request.headers["x-workspace-id"];
  const headerWs = (
    Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  )?.trim();

  if (headerWs && !isUuid(headerWs)) {
    throw new ForbiddenError("Invalid X-Workspace-Id header", {
      code: "INVALID_WORKSPACE",
    });
  }

  let bodyWs: string | undefined;
  if (explicitBodyWorkspaceId !== undefined && explicitBodyWorkspaceId !== null) {
    if (typeof explicitBodyWorkspaceId !== "string" || !isUuid(explicitBodyWorkspaceId.trim())) {
      throw new ForbiddenError("Invalid workspaceId parameter", {
        code: "INVALID_WORKSPACE",
      });
    }
    bodyWs = explicitBodyWorkspaceId.trim();
  }

  if (bodyWs && headerWs && bodyWs.toLowerCase() !== headerWs.toLowerCase()) {
    throw new ForbiddenError(
      "Conflicting workspace identifiers between request body and X-Workspace-Id header",
      { code: "WORKSPACE_MISMATCH" },
    );
  }

  if (bodyWs) return bodyWs;
  if (headerWs) return headerWs;

  const rawCookie = request.headers.cookie;
  const cookieHeader = Array.isArray(rawCookie) ? rawCookie[0] : rawCookie;
  const cookieWs = parseSimpleCookies(cookieHeader).get(WORKSPACE_COOKIE_KEY)?.trim();
  if (cookieWs) {
    if (!isUuid(cookieWs)) {
      throw new ForbiddenError("Invalid workspace cookie", {
        code: "INVALID_WORKSPACE",
      });
    }
    return cookieWs;
  }

  return null;
}

export const SENSITIVE_EXPORT_PURPOSES = [
  "emergency_export",
  "emergency_bundle",
  "accountant_pack",
  "restore",
] as const;

export type SensitiveExportPurpose = (typeof SENSITIVE_EXPORT_PURPOSES)[number];

const SENSITIVE_EXPORT_PURPOSE_SET: ReadonlySet<string> = new Set(
  SENSITIVE_EXPORT_PURPOSES,
);

export const MAX_SENSITIVE_EXPORT_GRANT_TTL_SECONDS = 300 as const;

export interface RequireFreshExportOptions {
  readonly runtime?: AuthRuntime;
  readonly bootstrapDb?: BootstrapDb;
  readonly auditAction?: string;
}

export interface VerifyLiveEpochOptions {
  readonly bootstrapClient?: BootstrapClient;
  readonly bootstrapDb?: BootstrapDb;
  readonly pool?: ScopeDb;
  readonly useBootstrapPool?: boolean;
}

export interface IssuedSensitiveExportGrant {
  readonly id: Id;
  readonly nonce: string;
  readonly requestDigest: string;
  readonly expiresAt: string;
}

export interface ConsumeSensitiveExportGrantOptions {
  readonly purpose: SensitiveExportPurpose;
  readonly params: unknown;
  readonly nonce: string;
  readonly runtime?: AuthRuntime;
  readonly bootstrapDb?: BootstrapDb;
  readonly pool?: ScopeDb;
  readonly auditAction?: string;
}

export function isSensitiveExportPurpose(
  value: unknown,
): value is SensitiveExportPurpose {
  return typeof value === "string" && SENSITIVE_EXPORT_PURPOSE_SET.has(value);
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * Computes a non-reversible SHA-256 hex digest bound strictly to a specific
 * interactive Better Auth session (`session.id` + `session.token`).
 */
export function computeSessionDigest(
  sessionId: string,
  sessionToken: string,
): string {
  return crypto
    .createHash("sha256")
    .update(`tresorium:export_session:v1:${sessionId}:${sessionToken}`, "utf8")
    .digest("hex");
}

/**
 * Computes a deterministic SHA-256 hex digest binding a sensitive export grant
 * to exact `(purpose, workspaceId, userId, canonicalParams)`.
 */
export function computeSensitiveExportRequestDigest(
  purpose: SensitiveExportPurpose,
  workspaceId: Id,
  userId: Id,
  params: unknown,
): string {
  if (!isSensitiveExportPurpose(purpose)) {
    throw new ValidationError("Unsupported sensitive export purpose", {
      code: "INVALID_EXPORT_PURPOSE",
    });
  }
  const canonical = stableCanonicalJson({
    v: 1,
    purpose,
    workspaceId: workspaceId.toLowerCase(),
    userId: userId.toLowerCase(),
    params: params ?? null,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Issues a single-use, session- and request-bound grant in
 * `public.sensitive_export_grants` (TTL strictly <= 5 minutes).
 */
export async function issueSensitiveExportGrant(
  tx: Tx,
  ctx: Ctx,
  params: {
    readonly sessionDigest: string;
    readonly requestDigest: string;
    readonly ttlSeconds?: number;
  },
): Promise<IssuedSensitiveExportGrant> {
  if (!/^[0-9a-f]{64}$/.test(params.sessionDigest)) {
    throw new ValidationError("Invalid sessionDigest", {
      code: "INVALID_EXPORT_GRANT",
    });
  }
  if (!/^[0-9a-f]{64}$/.test(params.requestDigest)) {
    throw new ValidationError("Invalid requestDigest", {
      code: "INVALID_EXPORT_GRANT",
    });
  }
  const ttlSeconds = Math.max(
    1,
    Math.min(
      MAX_SENSITIVE_EXPORT_GRANT_TTL_SECONDS,
      Math.trunc(params.ttlSeconds ?? MAX_SENSITIVE_EXPORT_GRANT_TTL_SECONDS),
    ),
  );

  const scopeRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scopes
     WHERE workspace_id = $1::uuid
       AND owner_user_id = $2::uuid
       AND visibility = 'private'
     LIMIT 1`,
    [ctx.workspace_id, ctx.user_id],
  );
  const scopeRow = scopeRes.rows[0];
  if (!scopeRow) {
    throw new ForbiddenError("Private scope required for sensitive export grant", {
      code: "FORBIDDEN_SCOPE",
    });
  }

  const nonce = crypto.randomBytes(24).toString("hex");
  const inserted = await tx.client.query<{
    id: string;
    nonce: string;
    request_digest: string;
    expires_at: Date | string;
  }>(
    `INSERT INTO public.sensitive_export_grants (
       workspace_id, scope_id, owner_user_id, visibility,
       session_digest, request_digest, nonce, expires_at
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, 'private',
       $4::text, $5::text, $6::text, now() + make_interval(secs => $7::int)
     )
     RETURNING id, nonce, request_digest, expires_at`,
    [
      ctx.workspace_id,
      scopeRow.id,
      ctx.user_id,
      params.sessionDigest,
      params.requestDigest,
      nonce,
      ttlSeconds,
    ],
  );

  const row = inserted.rows[0];
  if (!row) {
    throw new ForbiddenError("Failed to issue sensitive export grant", {
      code: "EXPORT_GRANT_FAILED",
    });
  }

  return {
    id: row.id,
    nonce: row.nonce,
    requestDigest: row.request_digest,
    expiresAt:
      row.expires_at instanceof Date
        ? row.expires_at.toISOString()
        : new Date(row.expires_at).toISOString(),
  };
}

function parseOptionalEpochHeader(request: FastifyRequest): bigint | null {
  const rawHeader = request.headers["x-workspace-epoch"];
  const raw = Array.isArray(rawHeader) ? rawHeader[0]?.trim() : rawHeader?.trim();
  if (!raw) return null;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new ForbiddenError("Invalid workspace epoch header", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }
  return BigInt(raw);
}

/**
 * Enforces an interactive, recently re-authenticated browser session (strictly
 * rejecting Personal Access Tokens) bound to `ctx`, resolves live workspace
 * membership & epoch via `tresorium_bootstrap`, and returns the verified epoch.
 */
export async function requireFreshExport(
  request: FastifyRequest,
  ctx: Ctx,
  options: RequireFreshExportOptions = {},
): Promise<bigint> {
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

  const runtime =
    options.runtime ?? getAuthRuntime(request.server) ?? undefined;

  await requireFreshSession(request, {
    ...(runtime ? { runtime } : {}),
    expectedUserId: ctx.user_id,
    auditAction: options.auditAction ?? AUDIT_ACTIONS.AUTH_REAUTHENTICATE,
  });

  const bootstrapDb = options.bootstrapDb ?? runtime?.bootstrapDb;
  const resolved = await resolveMembershipWithEpoch(
    ctx.user_id,
    ctx.workspace_id,
    bootstrapDb,
  );

  if (resolved.ctx.role !== ctx.role) {
    throw new ForbiddenError(
      "Active workspace role changed since request authorization",
      { code: "MEMBERSHIP_EPOCH_CHANGED" },
    );
  }

  const requestedEpoch = parseOptionalEpochHeader(request);
  if (requestedEpoch !== null && resolved.epoch !== requestedEpoch) {
    throw new ForbiddenError("Workspace membership epoch has changed", {
      code: "MEMBERSHIP_EPOCH_CHANGED",
    });
  }

  return resolved.epoch;
}

/**
 * Enforces M3v2-51 single-use sensitive export confirmation:
 * 1. Fresh interactive browser session (PAT rejected with 403, stale session 401)
 * 2. Live membership, role & epoch verification
 * 3. Atomic consumption of `public.sensitive_export_grants` bound to exact
 *    `(session_digest, request_digest, nonce)` within 5 minutes of reauth:
 *    - Replay of consumed grant -> HTTP 409 (`EXPORT_GRANT_ALREADY_CONSUMED`)
 *    - Session or parameter mismatch -> HTTP 403
 *    - Expired grant -> HTTP 401
 */
export async function consumeSensitiveExportGrant(
  request: FastifyRequest,
  ctx: Ctx,
  options: ConsumeSensitiveExportGrantOptions,
): Promise<bigint> {
  let epoch: bigint;
  try {
    epoch = await requireFreshExport(request, ctx, {
      ...(options.runtime ? { runtime: options.runtime } : {}),
      ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
      ...(options.auditAction ? { auditAction: options.auditAction } : {}),
    });
  } catch (err) {
    if (err instanceof ForbiddenError && err.code === "REAUTHENTICATION_REQUIRED") {
      throw new UnauthorizedError(err.message, {
        code: "REAUTHENTICATION_REQUIRED",
        cause: err,
      });
    }
    throw err;
  }

  const nonce = typeof options.nonce === "string" ? options.nonce.trim() : "";
  if (nonce.length < 16 || nonce.length > 128) {
    throw new ForbiddenError("Valid single-use export grant nonce is required", {
      code: "EXPORT_GRANT_INVALID",
    });
  }

  const runtime =
    options.runtime ?? getAuthRuntime(request.server) ?? undefined;
  const session = await getSessionFromRequest(request, runtime);
  if (!session) {
    throw new UnauthorizedError("Valid authenticated session required", {
      code: "UNAUTHORIZED",
    });
  }

  const sessionDigest = computeSessionDigest(
    session.session.id,
    session.session.token,
  );
  const normalizedParams = normalizeSensitiveExportParams(
    options.purpose,
    options.params,
  );
  const requestDigest = computeSensitiveExportRequestDigest(
    options.purpose,
    ctx.workspace_id,
    ctx.user_id,
    normalizedParams,
  );

  const pool = options.pool ?? runtime?.scopePool ?? (await getDefaultScopePool());

  await withScope(
    ctx,
    async (tx) => {
      // Lock the grant row FIRST, then evaluate expiry against wall-clock
      // `clock_timestamp()` (NOT transaction-start `now()`) so a lock wait
      // crossing `expires_at` can never consume an expired grant.
      const res = await tx.client.query<{
        id: string;
        session_digest: string;
        request_digest: string;
        consumed_at: Date | string | null;
        expires_at: Date | string;
      }>(
        `SELECT id,
                session_digest,
                request_digest,
                consumed_at,
                expires_at
         FROM public.sensitive_export_grants
         WHERE nonce = $1::text
         FOR UPDATE`,
        [nonce],
      );
      const grant = res.rows[0];
      if (!grant) {
        throw new ForbiddenError(
          "Sensitive export confirmation grant not found or invalid",
          { code: "EXPORT_GRANT_INVALID" },
        );
      }
      if (grant.session_digest !== sessionDigest) {
        throw new ForbiddenError(
          "Sensitive export confirmation is bound to a different session",
          { code: "EXPORT_GRANT_SESSION_MISMATCH" },
        );
      }
      if (grant.request_digest !== requestDigest) {
        throw new ForbiddenError(
          "Sensitive export parameters do not match the confirmed reauthentication grant",
          { code: "EXPORT_GRANT_PARAMS_MISMATCH" },
        );
      }
      if (grant.consumed_at !== null) {
        throw new ConflictError(
          "Sensitive export confirmation grant has already been consumed; reauthenticate again",
          { code: "EXPORT_GRANT_ALREADY_CONSUMED" },
        );
      }

      const expiryCheck = await tx.client.query<{ expired: boolean }>(
        `SELECT ($1::timestamptz <= clock_timestamp()) AS expired`,
        [grant.expires_at],
      );
      if (expiryCheck.rows[0]?.expired !== false) {
        throw new UnauthorizedError(
          "Sensitive export confirmation grant expired; reauthenticate again",
          { code: "EXPORT_GRANT_EXPIRED" },
        );
      }

      const consumeRes = await tx.client.query<{ id: string }>(
        `UPDATE public.sensitive_export_grants
         SET consumed_at = clock_timestamp(),
             revision = revision + 1
         WHERE id = $1::uuid
           AND consumed_at IS NULL
           AND expires_at > clock_timestamp()
         RETURNING id`,
        [grant.id],
      );
      if (consumeRes.rows.length === 0) {
        const recheckExpired = await tx.client.query<{ expired: boolean }>(
          `SELECT ($1::timestamptz <= clock_timestamp()) AS expired`,
          [grant.expires_at],
        );
        if (recheckExpired.rows[0]?.expired !== false) {
          throw new UnauthorizedError(
            "Sensitive export confirmation grant expired; reauthenticate again",
            { code: "EXPORT_GRANT_EXPIRED" },
          );
        }
        throw new ConflictError(
          "Sensitive export confirmation grant was concurrently consumed",
          { code: "EXPORT_GRANT_ALREADY_CONSUMED" },
        );
      }
    },
    { pool, expectedEpoch: epoch },
  );

  return epoch;
}

/**
 * Re-verifies active workspace membership, role, and expected epoch outside the
 * active transaction snapshot (used right before committing sensitive restore
 * or releasing Emergency Vault / Accountant Pack bytes so concurrent revocation
 * or demotion aborts with zero released bytes).
 */
export async function verifyLiveMembershipEpoch(
  ctx: Ctx,
  expectedEpoch: bigint,
  options: VerifyLiveEpochOptions = {},
): Promise<bigint> {
  if (expectedEpoch < 1n) {
    throw new ForbiddenError("Invalid membership epoch", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }

  if (options.bootstrapClient) {
    const resolved = await resolveMembershipWithEpochOnClient(
      options.bootstrapClient,
      ctx.user_id,
      ctx.workspace_id,
    );
    if (resolved.ctx.role !== ctx.role || resolved.epoch !== expectedEpoch) {
      throw new ForbiddenError(
        "Workspace membership role or epoch changed before commit",
        { code: "MEMBERSHIP_EPOCH_CHANGED" },
      );
    }
    return resolved.epoch;
  }

  if (options.bootstrapDb || options.useBootstrapPool) {
    const resolved = await resolveMembershipWithEpoch(
      ctx.user_id,
      ctx.workspace_id,
      options.bootstrapDb,
    );
    if (resolved.ctx.role !== ctx.role || resolved.epoch !== expectedEpoch) {
      throw new ForbiddenError(
        "Workspace membership role or epoch changed before commit",
        { code: "MEMBERSHIP_EPOCH_CHANGED" },
      );
    }
    return resolved.epoch;
  }

  const pool = options.pool ?? (await getDefaultScopePool());
  const client = await pool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY",
    );
    inTx = true;
    await client.query("SET LOCAL ROLE tresorium_app");
    await client.query(
      "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.epoch', '', true)",
      [ctx.workspace_id, ctx.user_id, ctx.role],
    );
    const res = await client.query<{
      role: string;
      status: string;
      epoch: string;
    }>(
      `SELECT role, status, epoch::text AS epoch
       FROM public.memberships
       WHERE workspace_id = $1::uuid
         AND user_id = $2::uuid
         AND status = 'active'
       LIMIT 1`,
      [ctx.workspace_id, ctx.user_id],
    );
    await client.query("COMMIT");
    inTx = false;

    const row = res.rows[0];
    if (
      !row ||
      row.status !== "active" ||
      row.role !== ctx.role ||
      BigInt(row.epoch) !== expectedEpoch
    ) {
      throw new ForbiddenError(
        "Workspace membership role or epoch changed before commit",
        { code: "MEMBERSHIP_EPOCH_CHANGED" },
      );
    }
    return BigInt(row.epoch);
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch {
        destroyClient = true;
      }
    } else {
      destroyClient = true;
    }
    throw err;
  } finally {
    client.release(destroyClient);
  }
}
