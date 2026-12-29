import {
  type BusinessWorkspaceResponseDto,
  BusinessWorkspaceResponseSchema,
  CreateBusinessWorkspaceBodySchema,
  type CreateBusinessWorkspaceResponseDto,
  CreateBusinessWorkspaceResponseSchema,
  MarkOwnerTransferBodySchema,
  MarkOwnerTransferResponseSchema,
  TransactionIdParamsSchema,
  type WorkspaceSummaryDto,
} from "@tresorium/contracts";
import {
  assertNoCardSecretsInText,
  ConflictError,
  type Ctx,
  type Currency,
  type EntitlementProvider,
  ForbiddenError,
  type Id,
  type Instant,
  isModuleKey,
  isRole,
  isUuid,
  isWorkspaceKind,
  type ModuleKey,
  NotFoundError,
  type Role,
  type Scope,
  SelfHostEntitlementProvider,
  ValidationError,
} from "@tresorium/core";
import {
  getDefaultScopePool,
  registerAfterCommit,
  type ScopeDb,
  type Tx,
  withScope,
} from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { getAuthRuntime } from "./auth.js";
import {
  assertAuthUserExistsLockedOnClient,
  type BootstrapDb,
  withBootstrapTx,
} from "./bootstrap.js";
import {
  assertCanCreateOwnedWorkspace,
  DEFAULT_FAIL_CLOSED_MAX_OWNED_WORKSPACES,
  isDbEntitlementProvider,
} from "./entitlements.js";
import { isCookieAuthenticatedRequest } from "./household.js";
import { getV1RuntimeContext, registerV1Route } from "./routes.js";
import { loadTransactionDtoById } from "./transactions.js";
import {
  ensureActiveScopeDek,
  type KekKeyring,
  loadKeyringFromEnv,
} from "./vault.js";

const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export interface BusinessAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface CreateBusinessWorkspaceOptions extends BusinessAuditOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly scopePool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly requireDekProvisioning?: boolean;
  readonly baseCurrency?: Currency;
  readonly timezone?: string;
  readonly enforceWorkspaceQuota?: boolean;
  readonly requireAccountEntitlement?: boolean;
  readonly requireAuthUser?: boolean;
  readonly maxOwnedWorkspaces?: number | null;
  readonly now?: Date;
}

export interface CreatedBusinessWorkspaceDetailed {
  readonly workspace: WorkspaceSummaryDto;
  readonly taxId: string | null;
  readonly ctx: Ctx;
  readonly epoch: bigint;
  readonly sharedScopeId: Id;
  readonly privateScopeId: Id;
}

export interface MarkOwnerTransferOptions {
  readonly ownerTransfer?: boolean;
}

export interface RegisterBusinessRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly entitlementProvider?: EntitlementProvider;
  readonly now?: () => Instant;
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

async function safeAuditBusiness(
  options: BusinessAuditOptions | undefined,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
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
        scope: params.scope ?? null,
      },
      auditDb ? { db: auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never mask domain errors
  }
}

function normalizeBusinessTaxId(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 64 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new ValidationError(
      "Business tax ID must be between 1 and 64 printable characters",
      { code: "INVALID_TAX_ID" },
    );
  }
  assertNoCardSecretsInText(trimmed, "taxId");
  return trimmed;
}

async function readCallerContext(tx: Tx): Promise<{
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}> {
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
    throw new ForbiddenError("Invalid active workspace context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

function tryLoadDefaultKeyring(explicit?: KekKeyring): KekKeyring | undefined {
  if (explicit) return explicit;
  try {
    return loadKeyringFromEnv();
  } catch {
    return undefined;
  }
}

/**
 * Idempotently ensures active encryption DEKs exist for both `shared` and `private`
 * scopes of a business workspace. Safe to retry on transient post-bootstrap failures.
 */
export async function ensureBusinessWorkspaceDeks(
  ctx: Ctx,
  scopes: { readonly sharedScopeId: Id; readonly privateScopeId: Id },
  options: {
    readonly scopePool: ScopeDb;
    readonly keyring: KekKeyring;
    readonly epoch?: bigint;
    readonly maxAttempts?: number;
  },
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? 3;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await withScope(
        ctx,
        async (tx) => {
          await ensureActiveScopeDek(
            tx,
            {
              workspace_id: ctx.workspace_id,
              scope_id: scopes.sharedScopeId,
              owner_user_id: ctx.user_id,
              visibility: "shared",
            },
            { keyring: options.keyring },
          );
          await ensureActiveScopeDek(
            tx,
            {
              workspace_id: ctx.workspace_id,
              scope_id: scopes.privateScopeId,
              owner_user_id: ctx.user_id,
              visibility: "private",
            },
            { keyring: options.keyring },
          );
        },
        {
          pool: options.scopePool,
          ...(options.epoch !== undefined ? { expectedEpoch: options.epoch } : {}),
        },
      );
      return;
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts) {
        throw err;
      }
    }
  }
  if (lastError) throw lastError;
}

