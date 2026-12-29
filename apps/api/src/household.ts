import crypto from "node:crypto";
import {
  AcceptWorkspaceInviteBodySchema,
  type AcceptWorkspaceInviteResponseDto,
  AcceptWorkspaceInviteResponseSchema,
  ChangeMemberRoleBodySchema,
  CreateWorkspaceBodySchema,
  CreateWorkspaceInviteBodySchema,
  type CreateWorkspaceInviteResponseDto,
  CreateWorkspaceInviteResponseSchema,
  type HouseholdMemberDto,
  HouseholdMemberUserIdParamsSchema,
  type ListHouseholdMembersResponseDto,
  ListHouseholdMembersResponseSchema,
  ListWorkspaceInvitesResponseSchema,
  ListWorkspacesResponseSchema,
  type MemberRoleChangeResponseDto,
  MemberRoleChangeResponseSchema,
  SwitchWorkspaceBodySchema,
  SwitchWorkspaceResponseSchema,
  type WorkspaceInviteDto,
  WorkspaceInviteIdParamsSchema,
  WorkspaceInviteResponseSchema,
  type WorkspaceInviteStatusDto,
  WorkspaceResponseSchema,
  type WorkspaceSummaryDto,
} from "@tresorium/contracts";
import {
  ConflictError,
  type Ctx,
  type Currency,
  type EntitlementProvider,
  ForbiddenError,
  type Id,
  isModuleKey,
  isRole,
  isUuid,
  isWorkspaceKind,
  type ModuleKey,
  NotFoundError,
  type Role,
  SelfHostEntitlementProvider,
  ValidationError,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  type ScopeDb,
  type Tx,
  type WithScopeOptions,
  withScope,
} from "@tresorium/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { formatWorkspaceSetCookie } from "./access.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { appendSetCookie, getAuthRuntime } from "./auth.js";
import {
  assertAuthUserExistsLockedOnClient,
  type BootstrapDb,
  type ResolvedMembership,
  resolveMembershipWithEpoch,
  withBootstrapTx,
} from "./bootstrap.js";
import {
  assertAccountWritable,
  assertCanCreateOwnedWorkspace,
  DEFAULT_FAIL_CLOSED_MAX_OWNED_WORKSPACES,
  isDbEntitlementProvider,
} from "./entitlements.js";
import { getV1RuntimeContext, registerV1Route } from "./routes.js";

const INVITE_TOKEN_PREFIX = "trs_inv_";
const DEFAULT_INVITE_TTL_SECONDS = 48 * 60 * 60; // 48 hours
const MAX_INVITE_TTL_SECONDS = 48 * 60 * 60; // 48 hours max
const WORKSPACE_COOKIE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface HouseholdAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface InviteOptions extends HouseholdAuditOptions {
  readonly pool?: ScopeDb;
  readonly ttlSeconds?: number;
  readonly maxMembers?: bigint | null;
}

export interface AcceptInviteOptions extends HouseholdAuditOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly authPool?: pg.Pool;
  readonly entitlementProvider?: EntitlementProvider;
  readonly now?: Date;
}

export interface ChangeRoleOptions extends HouseholdAuditOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly authPool?: pg.Pool;
}

export interface RevokeInviteOptions extends HouseholdAuditOptions {
  readonly pool?: ScopeDb;
}

export interface CreateHouseholdWorkspaceInput {
  readonly name: string;
  readonly baseCurrency?: Currency;
  readonly timezone?: string;
  readonly country?: string;
}

export interface CreateHouseholdWorkspaceOptions extends HouseholdAuditOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly enforceWorkspaceQuota?: boolean;
  readonly requireAccountEntitlement?: boolean;
  readonly requireAuthUser?: boolean;
  readonly maxOwnedWorkspaces?: number | null;
  readonly now?: Date;
}

export interface ListWorkspacesOptions {
  readonly bootstrapDb?: BootstrapDb;
}

export interface ListMembersOptions {
  readonly pool?: ScopeDb;
  readonly authPool?: pg.Pool;
}

export interface ListInvitesOptions {
  readonly pool?: ScopeDb;
}

export interface RunWithMembershipEpochOptions
  extends Omit<WithScopeOptions, "expectedEpoch"> {
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
}

export interface CreatedWorkspaceInviteResult {
  readonly token: string;
  readonly invite: WorkspaceInviteDto;
}

export interface AcceptedInviteResult {
  readonly workspaceId: Id;
  readonly workspaceName: string;
  readonly workspaceKind: WorkspaceKind;
  readonly role: Role;
  readonly epoch: bigint;
  readonly inviteId: Id;
}

export interface ChangeMemberRoleResult {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly previousRole: Role;
  readonly role: Role | null;
  readonly epoch: bigint;
  readonly revokedInviteCount: number;
  readonly revokedPatCount: number;
}

export interface CreatedHouseholdWorkspaceResult {
  readonly workspace: WorkspaceSummaryDto;
  readonly ctx: Ctx;
  readonly epoch: bigint;
  readonly sharedScopeId: Id;
  readonly privateScopeId: Id;
}

