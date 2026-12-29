import {
  assertView,
  type Ctx,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  isView,
  type Role,
  type SqlQueryClient,
  ValidationError,
  type View,
} from "@tresorium/core";
import type { ScopeClient, Tx } from "@tresorium/db";

export const DEFAULT_VIEW: View = "all";

/**
 * Transaction / query handle accepted by visibility helpers.
 * Compatible with Drizzle `Tx` (`{ client }`), raw `ScopeClient` / `pg.PoolClient`,
 * and `@tresorium/core` `SqlQueryClient` / `ModuleTx`.
 */
export type ScopeTxLike =
  | Tx
  | ScopeClient
  | SqlQueryClient
  | { readonly client: SqlQueryClient };

const FORBIDDEN_SCOPE_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "scopeid",
  "scope_id",
  "scopeids",
  "scope_ids",
  "owneruserid",
  "owner_user_id",
]);

function getQueryClient(tx: ScopeTxLike): SqlQueryClient {
  if (
    tx &&
    typeof tx === "object" &&
    "client" in tx &&
    tx.client &&
    typeof tx.client.query === "function"
  ) {
    return tx.client as unknown as SqlQueryClient;
  }
  if (
    tx &&
    typeof tx === "object" &&
    "query" in tx &&
    typeof tx.query === "function"
  ) {
    return tx as unknown as SqlQueryClient;
  }
  throw new TypeError(
    "Invalid transaction handle: expected a scoped SQL query client",
  );
}

/**
 * Parses and strictly validates an optional view query/body parameter.
 * Defaults to `"all"` when omitted or empty; rejects unknown values with 422.
 */
export function parseViewParam(
  raw: unknown,
  defaultView: View = DEFAULT_VIEW,
): View {
  const fallback = assertView(defaultView);
  if (raw === undefined || raw === null) {
    return fallback;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return fallback;
    }
    if (isView(trimmed)) {
      return trimmed;
    }
  }
  throw new ValidationError(
    `Invalid view scope "${String(raw)}": expected one of mine, ours, all`,
    { code: "INVALID_VIEW" },
  );
}