/**
 * Provisions a brand-new isolated `business` workspace with its own owner membership,
 * separate `shared` and `private` scopes, and distinct per-scope DEKs.
 * Never converts an existing personal or household workspace.
 */
export async function createBusinessWorkspaceDetailed(
  userId: Id,
  name: string,
  country: string,
  taxId: string | null,
  options: CreateBusinessWorkspaceOptions = {},
): Promise<CreatedBusinessWorkspaceDetailed> {
  if (!isUuid(userId)) {
    throw new ForbiddenError("Invalid user identifier", {
      code: "INVALID_USER",
    });
  }
  const trimmedName = typeof name === "string" ? name.trim() : "";
  if (trimmedName.length < 1 || trimmedName.length > 120) {
    throw new ValidationError(
      "Business workspace name must be between 1 and 120 characters",
      { code: "INVALID_WORKSPACE_NAME" },
    );
  }
  assertNoCardSecretsInText(trimmedName, "name");

  const normalizedCountry = (country || "PL").trim().toUpperCase();
  if (!COUNTRY_PATTERN.test(normalizedCountry)) {
    throw new ValidationError("Country must be a 2-letter ISO code", {
      code: "INVALID_COUNTRY",
    });
  }

  const normalizedTaxId = normalizeBusinessTaxId(taxId);
  const baseCurrency = (options.baseCurrency ?? "PLN").trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(baseCurrency)) {
    throw new ValidationError("Base currency must be a 3-letter ISO code", {
      code: "INVALID_CURRENCY",
    });
  }

  const timezone = (options.timezone ?? "Europe/Warsaw").trim();
  if (timezone.length === 0 || timezone.length > 120) {
    throw new ValidationError("Timezone must be non-empty", {
      code: "INVALID_TIMEZONE",
    });
  }

  const resolvedKeyring = tryLoadDefaultKeyring(options.keyring);
  const resolvedScopePool =
    options.scopePool ??
    getAuthRuntime()?.scopePool ??
    (options.requireDekProvisioning ? await getDefaultScopePool() : undefined);

  if (options.requireDekProvisioning && (!resolvedScopePool || !resolvedKeyring)) {
    throw new Error(
      "Business workspace creation requires an active database scope pool and vault keyring for DEK provisioning",
    );
  }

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
      tax_id: string | null;
      base_currency: string;
      timezone: string;
      country: string;
      enabled_modules: unknown;
      created_at: Date | string;
    }>(
      `SELECT workspace_id, user_id, role, epoch::text AS epoch,
              shared_scope_id, private_scope_id, name, kind, tax_id,
              base_currency, timezone, country, enabled_modules, created_at
       FROM app_bootstrap.create_business_workspace(
         $1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text
       )`,
      [
        userId,
        trimmedName,
        normalizedCountry,
        normalizedTaxId,
        baseCurrency,
        timezone,
      ],
    );

    const row = res.rows[0];
    if (!row || !isRole(row.role) || !isWorkspaceKind(row.kind)) {
      throw new Error("Failed to create business workspace");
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
      taxId: row.tax_id,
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

  // Provision distinct active DEKs for both brand-new business scopes with retry & idempotency
  if (resolvedScopePool && resolvedKeyring) {
    await ensureBusinessWorkspaceDeks(
      created.ctx,
      {
        sharedScopeId: created.sharedScopeId,
        privateScopeId: created.privateScopeId,
      },
      {
        scopePool: resolvedScopePool,
        keyring: resolvedKeyring,
        epoch: created.epoch,
      },
    );
  }

  // Audit workspace creation without ever logging tax_id
  await safeAuditBusiness(options, {
    actor: userId,
    action: AUDIT_ACTIONS.BUSINESS_WORKSPACE_CREATE,
    result: "success",
  });

  return created;
}

export async function createBusinessWorkspace(
  userId: Id,
  name: string,
  country: string,
  taxId: string | null,
  options: CreateBusinessWorkspaceOptions = {},
): Promise<Id> {
  const created = await createBusinessWorkspaceDetailed(
    userId,
    name,
    country,
    taxId,
    options,
  );
  return created.workspace.id;
}

