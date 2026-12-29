import { existsSync, readFileSync } from "node:fs";
import {
  type Ctx,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  isVisibility,
  type Scope,
} from "@tresorium/core";
import {
  and,
  createTableRelationsHelpers,
  eq,
  type ExtractTablesWithRelations,
  extractTablesRelationalConfig,
  type RelationalSchemaConfig,
} from "drizzle-orm";
import { NodePgSession, NodePgTransaction } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import pg from "pg";
import { type Schema, schema, scopes } from "./schema.js";

const { Pool } = pg;

export interface ScopeClient {
  query: pg.PoolClient["query"];
  release(err?: Error | boolean): void;
}

export interface ScopePoolLike {
  connect(): Promise<ScopeClient>;
}

export type ScopeDb = pg.Pool | ScopePoolLike;

export type Tx = NodePgTransaction<
  Schema,
  ExtractTablesWithRelations<Schema>
> & {
  readonly client: ScopeClient;
};

export type ScopeDbRole = "tresorium_app" | "tresorium_worker";

const ALLOWED_SCOPE_ROLES: ReadonlySet<string> = new Set<ScopeDbRole>([
  "tresorium_app",
  "tresorium_worker",
]);

export type ScopeIsolationLevel = "read committed" | "repeatable read";

const ALLOWED_ISOLATION_LEVELS: ReadonlySet<string> = new Set<ScopeIsolationLevel>([
  "read committed",
  "repeatable read",
]);

export interface WithScopeOptions {
  readonly pool?: ScopeDb;
  readonly role?: ScopeDbRole;
  readonly expectedEpoch?: bigint;
  readonly isolationLevel?: ScopeIsolationLevel;
  readonly resolveContext?: (userId: Id, workspaceId: Id) => Promise<Ctx>;
}

interface ResolvedScopePoolConfig {
  readonly key: string;
  readonly config: pg.PoolConfig;
}

const pgDialect = new PgDialect();
const relationalSchemaConfig: RelationalSchemaConfig<
  ExtractTablesWithRelations<Schema>
> = (() => {
  const tablesConfig = extractTablesRelationalConfig(
    schema,
    createTableRelationsHelpers,
  );
  return {
    fullSchema: schema,
    schema: tablesConfig.tables as ExtractTablesWithRelations<Schema>,
    tableNamesMap: tablesConfig.tableNamesMap,
  };
})();

let configuredDefaultPool: ScopeDb | null = null;
let ownedDefaultPool: { key: string; pool: pg.Pool } | null = null;

type AfterCommitCallback = () => Promise<void> | void;
const afterCommitCallbacksByTx = new WeakMap<Tx, AfterCommitCallback[]>();
const afterRollbackCallbacksByTx = new WeakMap<Tx, AfterCommitCallback[]>();

/**
 * Registers a callback to run strictly AFTER the enclosing `withScope()`
 * transaction commits and releases its pooled DB client. If the transaction
 * throws or rolls back, registered callbacks are discarded and never invoked.
 *
 * Returns `true` when attached to an active `withScope()` transaction, or
 * `false` if `tx` is not managed by `withScope()`.
 */
export function registerAfterCommit(
  tx: Tx,
  callback: AfterCommitCallback,
): boolean {
  const queue = afterCommitCallbacksByTx.get(tx);
  if (!queue) {
    return false;
  }
  queue.push(callback);
  return true;
}

/**
 * Registers a compensating cleanup callback to run strictly AFTER the
 * enclosing `withScope()` transaction rolls back and releases its pooled DB
 * client (e.g., deleting newly written encrypted storage objects so rolled-back
 * transactions leave zero orphans). Callback errors are swallowed so the
 * original transaction error is never masked.
 */
export function registerAfterRollback(
  tx: Tx,
  callback: AfterCommitCallback,
): boolean {
  const queue = afterRollbackCallbacksByTx.get(tx);
  if (!queue) {
    return false;
  }
  queue.push(callback);
  return true;
}