export interface RegisterHouseholdRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly authPool?: pg.Pool;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly secureCookies?: boolean;
  readonly entitlementProvider?: EntitlementProvider;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function generateInviteToken(): string {
  return `${INVITE_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
}

function normalizeEmail(raw: string): string {
  if (typeof raw !== "string") {
    throw new ValidationError("Recipient email must be a string", {
      code: "INVALID_EMAIL",
    });
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length < 3 ||
    normalized.length > 320 ||
    !EMAIL_PATTERN.test(normalized)
  ) {
    throw new ValidationError("Recipient email is invalid", {
      code: "INVALID_EMAIL",
    });
  }
  return normalized;
}

function extractRawInviteToken(raw: string): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const extractFromUrl = (parsed: URL): string | null => {
    const rawHash = parsed.hash.replace(/^#/, "");
    if (rawHash) {
      const fromHash = new URLSearchParams(rawHash).get("invite")?.trim();
      if (fromHash) return fromHash;
    }
    const fromQuery = parsed.searchParams.get("invite")?.trim();
    if (fromQuery) return fromQuery;
    return null;
  };

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      return extractFromUrl(new URL(trimmed)) ?? trimmed;
    } catch {
      return trimmed;
    }
  }
  if (trimmed.startsWith("/")) {
    try {
      return extractFromUrl(new URL(trimmed, "https://tresorium.invalid")) ?? trimmed;
    } catch {
      return trimmed;
    }
  }
  if (trimmed.startsWith("#")) {
    const fromHash = new URLSearchParams(trimmed.slice(1)).get("invite")?.trim();
    if (fromHash) return fromHash;
  }
  return trimmed;
}

function normalizeEnabledModules(raw: unknown): ModuleKey[] {
  if (!Array.isArray(raw)) return [];
  const out: ModuleKey[] = [];
  const seen = new Set<ModuleKey>();
  for (const item of raw) {
    if (isModuleKey(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function assertValidCtx(ctx: Ctx): void {
  if (
    !ctx ||
    !isUuid(ctx.workspace_id) ||
    !isUuid(ctx.user_id) ||
    !isRole(ctx.role)
  ) {
    throw new ForbiddenError("Invalid workspace context", {
      code: "INVALID_SCOPE_CONTEXT",
    });
  }
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const uaRaw = request.headers["user-agent"];
  const ua = Array.isArray(uaRaw) ? uaRaw[0] : uaRaw;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

export function isCookieAuthenticatedRequest(request: FastifyRequest): boolean {
  const authHeader = request.headers.authorization;
  const single = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  return !single || single.trim().length === 0;
}

function isRequestSecure(
  request: FastifyRequest,
  configuredSecure?: boolean,
): boolean {
  return Boolean(configuredSecure) || request.protocol === "https";
}

async function safeAuditHousehold(
  options: HouseholdAuditOptions | undefined,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
  },
): Promise<void> {
  const fallbackAuditDb = getAuthRuntime()?.auditDb;
  const auditDb = options?.auditDb ?? fallbackAuditDb;
  if (!auditDb && !options?.auditEnabled) return;
  try {
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: sanitizeAuditIp(options?.auditIp),
        userAgent: sanitizeAuditUserAgent(options?.auditUserAgent),
        at: new Date().toISOString(),
      },
      auditDb ? { db: auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never mask domain errors
  }
}

interface InviteDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly invited_by_user_id: string;
  readonly email: string;
  readonly role: string;
  readonly expires_at: Date | string;
  readonly accepted_at: Date | string | null;
  readonly accepted_by_user_id: string | null;
  readonly revoked_at: Date | string | null;
  readonly created_at: Date | string;
}

function mapInviteRow(row: InviteDbRow): WorkspaceInviteDto {
  const expiresAtIso = new Date(row.expires_at).toISOString();
  const acceptedAtIso = row.accepted_at
    ? new Date(row.accepted_at).toISOString()
    : null;
  const revokedAtIso = row.revoked_at
    ? new Date(row.revoked_at).toISOString()
    : null;

  let status: WorkspaceInviteStatusDto;
  if (acceptedAtIso !== null) {
    status = "accepted";
  } else if (revokedAtIso !== null) {
    status = "revoked";
  } else if (new Date(row.expires_at).getTime() <= Date.now()) {
    status = "expired";
  } else {
    status = "pending";
  }

  if (!isRole(row.role)) {
    throw new Error(`Unexpected invite role: ${row.role}`);
  }

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    email: row.email,
    role: row.role,
    status,
    invitedByUserId: row.invited_by_user_id,
    acceptedByUserId: row.accepted_by_user_id,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: expiresAtIso,
    acceptedAt: acceptedAtIso,
    revokedAt: revokedAtIso,
  };
}

/**
 * Verifies that the caller's membership in `ctx.workspace_id` is still active,
 * holds the exact `ctx.role`, and matches `expectedEpoch`.
 * Designed to be reused directly by M2-04 (`pg-boss`) background workers.
 */
export async function assertActiveMembershipEpoch(
  ctx: Ctx,
  expectedEpoch: bigint,
  db?: BootstrapDb,
): Promise<ResolvedMembership> {
  assertValidCtx(ctx);
  if (expectedEpoch < 1n) {
    throw new ForbiddenError("Invalid membership epoch", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }

  const resolved = await resolveMembershipWithEpoch(
    ctx.user_id,
    ctx.workspace_id,
    db,
  );
  if (resolved.ctx.role !== ctx.role || resolved.epoch !== expectedEpoch) {
    throw new ForbiddenError(
      "Membership epoch or role has changed; aborting stale operation",
      { code: "MEMBERSHIP_EPOCH_CHANGED" },
    );
  }
  return resolved;
}

/**
 * Executes a scoped database transaction bound strictly to `(ctx, expectedEpoch)`.
 * Enforces live epoch verification before entering the transaction, inside
 * PostgreSQL FORCE RLS (`app.epoch`), and again immediately prior to COMMIT so
 * concurrent removals or role changes always roll back with zero writes.
 */
export async function runWithMembershipEpoch<T>(
  ctx: Ctx,
  expectedEpoch: bigint,
  fn: (tx: Tx) => Promise<T>,
  options: RunWithMembershipEpochOptions = {},
): Promise<T> {
  assertValidCtx(ctx);
  if (expectedEpoch < 1n) {
    throw new ForbiddenError("Invalid membership epoch", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }

  if (options.bootstrapDb !== undefined || options.useBootstrapPool === true) {
    await assertActiveMembershipEpoch(ctx, expectedEpoch, options.bootstrapDb);
  }

  return await withScope(ctx, fn, {
    ...(options.pool ? { pool: options.pool } : {}),
    ...(options.role ? { role: options.role } : {}),
    ...(options.resolveContext
      ? { resolveContext: options.resolveContext }
      : {}),
    expectedEpoch,
  });
}

export async function listUserWorkspaces(
  userId: Id,
  options: ListWorkspacesOptions = {},
): Promise<WorkspaceSummaryDto[]> {
  if (!isUuid(userId)) {
    throw new ForbiddenError("Invalid user identifier", {
      code: "INVALID_USER",
    });
  }

  return await withBootstrapTx(options.bootstrapDb, async (client) => {
    const res = await client.query<{
      workspace_id: string;
      kind: string;
      name: string;
      base_currency: string;
      timezone: string;
      country: string;
      enabled_modules: unknown;
      role: string;
      epoch: string;
      created_at: Date | string;
    }>(
      `SELECT workspace_id, kind, name, base_currency, timezone, country,
              enabled_modules, role, epoch::text AS epoch, created_at
       FROM app_bootstrap.list_user_workspaces($1::uuid)`,
      [userId],
    );

    return res.rows.map((row) => {
      if (!isWorkspaceKind(row.kind)) {
        throw new Error(`Unexpected workspace kind: ${row.kind}`);
      }
      if (!isRole(row.role)) {
        throw new Error(`Unexpected membership role: ${row.role}`);
      }
      return {
        id: row.workspace_id,
        kind: row.kind,
        name: row.name,
        baseCurrency: row.base_currency.toUpperCase(),
        timezone: row.timezone,
        country: row.country.toUpperCase(),
        enabledModules: normalizeEnabledModules(row.enabled_modules),
        role: row.role,
        epoch: row.epoch,
        createdAt: new Date(row.created_at).toISOString(),
      };
    });
  });
}

export async function createHouseholdWorkspace(
  userId: Id,
  input: CreateHouseholdWorkspaceInput,
  options: CreateHouseholdWorkspaceOptions = {},
): Promise<CreatedHouseholdWorkspaceResult> {
  if (!isUuid(userId)) {
    throw new ForbiddenError("Invalid user identifier", {
      code: "INVALID_USER",
    });
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 1 || name.length > 120) {
    throw new ValidationError(
      "Household workspace name must be between 1 and 120 characters",
      { code: "INVALID_WORKSPACE_NAME" },
    );
  }

  const baseCurrency = (input.baseCurrency ?? "PLN").trim().toUpperCase();
  const timezone = (input.timezone ?? "Europe/Warsaw").trim();
  const country = (input.country ?? "PL").trim().toUpperCase();

  const created = await withBootstrapTx(options.bootstrapDb, async (client) => {
    if (options.enforceWorkspaceQuota) {
      await assertCanCreateOwnedWorkspace(client, userId, {
        ...(options.maxOwnedWorkspaces !== undefined
          ? { maxOwnedWorkspaces: options.maxOwnedWorkspaces }
          : {}),
        ...(options.requireAccountEntitlement
          ? { requireAccountEntitlement: true }
          : {}),
        failClosedDefault: DEFAULT_FAIL_CLOSED_MAX_OWNED_WORKSPACES,
        checkAccountWritable: true,
        ...(options.now ? { now: options.now } : {}),
      });
    } else if (options.requireAuthUser) {
      const exists = await assertAuthUserExistsLockedOnClient(client, userId);
      if (!exists) {
        throw new ForbiddenError("Account not found", {
          code: "ACCOUNT_NOT_FOUND",
        });
      }
    }

    const res = await client.query<{
      workspace_id: string;
      user_id: string;
      role: string;
      epoch: string;
      shared_scope_id: string;
      private_scope_id: string;
      name: string;
      kind: string;
      base_currency: string;
      timezone: string;
      country: string;
      enabled_modules: unknown;
      created_at: Date | string;
    }>(
      `SELECT workspace_id, user_id, role, epoch::text AS epoch,
              shared_scope_id, private_scope_id, name, kind,
              base_currency, timezone, country, enabled_modules, created_at
       FROM app_bootstrap.create_household_workspace(
         $1::uuid, $2::text, $3::text, $4::text, $5::text
       )`,
      [userId, name, baseCurrency, timezone, country],
    );

    const row = res.rows[0];
    if (!row || !isRole(row.role) || !isWorkspaceKind(row.kind)) {
      throw new Error("Failed to create household workspace");
    }

    const epoch = BigInt(row.epoch);
    const workspace: WorkspaceSummaryDto = {
      id: row.workspace_id,
      kind: row.kind,
      name: row.name,
      baseCurrency: row.base_currency.toUpperCase(),
      timezone: row.timezone,
      country: row.country.toUpperCase(),
      enabledModules: normalizeEnabledModules(row.enabled_modules),
      role: row.role,
      epoch: row.epoch,
      createdAt: new Date(row.created_at).toISOString(),
    };

    return {
      workspace,
      ctx: {
        workspace_id: row.workspace_id,
        user_id: row.user_id,
        role: row.role,
      } satisfies Ctx,
      epoch,
      sharedScopeId: row.shared_scope_id,
      privateScopeId: row.private_scope_id,
    };
  });

  await safeAuditHousehold(options, {
    actor: userId,
    action: AUDIT_ACTIONS.FAMILY_WORKSPACE_CREATE,
    result: "success",
  });

  return created;
}

export async function createWorkspaceInvite(
  ctx: Ctx,
  email: string,
  role: Role,
  options: InviteOptions = {},
): Promise<CreatedWorkspaceInviteResult> {
  assertValidCtx(ctx);
  if (!isRole(role)) {
    throw new ValidationError("Invalid workspace role", {
      code: "INVALID_ROLE",
    });
  }

  if (ctx.role !== "owner") {
    await safeAuditHousehold(options, {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.FAMILY_INVITE_CREATE,
      result: "denied",
    });
    throw new ForbiddenError("Only workspace owners may create invitations", {
      code: "OWNER_REQUIRED",
    });
  }

  const normalizedEmail = normalizeEmail(email);
  const ttlSeconds = Math.trunc(
    options.ttlSeconds ?? DEFAULT_INVITE_TTL_SECONDS,
  );
  if (
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > MAX_INVITE_TTL_SECONDS
  ) {
    throw new ValidationError(
      `Invite TTL must be between 1 and ${MAX_INVITE_TTL_SECONDS} seconds`,
      { code: "INVALID_INVITE_TTL" },
    );
  }

  const token = generateInviteToken();
  const tokenHash = sha256Hex(token);

  const createdInvite = await withScope(
    ctx,
    async (tx) => {
      // Lock the parent workspace row FOR NO KEY UPDATE so concurrent invite creation,
      // acceptance, and role transitions serialize entitlement member-limit enforcement.
      const wsRes = await tx.client.query<{
        id: string;
        kind: string;
        personal_owner_user_id: string | null;
      }>(
        `SELECT id, kind, personal_owner_user_id
         FROM public.workspaces
         WHERE id = app_rls.ctx_workspace_id()
         FOR NO KEY UPDATE`,
      );
      const ws = wsRes.rows[0];
      if (!ws) {
        throw new ForbiddenError("Workspace not accessible", {
          code: "FORBIDDEN",
        });
      }
      if (ws.kind === "personal" || ws.personal_owner_user_id !== null) {
        throw new ForbiddenError(
          "Personal workspaces cannot invite additional members; create a household workspace instead",
          { code: "PERSONAL_WORKSPACE_INVITE_FORBIDDEN" },
        );
      }

      if (options.maxMembers !== undefined && options.maxMembers !== null) {
        const memRes = await tx.client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.memberships
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND status = 'active'`,
        );
        const invRes = await tx.client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.workspace_invites
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND accepted_at IS NULL
             AND revoked_at IS NULL
             AND expires_at > now()`,
        );
        const currentCount =
          BigInt(memRes.rows[0]?.cnt ?? "0") +
          BigInt(invRes.rows[0]?.cnt ?? "0");
        if (currentCount >= options.maxMembers) {
          throw new ConflictError("Workspace member limit reached", {
            code: "ENTITLEMENT_LIMIT_REACHED",
          });
        }
      }

      const inserted = await tx.client.query<InviteDbRow>(
        `INSERT INTO public.workspace_invites (
           workspace_id,
           invited_by_user_id,
           email,
           role,
           token_hash,
           expires_at
         )
         VALUES (
           app_rls.ctx_workspace_id(),
           app_rls.ctx_user_id(),
           $1::text,
           $2::text,
           $3::text,
           now() + ($4::bigint * interval '1 second')
         )
         RETURNING
           id,
           workspace_id,
           invited_by_user_id,
           email,
           role,
           expires_at,
           accepted_at,
           accepted_by_user_id,
           revoked_at,
           created_at`,
        [normalizedEmail, role, tokenHash, String(ttlSeconds)],
      );

      const row = inserted.rows[0];
      if (!row) {
        throw new ForbiddenError("Failed to create workspace invitation", {
          code: "FORBIDDEN",
        });
      }
      return mapInviteRow(row);
    },
    options.pool ? { pool: options.pool } : {},
  );

  await safeAuditHousehold(options, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.FAMILY_INVITE_CREATE,
    result: "success",
  });

  return {
    token,
    invite: createdInvite,
  };
}

/**
 * M2-01 contract: owner-only invitation generator returning a single-use
 * high-entropy token (only SHA-256 hash stored in DB, 48h TTL, email-bound).
 */
export async function invite(
  ctx: Ctx,
  email: string,
  role: Role,
  options: InviteOptions = {},
): Promise<string> {
  const result = await createWorkspaceInvite(ctx, email, role, options);
  return result.token;
}

export async function listWorkspaceInvites(
  ctx: Ctx,
  options: ListInvitesOptions = {},
): Promise<WorkspaceInviteDto[]> {
  assertValidCtx(ctx);
  if (ctx.role !== "owner") {
    throw new ForbiddenError("Only workspace owners may list invitations", {
      code: "OWNER_REQUIRED",
    });
  }

  return await withScope(
    ctx,
    async (tx) => {
      const res = await tx.client.query<InviteDbRow>(
        `SELECT
           id,
           workspace_id,
           invited_by_user_id,
           email,
           role,
           expires_at,
           accepted_at,
           accepted_by_user_id,
           revoked_at,
           created_at
         FROM public.workspace_invites
         WHERE workspace_id = app_rls.ctx_workspace_id()
         ORDER BY created_at DESC, id DESC`,
      );
      return res.rows.map(mapInviteRow);
    },
    options.pool ? { pool: options.pool } : {},
  );
}

async function revokeInviteInTx(
  tx: Tx,
  inviteId: Id,
): Promise<WorkspaceInviteDto> {
  const res = await tx.client.query<InviteDbRow>(
    `UPDATE public.workspace_invites
     SET revoked_at = now(),
         revoked_by_user_id = app_rls.ctx_user_id(),
         revoke_reason = 'revoked_by_owner'
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
       AND accepted_at IS NULL
       AND revoked_at IS NULL
     RETURNING
       id,
       workspace_id,
       invited_by_user_id,
       email,
       role,
       expires_at,
       accepted_at,
       accepted_by_user_id,
       revoked_at,
       created_at`,
    [inviteId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Pending invitation not found", {
      code: "INVITE_NOT_FOUND",
    });
  }
  return mapInviteRow(row);
}

export async function revokeInvite(
  ctx: Ctx,
  inviteId: Id,
  options: RevokeInviteOptions = {},
): Promise<WorkspaceInviteDto> {
  assertValidCtx(ctx);
  if (!isUuid(inviteId)) {
    throw new ValidationError("Invalid invitation identifier", {
      code: "INVALID_INVITE_ID",
    });
  }
  if (ctx.role !== "owner") {
    await safeAuditHousehold(options, {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.FAMILY_INVITE_REVOKE,
      result: "denied",
    });
    throw new ForbiddenError("Only workspace owners may revoke invitations", {
      code: "OWNER_REQUIRED",
    });
  }

  const revoked = await withScope(
    ctx,
    (tx) => revokeInviteInTx(tx, inviteId),
    options.pool ? { pool: options.pool } : {},
  );

  await safeAuditHousehold(options, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.FAMILY_INVITE_REVOKE,
    result: "success",
  });

  return revoked;
}

export async function acceptInvite(
  userId: Id,
  rawToken: string,
  options: AcceptInviteOptions = {},
): Promise<AcceptedInviteResult> {
  if (!isUuid(userId)) {
    throw new ForbiddenError("Invalid user identifier", {
      code: "INVALID_USER",
    });
  }

  const token = extractRawInviteToken(rawToken);
  if (token.length < 16) {
    await safeAuditHousehold(options, {
      actor: userId,
      action: AUDIT_ACTIONS.FAMILY_INVITE_ACCEPT,
      result: "denied",
    });
    throw new ForbiddenError("Invalid invitation token", {
      code: "INVALID_INVITE",
    });
  }

  const authPool = options.authPool ?? getAuthRuntime()?.authPool;
  if (!authPool) {
    throw new Error(
      "Auth database pool is required to verify recipient email before accepting invitations",
    );
  }

  const userRes = await authPool.query<{
    id: string;
    email: string;
    email_verified: boolean;
  }>(
    `SELECT id, email, "emailVerified" AS email_verified
     FROM auth."user"
     WHERE id = $1::uuid
     LIMIT 1`,
    [userId],
  );
  const userRow = userRes.rows[0];
  if (!userRow) {
    await safeAuditHousehold(options, {
      actor: userId,
      action: AUDIT_ACTIONS.FAMILY_INVITE_ACCEPT,
      result: "denied",
    });
    throw new ForbiddenError("User account not found", {
      code: "INVALID_INVITE",
    });
  }

  if (userRow.email_verified !== true) {
    await safeAuditHousehold(options, {
      actor: userId,
      action: AUDIT_ACTIONS.FAMILY_INVITE_ACCEPT,
      result: "denied",
    });
    throw new ForbiddenError(
      "A verified email address is required before accepting an invitation",
      { code: "EMAIL_NOT_VERIFIED" },
    );
  }

  const tokenHash = sha256Hex(token);

  const outcomeRow = await withBootstrapTx(options.bootstrapDb, async (client) => {
    const res = await client.query<{
      outcome: string;
      workspace_id: string | null;
      role: string | null;
      epoch: string | null;
      invite_id: string | null;
      workspace_name: string | null;
      workspace_kind: string | null;
    }>(
      `SELECT outcome, workspace_id, role, epoch::text AS epoch,
              invite_id, workspace_name, workspace_kind
       FROM app_bootstrap.accept_workspace_invite(
         $1::text, $2::uuid, $3::text, $4::boolean
       )`,
      [tokenHash, userId, userRow.email, userRow.email_verified],
    );
    const row = res.rows[0] ?? null;

    // Enforce target invited workspace writability atomically inside the same
    // bootstrap transaction (reusing `client` so no nested pool checkout occurs).
    // Throwing rolls back accept_workspace_invite cleanly without consuming the invite.
    if (
      row &&
      row.outcome === "accepted" &&
      row.workspace_id &&
      options.entitlementProvider &&
      !(options.entitlementProvider instanceof SelfHostEntitlementProvider)
    ) {
      const targetGrant = isDbEntitlementProvider(options.entitlementProvider)
        ? await options.entitlementProvider.getOnClient(
            client,
            row.workspace_id,
          )
        : await options.entitlementProvider.get(row.workspace_id);
      assertAccountWritable(targetGrant, options.now);
    }

    return row;
  });

  if (!outcomeRow || outcomeRow.outcome !== "accepted") {
    await safeAuditHousehold(options, {
      actor: userId,
      action: AUDIT_ACTIONS.FAMILY_INVITE_ACCEPT,
      result: "denied",
    });

    switch (outcomeRow?.outcome) {
      case "email_not_verified":
        throw new ForbiddenError(
          "A verified email address is required before accepting an invitation",
          { code: "EMAIL_NOT_VERIFIED" },
        );
      case "email_mismatch":
        throw new ForbiddenError(
          "Invitation recipient email does not match your account email",
          { code: "EMAIL_MISMATCH" },
        );
      case "expired":
        throw new ForbiddenError("Invitation has expired", {
          code: "INVITE_EXPIRED",
        });
      case "revoked":
        throw new ForbiddenError("Invitation has been revoked", {
          code: "INVITE_REVOKED",
        });
      case "already_accepted":
        throw new ForbiddenError("Invitation has already been used", {
          code: "INVITE_ALREADY_USED",
        });
      case "already_member":
        throw new ConflictError(
          "User is already an active member of this workspace",
          { code: "ALREADY_MEMBER" },
        );
      case "personal_workspace_forbidden":
        throw new ForbiddenError(
          "Cannot accept invitations into a personal workspace",
          { code: "PERSONAL_WORKSPACE_INVITE_FORBIDDEN" },
        );
      default:
        throw new ForbiddenError("Invitation token is invalid", {
          code: "INVALID_INVITE",
        });
    }
  }

  if (
    !outcomeRow.workspace_id ||
    !outcomeRow.invite_id ||
    !outcomeRow.epoch ||
    !isRole(outcomeRow.role) ||
    !isWorkspaceKind(outcomeRow.workspace_kind)
  ) {
    throw new Error("Incomplete invite acceptance result from bootstrap");
  }

  await safeAuditHousehold(options, {
    actor: userId,
    action: AUDIT_ACTIONS.FAMILY_INVITE_ACCEPT,
    result: "success",
  });
  await safeAuditHousehold(options, {
    actor: userId,
    action: AUDIT_ACTIONS.FAMILY_MEMBER_JOIN,
    result: "success",
  });

  return {
    workspaceId: outcomeRow.workspace_id,
    workspaceName: outcomeRow.workspace_name ?? "",
    workspaceKind: outcomeRow.workspace_kind,
    role: outcomeRow.role,
    epoch: BigInt(outcomeRow.epoch),
    inviteId: outcomeRow.invite_id,
  };
}

export async function listWorkspaceMembers(
  ctx: Ctx,
  options: ListMembersOptions = {},
): Promise<ListHouseholdMembersResponseDto> {
  assertValidCtx(ctx);

  const { workspace, memberships } = await withScope(
    ctx,
    async (tx) => {
      const wsRes = await tx.client.query<{
        id: string;
        kind: string;
        name: string;
      }>(
        `SELECT id, kind, name
         FROM public.workspaces
         WHERE id = app_rls.ctx_workspace_id()
         LIMIT 1`,
      );
      const ws = wsRes.rows[0];
      if (!ws || !isWorkspaceKind(ws.kind)) {
        throw new NotFoundError("Workspace not found");
      }

      const memRes = await tx.client.query<{
        user_id: string;
        role: string;
        epoch: string;
        created_at: Date | string;
      }>(
        `SELECT user_id, role, epoch::text AS epoch, created_at
         FROM public.memberships
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND status = 'active'
         ORDER BY
           CASE role WHEN 'owner' THEN 0 WHEN 'member' THEN 1 ELSE 2 END ASC,
           created_at ASC,
           user_id ASC`,
      );

      return {
        workspace: { id: ws.id, kind: ws.kind, name: ws.name },
        memberships: memRes.rows,
      };
    },
    options.pool ? { pool: options.pool } : {},
  );

  const authPool = options.authPool ?? getAuthRuntime()?.authPool;
  const userInfoById = new Map<
    string,
    { readonly name: string; readonly email: string | null }
  >();
  if (authPool && memberships.length > 0) {
    const userIds = memberships.map((m) => m.user_id);
    const usersRes = await authPool.query<{
      id: string;
      name: string;
      email: string;
    }>(
      `SELECT id, name, email
       FROM auth."user"
       WHERE id = ANY($1::uuid[])`,
      [userIds],
    );
    for (const u of usersRes.rows) {
      userInfoById.set(u.id, { name: u.name, email: u.email });
    }
  }

  const members: HouseholdMemberDto[] = memberships.map((m) => {
    if (!isRole(m.role)) {
      throw new Error(`Unexpected member role: ${m.role}`);
    }
    const info = userInfoById.get(m.user_id);
    return {
      userId: m.user_id,
      name: info?.name ?? "",
      email: info?.email ?? null,
      role: m.role,
      epoch: m.epoch,
      joinedAt: new Date(m.created_at).toISOString(),
      isCurrentUser: m.user_id.toLowerCase() === ctx.user_id.toLowerCase(),
    };
  });

  return {
    workspaceId: workspace.id,
    workspaceKind: workspace.kind,
    workspaceName: workspace.name,
    currentUserRole: ctx.role,
    members,
  };
}

export async function changeMemberRole(
  ctx: Ctx,
  userId: Id,
  role: Role | null,
  options: ChangeRoleOptions = {},
): Promise<ChangeMemberRoleResult> {
  assertValidCtx(ctx);
  if (!isUuid(userId)) {
    throw new ValidationError("Invalid target user identifier", {
      code: "INVALID_USER_ID",
    });
  }
  if (role !== null && !isRole(role)) {
    throw new ValidationError("Invalid workspace role", {
      code: "INVALID_ROLE",
    });
  }

  const isVoluntaryLeave =
    role === null && userId.toLowerCase() === ctx.user_id.toLowerCase();

  if (ctx.role !== "owner" && !isVoluntaryLeave) {
    await safeAuditHousehold(options, {
      actor: ctx.user_id,
      action:
        role === null
          ? AUDIT_ACTIONS.PERMISSIONS_MEMBER_REVOKE
          : AUDIT_ACTIONS.PERMISSIONS_ROLE_CHANGE,
      result: "denied",
    });
    throw new ForbiddenError(
      "Only workspace owners may change roles or remove other members",
      { code: "OWNER_REQUIRED" },
    );
  }

  const authPool = options.authPool ?? getAuthRuntime()?.authPool;
  let targetEmail: string | null = null;
  if (authPool) {
    const userRes = await authPool.query<{ email: string }>(
      'SELECT email FROM auth."user" WHERE id = $1::uuid LIMIT 1',
      [userId],
    );
    targetEmail = userRes.rows[0]?.email ?? null;
  }

  const transition = await withBootstrapTx(options.bootstrapDb, async (client) => {
    const res = await client.query<{
      outcome: string;
      previous_role: string | null;
      new_role: string | null;
      new_epoch: string | null;
      revoked_invite_count: number;
    }>(
      `SELECT outcome, previous_role, new_role, new_epoch::text AS new_epoch,
              revoked_invite_count
       FROM app_bootstrap.change_member_role(
         $1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text
       )`,
      [ctx.user_id, ctx.role, ctx.workspace_id, userId, role, targetEmail],
    );
    return res.rows[0] ?? null;
  });

  const auditAction = isVoluntaryLeave
    ? AUDIT_ACTIONS.FAMILY_MEMBER_LEAVE
    : role === null
      ? AUDIT_ACTIONS.PERMISSIONS_MEMBER_REVOKE
      : AUDIT_ACTIONS.PERMISSIONS_ROLE_CHANGE;

  if (!transition || transition.outcome !== "ok") {
    await safeAuditHousehold(options, {
      actor: ctx.user_id,
      action: auditAction,
      result: "denied",
    });

    switch (transition?.outcome) {
      case "last_owner_required":
        throw new ConflictError(
          "Workspace must retain at least one active owner",
          { code: "LAST_OWNER_REQUIRED" },
        );
      case "not_found":
        throw new NotFoundError("Active workspace member not found", {
          code: "MEMBER_NOT_FOUND",
        });
      default:
        throw new ForbiddenError(
          "Insufficient permissions to update workspace membership",
          { code: "FORBIDDEN" },
        );
    }
  }

  if (
    !isRole(transition.previous_role) ||
    (transition.new_role !== null && !isRole(transition.new_role)) ||
    !transition.new_epoch
  ) {
    throw new Error("Unexpected member transition response from bootstrap");
  }

  // Revoke all active workspace-bound Personal Access Tokens for the affected member
  let revokedPatCount = 0;
  if (authPool) {
    const patRevokeRes = await authPool.query<{ id: string }>(
      `UPDATE auth.personal_access_tokens
       SET revoked_at = now()
       WHERE user_id = $1::uuid
         AND workspace_id = $2::uuid
         AND revoked_at IS NULL
       RETURNING id`,
      [userId, ctx.workspace_id],
    );
    revokedPatCount = patRevokeRes.rows.length;
  }

  await safeAuditHousehold(options, {
    actor: ctx.user_id,
    action: auditAction,
    result: "success",
  });

  return {
    workspaceId: ctx.workspace_id,
    userId,
    previousRole: transition.previous_role,
    role: transition.new_role,
    epoch: BigInt(transition.new_epoch),
    revokedInviteCount: Number(transition.revoked_invite_count ?? 0),
    revokedPatCount,
  };
}

/**
 * M2-01 contract: workspace-row-locked role update / member revocation.
 * Locks `public.workspaces FOR UPDATE`, ensures >= 1 active owner always remains,
 * increments `memberships.epoch`, revokes pending invites & workspace-bound PATs,
 * and never deletes or transfers private rows or private DEKs.
 */
export async function changeRole(
  ctx: Ctx,
  userId: Id,
  role: Role | null,
  options: ChangeRoleOptions = {},
): Promise<void> {
  await changeMemberRole(ctx, userId, role, options);
}

function formatRoleChangeResponse(
  result: ChangeMemberRoleResult,
): MemberRoleChangeResponseDto {
  return {
    workspaceId: result.workspaceId,
    userId: result.userId,
    previousRole: result.previousRole,
    role: result.role,
    epoch: result.epoch.toString(),
    revokedInviteCount: result.revokedInviteCount,
    revokedPatCount: result.revokedPatCount,
  };
}

function setActiveWorkspaceCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  workspaceId: string,
  secureCookies?: boolean,
): void {
  if (!isCookieAuthenticatedRequest(request)) return;
  appendSetCookie(
    reply,
    formatWorkspaceSetCookie(workspaceId, {
      secure: isRequestSecure(request, secureCookies),
      maxAgeSeconds: WORKSPACE_COOKIE_TTL_SECONDS,
    }),
  );
}

function clearActiveWorkspaceCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  secureCookies?: boolean,
): void {
  if (!isCookieAuthenticatedRequest(request)) return;
  appendSetCookie(
    reply,
    formatWorkspaceSetCookie("", {
      secure: isRequestSecure(request, secureCookies),
      maxAgeSeconds: 0,
    }),
  );
}

export function registerHouseholdRoutes(
  app: FastifyInstance,
  options: RegisterHouseholdRoutesOptions = {},
): void {
  const resolveAuthPool = (): pg.Pool | undefined =>
    options.authPool ?? getAuthRuntime(app)?.authPool;
  const resolveBootstrapDb = (): BootstrapDb | undefined =>
    options.bootstrapDb ?? getAuthRuntime(app)?.bootstrapDb;
  const resolveAuditDb = (): AuditDb | undefined =>
    options.auditDb ?? getAuthRuntime(app)?.auditDb;
  const resolveSecureCookies = (): boolean | undefined =>
    options.secureCookies ?? getAuthRuntime(app)?.secureCookies;

  registerV1Route(app, {
    method: "GET",
    path: "/workspaces",
    scope: "read:workspace",
    idempotent: false,
    allowFallbackToDefaultOnStaleCookie: true,
    summary: "List active workspaces for the authenticated user",
    tags: ["workspace", "household"],
    responseSchema: ListWorkspacesResponseSchema,
    handler: async ({ request, ctx }) => {
      const allWorkspaces = await listUserWorkspaces(ctx.user_id, {
        ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
      });
      const workspaces = isCookieAuthenticatedRequest(request)
        ? allWorkspaces
        : allWorkspaces.filter(
            (w) => w.id.toLowerCase() === ctx.workspace_id.toLowerCase(),
          );
      return {
        statusCode: 200,
        body: {
          activeWorkspaceId: ctx.workspace_id,
          workspaces,
        },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/workspaces",
    scope: "read:workspace",
    idempotent: false,
    allowFallbackToDefaultOnStaleCookie: true,
    summary: "Create a new household workspace and provision owner scopes",
    tags: ["workspace", "household"],
    bodySchema: CreateWorkspaceBodySchema,
    responseSchema: WorkspaceResponseSchema,
    handler: async ({ request, reply, ctx, body }) => {
      if (!isCookieAuthenticatedRequest(request)) {
        throw new ForbiddenError(
          "Creating a workspace requires an interactive browser session",
          { code: "SESSION_REQUIRED" },
        );
      }
      const meta = getRequestAuditMeta(request);
      const v1Runtime = getV1RuntimeContext(app);
      const entitlementProvider =
        options.entitlementProvider ?? v1Runtime.entitlementProvider;
      const enforceWorkspaceQuota =
        entitlementProvider !== undefined &&
        !(entitlementProvider instanceof SelfHostEntitlementProvider);
      const isDbBacked = isDbEntitlementProvider(entitlementProvider);
      let maxOwnedWorkspacesOverride: number | null | undefined;
      if (enforceWorkspaceQuota && entitlementProvider && !isDbBacked) {
        const activeGrant = await entitlementProvider.get(ctx.workspace_id);
        if (
          activeGrant.ownerUserId === ctx.user_id &&
          activeGrant.maxOwnedWorkspaces !== undefined
        ) {
          maxOwnedWorkspacesOverride = activeGrant.maxOwnedWorkspaces;
        }
      }
      const created = await createHouseholdWorkspace(
        ctx.user_id,
        {
          name: body.name,
          ...(body.baseCurrency ? { baseCurrency: body.baseCurrency } : {}),
          ...(body.timezone ? { timezone: body.timezone } : {}),
          ...(body.country ? { country: body.country } : {}),
        },
        {
          ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
          ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          enforceWorkspaceQuota,
          requireAccountEntitlement: isDbBacked,
          requireAuthUser: true,
          ...(maxOwnedWorkspacesOverride !== undefined
            ? { maxOwnedWorkspaces: maxOwnedWorkspacesOverride }
            : {}),
          ...(v1Runtime.now ? { now: new Date(v1Runtime.now()) } : {}),
          ...meta,
        },
      );

      setActiveWorkspaceCookie(
        request,
        reply,
        created.workspace.id,
        resolveSecureCookies(),
      );

      return {
        statusCode: 201,
        body: { workspace: created.workspace },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/workspaces/switch",
    scope: "read:workspace",
    idempotent: false,
    allowFallbackToDefaultOnStaleCookie: true,
    summary: "Switch active session workspace after verifying active membership",
    tags: ["workspace", "household"],
    bodySchema: SwitchWorkspaceBodySchema,
    responseSchema: SwitchWorkspaceResponseSchema,
    handler: async ({ request, reply, ctx, body }) => {
      if (
        !isCookieAuthenticatedRequest(request) &&
        body.workspaceId.toLowerCase() !== ctx.workspace_id.toLowerCase()
      ) {
        throw new ForbiddenError(
          "Personal access token is bound to a single workspace",
          { code: "WORKSPACE_MISMATCH" },
        );
      }
      const resolved = await resolveMembershipWithEpoch(
        ctx.user_id,
        body.workspaceId,
        resolveBootstrapDb(),
      );

      setActiveWorkspaceCookie(
        request,
        reply,
        resolved.ctx.workspace_id,
        resolveSecureCookies(),
      );

      return {
        statusCode: 200,
        body: {
          activeWorkspaceId: resolved.ctx.workspace_id,
          role: resolved.ctx.role,
          epoch: resolved.epoch.toString(),
        },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/household/members",
    scope: "read:workspace",
    idempotent: false,
    summary: "List active members and roles in the active workspace",
    tags: ["household"],
    responseSchema: ListHouseholdMembersResponseSchema,
    handler: async ({ ctx }) => {
      const data = await listWorkspaceMembers(ctx, {
        ...(options.scopePool ? { pool: options.scopePool } : {}),
        ...(resolveAuthPool() ? { authPool: resolveAuthPool() } : {}),
      });
      return {
        statusCode: 200,
        body: data,
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/household/members/:userId",
    scope: "admin:members",
    moduleKey: "household",
    idempotent: false,
    summary:
      "Change a workspace member's role with workspace-locked last-owner guard and epoch bump",
    tags: ["household"],
    paramsSchema: HouseholdMemberUserIdParamsSchema,
    bodySchema: ChangeMemberRoleBodySchema,
    responseSchema: MemberRoleChangeResponseSchema,
    handler: async ({ request, ctx, params, body }) => {
      // Narrow ownership-transfer escape hatch during read-only grace: allow
      // promoting an active household member to `owner` so a sole owner can
      // transfer ownership and self-delete, while keeping demotions/other
      // role changes blocked with 403 WORKSPACE_TRIAL_EXPIRED / WORKSPACE_SUSPENDED.
      if (body.role !== "owner") {
        const v1Runtime = getV1RuntimeContext(app);
        const entitlementProvider =
          options.entitlementProvider ?? v1Runtime.entitlementProvider;
        if (entitlementProvider) {
          const activeGrant = await entitlementProvider.get(ctx.workspace_id);
          assertAccountWritable(
            activeGrant,
            v1Runtime.now ? new Date(v1Runtime.now()) : undefined,
          );
        }
      }
      const meta = getRequestAuditMeta(request);
      const changed = await changeMemberRole(ctx, params.userId, body.role, {
        ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
        ...(resolveAuthPool() ? { authPool: resolveAuthPool() } : {}),
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 200,
        body: formatRoleChangeResponse(changed),
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/household/members/:userId",
    scope: "admin:members",
    idempotent: false,
    summary:
      "Remove a member from the workspace, bumping epoch and revoking access without touching private rows or DEKs",
    tags: ["household"],
    paramsSchema: HouseholdMemberUserIdParamsSchema,
    responseSchema: MemberRoleChangeResponseSchema,
    handler: async ({ request, reply, ctx, params }) => {
      const meta = getRequestAuditMeta(request);
      const removed = await changeMemberRole(ctx, params.userId, null, {
        ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
        ...(resolveAuthPool() ? { authPool: resolveAuthPool() } : {}),
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });

      if (params.userId.toLowerCase() === ctx.user_id.toLowerCase()) {
        clearActiveWorkspaceCookie(request, reply, resolveSecureCookies());
      }

      return {
        statusCode: 200,
        body: formatRoleChangeResponse(removed),
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/household/leave",
    scope: "read:workspace",
    idempotent: false,
    summary:
      "Voluntarily leave the active workspace while guaranteeing at least one active owner remains",
    tags: ["household"],
    responseSchema: MemberRoleChangeResponseSchema,
    handler: async ({ request, reply, ctx }) => {
      const meta = getRequestAuditMeta(request);
      const left = await changeMemberRole(ctx, ctx.user_id, null, {
        ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
        ...(resolveAuthPool() ? { authPool: resolveAuthPool() } : {}),
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });

      clearActiveWorkspaceCookie(request, reply, resolveSecureCookies());

      return {
        statusCode: 200,
        body: formatRoleChangeResponse(left),
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/household/invites",
    scope: "admin:members",
    idempotent: false,
    summary:
      "List workspace invitations (owner-only; never exposes token hashes)",
    tags: ["household"],
    responseSchema: ListWorkspaceInvitesResponseSchema,
    handler: async ({ ctx }) => {
      const invites = await listWorkspaceInvites(ctx, {
        ...(options.scopePool ? { pool: options.scopePool } : {}),
      });
      return {
        statusCode: 200,
        body: { invites },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/household/invites",
    scope: "admin:members",
    moduleKey: "household",
    idempotent: false,
    summary:
      "Create a 48-hour SHA-256 hashed, email-bound single-use household invitation (owner-only)",
    tags: ["household"],
    bodySchema: CreateWorkspaceInviteBodySchema,
    responseSchema: CreateWorkspaceInviteResponseSchema,
    handler: async ({ request, ctx, body }) => {
      let maxMembers: bigint | null = null;
      if (options.entitlementProvider) {
        const grant = await options.entitlementProvider.get(ctx.workspace_id);
        maxMembers = grant.limits.members;
      }

      const meta = getRequestAuditMeta(request);
      const created: CreateWorkspaceInviteResponseDto =
        await createWorkspaceInvite(ctx, body.email, body.role, {
          ...(options.scopePool ? { pool: options.scopePool } : {}),
          ...(maxMembers !== null ? { maxMembers } : {}),
          ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ...meta,
        });
      return {
        statusCode: 201,
        body: created,
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/household/invites/:id",
    scope: "admin:members",
    idempotent: true,
    summary: "Revoke a pending workspace invitation (owner-only)",
    tags: ["household"],
    paramsSchema: WorkspaceInviteIdParamsSchema,
    responseSchema: WorkspaceInviteResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      if (ctx.role !== "owner") {
        throw new ForbiddenError("Only workspace owners may revoke invitations", {
          code: "OWNER_REQUIRED",
        });
      }
      const meta = getRequestAuditMeta(request);
      const inviteRecord = await revokeInviteInTx(tx!, params.id);
      await safeAuditHousehold(
        {
          ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ...meta,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.FAMILY_INVITE_REVOKE,
          result: "success",
        },
      );
      return {
        statusCode: 200,
        body: { invite: inviteRecord },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/household/invites/accept",
    scope: "read:workspace",
    idempotent: false,
    allowFallbackToDefaultOnStaleCookie: true,
    summary:
      "Accept a single-use household invitation for the authenticated user's verified email",
    tags: ["household"],
    bodySchema: AcceptWorkspaceInviteBodySchema,
    responseSchema: AcceptWorkspaceInviteResponseSchema,
    handler: async ({ request, reply, ctx, body }) => {
      if (!isCookieAuthenticatedRequest(request)) {
        throw new ForbiddenError(
          "Accepting an invitation requires an interactive browser session",
          { code: "SESSION_REQUIRED" },
        );
      }
      const meta = getRequestAuditMeta(request);
      const v1Runtime = getV1RuntimeContext(app);
      const entitlementProvider =
        options.entitlementProvider ?? v1Runtime.entitlementProvider;
      const accepted = await acceptInvite(ctx.user_id, body.token, {
        ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
        ...(resolveAuthPool() ? { authPool: resolveAuthPool() } : {}),
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...(entitlementProvider ? { entitlementProvider } : {}),
        ...(v1Runtime.now ? { now: new Date(v1Runtime.now()) } : {}),
        ...meta,
      });

      setActiveWorkspaceCookie(
        request,
        reply,
        accepted.workspaceId,
        resolveSecureCookies(),
      );

      const response: AcceptWorkspaceInviteResponseDto = {
        workspaceId: accepted.workspaceId,
        workspaceName: accepted.workspaceName,
        workspaceKind: accepted.workspaceKind,
        role: accepted.role,
        epoch: accepted.epoch.toString(),
        inviteId: accepted.inviteId,
      };
      return {
        statusCode: 200,
        body: response,
      };
    },
  });
}