/**
 * Explicitly marks (or unmarks) a posted ordinary transaction as an owner transfer
 * independently inside the caller's active workspace, with zero cross-workspace links.
 * Marked transactions still affect account balances while being excluded from income,
 * consumption, budgets, forecast baselines, and business income bases.
 */
export async function markOwnerTransfer(
  tx: Tx,
  transactionId: Id,
  revision: bigint,
  options: MarkOwnerTransferOptions = {},
): Promise<void> {
  if (!isUuid(transactionId)) {
    throw new ValidationError("Invalid transaction identifier", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  if (revision < 1n) {
    throw new ValidationError("Transaction revision must be positive", {
      code: "INVALID_REVISION",
    });
  }

  const caller = await readCallerContext(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError("Viewers cannot mark owner transfers", {
      code: "FORBIDDEN",
    });
  }

  const targetFlag = options.ownerTransfer ?? true;

  const lockedRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    status: "posted" | "voided";
    posting_kind: "ordinary" | "balance_adjustment";
    owner_transfer: boolean;
    revision: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       status,
       posting_kind,
       owner_transfer,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [transactionId],
  );
  const current = lockedRes.rows[0];
  if (!current) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (BigInt(current.revision) !== revision) {
    throw new ConflictError("Transaction was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: revision.toString(),
        currentRevision: current.revision,
      },
    });
  }

  if (current.status !== "posted") {
    throw new ConflictError(
      "Cannot mark a voided transaction as an owner transfer",
      { code: "TRANSACTION_VOIDED" },
    );
  }

  if (current.posting_kind !== "ordinary") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be marked as owner transfers",
      { code: "BALANCE_ADJUSTMENT_OWNER_TRANSFER_FORBIDDEN" },
    );
  }

  if (targetFlag) {
    const pairRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.transfer_pairs
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND status = 'confirmed'
         AND (left_transaction_id = $3::uuid OR right_transaction_id = $3::uuid)
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (pairRes.rows.length > 0) {
      throw new ConflictError(
        "Transaction is already paired as an internal transfer within this workspace",
        { code: "TRANSFER_PAIR_CONFLICT" },
      );
    }
    const reservePayRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.reserve_payments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (reservePayRes.rows.length > 0) {
      throw new ConflictError(
        "Transaction is allocated to a business reserve payment and cannot be marked as an owner transfer",
        { code: "LINKED_RESERVE_PAYMENT" },
      );
    }
    const costAllocRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (costAllocRes.rows.length > 0) {
      throw new ConflictError(
        "Transaction is allocated to a business cost and cannot be marked as an owner transfer",
        { code: "LINKED_BUSINESS_COST_ALLOCATION" },
      );
    }
    const allowanceRes = await tx.client.query<{
      linked_ids: string[] | null;
    }>(
      `SELECT CASE
         WHEN pg_catalog.to_regprocedure('app_rls.has_reconciled_allowance_links(uuid, uuid[])') IS NOT NULL
         THEN app_rls.has_reconciled_allowance_links($1::uuid, ARRAY[$2::uuid])
         ELSE ARRAY[]::uuid[]
       END AS linked_ids`,
      [current.scope_id, current.id],
    );
    if ((allowanceRes.rows[0]?.linked_ids?.length ?? 0) > 0) {
      throw new ConflictError(
        "Transaction is reconciled to a family allowance entry and cannot be marked as an owner transfer",
        { code: "LINKED_ALLOWANCE_ENTRY" },
      );
    }
  }

  await tx.client.query(
    `UPDATE public.transactions
     SET owner_transfer = $2::boolean,
         revision = revision + 1
     WHERE id = $1::uuid`,
    [current.id, targetFlag],
  );
}