function readSecretFile(
  filePath: string | undefined,
  envName: string,
): string | undefined {
  if (filePath === undefined) return undefined;
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    throw new Error(`${envName} is set but empty`);
  }
  if (!existsSync(trimmedPath)) {
    throw new Error(`${envName} points to a missing file: ${trimmedPath}`);
  }
  const value = readFileSync(trimmedPath, "utf8").trim();
  if (value.length === 0) {
    throw new Error(
      `${envName} points to an empty secret file: ${trimmedPath}`,
    );
  }
  return value;
}

function resolveScopePoolConfig(
  connectionString?: string,
): ResolvedScopePoolConfig {
  if (connectionString !== undefined) {
    const trimmed = connectionString.trim();
    if (!trimmed) {
      throw new Error("Runtime scope connectionString is empty");
    }
    return {
      key: `url:${trimmed}`,
      config: {
        connectionString: trimmed,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_app",
      },
    };
  }

  const databaseUrl =
    process.env.DATABASE_URL?.trim() ||
    readSecretFile(process.env.DATABASE_URL_FILE, "DATABASE_URL_FILE");
  if (databaseUrl) {
    return {
      key: `url:${databaseUrl}`,
      config: {
        connectionString: databaseUrl,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_app",
      },
    };
  }

  const passwordFromFile =
    process.env.POSTGRES_PASSWORD_FILE !== undefined
      ? readSecretFile(
          process.env.POSTGRES_PASSWORD_FILE,
          "POSTGRES_PASSWORD_FILE",
        )
      : readSecretFile(process.env.PGPASSWORD_FILE, "PGPASSWORD_FILE");

  const host = process.env.PGHOST?.trim();
  if (host) {
    const port = Number.parseInt(process.env.PGPORT ?? "5432", 10);
    const resolvedPort = Number.isFinite(port) ? port : 5432;
    const user = process.env.PGUSER?.trim() || "tresorium";
    const database = process.env.PGDATABASE?.trim() || "tresorium";
    const password = process.env.PGPASSWORD?.trim() || passwordFromFile;

    return {
      key: `pg:${user}@${host}:${resolvedPort}/${database}`,
      config: {
        host,
        port: resolvedPort,
        user,
        database,
        password,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_app",
      },
    };
  }

  throw new Error(
    "Database configuration missing for scoped transactions: set DATABASE_URL, DATABASE_URL_FILE, PGHOST, or pass options.pool",
  );
}

export function createScopePool(
  connectionString?: string,
  overrides: Omit<pg.PoolConfig, "connectionString"> = {},
): pg.Pool {
  const { config } = resolveScopePoolConfig(connectionString);
  const pool = new Pool({ ...config, ...overrides });
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  return pool;
}

export function setDefaultScopePool(pool: ScopeDb | null): void {
  configuredDefaultPool = pool;
}

export async function getDefaultScopePool(): Promise<ScopeDb> {
  if (configuredDefaultPool) {
    return configuredDefaultPool;
  }

  const { key, config } = resolveScopePoolConfig();
  if (ownedDefaultPool && ownedDefaultPool.key === key) {
    return ownedDefaultPool.pool;
  }

  if (ownedDefaultPool) {
    const previous = ownedDefaultPool.pool;
    ownedDefaultPool = null;
    await previous.end().catch(() => undefined);
  }

  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  ownedDefaultPool = { key, pool };
  return pool;
}

export async function closeScopePool(): Promise<void> {
  configuredDefaultPool = null;
  if (!ownedDefaultPool) return;
  const { pool } = ownedDefaultPool;
  ownedDefaultPool = null;
  await pool.end();
}

function createScopedTx(client: ScopeClient): Tx {
  const session = new NodePgSession(
    client as unknown as pg.PoolClient,
    pgDialect,
    relationalSchemaConfig,
  );
  const tx = new NodePgTransaction<Schema, ExtractTablesWithRelations<Schema>>(
    pgDialect,
    session,
    relationalSchemaConfig,
  );
  return Object.assign(tx, { client });
}