function scanForForbiddenScopeOverride(value: unknown, depth: number): string | null {
  if (depth > 4 || value === null || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = scanForForbiddenScopeOverride(item, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.trim().toLowerCase();
    if (FORBIDDEN_SCOPE_OVERRIDE_KEYS.has(normalizedKey)) {
      return key;
    }
    const hit = scanForForbiddenScopeOverride(nested, depth + 1);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * Rejects any attempt to select an explicit or foreign scope/owner via URL
 * query parameters or request body fields (`scopeId`, `scope_id`, `scopeIds`,
 * `scope_ids`, `ownerUserId`, `owner_user_id`). Fails closed with 403.
 */
export function rejectForeignScopeOverride(input: unknown): void {
  const offendingKey = scanForForbiddenScopeOverride(input, 0);
  if (offendingKey !== null) {
    throw new ForbiddenError(
      `Direct scope override parameter '${offendingKey}' is forbidden; use view (mine | ours | all)`,
      { code: "FORBIDDEN_SCOPE_OVERRIDE" },
    );
  }
}

/**
 * Resolves the caller's visible `public.scopes.id` list strictly under active
 * PostgreSQL `FORCE RLS` (`app_rls.ctx_workspace_id()`, `app_rls.ctx_user_id()`,
 * `app_rls.verify_context`).
 *
 * View selection ALWAYS strictly narrows RLS and NEVER widens permissions:
 * - `"mine"` -> caller's own `private` scope(s)
 * - `"ours"` -> workspace `shared` scope(s)
 * - `"all"`  -> caller's own `private` + workspace `shared` scope(s)
 *
 * Results are ordered deterministically by `(visibility ASC, id ASC)`.
 */
export async function visibleScopes(
  tx: ScopeTxLike,
  view: View = DEFAULT_VIEW,
): Promise<Id[]> {
  const validView = assertView(view);
  const client = getQueryClient(tx);

  let sql: string;
  if (validView === "mine") {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'private'
             AND owner_user_id = app_rls.ctx_user_id()
           ORDER BY visibility ASC, id ASC`;
  } else if (validView === "ours") {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           ORDER BY visibility ASC, id ASC`;
  } else {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND (
               visibility = 'shared'
               OR (visibility = 'private' AND owner_user_id = app_rls.ctx_user_id())
             )
           ORDER BY visibility ASC, id ASC`;
  }

  const res = await client.query(sql);
  return (res.rows as ReadonlyArray<{ readonly id: string }>).map(
    (row) => row.id,
  );
}

/**
 * Verifies that every requested scope ID belongs to the caller's RLS-visible
 * scopes for the active `view`. Fails closed with 422 on malformed UUIDs or
 * 403 `FORBIDDEN_SCOPE` if any foreign or out-of-view scope ID is supplied.
 */
export async function assertAllowedScopeSelection(
  tx: ScopeTxLike,
  requestedScopeIds: Id | readonly Id[],
  view: View = DEFAULT_VIEW,
): Promise<Id[]> {
  const requestedList = Array.isArray(requestedScopeIds)
    ? requestedScopeIds
    : [requestedScopeIds];

  if (requestedList.length === 0) {
    throw new ValidationError("At least one scopeId must be provided", {
      code: "INVALID_SCOPE",
    });
  }

  const normalizedRequested: string[] = [];
  for (const rawId of requestedList) {
    if (!isUuid(rawId)) {
      throw new ValidationError("Invalid scopeId: expected UUID", {
        code: "INVALID_SCOPE",
      });
    }
    normalizedRequested.push(rawId.toLowerCase());
  }

  const allowed = await visibleScopes(tx, view);
  const allowedByLower = new Map<string, Id>(
    allowed.map((id) => [id.toLowerCase(), id]),
  );

  const verified: Id[] = [];
  const seen = new Set<string>();
  for (const lowerId of normalizedRequested) {
    const canonical = allowedByLower.get(lowerId);
    if (!canonical) {
      throw new ForbiddenError(
        "Requested scope is outside caller's visible scopes for the active view",
        { code: "FORBIDDEN_SCOPE" },
      );
    }
    if (!seen.has(lowerId)) {
      seen.add(lowerId);
      verified.push(canonical);
    }
  }

  return verified;
}

/**
 * Reads the caller's live active membership epoch inside the current scoped
 * RLS transaction (for cache-key binding and stale-epoch eviction).
 */
export async function readActiveMembershipEpoch(
  tx: ScopeTxLike,
): Promise<bigint> {
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT epoch::text AS epoch
     FROM public.memberships
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND user_id = app_rls.ctx_user_id()
       AND status = 'active'
     LIMIT 1`,
  );
  const row = res.rows[0] as { readonly epoch?: string } | undefined;
  if (!row?.epoch || !/^[1-9][0-9]*$/.test(row.epoch)) {
    throw new ForbiddenError(
      "Active workspace membership verification failed",
      { code: "FORBIDDEN_SCOPE_CONTEXT" },
    );
  }
  return BigInt(row.epoch);
}

function normalizeEpoch(epoch: bigint | string | number): bigint {
  let value: bigint;
  if (typeof epoch === "bigint") {
    value = epoch;
  } else if (typeof epoch === "number") {
    if (!Number.isSafeInteger(epoch)) {
      throw new ValidationError("Invalid membership epoch for cache key", {
        code: "INVALID_MEMBERSHIP_EPOCH",
      });
    }
    value = BigInt(epoch);
  } else if (typeof epoch === "string" && /^[1-9][0-9]*$/.test(epoch.trim())) {
    value = BigInt(epoch.trim());
  } else {
    throw new ValidationError("Invalid membership epoch for cache key", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }
  if (value < 1n) {
    throw new ValidationError("Membership epoch must be >= 1", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }
  return value;
}

function assertValidCacheCtx(ctx: Ctx): {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: Role;
} {
  if (
    !ctx ||
    !isUuid(ctx.workspace_id) ||
    !isUuid(ctx.user_id) ||
    !isRole(ctx.role)
  ) {
    throw new ForbiddenError("Invalid workspace scope context for cache key", {
      code: "INVALID_SCOPE_CONTEXT",
    });
  }
  return {
    workspaceId: ctx.workspace_id.toLowerCase(),
    userId: ctx.user_id.toLowerCase(),
    role: ctx.role,
  };
}

/**
 * Builds a collision-free cache key ALWAYS bound to:
 * `(workspace_id, user_id, role, epoch, view, namespace, suffix?)`.
 */
export function buildScopedCacheKey(
  ctx: Ctx,
  epoch: bigint | string | number,
  view: View,
  namespace: string,
  suffix?: string,
): string {
  const safeCtx = assertValidCacheCtx(ctx);
  const safeEpoch = normalizeEpoch(epoch);
  const validView = assertView(view);
  const trimmedNs = namespace.trim();
  if (trimmedNs.length === 0) {
    throw new ValidationError("Cache namespace must not be empty", {
      code: "INVALID_CACHE_KEY",
    });
  }
  const encodedNs = encodeURIComponent(trimmedNs);
  const base = `v1|ws=${safeCtx.workspaceId}|u=${safeCtx.userId}|r=${safeCtx.role}|e=${safeEpoch.toString(10)}|v=${validView}|ns=${encodedNs}`;
  if (suffix !== undefined && suffix.length > 0) {
    return `${base}|s=${encodeURIComponent(suffix)}`;
  }
  return base;
}

export interface ScopedViewCacheOptions {
  /** Maximum number of entries retained in memory (default: 512). */
  readonly maxEntries?: number;
  /**
   * When true, writing a new view for `(workspace_id, user_id)` immediately
   * evicts cached entries from that user's previous view(s) ("Usuń stan po zmianie").
   * Stale `epoch` and `role` entries for that user are ALWAYS evicted regardless.
   */
  readonly evictOnViewChange?: boolean;
  /** Optional entry time-to-live in milliseconds. */
  readonly ttlMs?: number;
}

interface ScopedCacheEntry<T> {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: Role;
  readonly epoch: bigint;
  readonly view: View;
  readonly value: T;
  readonly storedAt: number;
}

const DEFAULT_MAX_CACHE_ENTRIES = 512;

/**
 * In-memory cache strictly partitioned by `(workspace_id, user_id, role, epoch, view)`
 * with automatic eviction of stale epochs/roles and optional immediate wipe on view switch.
 */
export class ScopedViewCache<T> {
  private readonly entries = new Map<string, ScopedCacheEntry<T>>();
  private readonly maxEntries: number;
  private readonly evictOnViewChange: boolean;
  private readonly ttlMs: number | null;

  constructor(options: ScopedViewCacheOptions = {}) {
    this.maxEntries = Math.max(
      1,
      Math.trunc(options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES),
    );
    this.evictOnViewChange = options.evictOnViewChange ?? true;
    this.ttlMs =
      options.ttlMs !== undefined && options.ttlMs > 0
        ? Math.trunc(options.ttlMs)
        : null;
  }

  get size(): number {
    return this.entries.size;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  private cloneValue(value: T): T {
    return structuredClone(value);
  }

  private purgeStaleForUser(
    safeCtx: { readonly workspaceId: string; readonly userId: string; readonly role: Role },
    safeEpoch: bigint,
    validView: View,
  ): void {
    for (const [existingKey, existing] of this.entries.entries()) {
      if (
        existing.workspaceId === safeCtx.workspaceId &&
        existing.userId === safeCtx.userId
      ) {
        const staleAuth =
          existing.epoch !== safeEpoch || existing.role !== safeCtx.role;
        const staleView =
          this.evictOnViewChange && existing.view !== validView;
        if (staleAuth || staleView) {
          this.entries.delete(existingKey);
        }
      }
    }
  }

  private pruneExpired(now: number): void {
    if (this.ttlMs === null) return;
    for (const [key, entry] of this.entries.entries()) {
      if (now - entry.storedAt > this.ttlMs) {
        this.entries.delete(key);
      }
    }
  }

  get(
    ctx: Ctx,
    epoch: bigint | string | number,
    view: View,
    namespace: string,
    suffix?: string,
  ): T | undefined {
    const key = buildScopedCacheKey(ctx, epoch, view, namespace, suffix);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.ttlMs !== null && Date.now() - entry.storedAt > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for true LRU eviction
    this.entries.delete(key);
    this.entries.set(key, entry);
    return this.cloneValue(entry.value);
  }

  set(
    ctx: Ctx,
    epoch: bigint | string | number,
    view: View,
    namespace: string,
    value: T,
    suffix?: string,
  ): string {
    const safeCtx = assertValidCacheCtx(ctx);
    const safeEpoch = normalizeEpoch(epoch);
    const validView = assertView(view);
    const key = buildScopedCacheKey(ctx, safeEpoch, validView, namespace, suffix);
    const now = Date.now();

    // Always purge stale epoch/role entries for this (workspace, user),
    // and purge previous view entries when evictOnViewChange is enabled.
    this.purgeStaleForUser(safeCtx, safeEpoch, validView);

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(now);
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey);
        }
      }
    }

    this.entries.set(key, {
      workspaceId: safeCtx.workspaceId,
      userId: safeCtx.userId,
      role: safeCtx.role,
      epoch: safeEpoch,
      view: validView,
      value: this.cloneValue(value),
      storedAt: now,
    });
    return key;
  }

  async getOrCompute(
    ctx: Ctx,
    epoch: bigint | string | number,
    view: View,
    namespace: string,
    compute: () => Promise<T>,
    suffix?: string,
  ): Promise<T> {
    const safeCtx = assertValidCacheCtx(ctx);
    const safeEpoch = normalizeEpoch(epoch);
    const validView = assertView(view);

    const existing = this.get(ctx, safeEpoch, validView, namespace, suffix);
    if (existing !== undefined) {
      return existing;
    }

    // Evict stale epoch/role and prior-view state BEFORE computing so failed
    // computations never leave outdated entries behind.
    this.purgeStaleForUser(safeCtx, safeEpoch, validView);

    const computed = await compute();
    this.set(ctx, safeEpoch, validView, namespace, computed, suffix);
    return this.cloneValue(computed);
  }

  switchView(workspaceId: Id, userId: Id, nextView: View): number {
    const validView = assertView(nextView);
    const wsLower = workspaceId.toLowerCase();
    const userLower = userId.toLowerCase();
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (
        entry.workspaceId === wsLower &&
        entry.userId === userLower &&
        entry.view !== validView
      ) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  invalidateUser(workspaceId: Id, userId: Id): number {
    const wsLower = workspaceId.toLowerCase();
    const userLower = userId.toLowerCase();
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.workspaceId === wsLower && entry.userId === userLower) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  invalidateWorkspace(workspaceId: Id): number {
    const wsLower = workspaceId.toLowerCase();
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.workspaceId === wsLower) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }
}