export async function getBusinessWorkspaceDetail(
  tx: Tx,
  options: { readonly keyring?: KekKeyring } = {},
): Promise<BusinessWorkspaceResponseDto> {
  const wsRes = await tx.client.query<{
    id: string;
    kind: string;
    name: string;
    tax_id: string | null;
    base_currency: string;
    timezone: string;
    country: string;
    enabled_modules: unknown;
    created_at: Date | string;
    revision: string;
  }>(
    `SELECT
       id,
       kind,
       name,
       tax_id,
       base_currency,
       timezone,
       country,
       enabled_modules,
       created_at,
       revision::text AS revision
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
  if (ws.kind !== "business") {
    throw new ForbiddenError(
      "Business workspace details are only accessible inside a business workspace",
      { code: "BUSINESS_WORKSPACE_REQUIRED" },
    );
  }

  // Idempotent DEK recovery: if a post-bootstrap failure interrupted initial DEK provisioning,
  // active writers automatically ensure both visible workspace scopes have active DEKs.
  const caller = await readCallerContext(tx);
  const effectiveKeyring = tryLoadDefaultKeyring(options.keyring);
  if (
    effectiveKeyring &&
    (caller.role === "owner" || caller.role === "member")
  ) {
    const missingDekScopes = await tx.client.query<{
      workspace_id: string;
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT s.workspace_id, s.id, s.owner_user_id, s.visibility
       FROM public.scopes AS s
       WHERE s.workspace_id = app_rls.ctx_workspace_id()
         AND (
           s.visibility = 'shared'
           OR (s.visibility = 'private' AND s.owner_user_id = app_rls.ctx_user_id())
         )
         AND NOT EXISTS (
           SELECT 1
           FROM public.key_versions AS dk
           WHERE dk.workspace_id = s.workspace_id
             AND dk.scope_id = s.id
             AND dk.status = 'active'
         )`,
    );
    for (const s of missingDekScopes.rows) {
      await ensureActiveScopeDek(
        tx,
        {
          workspace_id: s.workspace_id,
          scope_id: s.id,
          owner_user_id: s.owner_user_id,
          visibility: s.visibility,
        },
        { keyring: effectiveKeyring },
      );
    }
  }

  const baseCurrency = ws.base_currency.toUpperCase();
  const summaryRes = await tx.client.query<{
    marked_count: string;
    inflow_minor: string;
    outflow_minor: string;
    unconverted_count: string;
  }>(
    `SELECT
       COUNT(*)::text AS marked_count,
       COALESCE(SUM(
         CASE
           WHEN upper(currency) = $1::text AND amount_minor > 0 THEN amount_minor
           WHEN upper(currency) <> $1::text AND upper(COALESCE(base_currency, '')) = $1::text AND base_amount_minor > 0 THEN base_amount_minor
           ELSE 0
         END
       ), 0)::text AS inflow_minor,
       COALESCE(SUM(
         CASE
           WHEN upper(currency) = $1::text AND amount_minor < 0 THEN -amount_minor
           WHEN upper(currency) <> $1::text AND upper(COALESCE(base_currency, '')) = $1::text AND base_amount_minor < 0 THEN -base_amount_minor
           ELSE 0
         END
       ), 0)::text AS outflow_minor,
       COUNT(*) FILTER (
         WHERE upper(currency) <> $1::text
           AND (base_amount_minor IS NULL OR upper(COALESCE(base_currency, '')) <> $1::text)
       )::text AS unconverted_count
     FROM public.transactions
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND status = 'posted'
       AND voided_at IS NULL
       AND owner_transfer = true`,
    [baseCurrency],
  );
  const byCurrencyRes = await tx.client.query<{
    currency: string;
    marked_count: string;
    inflow_minor: string;
    outflow_minor: string;
  }>(
    `SELECT
       upper(currency) AS currency,
       COUNT(*)::text AS marked_count,
       COALESCE(SUM(CASE WHEN amount_minor > 0 THEN amount_minor ELSE 0 END), 0)::text AS inflow_minor,
       COALESCE(SUM(CASE WHEN amount_minor < 0 THEN -amount_minor ELSE 0 END), 0)::text AS outflow_minor
     FROM public.transactions
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND status = 'posted'
       AND voided_at IS NULL
       AND owner_transfer = true
     GROUP BY upper(currency)
     ORDER BY upper(currency) ASC`,
  );
  const sum = summaryRes.rows[0];

  return {
    workspace: {
      id: ws.id,
      kind: "business",
      name: ws.name,
      taxId: ws.tax_id,
      baseCurrency,
      timezone: ws.timezone,
      country: ws.country.toUpperCase(),
      enabledModules: normalizeEnabledModules(ws.enabled_modules),
      createdAt: new Date(ws.created_at).toISOString(),
      revision: ws.revision,
    },
    ownerTransferSummary: {
      markedCount: Number(sum?.marked_count ?? "0"),
      currency: baseCurrency,
      inflowMinor: BigInt(sum?.inflow_minor ?? "0").toString(),
      outflowMinor: BigInt(sum?.outflow_minor ?? "0").toString(),
      unconvertedCount: Number(sum?.unconverted_count ?? "0"),
      byCurrency: byCurrencyRes.rows.map((row) => ({
        currency: row.currency,
        markedCount: Number(row.marked_count),
        inflowMinor: BigInt(row.inflow_minor).toString(),
        outflowMinor: BigInt(row.outflow_minor).toString(),
      })),
    },
  };
}