export async function withScope<T>(
  ctx: Ctx,
  fn: (tx: Tx) => Promise<T>,
  options: WithScopeOptions = {},
): Promise<T> {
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

  if (options.role !== undefined && !ALLOWED_SCOPE_ROLES.has(options.role)) {
    throw new ForbiddenError("Invalid database scope role", {
      code: "INVALID_SCOPE_ROLE",
    });
  }

  if (options.expectedEpoch !== undefined && options.expectedEpoch < 1n) {
    throw new ForbiddenError("Invalid membership epoch", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }

  if (
    options.isolationLevel !== undefined &&
    !ALLOWED_ISOLATION_LEVELS.has(options.isolationLevel)
  ) {
    throw new ForbiddenError("Invalid database transaction isolation level", {
      code: "INVALID_ISOLATION_LEVEL",
    });
  }

  if (options.resolveContext) {
    const resolved = await options.resolveContext(
      ctx.user_id,
      ctx.workspace_id,
    );
    if (
      resolved.workspace_id.toLowerCase() !== ctx.workspace_id.toLowerCase() ||
      resolved.user_id.toLowerCase() !== ctx.user_id.toLowerCase() ||
      resolved.role !== ctx.role
    ) {
      throw new ForbiddenError(
        "Scope context does not match active server-resolved membership",
        { code: "ROLE_MISMATCH" },
      );
    }
  }

  const pool = options.pool ?? (await getDefaultScopePool());
  const client = await pool.connect();
  let inTransaction = false;
  let destroyClient = false;
  let committed = false;
  let result!: T;
  let txRef: Tx | null = null;
  const afterCommitQueue: AfterCommitCallback[] = [];
  const afterRollbackQueue: AfterCommitCallback[] = [];

  try {
    if (options.isolationLevel === "repeatable read") {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    } else {
      await client.query("BEGIN");
    }
    inTransaction = true;

    if (options.role !== undefined) {
      await client.query(`SET LOCAL ROLE ${options.role}`);
    } else {
      const roleCheck = await client.query<{
        privileged: boolean | null;
        can_app: boolean | null;
      }>(
        `SELECT
           (rolsuper OR rolbypassrls) AS privileged,
           pg_catalog.pg_has_role(current_user, 'tresorium_app', 'MEMBER') AS can_app
         FROM pg_catalog.pg_roles
         WHERE rolname = current_user`,
      );
      const roleRow = roleCheck.rows[0];
      if (!roleRow) {
        throw new ForbiddenError(
          "Unable to verify database role privileges for scoped transaction",
          { code: "PRIVILEGED_SCOPE_ROLE_FORBIDDEN" },
        );
      }
      if (roleRow.privileged === true || roleRow.can_app === true) {
        await client.query("SET LOCAL ROLE tresorium_app");
      }
    }

    const postRoleCheck = await client.query<{ privileged: boolean | null }>(
      `SELECT (rolsuper OR rolbypassrls) AS privileged
       FROM pg_catalog.pg_roles
       WHERE rolname = current_user`,
    );
    if (postRoleCheck.rows[0]?.privileged !== false) {
      throw new ForbiddenError(
        "Scoped transaction cannot execute under a privileged or BYPASSRLS database role",
        { code: "PRIVILEGED_SCOPE_ROLE_FORBIDDEN" },
      );
    }

    if (options.expectedEpoch !== undefined) {
      await client.query(
        "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.epoch', $4, true)",
        [
          ctx.workspace_id,
          ctx.user_id,
          ctx.role,
          options.expectedEpoch.toString(),
        ],
      );
    } else {
      await client.query(
        "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.epoch', '', true)",
        [ctx.workspace_id, ctx.user_id, ctx.role],
      );
    }

    const verifyResult = await client.query<{ ok: boolean | null }>(
      "SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']) AS ok",
    );
    if (verifyResult.rows[0]?.ok !== true) {
      throw new ForbiddenError(
        options.expectedEpoch !== undefined
          ? "Active workspace membership, role, or epoch verification failed"
          : "Active workspace membership and role verification failed",
        {
          code:
            options.expectedEpoch !== undefined
              ? "MEMBERSHIP_EPOCH_CHANGED"
              : "FORBIDDEN_SCOPE_CONTEXT",
        },
      );
    }

    txRef = createScopedTx(client);
    afterCommitCallbacksByTx.set(txRef, afterCommitQueue);
    afterRollbackCallbacksByTx.set(txRef, afterRollbackQueue);
    result = await fn(txRef);

    // Lock membership row FOR SHARE and re-verify expected epoch right before COMMIT so
    // concurrent revocation/role change cannot race the pre-commit check and commit window
    if (options.expectedEpoch !== undefined) {
      let preCommitOk: boolean | null = null;
      try {
        const preCommitVerify = await client.query<{ ok: boolean | null }>(
          "SELECT app_rls.lock_and_verify_context(ARRAY['owner', 'member', 'viewer']) AS ok",
        );
        preCommitOk = preCommitVerify.rows[0]?.ok ?? null;
      } catch (verifyErr) {
        const pgCode =
          typeof verifyErr === "object" &&
          verifyErr !== null &&
          "code" in verifyErr
            ? (verifyErr as { code?: unknown }).code
            : undefined;
        if (options.isolationLevel === "repeatable read" && pgCode === "40001") {
          throw new ForbiddenError(
            "Membership epoch changed or revoked before transaction commit",
            { code: "MEMBERSHIP_EPOCH_CHANGED" },
          );
        }
        throw verifyErr;
      }
      if (preCommitOk !== true) {
        throw new ForbiddenError(
          "Membership epoch changed or revoked before transaction commit",
          { code: "MEMBERSHIP_EPOCH_CHANGED" },
        );
      }
    }

    const commitResult = (await client.query("COMMIT")) as
      | { command?: string }
      | undefined;
    inTransaction = false;
    if (commitResult?.command === "ROLLBACK") {
      throw new Error(
        "Scoped transaction was aborted and rolled back instead of committing",
      );
    }

    committed = true;
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
        inTransaction = false;
      } catch {
        // Evict broken/poisoned client from pool instead of returning stale transaction state
        destroyClient = true;
      }
    } else if (
      !(
        err instanceof Error &&
        err.message ===
          "Scoped transaction was aborted and rolled back instead of committing"
      )
    ) {
      // Failure happened during BEGIN (unknown connection state) -> evict client
      destroyClient = true;
    }
    throw err;
  } finally {
    if (txRef) {
      afterCommitCallbacksByTx.delete(txRef);
      afterRollbackCallbacksByTx.delete(txRef);
    }
    client.release(destroyClient);
    if (!committed && afterRollbackQueue.length > 0) {
      for (const callback of afterRollbackQueue) {
        try {
          await callback();
        } catch {
          // Compensating rollback cleanup must never mask the triggering error
        }
      }
    }
  }

  if (committed && afterCommitQueue.length > 0) {
    for (const callback of afterCommitQueue) {
      await callback();
    }
  }

  return result;
}

export async function assertScope(tx: Tx, scope: Scope): Promise<void> {
  if (
    !scope ||
    !isUuid(scope.workspace_id) ||
    !isUuid(scope.scope_id) ||
    !isUuid(scope.owner_user_id) ||
    !isVisibility(scope.visibility)
  ) {
    throw new ForbiddenError("Invalid scope descriptor", {
      code: "INVALID_SCOPE",
    });
  }

  const rows = await tx
    .select({ id: scopes.id })
    .from(scopes)
    .where(
      and(
        eq(scopes.workspaceId, scope.workspace_id),
        eq(scopes.id, scope.scope_id),
        eq(scopes.ownerUserId, scope.owner_user_id),
        eq(scopes.visibility, scope.visibility),
      ),
    )
    .limit(1);

  if (rows.length !== 1) {
    throw new ForbiddenError(
      "Scope does not exist or is not accessible in current workspace context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
}