export function registerBusinessRoutes(
  app: FastifyInstance,
  options: RegisterBusinessRoutesOptions = {},
): void {
  const resolveBootstrapDb = (): BootstrapDb | undefined =>
    options.bootstrapDb ?? getAuthRuntime(app)?.bootstrapDb;
  const resolveAuditDb = (): AuditDb | undefined =>
    options.auditDb ?? getAuthRuntime(app)?.auditDb;
  const resolveKeyring = (): KekKeyring | undefined =>
    tryLoadDefaultKeyring(options.keyring);
  const resolveScopePool = async (): Promise<ScopeDb> =>
    options.scopePool ??
    getAuthRuntime(app)?.scopePool ??
    (await getDefaultScopePool());

  registerV1Route(app, {
    method: "POST",
    path: "/workspaces/business",
    scope: "read:workspace",
    idempotent: false,
    allowFallbackToDefaultOnStaleCookie: true,
    summary:
      "Create an isolated business workspace with separate scopes, keys, and tax_id (requires interactive browser session; does not auto-switch active workspace)",
    tags: ["workspace", "business"],
    bodySchema: CreateBusinessWorkspaceBodySchema,
    responseSchema: CreateBusinessWorkspaceResponseSchema,
    handler: async ({ request, ctx, body }) => {
      if (!isCookieAuthenticatedRequest(request)) {
        throw new ForbiddenError(
          "Creating a business workspace requires an interactive browser session",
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
      const scopePool = await resolveScopePool();
      const keyring = resolveKeyring();
      const nowDate = options.now
        ? new Date(options.now())
        : v1Runtime.now
          ? new Date(v1Runtime.now())
          : undefined;
      const created = await createBusinessWorkspaceDetailed(
        ctx.user_id,
        body.name,
        body.country ?? "PL",
        body.taxId ?? null,
        {
          ...(resolveBootstrapDb() ? { bootstrapDb: resolveBootstrapDb() } : {}),
          scopePool,
          ...(keyring ? { keyring } : {}),
          requireDekProvisioning: true,
          ...(body.baseCurrency ? { baseCurrency: body.baseCurrency } : {}),
          ...(body.timezone ? { timezone: body.timezone } : {}),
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
          ...(nowDate ? { now: nowDate } : {}),
          ...meta,
        },
      );

      // Intentionally does NOT overwrite the active workspace cookie so switching
      // into the business workspace remains an explicit user action via POST /workspaces/switch.
      const response: CreateBusinessWorkspaceResponseDto = {
        workspace: created.workspace,
        taxId: created.taxId,
      };
      return {
        statusCode: 201,
        body: response,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/business/workspace",
    scope: "read:workspace",
    moduleKey: "business",
    idempotent: false,
    summary:
      "Read active business workspace details and owner-transfer summary (business workspace only)",
    tags: ["business"],
    responseSchema: BusinessWorkspaceResponseSchema,
    handler: async ({ withScope: runScoped }) => {
      const keyring = resolveKeyring();
      const detail = await runScoped((tx) =>
        getBusinessWorkspaceDetail(tx, keyring ? { keyring } : {}),
      );
      return {
        statusCode: 200,
        body: detail,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transactions/:id/owner-transfer",
    scope: "write:transactions",
    idempotent: true,
    summary:
      "Explicitly mark or unmark a posted ordinary transaction as an owner transfer independently inside the active workspace without cross-workspace links",
    tags: ["ledger", "transactions", "business"],
    paramsSchema: TransactionIdParamsSchema,
    bodySchema: MarkOwnerTransferBodySchema,
    responseSchema: MarkOwnerTransferResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      await markOwnerTransfer(tx!, params.id, BigInt(body.revision), {
        ...(body.ownerTransfer !== undefined
          ? { ownerTransfer: body.ownerTransfer }
          : {}),
      });
      const updated = await loadTransactionDtoById(tx!, params.id);
      const meta = getRequestAuditMeta(request);
      registerAfterCommit(tx!, () =>
        safeAuditBusiness(
          {
            ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
            ...(options.auditEnabled !== undefined
              ? { auditEnabled: options.auditEnabled }
              : {}),
            ...meta,
          },
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BUSINESS_OWNER_TRANSFER_MARK,
            result: "success",
          },
        ),
      );
      return {
        statusCode: 200,
        body: { transaction: updated },
      };
    },
  });
}
