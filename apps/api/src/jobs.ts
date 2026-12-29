import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  JobIdParamsSchema,
  type JobOutboxItemDto,
  type JobOutboxStatusDto,
  ListDeadLetterJobsQuerySchema,
  ListDeadLetterJobsResponseSchema,
  RetryDeadLetterJobResponseSchema,
} from "@tresorium/contracts";
import {
  ConflictError,
  type Ctx,
  DomainError,
  type EntitlementProvider,
  enabled,
  ForbiddenError,
  getModuleForWorkerJob,
  type Id,
  type Instant,
  isModuleKey,
  isRole,
  isUuid,
  isVisibility,
  type ModuleKey,
  NotFoundError,
  type Role,
  type Scope,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import {
  registerAfterCommit,
  type ScopeDb,
  type Tx,
  withScope,
} from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import pg from "pg";
import {
  PgBoss,
  type Db as PgBossDb,
  type SchemaDriftReport,
} from "pg-boss";
import {
  drainPendingStorageDeletes,
  type DrainPendingStorageDeletesResult,
} from "./accountDeletion.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  type BootstrapDb,
  claimTrialLifecycleReminder,
  cleanupExpiredUnverifiedUsers,
  type CleanupUnverifiedUsersResult,
  listDueTrialLifecycleReminders,
  resolveMembershipWithEpoch,
  withPendingStorageDeletesLock,
  withTrialLifecycleRemindersLock,
} from "./bootstrap.js";
import {
  cleanupExpiredStagedDocuments,
  type DocumentStorageBackend,
} from "./documents/store.js";
import {
  createDbEntitlementProvider,
  type EntitlementsMode,
  getGrantPauseReason,
  parseEntitlementsModeFromEnv,
} from "./entitlements.js";
import type { SmtpMailer } from "./mail.js";
import { registerV1Route } from "./routes.js";
import { runDueSubscriptionSplitAccruals } from "./subscriptionSplits.js";

const { Pool } = pg;

export const DEFAULT_JOBS_SCHEMA = "pgboss" as const;
export const DEFAULT_JOBS_QUEUE = "tresorium_jobs" as const;
export const DEFAULT_JOBS_DLQ = "tresorium_jobs_dlq" as const;
export const INBOX_EXPIRE_JOB_KIND = "inbox.expire" as const;
export const INBOX_EXPIRE_SCHEDULE_KEY = "inbox_expire_1h" as const;
export const INBOX_EXPIRE_INTERVAL_SECONDS = 3600;
export const CONTRACT_REMIND_JOB_KIND = "contracts.remind" as const;
export const CONTRACT_REMIND_SCHEDULE_KEY = "contracts_remind_1h" as const;
export const CONTRACT_REMIND_INTERVAL_SECONDS = 3600;
export const EMERGENCY_VAULT_REVIEW_JOB_KIND = "emergency_vault.review" as const;
export const EMERGENCY_VAULT_REVIEW_SCHEDULE_KEY = "emergency_vault_review_24h" as const;
export const EMERGENCY_VAULT_REVIEW_INTERVAL_SECONDS = 86_400;
export const ALLOWANCE_GRANT_JOB_KIND = "family_allowances.grant" as const;
export const ALLOWANCE_GRANT_SCHEDULE_KEY = "allow_grant" as const;
export const ALLOWANCE_GRANT_INTERVAL_SECONDS = 86_400;
export const TRESO_STAGED_CLEANUP_QUEUE = "treso_staged_cleanup" as const;
export const TRESO_STAGED_CLEANUP_CRON = "0 * * * *" as const;
export const SUBSCRIPTION_SPLITS_ACCRUE_QUEUE =
  "subscription_splits_accrue" as const;
export const SUBSCRIPTION_SPLITS_ACCRUE_CRON = "15 6 * * *" as const;
export const UNVERIFIED_USER_CLEANUP_QUEUE =
  "unverified_user_cleanup" as const;
export const UNVERIFIED_USER_CLEANUP_CRON = "15 3 * * *" as const;
export const TRIAL_LIFECYCLE_REMINDERS_QUEUE =
  "trial_lifecycle_reminders" as const;
export const TRIAL_LIFECYCLE_REMINDERS_CRON = "30 7 * * *" as const;
export const PENDING_STORAGE_DELETES_QUEUE =
  "drain_pending_storage_deletes" as const;
export const PENDING_STORAGE_DELETES_CRON = "*/5 * * * *" as const;
export const DEFAULT_JOB_MAX_ATTEMPTS = 5;
export const DEFAULT_JOB_TIMEOUT_MS = 30_000;
export const DEFAULT_RETRY_BASE_DELAY_MS = 2_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 300_000;
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_SCHEDULE_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_SHUTDOWN_GRACE_TIMEOUT_MS = 15_000;
export const DEFAULT_SHUTDOWN_REQUEUE_DELAY_MS = 500;
export const DEFAULT_LEASE_GRACE_MS = 30_000;

const JOB_KIND_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const SENSITIVE_ERROR_PATTERN =
  /(?:authorization\s*[:=]\s*(?:(?:bearer|basic|digest|token)\s+)?[^\s,;]+|bearer\s+\S+|basic\s+[A-Za-z0-9+/=]{8,}|trs_(?:pat|rt|inv|shl)_[A-Za-z0-9_-]+|(?:set-cookie|cookie|x-api-key|x-csrf-token|password|passwd|secret|token|apikey|api_key|session|session_id)\s*[:=]\s*[^\s,;]+|[^\s@]+@[^\s@]+\.[^\s@]+)/gi;

export class JobTimeoutError extends DomainError {
  readonly jobId: Id;
  readonly timeoutMs: number;

  constructor(jobId: Id, timeoutMs: number) {
    super(`Job ${jobId} timed out after ${timeoutMs}ms`, {
      statusCode: 504,
      code: "JOB_TIMEOUT",
    });
    this.jobId = jobId;
    this.timeoutMs = timeoutMs;
  }
}

export class JobShutdownError extends Error {
  readonly code = "JOB_SHUTDOWN_ABORTED";

  constructor(message = "Worker shutting down; job aborted for redelivery") {
    super(message);
    this.name = "JobShutdownError";
  }
}

class JobCancelledError extends Error {
  readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? `Job cancelled: ${reason}`);
    this.name = "JobCancelledError";
    this.reason = reason;
  }
}

export interface RetryBackoffOptions {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
}

/**
 * Equal-jitter exponential backoff matching pg-boss's retryBackoff curve:
 * cap = min(maxDelayMs, baseDelayMs * 2^(attempt - 1))
 * delay = round(cap / 2 + (cap / 2) * random()) in [cap/2, cap]
 */
export function computeRetryDelayMs(
  attempt: number,
  options: RetryBackoffOptions = {},
): number {
  const safeAttempt = Math.max(1, Math.min(16, Math.trunc(attempt)));
  const baseDelayMs = Math.max(
    1,
    Math.trunc(options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    Math.trunc(options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS),
  );
  const rawRand = (options.random ?? Math.random)();
  const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (safeAttempt - 1));
  const half = exp / 2;
  return Math.max(1, Math.round(half + half * r));
}

export interface JobExecutionContext {
  readonly jobId: Id;
  readonly kind: string;
  readonly resourceId: Id;
  readonly effectWindow: string;
  readonly moduleKey: ModuleKey | null;
  readonly ctx: Ctx;
  readonly scope: Scope;
  readonly actorEpoch: bigint;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly signal: AbortSignal;
  /**
   * Active worker database pool (`tresorium_worker`) executing this job.
   * Always use `exec.pool` for any `withScope(..., { pool: exec.pool, role: "tresorium_worker" })`
   * calls inside `prepare()` so globally registered handlers work identically
   * across `JOBS_DATABASE_URL`, `DATABASE_URL`, and injected test worker pools.
   */
  readonly pool: pg.Pool;
}

export interface JobHandler<TPrepared = void> {
  /**
   * Optional workspace module gate checked BEFORE `prepare` (0 external calls
   * if disabled) and re-checked INSIDE the atomic `commit` transaction.
   * Defaults to `getModuleForWorkerJob(kind)` when omitted.
   */
  readonly moduleKey?: ModuleKey | null;
  /**
   * Live workspace roles permitted to run this job.
   * Defaults to `["owner", "member"]` so demotion to `viewer` cancels with 0 calls.
   */
  readonly allowedRoles?: readonly Role[];
  /**
   * Default timeout per attempt in milliseconds.
   */
  readonly timeoutMs?: number;
  /**
   * External/network preparation executed strictly OUTSIDE any DB transaction
   * or lock, ONLY AFTER live membership, role, epoch, module enablement, and
   * effect deduplication have been verified.
   */
  readonly prepare?: (exec: JobExecutionContext) => Promise<TPrepared>;
  /**
   * Atomic DB write phase executed inside
   * `withScope(ctx, ..., { role: 'tresorium_worker', expectedEpoch })` in the
   * exact same transaction as `INSERT INTO public.job_effects`.
   */
  readonly commit: (
    tx: Tx,
    exec: JobExecutionContext,
    prepared: TPrepared,
  ) => Promise<void>;
}

export type JobHandlerRegistryLike =
  | ReadonlyMap<string, JobHandler<any>>
  | Readonly<Record<string, JobHandler<any>>>;

export interface JobOutboxRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly actorUserId: Id;
  readonly actorRole: Role;
  readonly actorEpoch: bigint;
  readonly kind: string;
  readonly moduleKey: ModuleKey | null;
  readonly resourceId: Id;
  readonly effectWindow: string;
  readonly dedupeKey: string;
  readonly status: JobOutboxStatusDto;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly availableAt: string;
  readonly deadLetteredAt: string | null;
  readonly cancelReason: string | null;
  readonly lastErrorCode: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: bigint;
}

export interface JobScheduleRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly actorUserId: Id;
  readonly actorRole: "owner" | "member";
  readonly actorEpoch: bigint;
  readonly kind: string;
  readonly moduleKey: ModuleKey | null;
  readonly resourceId: Id;
  readonly scheduleKey: string;
  readonly intervalSeconds: number;
  readonly cronExpr: string | null;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly nextRunAt: string;
  readonly lastRunAt: string | null;
  readonly lastJobId: Id | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: bigint;
}

export interface EnqueueJobOptions {
  readonly tx?: Tx;
  readonly ctx?: Ctx;
  readonly pool?: ScopeDb;
  readonly scope?: Scope;
  readonly visibility?: Visibility;
  readonly moduleKey?: ModuleKey | null;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  readonly availableAt?: Date;
  readonly runtime?: JobRuntime | null;
}

export interface RunJobOptions {
  readonly pool?: pg.Pool;
  readonly bootstrapDb?: BootstrapDb;
  readonly entitlementProvider?: EntitlementProvider;
  readonly entitlementsMode?: EntitlementsMode;
  readonly now?: () => Instant;
  readonly logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
  readonly handlers?: JobHandlerRegistryLike;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly leaseMs?: number;
  readonly pgbossJobId?: Id;
  readonly shutdownRequeueDelayMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly random?: () => number;
  readonly rethrowOnFailure?: boolean;
  readonly onBeforeCommit?: (exec: JobExecutionContext) => Promise<void> | void;
  readonly onBeforeAck?: (exec: JobExecutionContext) => Promise<void> | void;
}

export type RunJobOutcome =
  | "completed"
  | "already_committed"
  | "already_running"
  | "stale_delivery"
  | "cancelled"
  | "retry_scheduled"
  | "dead_letter";

export interface RunJobResult {
  readonly jobId: Id;
  readonly outcome: RunJobOutcome;
  readonly effectApplied: boolean;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly cancelReason?: string | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly retryDelayMs?: number;
}

export interface UpsertJobScheduleInput {
  readonly kind: string;
  readonly resourceId: Id;
  readonly scheduleKey: string;
  readonly intervalSeconds: number;
  readonly nextRunAt?: Date;
  readonly cronExpr?: string | null;
  readonly timezone?: string;
  readonly enabled?: boolean;
  readonly moduleKey?: ModuleKey | null;
}

export interface ScheduleWriteOptions {
  readonly tx?: Tx;
  readonly ctx?: Ctx;
  readonly pool?: ScopeDb;
  readonly scope?: Scope;
  readonly visibility?: Visibility;
}

export interface TickSchedulesOptions {
  readonly pool?: pg.Pool;
  readonly bootstrapDb?: BootstrapDb;
  readonly entitlementProvider?: EntitlementProvider;
  readonly entitlementsMode?: EntitlementsMode;
  readonly now?: () => Instant;
  readonly logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
  readonly limit?: number;
  readonly runtime?: JobRuntime | null;
}

export interface ListDeadLetterJobsOptions {
  readonly pool?: ScopeDb;
  readonly tx?: Tx;
  readonly limit?: number;
}

export interface RetryDeadLetterJobOptions {
  readonly pool?: ScopeDb;
  readonly tx?: Tx;
  readonly runtime?: JobRuntime | null;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface JobRuntimeOptions {
  readonly pool?: pg.Pool;
  readonly connectionString?: string;
  readonly bootstrapDb?: BootstrapDb;
  readonly entitlementProvider?: EntitlementProvider;
  readonly entitlementsMode?: EntitlementsMode;
  readonly now?: () => Instant;
  readonly schema?: string;
  readonly queueName?: string;
  readonly deadLetterQueueName?: string;
  readonly pollingIntervalSeconds?: number;
  readonly localConcurrency?: number;
  readonly outboxPollIntervalMs?: number;
  readonly schedulePollIntervalMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly shutdownGraceTimeoutMs?: number;
  readonly shutdownRequeueDelayMs?: number;
  readonly leaseGraceMs?: number;
  readonly handlers?: JobHandlerRegistryLike;
  readonly documentStorage?: DocumentStorageBackend;
  readonly mailer?: SmtpMailer | null;
  readonly appUrl?: string | null;
  readonly enableUnverifiedUserCleanup?: boolean;
  readonly supervise?: boolean;
  readonly autoStart?: boolean;
  readonly logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
}

export interface JobRuntimeStartOptions {
  readonly startWorker?: boolean;
}

export interface JobRuntimeStopOptions {
  readonly graceful?: boolean;
  readonly timeoutMs?: number;
}

export interface JobRuntime {
  readonly schema: string;
  readonly queueName: string;
  readonly deadLetterQueueName: string;
  isRunning(): boolean;
  start(options?: JobRuntimeStartOptions): Promise<void>;
  stop(options?: JobRuntimeStopOptions): Promise<void>;
  flushOutbox(limit?: number): Promise<number>;
  tickSchedules(limit?: number): Promise<Id[]>;
  dispatchJobId(jobId: Id): Promise<boolean>;
  cancelPendingJob(
    jobId: Id,
    expectedRevision: bigint,
    cancelReason: string,
  ): Promise<boolean>;
  expeditePendingJob(jobId: Id, expectedRevision: bigint): Promise<boolean>;
  supervise(): Promise<void>;
  detectSchemaDrift(): Promise<SchemaDriftReport>;
  verifyWorkerRole(): Promise<string>;
}

export interface RegisterJobRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly getRuntime?: () => JobRuntime | null;
}

// =============================================================================
// Handler Registry & Default Worker Pool Management
// =============================================================================

const globalHandlers = new Map<string, JobHandler<any>>();

export function registerJobHandler<TPrepared = void>(
  kind: string,
  handler: JobHandler<TPrepared>,
): () => void {
  const normalized = validateJobKind(kind);
  globalHandlers.set(normalized, handler);
  return () => {
    if (globalHandlers.get(normalized) === handler) {
      globalHandlers.delete(normalized);
    }
  };
}

export function unregisterJobHandler(kind: string): void {
  globalHandlers.delete(kind.trim());
}

export function getJobHandler(
  kind: string,
  override?: JobHandlerRegistryLike,
): JobHandler<any> | undefined {
  if (override) {
    if (override instanceof Map) {
      const hit = override.get(kind);
      if (hit) return hit;
    } else if (Object.prototype.hasOwnProperty.call(override, kind)) {
      const hit = (override as Record<string, JobHandler<any>>)[kind];
      if (hit) return hit;
    }
  }
  return globalHandlers.get(kind);
}

// Built-in M3v2-20 handler: expire ONLY overdue pending private inbox events with zero ledger writes.
// Module gate (`inbox`) and live active membership epoch are enforced by runJobWithResult and re-checked in commit.
registerJobHandler(INBOX_EXPIRE_JOB_KIND, {
  moduleKey: "inbox",
  allowedRoles: ["owner", "member"],
  commit: async (tx, exec) => {
    const inboxEnabled = await enabled(tx, "inbox");
    if (!inboxEnabled) {
      return;
    }
    await tx.client.query(
      `WITH expired_candidates AS (
         SELECT id
         FROM public.inbox_events
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND scope_id = $1::uuid
           AND visibility = 'private'
           AND owner_user_id = app_rls.ctx_user_id()
           AND state = 'pending'
           AND expires_at <= now()
         ORDER BY id ASC
         FOR UPDATE
       )
       UPDATE public.inbox_events AS ie
       SET state = 'expired',
           updated_at = now(),
           revision = ie.revision + 1
       FROM expired_candidates AS c
       WHERE ie.id = c.id`,
      [exec.scope.scope_id],
    );
  },
});

interface ResolvedJobsPoolConfig {
  readonly key: string;
  readonly config: pg.PoolConfig;
}

let configuredDefaultJobsPool: pg.Pool | null = null;
let ownedDefaultJobsPool: { key: string; pool: pg.Pool } | null = null;
let activeJobRuntime: JobRuntime | null = null;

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

function resolveJobsPoolConfig(
  connectionString?: string,
): ResolvedJobsPoolConfig {
  if (connectionString !== undefined) {
    const trimmed = connectionString.trim();
    if (!trimmed) {
      throw new Error("Jobs connectionString is empty");
    }
    return {
      key: `url:${trimmed}`,
      config: {
        connectionString: trimmed,
        max: 10,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_worker",
      },
    };
  }

  const jobsUrl =
    process.env.JOBS_DATABASE_URL?.trim() ||
    readSecretFile(process.env.JOBS_DATABASE_URL_FILE, "JOBS_DATABASE_URL_FILE");
  if (jobsUrl) {
    return {
      key: `url:${jobsUrl}`,
      config: {
        connectionString: jobsUrl,
        max: 10,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_worker",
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
        max: 10,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_worker",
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
        max: 10,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_worker",
      },
    };
  }

  throw new Error(
    "Database configuration missing for background jobs: set JOBS_DATABASE_URL, DATABASE_URL, PGHOST, or pass options.pool",
  );
}

export function createJobsPool(
  connectionString?: string,
  overrides: Omit<pg.PoolConfig, "connectionString"> = {},
): pg.Pool {
  const { config } = resolveJobsPoolConfig(connectionString);
  const pool = new Pool({ ...config, ...overrides });
  pool.on("error", () => {
    // Prevent idle backend errors from crashing Node
  });
  return pool;
}

export function setDefaultJobsPool(pool: pg.Pool | null): void {
  configuredDefaultJobsPool = pool;
}

export async function getDefaultJobsPool(): Promise<pg.Pool> {
  if (configuredDefaultJobsPool) {
    return configuredDefaultJobsPool;
  }

  const { key, config } = resolveJobsPoolConfig();
  if (ownedDefaultJobsPool && ownedDefaultJobsPool.key === key) {
    return ownedDefaultJobsPool.pool;
  }

  if (ownedDefaultJobsPool) {
    const previous = ownedDefaultJobsPool.pool;
    ownedDefaultJobsPool = null;
    await previous.end().catch(() => undefined);
  }

  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent idle backend errors from crashing Node
  });
  ownedDefaultJobsPool = { key, pool };
  return pool;
}

export async function closeJobsPool(): Promise<void> {
  configuredDefaultJobsPool = null;
  if (!ownedDefaultJobsPool) return;
  const { pool } = ownedDefaultJobsPool;
  ownedDefaultJobsPool = null;
  await pool.end();
}

/**
 * Normalizes single-statement `QueryResult` and multi-statement `QueryResult[]`
 * returned by `node-postgres` simple-query execution (e.g. pg-boss `supervise`
 * / `plans.locked` / `plans.transaction` batches) into a flat `{ rows }` shape.
 */
function normalizeQueryResult(res: unknown): { rows: any[] } {
  if (Array.isArray(res)) {
    return {
      rows: res.flatMap((entry) =>
        entry &&
        typeof entry === "object" &&
        "rows" in entry &&
        Array.isArray((entry as { rows?: unknown }).rows)
          ? (entry as { rows: any[] }).rows
          : [],
      ),
    };
  }
  if (
    res &&
    typeof res === "object" &&
    "rows" in res &&
    Array.isArray((res as { rows?: unknown }).rows)
  ) {
    return { rows: (res as { rows: any[] }).rows };
  }
  return { rows: [] };
}

/**
 * pg-boss `IDatabase` adapter that ALWAYS drops session privileges to the
 * non-superuser, NOBYPASSRLS `tresorium_worker` role on every query (whether
 * connected via dedicated `JOBS_DATABASE_URL` or the 2-container Docker Compose
 * `DATABASE_URL` fallback). Supports pg-boss's multi-statement advisory-locked
 * SQL strings when `values` is omitted or empty, flattening `QueryResult[]`.
 */
function createWorkerBossDb(pool: pg.Pool): PgBossDb {
  return {
    async executeSql(text: string, values?: unknown[]) {
      const client = await pool.connect();
      let failed = false;
      try {
        await client.query("SET ROLE tresorium_worker");
        const res =
          !values || values.length === 0
            ? await client.query(text)
            : await client.query(text, values);
        return normalizeQueryResult(res);
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        if (!failed) {
          try {
            await client.query("RESET ROLE");
          } catch {
            failed = true;
          }
        }
        client.release(failed);
      }
    },
    poolCounts() {
      return {
        max: pool.options.max ?? 10,
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      };
    },
  };
}

/**
 * Executes narrow `app_worker.*` operational SQL inside a dedicated transaction
 * strictly under `SET LOCAL ROLE tresorium_worker` (verified non-privileged).
 */
async function withWorkerSql<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    await client.query("SET LOCAL ROLE tresorium_worker");

    const roleCheck = await client.query<{ privileged: boolean | null }>(
      `SELECT (rolsuper OR rolbypassrls) AS privileged
       FROM pg_catalog.pg_roles
       WHERE rolname = current_user`,
    );
    if (roleCheck.rows[0]?.privileged !== false) {
      throw new ForbiddenError(
        "Worker transaction cannot execute under a privileged or BYPASSRLS database role",
        { code: "PRIVILEGED_WORKER_ROLE_FORBIDDEN" },
      );
    }

    const result = await fn(client);
    await client.query("COMMIT");
    inTx = false;
    return result;
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
        inTx = false;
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

// =============================================================================
// Validation & Mapping Helpers
// =============================================================================

function validateJobKind(kind: string): string {
  if (typeof kind !== "string") {
    throw new ValidationError("Job kind must be a string", {
      code: "INVALID_JOB_KIND",
    });
  }
  const trimmed = kind.trim();
  if (!JOB_KIND_PATTERN.test(trimmed)) {
    throw new ValidationError(
      `Invalid job kind "${trimmed}": expected lowercase dotted identifier (1-128 chars)`,
      { code: "INVALID_JOB_KIND" },
    );
  }
  return trimmed;
}

function validateEffectWindow(key: string): string {
  if (typeof key !== "string") {
    throw new ValidationError("Job key / effect window must be a string", {
      code: "INVALID_JOB_KEY",
    });
  }
  const trimmed = key.trim();
  if (trimmed.length < 1 || trimmed.length > 128) {
    throw new ValidationError(
      "Job key / effect window must be between 1 and 128 characters",
      { code: "INVALID_JOB_KEY" },
    );
  }
  return trimmed;
}

function validateScheduleKey(key: string): string {
  if (typeof key !== "string") {
    throw new ValidationError("Schedule key must be a string", {
      code: "INVALID_SCHEDULE_KEY",
    });
  }
  const trimmed = key.trim();
  if (trimmed.length < 1 || trimmed.length > 96) {
    throw new ValidationError(
      "Schedule key must be between 1 and 96 characters",
      { code: "INVALID_SCHEDULE_KEY" },
    );
  }
  return trimmed;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Job execution failed";
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(SENSITIVE_ERROR_PATTERN, "[redacted]")
    .trim();
  return (cleaned || "Job execution failed").slice(0, 500);
}

function createSanitizedBossError(code: string, message: string): Error {
  const safeCode = code.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 128) || "JOB_EXECUTION_ERROR";
  const safeMessage = sanitizeErrorMessage(message);
  const safeErr = new Error(`${safeCode}: ${safeMessage}`);
  safeErr.name = "JobDeliveryError";
  // Strip stack/cause so raw headers, tokens, or stack frames never enter pgboss.job.output
  safeErr.stack = undefined;
  return safeErr;
}

function extractErrorCode(err: unknown): string {
  if (err instanceof JobTimeoutError) return "JOB_TIMEOUT";
  if (err instanceof DomainError) return err.code.slice(0, 128);
  if (
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    const code = (err as { code: string }).code.trim();
    if (code.length > 0) return code.slice(0, 128);
  }
  if (err instanceof Error && err.name && err.name !== "Error") {
    return err.name.slice(0, 128);
  }
  return "JOB_EXECUTION_ERROR";
}

interface JobOutboxDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: string;
  readonly actor_user_id: string;
  readonly actor_role: string;
  readonly actor_epoch: string;
  readonly kind: string;
  readonly module_key: string | null;
  readonly resource_id: string;
  readonly effect_window: string;
  readonly dedupe_key: string;
  readonly status: string;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly timeout_ms: number;
  readonly available_at: Date | string;
  readonly dead_lettered_at: Date | string | null;
  readonly cancel_reason: string | null;
  readonly last_error_code: string | null;
  readonly last_error: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

const JOB_OUTBOX_SELECT_COLUMNS = `
  id,
  workspace_id,
  scope_id,
  owner_user_id,
  visibility,
  actor_user_id,
  actor_role,
  actor_epoch::text AS actor_epoch,
  kind,
  module_key,
  resource_id,
  effect_window,
  dedupe_key,
  status,
  attempts,
  max_attempts,
  timeout_ms,
  available_at,
  dead_lettered_at,
  cancel_reason,
  last_error_code,
  last_error,
  created_at,
  updated_at,
  revision::text AS revision
`;

function mapJobOutboxRow(row: JobOutboxDbRow): JobOutboxRecord {
  if (!isVisibility(row.visibility)) {
    throw new Error(`Unexpected job_outbox visibility: ${row.visibility}`);
  }
  if (!isRole(row.actor_role)) {
    throw new Error(`Unexpected job_outbox actor_role: ${row.actor_role}`);
  }
  const moduleKey =
    row.module_key !== null && isModuleKey(row.module_key)
      ? row.module_key
      : null;

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    actorUserId: row.actor_user_id,
    actorRole: row.actor_role,
    actorEpoch: BigInt(row.actor_epoch),
    kind: row.kind,
    moduleKey,
    resourceId: row.resource_id,
    effectWindow: row.effect_window,
    dedupeKey: row.dedupe_key,
    status: row.status as JobOutboxStatusDto,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    timeoutMs: Number(row.timeout_ms),
    availableAt: new Date(row.available_at).toISOString(),
    deadLetteredAt: row.dead_lettered_at
      ? new Date(row.dead_lettered_at).toISOString()
      : null,
    cancelReason: row.cancel_reason,
    lastErrorCode: row.last_error_code,
    lastError: row.last_error,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    revision: BigInt(row.revision),
  };
}

function toJobOutboxDto(record: JobOutboxRecord): JobOutboxItemDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scopeId: record.scopeId,
    visibility: record.visibility,
    kind: record.kind,
    moduleKey: record.moduleKey,
    resourceId: record.resourceId,
    effectWindow: record.effectWindow,
    status: record.status,
    attempts: record.attempts,
    maxAttempts: record.maxAttempts,
    timeoutMs: record.timeoutMs,
    availableAt: record.availableAt,
    deadLetteredAt: record.deadLetteredAt,
    cancelReason: record.cancelReason,
    lastErrorCode: record.lastErrorCode,
    lastError: record.lastError,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision.toString(),
  };
}

async function resolveCallerIdentityInTx(tx: Tx): Promise<{
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
  readonly epoch: bigint;
}> {
  const res = await tx.client.query<{
    workspace_id: string | null;
    user_id: string | null;
    role: string | null;
    epoch: string | null;
  }>(
    `SELECT
       app_rls.ctx_workspace_id() AS workspace_id,
       app_rls.ctx_user_id() AS user_id,
       app_rls.ctx_role() AS role,
       m.epoch::text AS epoch
     FROM public.memberships AS m
     WHERE m.workspace_id = app_rls.ctx_workspace_id()
       AND m.user_id = app_rls.ctx_user_id()
       AND m.status = 'active'
     LIMIT 1`,
  );

  const row = res.rows[0];
  if (
    !row ||
    !row.workspace_id ||
    !row.user_id ||
    !row.role ||
    !row.epoch ||
    !isRole(row.role)
  ) {
    throw new ForbiddenError(
      "Active workspace membership context is required to enqueue background jobs",
      { code: "FORBIDDEN_SCOPE_CONTEXT" },
    );
  }

  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
    epoch: BigInt(row.epoch),
  };
}

async function resolveTargetScopeInTx(
  tx: Tx,
  workspaceId: Id,
  userId: Id,
  explicitScope?: Scope,
  visibility: Visibility = "shared",
): Promise<Scope> {
  if (explicitScope) {
    if (
      !isUuid(explicitScope.workspace_id) ||
      !isUuid(explicitScope.scope_id) ||
      !isUuid(explicitScope.owner_user_id) ||
      !isVisibility(explicitScope.visibility)
    ) {
      throw new ForbiddenError("Invalid target scope descriptor", {
        code: "INVALID_SCOPE",
      });
    }
    if (explicitScope.workspace_id.toLowerCase() !== workspaceId.toLowerCase()) {
      throw new ForbiddenError(
        "Target job scope does not belong to the active workspace",
        { code: "FORBIDDEN_SCOPE" },
      );
    }
    return explicitScope;
  }

  const res =
    visibility === "private"
      ? await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'private'
             AND owner_user_id = $2::uuid
           LIMIT 1`,
          [workspaceId, userId],
        )
      : await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'shared'
           LIMIT 1`,
          [workspaceId],
        );

  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError(
      "Unable to resolve accessible scope for background job",
      { code: "FORBIDDEN_SCOPE" },
    );
  }

  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

// =============================================================================
// 1. Transactional Outbox Enqueue (`enqueueJob` & M2-04 `enqueue`)
// =============================================================================

async function enqueueJobInTx(
  tx: Tx,
  kind: string,
  resourceId: Id,
  key: string,
  options: EnqueueJobOptions,
): Promise<JobOutboxRecord> {
  const normalizedKind = validateJobKind(kind);
  if (!isUuid(resourceId)) {
    throw new ValidationError("resourceId must be a valid UUID", {
      code: "INVALID_RESOURCE_ID",
    });
  }
  const effectWindow = validateEffectWindow(key);

  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role === "viewer") {
    throw new ForbiddenError("Viewers cannot enqueue background jobs", {
      code: "FORBIDDEN",
    });
  }

  const scope = await resolveTargetScopeInTx(
    tx,
    caller.workspaceId,
    caller.userId,
    options.scope,
    options.visibility ?? "shared",
  );

  const resolvedModuleKey =
    options.moduleKey !== undefined
      ? options.moduleKey
      : getModuleForWorkerJob(normalizedKind);
  if (resolvedModuleKey !== null && !isModuleKey(resolvedModuleKey)) {
    throw new ValidationError(`Unknown module key: ${String(resolvedModuleKey)}`, {
      code: "VALIDATION_ERROR",
    });
  }

  const maxAttempts = Math.trunc(options.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS);
  if (!Number.isFinite(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new ValidationError("maxAttempts must be between 1 and 20", {
      code: "INVALID_MAX_ATTEMPTS",
    });
  }

  const timeoutMs = Math.trunc(options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 50 || timeoutMs > 3_600_000) {
    throw new ValidationError("timeoutMs must be between 50 and 3600000", {
      code: "INVALID_TIMEOUT_MS",
    });
  }

  const availableAt = options.availableAt ?? new Date();
  const dedupeKey = `${normalizedKind}:${resourceId}:${effectWindow}`.slice(0, 256);

  const inserted = await tx.client.query<JobOutboxDbRow>(
    `INSERT INTO public.job_outbox (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       actor_user_id,
       actor_role,
       actor_epoch,
       kind,
       module_key,
       resource_id,
       effect_window,
       dedupe_key,
       status,
       max_attempts,
       timeout_ms,
       available_at
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::text,
       $7::bigint,
       $8::text,
       $9::text,
       $10::uuid,
       $11::text,
       $12::text,
       'pending',
       $13::integer,
       $14::integer,
       $15::timestamptz
     )
     ON CONFLICT (workspace_id, scope_id, kind, resource_id, effect_window)
       WHERE status IN ('pending', 'dispatched', 'running', 'retry')
     DO NOTHING
     RETURNING ${JOB_OUTBOX_SELECT_COLUMNS}`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      caller.userId,
      caller.role,
      caller.epoch.toString(),
      normalizedKind,
      resolvedModuleKey,
      resourceId,
      effectWindow,
      dedupeKey,
      maxAttempts,
      timeoutMs,
      availableAt.toISOString(),
    ],
  );

  let row = inserted.rows[0];
  let createdNew = Boolean(row);

  if (!row) {
    const existing = await tx.client.query<JobOutboxDbRow>(
      `SELECT ${JOB_OUTBOX_SELECT_COLUMNS}
       FROM public.job_outbox
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND kind = $3::text
         AND resource_id = $4::uuid
         AND effect_window = $5::text
         AND status IN ('pending', 'dispatched', 'running', 'retry')
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [
        scope.workspace_id,
        scope.scope_id,
        normalizedKind,
        resourceId,
        effectWindow,
      ],
    );
    row = existing.rows[0];
  }

  if (!row) {
    throw new ForbiddenError("Unable to persist background job in active scope", {
      code: "FORBIDDEN",
    });
  }

  const record = mapJobOutboxRow(row);

  // Trigger immediate post-commit dispatch of ONLY `{ jobId }` to pg-boss;
  // if the transaction rolls back, this callback is discarded by `withScope()`.
  if (createdNew) {
    const targetRuntime =
      options.runtime !== undefined ? options.runtime : activeJobRuntime;
    if (targetRuntime && targetRuntime.isRunning()) {
      registerAfterCommit(tx, async () => {
        await targetRuntime.dispatchJobId(record.id).catch(() => undefined);
      });
    }
  }

  return record;
}

export async function enqueueJob(
  kind: string,
  resourceId: Id,
  key: string,
  options: EnqueueJobOptions = {},
): Promise<JobOutboxRecord> {
  if (options.tx) {
    return await enqueueJobInTx(options.tx, kind, resourceId, key, options);
  }
  if (!options.ctx) {
    throw new ForbiddenError(
      "enqueue requires an active scoped transaction (options.tx) or workspace context (options.ctx)",
      { code: "INVALID_SCOPE_CONTEXT" },
    );
  }
  return await withScope(
    options.ctx,
    async (tx) => enqueueJobInTx(tx, kind, resourceId, key, options),
    options.pool ? { pool: options.pool } : {},
  );
}

/**
 * M2-04 contract: writes an outbox job row atomically with the business
 * transaction (when `options.tx` is provided) and dispatches ONLY its opaque
 * random UUID to pg-boss after commit.
 */
export async function enqueue(
  kind: string,
  resourceId: Id,
  key: string,
  options: EnqueueJobOptions = {},
): Promise<void> {
  await enqueueJob(kind, resourceId, key, options);
}

// =============================================================================
// 2. Schedule Definitions (Separated from Job Execution)
// =============================================================================

interface JobScheduleDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: string;
  readonly actor_user_id: string;
  readonly actor_role: string;
  readonly actor_epoch: string;
  readonly kind: string;
  readonly module_key: string | null;
  readonly resource_id: string;
  readonly schedule_key: string;
  readonly interval_seconds: number;
  readonly cron_expr: string | null;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly next_run_at: Date | string;
  readonly last_run_at: Date | string | null;
  readonly last_job_id: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function mapJobScheduleRow(row: JobScheduleDbRow): JobScheduleRecord {
  if (!isVisibility(row.visibility)) {
    throw new Error(`Unexpected job_schedules visibility: ${row.visibility}`);
  }
  if (row.actor_role !== "owner" && row.actor_role !== "member") {
    throw new Error(`Unexpected job_schedules actor_role: ${row.actor_role}`);
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    actorUserId: row.actor_user_id,
    actorRole: row.actor_role,
    actorEpoch: BigInt(row.actor_epoch),
    kind: row.kind,
    moduleKey:
      row.module_key !== null && isModuleKey(row.module_key)
        ? row.module_key
        : null,
    resourceId: row.resource_id,
    scheduleKey: row.schedule_key,
    intervalSeconds: Number(row.interval_seconds),
    cronExpr: row.cron_expr,
    timezone: row.timezone,
    enabled: Boolean(row.enabled),
    nextRunAt: new Date(row.next_run_at).toISOString(),
    lastRunAt: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
    lastJobId: row.last_job_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    revision: BigInt(row.revision),
  };
}

async function upsertJobScheduleInTx(
  tx: Tx,
  input: UpsertJobScheduleInput,
  options: ScheduleWriteOptions,
): Promise<JobScheduleRecord> {
  const kind = validateJobKind(input.kind);
  if (!isUuid(input.resourceId)) {
    throw new ValidationError("resourceId must be a valid UUID", {
      code: "INVALID_RESOURCE_ID",
    });
  }
  const scheduleKey = validateScheduleKey(input.scheduleKey);
  const intervalSeconds = Math.trunc(input.intervalSeconds);
  if (
    !Number.isFinite(intervalSeconds) ||
    intervalSeconds < 1 ||
    intervalSeconds > 2_592_000
  ) {
    throw new ValidationError(
      "intervalSeconds must be between 1 and 2592000",
      { code: "INVALID_SCHEDULE_INTERVAL" },
    );
  }

  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role === "viewer") {
    throw new ForbiddenError("Viewers cannot manage background job schedules", {
      code: "FORBIDDEN",
    });
  }

  const scope = await resolveTargetScopeInTx(
    tx,
    caller.workspaceId,
    caller.userId,
    options.scope,
    options.visibility ?? "shared",
  );

  const moduleKey =
    input.moduleKey !== undefined
      ? input.moduleKey
      : getModuleForWorkerJob(kind);
  if (moduleKey !== null && !isModuleKey(moduleKey)) {
    throw new ValidationError(`Unknown module key: ${String(moduleKey)}`, {
      code: "VALIDATION_ERROR",
    });
  }

  const nextRunAt =
    input.nextRunAt ?? new Date(Date.now() + intervalSeconds * 1000);
  const timezone = (input.timezone ?? "UTC").trim() || "UTC";
  const isEnabled = input.enabled ?? true;
  const cronExpr = input.cronExpr?.trim() || null;

  const res = await tx.client.query<JobScheduleDbRow>(
    `INSERT INTO public.job_schedules (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       actor_user_id,
       actor_role,
       actor_epoch,
       kind,
       module_key,
       resource_id,
       schedule_key,
       interval_seconds,
       cron_expr,
       timezone,
       enabled,
       next_run_at
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::text,
       $7::bigint,
       $8::text,
       $9::text,
       $10::uuid,
       $11::text,
       $12::integer,
       $13::text,
       $14::text,
       $15::boolean,
       $16::timestamptz
     )
     ON CONFLICT (workspace_id, scope_id, kind, resource_id, schedule_key)
     DO UPDATE SET
       actor_user_id = EXCLUDED.actor_user_id,
       actor_role = EXCLUDED.actor_role,
       actor_epoch = EXCLUDED.actor_epoch,
       interval_seconds = EXCLUDED.interval_seconds,
       cron_expr = EXCLUDED.cron_expr,
       timezone = EXCLUDED.timezone,
       enabled = EXCLUDED.enabled,
       next_run_at = EXCLUDED.next_run_at,
       updated_at = now(),
       revision = public.job_schedules.revision + 1
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       actor_user_id, actor_role, actor_epoch::text AS actor_epoch,
       kind, module_key, resource_id, schedule_key,
       interval_seconds, cron_expr, timezone, enabled,
       next_run_at, last_run_at, last_job_id,
       created_at, updated_at, revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      caller.userId,
      caller.role,
      caller.epoch.toString(),
      kind,
      moduleKey,
      input.resourceId,
      scheduleKey,
      intervalSeconds,
      cronExpr,
      timezone,
      isEnabled,
      nextRunAt.toISOString(),
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError("Failed to save job schedule in active scope", {
      code: "FORBIDDEN",
    });
  }
  return mapJobScheduleRow(row);
}

export async function upsertJobSchedule(
  input: UpsertJobScheduleInput,
  options: ScheduleWriteOptions = {},
): Promise<JobScheduleRecord> {
  if (options.tx) {
    return await upsertJobScheduleInTx(options.tx, input, options);
  }
  if (!options.ctx) {
    throw new ForbiddenError(
      "upsertJobSchedule requires options.tx or options.ctx",
      { code: "INVALID_SCOPE_CONTEXT" },
    );
  }
  return await withScope(
    options.ctx,
    async (tx) => upsertJobScheduleInTx(tx, input, options),
    options.pool ? { pool: options.pool } : {},
  );
}

/**
 * Registers or disables the periodic `inbox.expire` schedule in the caller's
 * strictly private scope so overdue pending private inbox proposals are swept
 * automatically in production whenever the `inbox` module is enabled, and
 * halted immediately when `inbox` is disabled.
 */
export async function syncInboxExpireSchedule(
  tx: Tx,
  options: { readonly enabled: boolean; readonly timezone?: string },
): Promise<void> {
  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role === "viewer") {
    return;
  }
  const privateScope = await resolveTargetScopeInTx(
    tx,
    caller.workspaceId,
    caller.userId,
    undefined,
    "private",
  );

  if (options.enabled) {
    const existingRes = await tx.client.query<{
      id: string;
      enabled: boolean;
      actor_user_id: string;
      actor_epoch: string;
    }>(
      `SELECT id, enabled, actor_user_id, actor_epoch::text AS actor_epoch
       FROM public.job_schedules
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND kind = $3::text
         AND resource_id = $4::uuid
         AND schedule_key = $5::text
       LIMIT 1`,
      [
        privateScope.workspace_id,
        privateScope.scope_id,
        INBOX_EXPIRE_JOB_KIND,
        privateScope.scope_id,
        INBOX_EXPIRE_SCHEDULE_KEY,
      ],
    );
    const existing = existingRes.rows[0];
    if (
      existing &&
      existing.enabled === true &&
      existing.actor_user_id === caller.userId &&
      existing.actor_epoch === caller.epoch.toString()
    ) {
      return;
    }

    let timezone = options.timezone?.trim();
    if (!timezone) {
      const tzRes = await tx.client.query<{ timezone: string }>(
        "SELECT timezone FROM public.workspaces WHERE id = $1::uuid LIMIT 1",
        [privateScope.workspace_id],
      );
      timezone = tzRes.rows[0]?.timezone?.trim() || "UTC";
    }

    await upsertJobScheduleInTx(
      tx,
      {
        kind: INBOX_EXPIRE_JOB_KIND,
        resourceId: privateScope.scope_id,
        scheduleKey: INBOX_EXPIRE_SCHEDULE_KEY,
        intervalSeconds: INBOX_EXPIRE_INTERVAL_SECONDS,
        moduleKey: "inbox",
        enabled: true,
        timezone,
      },
      { tx, scope: privateScope },
    );
    return;
  }

  // Disabling inbox: stop all active inbox.expire schedules visible in the caller's scope
  await tx.client.query(
    `UPDATE public.job_schedules
     SET actor_user_id = $3::uuid,
         actor_role = $4::text,
         actor_epoch = $5::bigint,
         enabled = false,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND kind = $6::text
       AND enabled = true`,
    [
      privateScope.workspace_id,
      privateScope.scope_id,
      caller.userId,
      caller.role,
      caller.epoch.toString(),
      INBOX_EXPIRE_JOB_KIND,
    ],
  );
}

/**
 * Registers the hourly `treso_staged_cleanup` pg-boss queue, UTC cron schedule,
 * and worker callback that sweeps expired, rejected, and >24h-orphaned unlinked
 * `staging_state = 'staged'` documents via `cleanupExpiredStagedDocuments`.
 */
export async function syncTresoStagedCleanupSchedule(
  boss: PgBoss,
  workerPool: pg.Pool,
  options: {
    readonly storage?: DocumentStorageBackend;
    readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
  } = {},
): Promise<void> {
  await boss.createQueue(TRESO_STAGED_CLEANUP_QUEUE, {
    policy: "singleton",
    partition: false,
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    expireInSeconds: 600,
    retentionSeconds: 86_400,
    deleteAfterSeconds: 86_400,
  });
  await boss.schedule(TRESO_STAGED_CLEANUP_QUEUE, TRESO_STAGED_CLEANUP_CRON, {}, {
    tz: "UTC",
  });
  await boss.work(
    TRESO_STAGED_CLEANUP_QUEUE,
    { batchSize: 1 },
    async () => {
      const result = await cleanupExpiredStagedDocuments(workerPool, {
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      });
      if (result.failedCount > 0) {
        options.logger?.warn?.(
          result,
          "Treso staged document cleanup completed with failures",
        );
      }
    },
  );
}

/**
 * Registers the daily pg-boss singleton schedule (`15 6 * * *` UTC) and worker
 * callback that accrues due active recurring subscription splits into
 * `public.personal_loans` idempotently via `runDueSubscriptionSplitAccruals`.
 */
export async function syncSubscriptionSplitsAccrueSchedule(
  boss: PgBoss,
  workerPool: pg.Pool,
  options: {
    readonly entitlementProvider?: EntitlementProvider;
    readonly now?: () => Instant;
    readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
  } = {},
): Promise<void> {
  await boss.createQueue(SUBSCRIPTION_SPLITS_ACCRUE_QUEUE, {
    policy: "singleton",
    partition: false,
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    expireInSeconds: 600,
    retentionSeconds: 86_400,
    deleteAfterSeconds: 86_400,
  });
  await boss.schedule(
    SUBSCRIPTION_SPLITS_ACCRUE_QUEUE,
    SUBSCRIPTION_SPLITS_ACCRUE_CRON,
    {},
    {
      tz: "UTC",
    },
  );
  await boss.work(
    SUBSCRIPTION_SPLITS_ACCRUE_QUEUE,
    { batchSize: 1 },
    async () => {
      await runDueSubscriptionSplitAccruals(workerPool, {
        ...(options.entitlementProvider
          ? { entitlementProvider: options.entitlementProvider }
          : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      });
    },
  );
}

export interface RunUnverifiedUserCleanupOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly cutoff?: Date;
  readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
}

export async function runUnverifiedUserCleanup(
  options: RunUnverifiedUserCleanupOptions = {},
): Promise<CleanupUnverifiedUsersResult> {
  return await cleanupExpiredUnverifiedUsers({
    ...(options.bootstrapDb ? { db: options.bootstrapDb } : {}),
    ...(options.cutoff ? { cutoff: options.cutoff } : {}),
  });
}

export interface RunTrialLifecycleRemindersOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly mailer?: SmtpMailer | null;
  readonly now?: Date;
  readonly appUrl?: string | null;
  readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
}

export interface TrialLifecycleRemindersResult {
  readonly sent14d: number;
  readonly sent30d: number;
  readonly sent7d: number;
  readonly failed: number;
}

export async function runTrialLifecycleReminders(
  options: RunTrialLifecycleRemindersOptions = {},
): Promise<TrialLifecycleRemindersResult> {
  if (!options.mailer) {
    return { sent14d: 0, sent30d: 0, sent7d: 0, failed: 0 };
  }

  const locked = await withTrialLifecycleRemindersLock(
    options.bootstrapDb,
    async () => {
      const due = await listDueTrialLifecycleReminders({
        ...(options.bootstrapDb ? { db: options.bootstrapDb } : {}),
        ...(options.now ? { now: options.now } : {}),
      });

      let sent14d = 0;
      let sent30d = 0;
      let sent7d = 0;
      let failed = 0;

      for (const item of due) {
        const expectedDeadline =
          item.milestone === "expiry_14d" ? item.expiresAt : item.graceUntil;
        if (!expectedDeadline) {
          continue;
        }
        // I10 durable at-most-once policy: claim milestone timestamp bound to
        // the exact deadline BEFORE sending via SMTP so a concurrent extension
        // or DB crash after SMTP delivery can never double-send or send stale notices.
        const claimed = await claimTrialLifecycleReminder(
          {
            ownerUserId: item.ownerUserId,
            milestone: item.milestone,
            expectedDeadline,
            ...(options.now ? { sentAt: options.now } : {}),
          },
          options.bootstrapDb,
        );
        if (!claimed) {
          continue;
        }

        try {
          const emailParams = {
            to: item.email,
            expiresAt: item.expiresAt,
            graceUntil: item.graceUntil,
            locale: item.signupLocale,
            name: item.name,
            appUrl: options.appUrl ?? null,
          };
          if (item.milestone === "expiry_14d") {
            await options.mailer!.sendTrialExpiry14dNotice(emailParams);
            sent14d += 1;
          } else if (item.milestone === "purge_30d") {
            await options.mailer!.sendPurgeNotice30d(emailParams);
            sent30d += 1;
          } else {
            await options.mailer!.sendPurgeNotice7d(emailParams);
            sent7d += 1;
          }
        } catch (err) {
          failed += 1;
          const reason =
            err instanceof Error
              ? err.message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200)
              : "smtp_send_failed";
          options.logger?.warn?.(
            {
              ownerUserId: item.ownerUserId,
              milestone: item.milestone,
              reason,
            },
            "Failed to deliver trial lifecycle reminder email after milestone claim",
          );
        }
      }

      return { sent14d, sent30d, sent7d, failed };
    },
  );

  if (!locked.acquired) {
    return { sent14d: 0, sent30d: 0, sent7d: 0, failed: 0 };
  }
  return locked.value;
}

export interface RunPendingStorageDeleteDrainOptions {
  readonly bootstrapDb?: BootstrapDb;
  readonly storage?: DocumentStorageBackend;
  readonly limit?: number;
  readonly now?: Date;
  readonly logger?: {
    warn?: (obj: unknown, msg?: string) => void;
    error?: (obj: unknown, msg?: string) => void;
  };
}

export async function runPendingStorageDeleteDrain(
  options: RunPendingStorageDeleteDrainOptions = {},
): Promise<DrainPendingStorageDeletesResult> {
  const locked = await withPendingStorageDeletesLock(
    options.bootstrapDb,
    async () =>
      await drainPendingStorageDeletes({
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      }),
  );

  if (!locked.acquired) {
    return { processed: 0, deleted: 0, alreadyMissing: 0, failed: 0 };
  }
  return locked.value;
}

export async function syncPendingStorageDeletesSchedule(
  boss: PgBoss,
  options: {
    readonly bootstrapDb?: BootstrapDb;
    readonly storage?: DocumentStorageBackend;
    readonly now?: () => Instant;
    readonly logger?: {
      warn?: (obj: unknown, msg?: string) => void;
      error?: (obj: unknown, msg?: string) => void;
    };
  } = {},
): Promise<void> {
  await boss.createQueue(PENDING_STORAGE_DELETES_QUEUE, {
    policy: "singleton",
    partition: false,
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    expireInSeconds: 600,
    retentionSeconds: 86_400,
    deleteAfterSeconds: 86_400,
  });
  await boss.schedule(
    PENDING_STORAGE_DELETES_QUEUE,
    PENDING_STORAGE_DELETES_CRON,
    {},
    { tz: "UTC" },
  );
  await boss.work(
    PENDING_STORAGE_DELETES_QUEUE,
    { batchSize: 1 },
    async () => {
      await runPendingStorageDeleteDrain({
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.now ? { now: new Date(options.now()) } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      });
    },
  );
}

export async function syncUnverifiedUserCleanupSchedule(
  boss: PgBoss,
  options: {
    readonly bootstrapDb?: BootstrapDb;
    readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
  } = {},
): Promise<void> {
  await boss.createQueue(UNVERIFIED_USER_CLEANUP_QUEUE, {
    policy: "singleton",
    partition: false,
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    expireInSeconds: 600,
    retentionSeconds: 86_400,
    deleteAfterSeconds: 86_400,
  });
  await boss.schedule(
    UNVERIFIED_USER_CLEANUP_QUEUE,
    UNVERIFIED_USER_CLEANUP_CRON,
    {},
    { tz: "UTC" },
  );
  await boss.work(
    UNVERIFIED_USER_CLEANUP_QUEUE,
    { batchSize: 1 },
    async () => {
      await runUnverifiedUserCleanup({
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      });
    },
  );
}

export async function syncTrialLifecycleRemindersSchedule(
  boss: PgBoss,
  options: {
    readonly bootstrapDb?: BootstrapDb;
    readonly mailer?: SmtpMailer | null;
    readonly appUrl?: string | null;
    readonly now?: () => Instant;
    readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
  } = {},
): Promise<void> {
  await boss.createQueue(TRIAL_LIFECYCLE_REMINDERS_QUEUE, {
    policy: "singleton",
    partition: false,
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    expireInSeconds: 600,
    retentionSeconds: 86_400,
    deleteAfterSeconds: 86_400,
  });
  await boss.schedule(
    TRIAL_LIFECYCLE_REMINDERS_QUEUE,
    TRIAL_LIFECYCLE_REMINDERS_CRON,
    {},
    { tz: "UTC" },
  );
  await boss.work(
    TRIAL_LIFECYCLE_REMINDERS_QUEUE,
    { batchSize: 1 },
    async () => {
      await runTrialLifecycleReminders({
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        ...(options.mailer !== undefined ? { mailer: options.mailer } : {}),
        ...(options.appUrl !== undefined ? { appUrl: options.appUrl } : {}),
        ...(options.now ? { now: new Date(options.now()) } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      });
    },
  );
}

/**
 * Registers or disables periodic `contracts.remind` schedules in the caller's
 * accessible private and shared scopes so verified contract notice reminders
 * are evaluated automatically whenever the `contracts` module is enabled, and
 * halted immediately when `contracts` is disabled.
 */
export async function syncContractRemindSchedule(
  tx: Tx,
  options: { readonly enabled: boolean; readonly timezone?: string },
): Promise<void> {
  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role === "viewer") {
    return;
  }

  const scopes: Scope[] = [];
  try {
    scopes.push(
      await resolveTargetScopeInTx(
        tx,
        caller.workspaceId,
        caller.userId,
        undefined,
        "private",
      ),
    );
  } catch {
    // Private scope unavailable
  }
  try {
    scopes.push(
      await resolveTargetScopeInTx(
        tx,
        caller.workspaceId,
        caller.userId,
        undefined,
        "shared",
      ),
    );
  } catch {
    // Shared scope unavailable
  }

  if (options.enabled) {
    let timezone = options.timezone?.trim();
    if (!timezone) {
      const tzRes = await tx.client.query<{ timezone: string }>(
        "SELECT timezone FROM public.workspaces WHERE id = $1::uuid LIMIT 1",
        [caller.workspaceId],
      );
      timezone = tzRes.rows[0]?.timezone?.trim() || "UTC";
    }

    for (const targetScope of scopes) {
      const existingRes = await tx.client.query<{
        id: string;
        schedule_key: string;
        enabled: boolean;
        timezone: string;
        actor_user_id: string;
        schedule_actor_role: string;
        actor_epoch: string | null;
        actor_status: string | null;
        actor_role: string | null;
        actor_current_epoch: string | null;
      }>(
        `SELECT
           s.id,
           s.schedule_key,
           s.enabled,
           s.timezone,
           s.actor_user_id,
           s.actor_role AS schedule_actor_role,
           s.actor_epoch::text AS actor_epoch,
           m.status AS actor_status,
           m.role AS actor_role,
           m.epoch::text AS actor_current_epoch
         FROM public.job_schedules AS s
         LEFT JOIN public.memberships AS m
           ON m.workspace_id = s.workspace_id
          AND m.user_id = s.actor_user_id
         WHERE s.workspace_id = $1::uuid
           AND s.scope_id = $2::uuid
           AND s.kind = $3::text
           AND s.resource_id = $4::uuid
         ORDER BY s.schedule_key ASC`,
        [
          targetScope.workspace_id,
          targetScope.scope_id,
          CONTRACT_REMIND_JOB_KIND,
          targetScope.scope_id,
        ],
      );
      const existingRows = existingRes.rows;

      if (caller.role === "owner") {
        const primary = existingRows.find(
          (r) => r.schedule_key === CONTRACT_REMIND_SCHEDULE_KEY,
        );
        const primaryUpToDate =
          primary !== undefined &&
          primary.enabled === true &&
          primary.timezone === timezone &&
          primary.actor_user_id === caller.userId &&
          primary.actor_epoch === caller.epoch.toString();

        if (!primaryUpToDate) {
          await upsertJobScheduleInTx(
            tx,
            {
              kind: CONTRACT_REMIND_JOB_KIND,
              resourceId: targetScope.scope_id,
              scheduleKey: CONTRACT_REMIND_SCHEDULE_KEY,
              intervalSeconds: CONTRACT_REMIND_INTERVAL_SECONDS,
              moduleKey: "contracts",
              enabled: true,
              timezone,
            },
            { tx, scope: targetScope },
          );
        }

        // Remove redundant non-primary member-keyed schedules once owner owns the primary key
        const hasNonPrimary = existingRows.some(
          (r) => r.schedule_key !== CONTRACT_REMIND_SCHEDULE_KEY,
        );
        if (hasNonPrimary) {
          await tx.client.query(
            `DELETE FROM public.job_schedules
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND kind = $3::text
               AND resource_id = $4::uuid
               AND schedule_key <> $5::text`,
            [
              targetScope.workspace_id,
              targetScope.scope_id,
              CONTRACT_REMIND_JOB_KIND,
              targetScope.scope_id,
              CONTRACT_REMIND_SCHEDULE_KEY,
            ],
          );
        }
        continue;
      }

      // Non-owner member: mirror banks.ts schedule-key ownership & recovery semantics.
      // Under job_schedules rls_update_app, members cannot modify a schedule owned by
      // another actor. A foreign actor's schedule ONLY suppresses fallback recovery if
      // that actor is still an active non-viewer member at a matching membership epoch
      // and role; otherwise recover via a member-keyed schedule immediately.
      const otherEnabled = existingRows.some(
        (r) =>
          r.enabled &&
          r.actor_user_id !== caller.userId &&
          r.actor_status === "active" &&
          r.actor_role !== null &&
          r.actor_role !== "viewer" &&
          r.actor_role === r.schedule_actor_role &&
          (r.actor_epoch === null ||
            (r.actor_current_epoch !== null &&
              BigInt(r.actor_epoch) === BigInt(r.actor_current_epoch))),
      );
      if (otherEnabled) {
        if (existingRows.some((r) => r.actor_user_id === caller.userId)) {
          await tx.client.query(
            `DELETE FROM public.job_schedules
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND kind = $3::text
               AND resource_id = $4::uuid
               AND actor_user_id = $5::uuid`,
            [
              targetScope.workspace_id,
              targetScope.scope_id,
              CONTRACT_REMIND_JOB_KIND,
              targetScope.scope_id,
              caller.userId,
            ],
          );
        }
        continue;
      }

      const ownRows = existingRows.filter(
        (r) => r.actor_user_id === caller.userId,
      );
      const foreignKeys = new Set(
        existingRows
          .filter((r) => r.actor_user_id !== caller.userId)
          .map((r) => r.schedule_key),
      );

      let targetScheduleKey: string;
      let existingTarget: (typeof existingRows)[number] | undefined;
      if (ownRows.length > 0) {
        const ownPrimary = ownRows.find(
          (r) => r.schedule_key === CONTRACT_REMIND_SCHEDULE_KEY,
        );
        existingTarget = ownPrimary ?? ownRows[0]!;
        targetScheduleKey = existingTarget.schedule_key;
        if (ownRows.length > 1) {
          await tx.client.query(
            `DELETE FROM public.job_schedules
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND kind = $3::text
               AND resource_id = $4::uuid
               AND actor_user_id = $5::uuid
               AND schedule_key <> $6::text`,
            [
              targetScope.workspace_id,
              targetScope.scope_id,
              CONTRACT_REMIND_JOB_KIND,
              targetScope.scope_id,
              caller.userId,
              targetScheduleKey,
            ],
          );
        }
      } else if (!foreignKeys.has(CONTRACT_REMIND_SCHEDULE_KEY)) {
        targetScheduleKey = CONTRACT_REMIND_SCHEDULE_KEY;
      } else {
        const baseMemberKey = `${CONTRACT_REMIND_SCHEDULE_KEY}:${caller.userId}`;
        if (!foreignKeys.has(baseMemberKey)) {
          targetScheduleKey = baseMemberKey;
        } else {
          let candidate = `${baseMemberKey}:${randomBytes(4).toString("hex")}`;
          while (foreignKeys.has(candidate)) {
            candidate = `${baseMemberKey}:${randomBytes(4).toString("hex")}`;
          }
          targetScheduleKey = candidate;
        }
      }

      if (
        existingTarget &&
        existingTarget.enabled === true &&
        existingTarget.timezone === timezone &&
        existingTarget.actor_epoch === caller.epoch.toString()
      ) {
        continue;
      }

      await upsertJobScheduleInTx(
        tx,
        {
          kind: CONTRACT_REMIND_JOB_KIND,
          resourceId: targetScope.scope_id,
          scheduleKey: targetScheduleKey,
          intervalSeconds: CONTRACT_REMIND_INTERVAL_SECONDS,
          moduleKey: "contracts",
          enabled: true,
          timezone,
        },
        { tx, scope: targetScope },
      );
    }
    return;
  }

  // Disabling contracts: stop all active contracts.remind schedules visible in caller's workspace
  await tx.client.query(
    `UPDATE public.job_schedules
     SET actor_user_id = $2::uuid,
         actor_role = $3::text,
         actor_epoch = $4::bigint,
         enabled = false,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND kind = $5::text
       AND enabled = true
       AND (actor_user_id = $2::uuid OR $3::text = 'owner')`,
    [
      caller.workspaceId,
      caller.userId,
      caller.role,
      caller.epoch.toString(),
      CONTRACT_REMIND_JOB_KIND,
    ],
  );
}

/**
 * Synchronizes the daily `emergency_vault.review` schedule when the
 * `emergency_vault` module is enabled or disabled.
 */
export async function syncEmergencyVaultReviewSchedule(
  tx: Tx,
  options: { readonly enabled: boolean },
): Promise<void> {
  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    return;
  }

  if (options.enabled) {
    const tzRes = await tx.client.query<{ timezone: string }>(
      `SELECT timezone FROM public.workspaces WHERE id = $1::uuid LIMIT 1`,
      [caller.workspaceId],
    );
    const timezone = tzRes.rows[0]?.timezone?.trim() || "UTC";

    // Schedule periodic review for BOTH the caller's private scope AND workspace shared scope
    // so shared Emergency Vault continuity entries are evaluated alongside private ones.
    const visibilities: Array<"private" | "shared"> = ["private", "shared"];
    for (const vis of visibilities) {
      let targetScope: Scope;
      try {
        targetScope = await resolveTargetScopeInTx(
          tx,
          caller.workspaceId,
          caller.userId,
          undefined,
          vis,
        );
      } catch {
        continue;
      }

      const scheduleKey =
        vis === "shared"
          ? `${EMERGENCY_VAULT_REVIEW_SCHEDULE_KEY}:shared`
          : `${EMERGENCY_VAULT_REVIEW_SCHEDULE_KEY}:${caller.userId}`;

      await upsertJobScheduleInTx(
        tx,
        {
          kind: EMERGENCY_VAULT_REVIEW_JOB_KIND,
          resourceId: targetScope.scope_id,
          scheduleKey,
          intervalSeconds: EMERGENCY_VAULT_REVIEW_INTERVAL_SECONDS,
          moduleKey: "emergency_vault",
          enabled: true,
          timezone,
        },
        { tx, scope: targetScope },
      );
    }
    return;
  }

  await tx.client.query(
    `UPDATE public.job_schedules
     SET actor_user_id = $2::uuid,
         actor_role = $3::text,
         actor_epoch = $4::bigint,
         enabled = false,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND kind = $5::text
       AND enabled = true
       AND (actor_user_id = $2::uuid OR $3::text = 'owner')`,
    [
      caller.workspaceId,
      caller.userId,
      caller.role,
      caller.epoch.toString(),
      EMERGENCY_VAULT_REVIEW_JOB_KIND,
    ],
  );
}

/**
 * Synchronizes a recurring `family_allowances.grant` pg-boss schedule for a
 * single guardian-assigned allowance program.
 */
export async function syncAllowanceProgramGrantSchedule(
  tx: Tx,
  scope: Scope,
  programId: Id,
  options: { readonly enabled: boolean },
): Promise<void> {
  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    return;
  }

  const tzRes = await tx.client.query<{ timezone: string }>(
    `SELECT timezone FROM public.workspaces WHERE id = $1::uuid LIMIT 1`,
    [caller.workspaceId],
  );
  const timezone = tzRes.rows[0]?.timezone?.trim() || "UTC";

  const compactProgram = programId.replace(/-/g, "");
  const compactUser = caller.userId.replace(/-/g, "");
  await upsertJobScheduleInTx(
    tx,
    {
      kind: ALLOWANCE_GRANT_JOB_KIND,
      resourceId: programId,
      scheduleKey: `${ALLOWANCE_GRANT_SCHEDULE_KEY}:${compactProgram}:${compactUser}`,
      intervalSeconds: ALLOWANCE_GRANT_INTERVAL_SECONDS,
      moduleKey: "family_allowances",
      enabled: options.enabled,
      timezone,
    },
    { tx, scope },
  );
}

/**
 * Synchronizes `family_allowances.grant` schedules when the `family_allowances`
 * module is toggled or restored via narrow definer helper:
 * - `enabled: false`: disables enabled allowance grant schedules (workspace-wide for owner).
 * - `enabled: true`: reconciles runnable schedules bound to live eligible active guardians
 *   across all recurring workspace programs for owner (without leaking hidden program metadata)
 *   and across guarded programs for members (I6/I7).
 */
export async function syncFamilyAllowancesSchedules(
  tx: Tx,
  options: { readonly enabled: boolean },
): Promise<void> {
  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    return;
  }

  await tx.client.query(
    `SELECT app_rls.sync_workspace_allowance_schedules($1::boolean)`,
    [options.enabled],
  );
}

interface ClaimedScheduleRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: string;
  readonly actor_user_id: string;
  readonly actor_role: string;
  readonly actor_epoch: string;
  readonly kind: string;
  readonly module_key: string | null;
  readonly resource_id: string;
  readonly schedule_key: string;
  readonly bucket_window: string;
  readonly live_membership_status: string | null;
  readonly live_membership_role: string | null;
  readonly live_membership_epoch: string | null;
}

/**
 * Scheduler tick strictly separated from job execution: claims due rows in
 * `public.job_schedules`, verifies actor epoch & module enablement, and writes
 * a transactional `public.job_outbox` row (NEVER executes handlers inline).
 */
function resolveJobEntitlementProvider(options: {
  readonly entitlementProvider?: EntitlementProvider;
  readonly entitlementsMode?: EntitlementsMode;
  readonly bootstrapDb?: BootstrapDb;
  readonly now?: () => Instant;
}): EntitlementProvider | null {
  if (options.entitlementProvider) {
    return options.entitlementProvider;
  }
  const mode =
    options.entitlementsMode ?? parseEntitlementsModeFromEnv(process.env);
  if (mode !== "local_grants") {
    return null;
  }
  return createDbEntitlementProvider(options.bootstrapDb, {
    ...(options.now ? { now: options.now } : {}),
  });
}

export async function tickSchedules(
  options: TickSchedulesOptions = {},
): Promise<Id[]> {
  const pool = options.pool ?? (await getDefaultJobsPool());
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  const entitlementProvider = resolveJobEntitlementProvider(options);

  const dueRows = await withWorkerSql(pool, async (client) => {
    const res = await client.query<ClaimedScheduleRow>(
      "SELECT * FROM app_worker.claim_due_schedules($1::integer)",
      [limit],
    );
    return res.rows;
  });

  const enqueuedIds: Id[] = [];

  for (const row of dueRows) {
    if (!isRole(row.actor_role) || !isVisibility(row.visibility)) {
      continue;
    }
    const scheduleVisibility: Visibility = row.visibility;

    if (entitlementProvider) {
      const grant = await entitlementProvider.get(row.workspace_id);
      const pauseReason = getGrantPauseReason(
        grant,
        options.now ? new Date(options.now()) : undefined,
      );
      if (pauseReason !== null) {
        options.logger?.info?.(
          {
            event: "job.schedule.skipped_entitlement",
            workspaceId: row.workspace_id,
            scheduleId: row.id,
            jobKind: row.kind,
            reason: pauseReason,
          },
          "Skipping scheduled workspace job because account entitlement is paused",
        );
        continue;
      }
    }

    const expectedEpoch = BigInt(row.actor_epoch);
    const liveEpoch =
      row.live_membership_epoch !== null
        ? BigInt(row.live_membership_epoch)
        : null;

    if (
      row.live_membership_status !== "active" ||
      row.live_membership_role !== row.actor_role ||
      row.live_membership_role === "viewer" ||
      liveEpoch !== expectedEpoch
    ) {
      await withWorkerSql(pool, async (client) => {
        await client.query(
          "SELECT app_worker.record_schedule_dispatch($1::uuid, NULL, true)",
          [row.id],
        );
      });
      continue;
    }

    const actorCtx: Ctx = {
      workspace_id: row.workspace_id,
      user_id: row.actor_user_id,
      role: row.actor_role,
    };

    if (options.bootstrapDb) {
      try {
        const live = await resolveMembershipWithEpoch(
          actorCtx.user_id,
          actorCtx.workspace_id,
          options.bootstrapDb,
        );
        if (live.ctx.role !== actorCtx.role || live.epoch !== expectedEpoch) {
          await withWorkerSql(pool, async (client) => {
            await client.query(
              "SELECT app_worker.record_schedule_dispatch($1::uuid, NULL, true)",
              [row.id],
            );
          });
          continue;
        }
      } catch (err) {
        if (err instanceof ForbiddenError) {
          await withWorkerSql(pool, async (client) => {
            await client.query(
              "SELECT app_worker.record_schedule_dispatch($1::uuid, NULL, true)",
              [row.id],
            );
          });
          continue;
        }
        throw err;
      }
    }

    if (row.module_key !== null && !isModuleKey(row.module_key)) {
      // Fail closed on unrecognized module_key stored in schedule row
      continue;
    }
    const moduleKey: ModuleKey | null =
      row.module_key !== null
        ? row.module_key
        : getModuleForWorkerJob(row.kind);
    const catalogModuleKey = getModuleForWorkerJob(row.kind);

    try {
      const created = await withScope(
        actorCtx,
        async (tx) => {
          if (moduleKey !== null) {
            const isModuleOn = await enabled(tx, moduleKey);
            if (!isModuleOn) {
              return null;
            }
          }
          if (
            catalogModuleKey !== null &&
            catalogModuleKey !== moduleKey &&
            !(await enabled(tx, catalogModuleKey))
          ) {
            return null;
          }
          return await enqueueJobInTx(
            tx,
            row.kind,
            row.resource_id,
            row.bucket_window,
            {
              scope: {
                workspace_id: row.workspace_id,
                scope_id: row.scope_id,
                owner_user_id: row.owner_user_id,
                visibility: scheduleVisibility,
              },
              moduleKey,
              runtime: options.runtime,
            },
          );
        },
        {
          pool,
          role: "tresorium_worker",
          expectedEpoch,
        },
      );

      if (created) {
        enqueuedIds.push(created.id);
        await withWorkerSql(pool, async (client) => {
          await client.query(
            "SELECT app_worker.record_schedule_dispatch($1::uuid, $2::uuid, false)",
            [row.id, created.id],
          );
        });
      }
    } catch (err) {
      if (err instanceof ForbiddenError) {
        await withWorkerSql(pool, async (client) => {
          await client.query(
            "SELECT app_worker.record_schedule_dispatch($1::uuid, NULL, true)",
            [row.id],
          );
        });
        continue;
      }
      throw err;
    }
  }

  return enqueuedIds;
}

// =============================================================================
// 3. Job Execution (`runJobWithResult` & M2-04 `runJob`)
// =============================================================================

interface ClaimedExecutionRow {
  readonly claimed: boolean;
  readonly already_running: boolean;
  readonly stale_delivery: boolean;
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: string;
  readonly actor_user_id: string;
  readonly actor_role: string;
  readonly actor_epoch: string;
  readonly kind: string;
  readonly module_key: string | null;
  readonly resource_id: string;
  readonly effect_window: string;
  readonly dedupe_key: string;
  readonly status: string;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly timeout_ms: number;
  readonly available_at: Date | string;
  readonly cancel_reason: string | null;
  readonly last_error_code: string | null;
  readonly last_error: string | null;
  readonly revision: string;
  readonly live_membership_status: string | null;
  readonly live_membership_role: string | null;
  readonly live_membership_epoch: string | null;
}

async function transitionOutboxState(
  pool: pg.Pool,
  params: {
    readonly jobId: Id;
    readonly expectedRevision: bigint;
    readonly status: JobOutboxStatusDto;
    readonly attempts?: number;
    readonly availableAt?: Date;
    readonly cancelReason?: string | null;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  },
): Promise<boolean> {
  return await withWorkerSql(pool, async (client) => {
    const res = await client.query<{ transitioned: boolean }>(
      `SELECT app_worker.transition_job_state(
         $1::uuid,
         $2::bigint,
         $3::text,
         $4::integer,
         $5::timestamptz,
         $6::text,
         $7::text,
         $8::text
       ) AS transitioned`,
      [
        params.jobId,
        params.expectedRevision.toString(),
        params.status,
        params.attempts ?? null,
        params.availableAt ? params.availableAt.toISOString() : null,
        params.cancelReason ?? null,
        params.errorCode ?? null,
        params.errorMessage ?? null,
      ],
    );
    return res.rows[0]?.transitioned === true;
  });
}

export async function cancelPendingOutboxJob(
  pool: pg.Pool,
  jobId: Id,
  expectedRevision: bigint,
  cancelReason: string,
): Promise<boolean> {
  if (!isUuid(jobId)) return false;
  return await transitionOutboxState(pool, {
    jobId,
    expectedRevision,
    status: "cancelled",
    cancelReason,
  });
}

export async function expeditePendingOutboxJob(
  pool: pg.Pool,
  jobId: Id,
  expectedRevision: bigint,
): Promise<boolean> {
  if (!isUuid(jobId)) return false;
  return await transitionOutboxState(pool, {
    jobId,
    expectedRevision,
    status: "pending",
    availableAt: new Date(),
  });
}

async function runWithTimeoutAndAbort<T>(
  jobId: Id,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let externalAborted = false;

  const onExternalAbort = () => {
    externalAborted = true;
    const reason =
      externalSignal?.reason instanceof Error
        ? externalSignal.reason
        : new JobShutdownError();
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
      throw controller.signal.reason ?? new JobShutdownError();
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      const err = new JobTimeoutError(jobId, timeoutMs);
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
      reject(err);
    }, timeoutMs);
    timeoutHandle.unref?.();
  });

  const externalAbortPromise = externalSignal
    ? new Promise<never>((_resolve, reject) => {
        const handleAbort = () => {
          reject(
            externalSignal.reason instanceof Error
              ? externalSignal.reason
              : new JobShutdownError(),
          );
        };
        externalSignal.addEventListener("abort", handleAbort, { once: true });
        controller.signal.addEventListener(
          "abort",
          () => externalSignal.removeEventListener("abort", handleAbort),
          { once: true },
        );
      })
    : null;

  try {
    const workPromise = Promise.resolve().then(() => fn(controller.signal));
    // Attach no-op rejection handler in case timeout/abort wins the race first
    workPromise.catch(() => undefined);

    const racers: Promise<T>[] = [workPromise, timeoutPromise];
    if (externalAbortPromise) {
      racers.push(externalAbortPromise);
    }
    return await Promise.race(racers);
  } catch (err) {
    if (externalAborted && !(err instanceof JobTimeoutError)) {
      throw err instanceof JobShutdownError ? err : new JobShutdownError();
    }
    if (timedOut) {
      throw new JobTimeoutError(jobId, timeoutMs);
    }
    throw err;
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function runJobWithResult(
  id: Id,
  options: RunJobOptions = {},
): Promise<RunJobResult> {
  if (!isUuid(id)) {
    throw new ValidationError("Job id must be a valid UUID", {
      code: "INVALID_JOB_ID",
    });
  }

  const pool = options.pool ?? (await getDefaultJobsPool());
  const explicitLeaseMs =
    options.leaseMs !== undefined
      ? Math.max(50, Math.trunc(options.leaseMs))
      : null;

  if (options.pgbossJobId !== undefined && !isUuid(options.pgbossJobId)) {
    throw new ValidationError("pgbossJobId must be a valid UUID", {
      code: "INVALID_JOB_ID",
    });
  }
  const explicitPgbossJobId = options.pgbossJobId ?? null;

  // Atomically lock, check terminal/active-lease/delivery state, and claim with a fencing revision token
  const routing = await withWorkerSql(pool, async (client) => {
    const res = await client.query<ClaimedExecutionRow>(
      "SELECT * FROM app_worker.claim_job_for_execution($1::uuid, $2::integer, $3::uuid)",
      [id, explicitLeaseMs, explicitPgbossJobId],
    );
    return res.rows[0] ?? null;
  });

  if (!routing) {
    throw new NotFoundError("Background job not found", {
      code: "JOB_NOT_FOUND",
    });
  }

  const currentAttempts = Number(routing.attempts);
  const maxAttempts = Number(routing.max_attempts);

  if (!routing.claimed) {
    if (routing.already_running) {
      return {
        jobId: id,
        outcome: "already_running",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
      };
    }
    if (routing.stale_delivery) {
      return {
        jobId: id,
        outcome: "stale_delivery",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
      };
    }
    if (routing.status === "completed") {
      return {
        jobId: id,
        outcome: "completed",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
      };
    }
    if (routing.status === "cancelled") {
      return {
        jobId: id,
        outcome: "cancelled",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
        cancelReason: routing.cancel_reason,
      };
    }
    return {
      jobId: id,
      outcome: "dead_letter",
      effectApplied: false,
      attempts: currentAttempts,
      maxAttempts,
      errorCode: routing.last_error_code,
      errorMessage: routing.last_error,
    };
  }

  const claimedRevision = BigInt(routing.revision);

  if (options.signal?.aborted) {
    const requeueDelayMs = Math.max(
      0,
      Math.trunc(
        options.shutdownRequeueDelayMs ?? DEFAULT_SHUTDOWN_REQUEUE_DELAY_MS,
      ),
    );
    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "retry",
      attempts: currentAttempts,
      availableAt: new Date(Date.now() + requeueDelayMs),
      errorCode: "JOB_SHUTDOWN_ABORTED",
      errorMessage: "Aborted during graceful worker shutdown",
    }).catch(() => undefined);
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new JobShutdownError();
  }

  if (!isRole(routing.actor_role) || !isVisibility(routing.visibility)) {
    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "cancelled",
      cancelReason: "invalid_routing_metadata",
    });
    return {
      jobId: id,
      outcome: "cancelled",
      effectApplied: false,
      attempts: currentAttempts,
      maxAttempts,
      cancelReason: "invalid_routing_metadata",
    };
  }

  const handler = getJobHandler(routing.kind, options.handlers);
  if (!handler) {
    const errMsg = `No handler registered for job kind "${routing.kind}"`;
    const transitioned = await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "dead_letter",
      attempts: currentAttempts + 1,
      errorCode: "UNKNOWN_JOB_KIND",
      errorMessage: errMsg,
    });
    if (!transitioned) {
      return {
        jobId: id,
        outcome: "stale_delivery",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
      };
    }
    const res: RunJobResult = {
      jobId: id,
      outcome: "dead_letter",
      effectApplied: false,
      attempts: currentAttempts + 1,
      maxAttempts,
      errorCode: "UNKNOWN_JOB_KIND",
      errorMessage: errMsg,
    };
    if (options.rethrowOnFailure) {
      throw createSanitizedBossError("UNKNOWN_JOB_KIND", errMsg);
    }
    return res;
  }

  const actorCtx: Ctx = {
    workspace_id: routing.workspace_id,
    user_id: routing.actor_user_id,
    role: routing.actor_role,
  };
  const scope: Scope = {
    workspace_id: routing.workspace_id,
    scope_id: routing.scope_id,
    owner_user_id: routing.owner_user_id,
    visibility: routing.visibility,
  };
  const actorEpoch = BigInt(routing.actor_epoch);
  const allowedRoles: readonly Role[] = handler.allowedRoles ?? [
    "owner",
    "member",
  ];
  if (routing.module_key !== null && !isModuleKey(routing.module_key)) {
    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "cancelled",
      cancelReason: "module_disabled",
    });
    return {
      jobId: id,
      outcome: "cancelled",
      effectApplied: false,
      attempts: currentAttempts,
      maxAttempts,
      cancelReason: "module_disabled",
    };
  }

  const catalogModuleKey = getModuleForWorkerJob(routing.kind);
  const requiredModuleKeys: ModuleKey[] = [];
  for (const key of [
    routing.module_key,
    handler.moduleKey ?? null,
    catalogModuleKey,
  ]) {
    if (key !== null && !requiredModuleKeys.includes(key)) {
      requiredModuleKeys.push(key);
    }
  }
  const effectiveModuleKey: ModuleKey | null = requiredModuleKeys[0] ?? null;

  // ---------------------------------------------------------------------------
  // Pre-execution Gate #1: Live membership, role & epoch check (0 external calls)
  // ---------------------------------------------------------------------------
  const liveEpochFromRouting =
    routing.live_membership_epoch !== null
      ? BigInt(routing.live_membership_epoch)
      : null;

  let cancelReason: string | null = null;
  if (routing.live_membership_status !== "active") {
    cancelReason = "membership_revoked";
  } else if (routing.live_membership_role !== routing.actor_role) {
    cancelReason = "role_changed";
  } else if (
    !isRole(routing.live_membership_role) ||
    !allowedRoles.includes(routing.live_membership_role)
  ) {
    cancelReason = "role_not_allowed";
  } else if (liveEpochFromRouting !== actorEpoch) {
    cancelReason = "membership_epoch_changed";
  }

  if (!cancelReason && options.bootstrapDb) {
    try {
      const live = await resolveMembershipWithEpoch(
        actorCtx.user_id,
        actorCtx.workspace_id,
        options.bootstrapDb,
      );
      if (live.ctx.role !== actorCtx.role) {
        cancelReason = "role_changed";
      } else if (!allowedRoles.includes(live.ctx.role)) {
        cancelReason = "role_not_allowed";
      } else if (live.epoch !== actorEpoch) {
        cancelReason = "membership_epoch_changed";
      }
    } catch (err) {
      if (err instanceof ForbiddenError) {
        cancelReason = "membership_revoked";
      } else {
        throw err;
      }
    }
  }

  if (cancelReason) {
    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "cancelled",
      cancelReason,
    });
    return {
      jobId: id,
      outcome: "cancelled",
      effectApplied: false,
      attempts: currentAttempts,
      maxAttempts,
      cancelReason,
    };
  }

  // ---------------------------------------------------------------------------
  // Pre-execution Gate #1.5: Account entitlement pause check (0 external calls)
  // When local_grants mode is active and owning account is expired or suspended,
  // skip cleanly without throwing or retrying.
  // ---------------------------------------------------------------------------
  const entitlementProvider = resolveJobEntitlementProvider(options);
  if (entitlementProvider) {
    const grant = await entitlementProvider.get(routing.workspace_id);
    const pauseReason = getGrantPauseReason(
      grant,
      options.now ? new Date(options.now()) : undefined,
    );
    if (pauseReason !== null) {
      await transitionOutboxState(pool, {
        jobId: id,
        expectedRevision: claimedRevision,
        status: "cancelled",
        cancelReason: pauseReason,
      });
      options.logger?.info?.(
        {
          event: "job.execution.skipped_entitlement",
          jobId: id,
          workspaceId: routing.workspace_id,
          jobKind: routing.kind,
          reason: pauseReason,
        },
        "Skipping workspace job execution because account entitlement is paused",
      );
      return {
        jobId: id,
        outcome: "cancelled",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
        cancelReason: pauseReason,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Pre-execution Gate #2: Scoped RLS check of module enablement & committed effect
  // (Strictly BEFORE any external network / provider I/O -> 0 external calls!)
  // ---------------------------------------------------------------------------
  let precheck: {
    readonly moduleEnabled: boolean;
    readonly effectAlreadyCommitted: boolean;
  };
  try {
    precheck = await withScope(
      actorCtx,
      async (tx) => {
        let moduleEnabled = true;
        for (const modKey of requiredModuleKeys) {
          if (!(await enabled(tx, modKey))) {
            moduleEnabled = false;
            break;
          }
        }
        if (!moduleEnabled) {
          return { moduleEnabled: false, effectAlreadyCommitted: false };
        }
        const effRes = await tx.client.query<{ id: string }>(
          `SELECT id
           FROM public.job_effects
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND kind = $3::text
             AND resource_id = $4::uuid
             AND effect_window = $5::text
           LIMIT 1`,
          [
            routing.workspace_id,
            routing.scope_id,
            routing.kind,
            routing.resource_id,
            routing.effect_window,
          ],
        );
        return {
          moduleEnabled: true,
          effectAlreadyCommitted: effRes.rows.length > 0,
        };
      },
      {
        pool,
        role: "tresorium_worker",
        expectedEpoch: actorEpoch,
      },
    );
  } catch (err) {
    if (err instanceof ForbiddenError) {
      await transitionOutboxState(pool, {
        jobId: id,
        expectedRevision: claimedRevision,
        status: "cancelled",
        cancelReason: "membership_epoch_changed",
      });
      return {
        jobId: id,
        outcome: "cancelled",
        effectApplied: false,
        attempts: currentAttempts,
        maxAttempts,
        cancelReason: "membership_epoch_changed",
      };
    }
    throw err;
  }

  if (!precheck.moduleEnabled) {
    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "cancelled",
      cancelReason: "module_disabled",
    });
    return {
      jobId: id,
      outcome: "cancelled",
      effectApplied: false,
      attempts: currentAttempts,
      maxAttempts,
      cancelReason: "module_disabled",
    };
  }

  if (precheck.effectAlreadyCommitted) {
    // Crash-between-commit-and-ack recovery: effect is already durably committed,
    // so skip external calls & writes completely and finalize the job ack.
    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "completed",
    });
    return {
      jobId: id,
      outcome: "already_committed",
      effectApplied: false,
      attempts: currentAttempts,
      maxAttempts,
    };
  }

  // ---------------------------------------------------------------------------
  // Execution Phase: Run external prepare outside locks, then commit business
  // effect + job_effects atomically with pre-commit FOR SHARE epoch lock!
  // ---------------------------------------------------------------------------
  const nextAttempt = currentAttempts + 1;
  const timeoutMs = Math.max(
    50,
    Math.trunc(
      options.timeoutMs ??
        routing.timeout_ms ??
        handler.timeoutMs ??
        DEFAULT_JOB_TIMEOUT_MS,
    ),
  );

  let effectApplied = false;
  let capturedExecCtx: JobExecutionContext | null = null;

  try {
    effectApplied = await runWithTimeoutAndAbort(
      id,
      timeoutMs,
      options.signal,
      async (signal) => {
        const execCtx: JobExecutionContext = {
          jobId: id,
          kind: routing.kind,
          resourceId: routing.resource_id,
          effectWindow: routing.effect_window,
          moduleKey: effectiveModuleKey,
          ctx: actorCtx,
          scope,
          actorEpoch,
          attempt: nextAttempt,
          maxAttempts,
          signal,
          pool,
        };
        capturedExecCtx = execCtx;

        // External / provider I/O strictly OUTSIDE DB transactions
        const prepared = handler.prepare
          ? await handler.prepare(execCtx)
          : (undefined as unknown);

        if (signal.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new JobShutdownError();
        }

        if (options.onBeforeCommit) {
          await options.onBeforeCommit(execCtx);
        }

        if (signal.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new JobShutdownError();
        }

        // Atomic DB commit: re-check module + insert unique job_effects +
        // handler.commit + withScope pre-commit FOR SHARE lock_and_verify_context
        return await withScope(
          actorCtx,
          async (tx) => {
            for (const modKey of requiredModuleKeys) {
              const stillEnabled = await enabled(tx, modKey);
              if (!stillEnabled) {
                throw new JobCancelledError("module_disabled");
              }
            }

            const effectInsert = await tx.client.query<{ id: string }>(
              `INSERT INTO public.job_effects (
                 workspace_id,
                 scope_id,
                 owner_user_id,
                 visibility,
                 kind,
                 resource_id,
                 effect_window,
                 job_id,
                 actor_user_id
               )
               VALUES (
                 $1::uuid,
                 $2::uuid,
                 $3::uuid,
                 $4::text,
                 $5::text,
                 $6::uuid,
                 $7::text,
                 $8::uuid,
                 $9::uuid
               )
               ON CONFLICT (workspace_id, scope_id, kind, resource_id, effect_window)
               DO NOTHING
               RETURNING id`,
              [
                scope.workspace_id,
                scope.scope_id,
                scope.owner_user_id,
                scope.visibility,
                routing.kind,
                routing.resource_id,
                routing.effect_window,
                id,
                routing.actor_user_id,
              ],
            );

            if (effectInsert.rows.length === 0) {
              return false;
            }

            await handler.commit(tx, execCtx, prepared);
            return true;
          },
          {
            pool,
            role: "tresorium_worker",
            expectedEpoch: actorEpoch,
          },
        );
      },
    );
  } catch (err) {
    // Graceful worker shutdown: requeue cleanly without burning any of the 5 real attempts
    if (err instanceof JobShutdownError) {
      const requeueDelayMs = Math.max(
        0,
        Math.trunc(
          options.shutdownRequeueDelayMs ?? DEFAULT_SHUTDOWN_REQUEUE_DELAY_MS,
        ),
      );
      await transitionOutboxState(pool, {
        jobId: id,
        expectedRevision: claimedRevision,
        status: "retry",
        attempts: currentAttempts,
        availableAt: new Date(Date.now() + requeueDelayMs),
        errorCode: "JOB_SHUTDOWN_ABORTED",
        errorMessage: "Aborted during graceful worker shutdown",
      }).catch(() => undefined);
      throw err;
    }

    // Mid-flight module disable or pre-commit membership/epoch revocation -> cancel cleanly (0 writes)
    if (err instanceof JobCancelledError) {
      await transitionOutboxState(pool, {
        jobId: id,
        expectedRevision: claimedRevision,
        status: "cancelled",
        attempts: nextAttempt,
        cancelReason: err.reason,
      });
      return {
        jobId: id,
        outcome: "cancelled",
        effectApplied: false,
        attempts: nextAttempt,
        maxAttempts,
        cancelReason: err.reason,
      };
    }

    if (
      err instanceof ForbiddenError &&
      (err.code === "MEMBERSHIP_EPOCH_CHANGED" ||
        err.code === "FORBIDDEN_SCOPE_CONTEXT" ||
        err.code === "ROLE_MISMATCH")
    ) {
      await transitionOutboxState(pool, {
        jobId: id,
        expectedRevision: claimedRevision,
        status: "cancelled",
        attempts: nextAttempt,
        cancelReason: "membership_epoch_changed",
      });
      return {
        jobId: id,
        outcome: "cancelled",
        effectApplied: false,
        attempts: nextAttempt,
        maxAttempts,
        cancelReason: "membership_epoch_changed",
      };
    }

    const errorCode = extractErrorCode(err);
    const errorMessage = sanitizeErrorMessage(err);

    if (nextAttempt >= maxAttempts) {
      const transitioned = await transitionOutboxState(pool, {
        jobId: id,
        expectedRevision: claimedRevision,
        status: "dead_letter",
        attempts: nextAttempt,
        errorCode,
        errorMessage,
      });
      if (!transitioned) {
        return {
          jobId: id,
          outcome: "stale_delivery",
          effectApplied: false,
          attempts: currentAttempts,
          maxAttempts,
        };
      }
      if (options.rethrowOnFailure) {
        throw err instanceof JobTimeoutError
          ? err
          : createSanitizedBossError(errorCode, errorMessage);
      }
      return {
        jobId: id,
        outcome: "dead_letter",
        effectApplied: false,
        attempts: nextAttempt,
        maxAttempts,
        errorCode,
        errorMessage,
      };
    }

    const retryDelayMs = computeRetryDelayMs(nextAttempt, {
      baseDelayMs: options.retryBaseDelayMs,
      maxDelayMs: options.retryMaxDelayMs,
      random: options.random,
    });
    const nextAvailableAt = new Date(Date.now() + retryDelayMs);

    await transitionOutboxState(pool, {
      jobId: id,
      expectedRevision: claimedRevision,
      status: "retry",
      attempts: nextAttempt,
      availableAt: nextAvailableAt,
      errorCode,
      errorMessage,
    });

    if (options.rethrowOnFailure) {
      throw err instanceof JobTimeoutError
        ? err
        : createSanitizedBossError(errorCode, errorMessage);
    }
    return {
      jobId: id,
      outcome: "retry_scheduled",
      effectApplied: false,
      attempts: nextAttempt,
      maxAttempts,
      errorCode,
      errorMessage,
      retryDelayMs,
    };
  }

  // Deterministic crash-between-commit-and-ack injection point for tests:
  // intentionally runs AFTER DB commit and BEFORE job_outbox / pg-boss ack!
  if (options.onBeforeAck && capturedExecCtx) {
    await options.onBeforeAck(capturedExecCtx);
  }

  await transitionOutboxState(pool, {
    jobId: id,
    expectedRevision: claimedRevision,
    status: "completed",
    attempts: nextAttempt,
  });

  return {
    jobId: id,
    outcome: effectApplied ? "completed" : "already_committed",
    effectApplied,
    attempts: nextAttempt,
    maxAttempts,
  };
}

/**
 * M2-04 contract: resolves opaque job ID via worker routing lookup, checks live
 * membership/role/epoch and module enablement before external I/O, commits
 * business effects atomically with unique `job_effects` and pre-commit
 * `lock_and_verify_context`, and handles timeout, 5 retries with backoff+jitter,
 * and dead-letter transitions.
 */
export async function runJob(
  id: Id,
  options: RunJobOptions = {},
): Promise<void> {
  await runJobWithResult(id, {
    ...options,
    rethrowOnFailure: options.rethrowOnFailure ?? true,
  });
}

// =============================================================================
// 4. Dead-Letter Inspection & Manual Retry (API + HTTP Routes)
// =============================================================================

async function listDeadLetterJobsInTx(
  tx: Tx,
  limit: number,
): Promise<JobOutboxItemDto[]> {
  const res = await tx.client.query<JobOutboxDbRow>(
    `SELECT ${JOB_OUTBOX_SELECT_COLUMNS}
     FROM public.job_outbox
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND status = 'dead_letter'
     ORDER BY dead_lettered_at DESC NULLS LAST, id DESC
     LIMIT $1::integer`,
    [limit],
  );
  return res.rows.map((row) => toJobOutboxDto(mapJobOutboxRow(row)));
}

export async function listDeadLetterJobs(
  ctx: Ctx,
  options: ListDeadLetterJobsOptions = {},
): Promise<JobOutboxItemDto[]> {
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 50)));
  if (options.tx) {
    return await listDeadLetterJobsInTx(options.tx, limit);
  }
  return await withScope(
    ctx,
    async (tx) => listDeadLetterJobsInTx(tx, limit),
    options.pool ? { pool: options.pool } : {},
  );
}

async function retryDeadLetterJobInTx(
  tx: Tx,
  jobId: Id,
  options: RetryDeadLetterJobOptions,
): Promise<{ readonly dto: JobOutboxItemDto; readonly scope: Scope; readonly actorId: Id }> {
  if (!isUuid(jobId)) {
    throw new ValidationError("Job id must be a valid UUID", {
      code: "INVALID_JOB_ID",
    });
  }

  const caller = await resolveCallerIdentityInTx(tx);
  if (caller.role === "viewer") {
    throw new ForbiddenError("Viewers cannot retry background jobs", {
      code: "FORBIDDEN",
    });
  }

  const existingRes = await tx.client.query<JobOutboxDbRow>(
    `SELECT ${JOB_OUTBOX_SELECT_COLUMNS}
     FROM public.job_outbox
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [jobId],
  );
  const existingRow = existingRes.rows[0];
  if (!existingRow) {
    throw new NotFoundError("Background job not found in visible workspace scopes", {
      code: "JOB_NOT_FOUND",
    });
  }

  if (existingRow.status !== "dead_letter") {
    throw new ConflictError(
      `Only dead_letter jobs can be manually retried (current status: ${existingRow.status})`,
      { code: "JOB_NOT_DEAD_LETTER" },
    );
  }

  let updatedRow: JobOutboxDbRow | undefined;
  try {
    const updateRes = await tx.client.query<JobOutboxDbRow>(
      `UPDATE public.job_outbox
       SET status = 'pending',
           actor_user_id = $2::uuid,
           actor_role = $3::text,
           actor_epoch = $4::bigint,
           attempts = 0,
           available_at = now(),
           pgboss_job_id = NULL,
           dispatched_at = NULL,
           started_at = NULL,
           completed_at = NULL,
           cancelled_at = NULL,
           dead_lettered_at = NULL,
           lease_expires_at = NULL,
           cancel_reason = NULL,
           last_error_code = NULL,
           last_error = NULL,
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid
         AND workspace_id = app_rls.ctx_workspace_id()
         AND status = 'dead_letter'
       RETURNING ${JOB_OUTBOX_SELECT_COLUMNS}`,
      [jobId, caller.userId, caller.role, caller.epoch.toString()],
    );
    updatedRow = updateRes.rows[0];
  } catch (err) {
    const pgCode =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : undefined;
    if (pgCode === "23505") {
      throw new ConflictError(
        "An active job already exists for this resource and effect window",
        { code: "JOB_ALREADY_ACTIVE", cause: err },
      );
    }
    throw err;
  }

  if (!updatedRow) {
    throw new ConflictError("Background job could not be transitioned to pending", {
      code: "JOB_RETRY_CONFLICT",
    });
  }

  const record = mapJobOutboxRow(updatedRow);
  const scope: Scope = {
    workspace_id: record.workspaceId,
    scope_id: record.scopeId,
    owner_user_id: record.ownerUserId,
    visibility: record.visibility,
  };

  const targetRuntime =
    options.runtime !== undefined ? options.runtime : activeJobRuntime;
  if (targetRuntime && targetRuntime.isRunning()) {
    registerAfterCommit(tx, async () => {
      await targetRuntime.dispatchJobId(record.id).catch(() => undefined);
    });
  }

  if (options.auditDb || options.auditEnabled) {
    registerAfterCommit(tx, async () => {
      try {
        await audit(
          {
            actor: caller.userId,
            action: AUDIT_ACTIONS.JOB_RETRY,
            result: "success",
            ip: sanitizeAuditIp(options.auditIp),
            userAgent: sanitizeAuditUserAgent(options.auditUserAgent),
            at: new Date().toISOString(),
            scope,
          },
          options.auditDb ? { db: options.auditDb } : {},
        );
      } catch {
        // Best-effort audit logging must never break post-commit retry response
      }
    });
  }

  return {
    dto: toJobOutboxDto(record),
    scope,
    actorId: caller.userId,
  };
}

export async function retryDeadLetterJob(
  ctx: Ctx,
  jobId: Id,
  options: RetryDeadLetterJobOptions = {},
): Promise<JobOutboxItemDto> {
  if (options.tx) {
    const res = await retryDeadLetterJobInTx(options.tx, jobId, options);
    return res.dto;
  }
  const res = await withScope(
    ctx,
    async (tx) => retryDeadLetterJobInTx(tx, jobId, options),
    options.pool ? { pool: options.pool } : {},
  );
  return res.dto;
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

export function registerJobRoutes(
  app: FastifyInstance,
  options: RegisterJobRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/jobs/dead-letter",
    scope: "admin:workspace",
    idempotent: false,
    summary:
      "List dead-lettered background jobs visible in the active workspace (owner-only)",
    tags: ["jobs"],
    querySchema: ListDeadLetterJobsQuerySchema,
    responseSchema: ListDeadLetterJobsResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const jobs = await runScoped((tx) =>
        listDeadLetterJobs(ctx, {
          tx,
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        }),
      );
      return {
        statusCode: 200,
        body: { jobs },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/jobs/:id/retry",
    scope: "admin:workspace",
    idempotent: true,
    summary:
      "Manually requeue a dead-lettered background job for execution (owner-only, idempotent)",
    tags: ["jobs"],
    paramsSchema: JobIdParamsSchema,
    responseSchema: RetryDeadLetterJobResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      const meta = getRequestAuditMeta(request);
      const job = await retryDeadLetterJob(ctx, params.id, {
        tx: tx!,
        ...(options.getRuntime ? { runtime: options.getRuntime() } : {}),
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        auditIp: meta.auditIp,
        auditUserAgent: meta.auditUserAgent,
      });
      return {
        statusCode: 200,
        body: { job },
      };
    },
  });
}

// =============================================================================
// 5. Durable pg-boss Worker Runtime (Zero Runtime DDL + Graceful SIGTERM Stop)
// =============================================================================

interface ClaimedOutboxRow {
  readonly id: string;
  readonly kind: string;
  readonly available_at: Date | string;
  readonly max_attempts: number;
  readonly timeout_ms: number;
}

export function createJobRuntime(
  options: JobRuntimeOptions = {},
): JobRuntime {
  const schema = options.schema ?? DEFAULT_JOBS_SCHEMA;
  const queueName = options.queueName ?? DEFAULT_JOBS_QUEUE;
  const deadLetterQueueName = options.deadLetterQueueName ?? DEFAULT_JOBS_DLQ;
  const pollingIntervalSeconds = Math.max(
    0.5,
    options.pollingIntervalSeconds ?? 2,
  );
  const localConcurrency = Math.max(1, Math.trunc(options.localConcurrency ?? 2));
  const outboxPollIntervalMs = Math.max(
    100,
    Math.trunc(options.outboxPollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS),
  );
  const schedulePollIntervalMs = Math.max(
    250,
    Math.trunc(
      options.schedulePollIntervalMs ?? DEFAULT_SCHEDULE_POLL_INTERVAL_MS,
    ),
  );
  const retryBaseDelayMs = Math.max(
    100,
    Math.trunc(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
  );
  const retryMaxDelayMs = Math.max(
    retryBaseDelayMs,
    Math.trunc(options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS),
  );
  const defaultShutdownGraceTimeoutMs = Math.max(
    100,
    Math.trunc(
      options.shutdownGraceTimeoutMs ?? DEFAULT_SHUTDOWN_GRACE_TIMEOUT_MS,
    ),
  );
  const shutdownRequeueDelayMs = Math.max(
    0,
    Math.trunc(
      options.shutdownRequeueDelayMs ?? DEFAULT_SHUTDOWN_REQUEUE_DELAY_MS,
    ),
  );
  const leaseGraceMs = Math.max(
    50,
    Math.trunc(options.leaseGraceMs ?? DEFAULT_LEASE_GRACE_MS),
  );

  let ownedPool: pg.Pool | null = null;
  let workerPool: pg.Pool | null = null;
  let boss: PgBoss | null = null;
  let running = false;
  let stopping = false;
  let workerRegistered = false;
  let outboxTimer: NodeJS.Timeout | null = null;
  let scheduleTimer: NodeJS.Timeout | null = null;
  let flushInFlight: Promise<number> | null = null;
  let scheduleInFlight: Promise<Id[]> | null = null;
  let shutdownController = new AbortController();
  const activeJobs = new Set<Promise<void>>();

  async function ensurePool(): Promise<pg.Pool> {
    if (workerPool) return workerPool;
    if (options.pool) {
      workerPool = options.pool;
      return workerPool;
    }
    ownedPool = createJobsPool(options.connectionString);
    workerPool = ownedPool;
    return workerPool;
  }

  async function dispatchRowInTx(
    client: pg.PoolClient,
    activeBoss: PgBoss,
    row: {
      readonly id: Id;
      readonly max_attempts: number;
      readonly timeout_ms: number;
    },
  ): Promise<boolean> {
    const txDb: PgBossDb = {
      async executeSql(text: string, values?: unknown[]) {
        const res =
          !values || values.length === 0
            ? await client.query(text)
            : await client.query(text, values);
        return normalizeQueryResult(res);
      },
    };

    const leaseMs = Math.max(500, Number(row.timeout_ms) + leaseGraceMs);
    const expireInSeconds = Math.max(
      1,
      Math.min(1_209_600, Math.ceil(leaseMs / 1000)),
    );

    // Unified single-owner retry state machine:
    // `public.job_outbox` authoritatively owns attempt counts, exponential backoff + jitter,
    // SIGTERM requeues (0 burned attempts), stale-lease crash recovery, and dead-lettering.
    // Each `pg-boss` job is a single durable delivery (`retryLimit: 0`) carrying ONLY `{ jobId }`!
    const pgBossJobId = await activeBoss.send(
      queueName,
      { jobId: row.id },
      {
        db: txDb,
        retryLimit: 0,
        retryDelay: 0,
        retryBackoff: false,
        expireInSeconds,
      },
    );

    const marked = await client.query<{ mark_outbox_dispatched: boolean }>(
      "SELECT app_worker.mark_outbox_dispatched($1::uuid, $2::uuid, $3::text) AS mark_outbox_dispatched",
      [row.id, pgBossJobId, queueName],
    );
    return marked.rows[0]?.mark_outbox_dispatched === true;
  }

  async function flushOutbox(limit = 50): Promise<number> {
    if (!running || stopping || !boss) return 0;
    if (flushInFlight) return await flushInFlight;

    const currentBoss = boss;
    flushInFlight = (async () => {
      const pool = await ensurePool();
      return await withWorkerSql(pool, async (client) => {
        const claimed = await client.query<ClaimedOutboxRow>(
          "SELECT * FROM app_worker.claim_pending_outbox($1::integer, $2::text)",
          [Math.max(1, Math.min(200, Math.trunc(limit))), queueName],
        );
        let dispatchedCount = 0;
        for (const row of claimed.rows) {
          if (stopping) break;
          const ok = await dispatchRowInTx(client, currentBoss, row);
          if (ok) dispatchedCount += 1;
        }
        return dispatchedCount;
      });
    })();

    try {
      return await flushInFlight;
    } finally {
      flushInFlight = null;
    }
  }

  async function dispatchJobId(jobId: Id): Promise<boolean> {
    if (!running || stopping || !boss || !isUuid(jobId)) return false;
    const currentBoss = boss;
    const pool = await ensurePool();
    return await withWorkerSql(pool, async (client) => {
      // Uses FOR UPDATE SKIP LOCKED so concurrent flushOutbox() never double-dispatches
      const rowRes = await client.query<ClaimedOutboxRow>(
        "SELECT * FROM app_worker.claim_pending_outbox_by_id($1::uuid, $2::text)",
        [jobId, queueName],
      );
      const row = rowRes.rows[0];
      if (!row) {
        return false;
      }
      return await dispatchRowInTx(client, currentBoss, row);
    });
  }

  async function runScheduleTick(limit = 50): Promise<Id[]> {
    if (!running || stopping) return [];
    if (scheduleInFlight) return await scheduleInFlight;

    scheduleInFlight = (async () => {
      const pool = await ensurePool();
      return await tickSchedules({
        pool,
        bootstrapDb: options.bootstrapDb,
        ...(options.entitlementProvider
          ? { entitlementProvider: options.entitlementProvider }
          : {}),
        ...(options.entitlementsMode
          ? { entitlementsMode: options.entitlementsMode }
          : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
        limit,
        runtime,
      });
    })();

    try {
      return await scheduleInFlight;
    } finally {
      scheduleInFlight = null;
    }
  }

  const runtime: JobRuntime = {
    schema,
    queueName,
    deadLetterQueueName,

    isRunning() {
      return running && !stopping;
    },

    async verifyWorkerRole() {
      const pool = await ensurePool();
      const db = createWorkerBossDb(pool);
      const res = await db.executeSql(
        `SELECT current_user AS role, rolsuper, rolbypassrls
         FROM pg_catalog.pg_roles
         WHERE rolname = current_user`,
      );
      const row = res.rows[0] as
        | { role?: string; rolsuper?: boolean; rolbypassrls?: boolean }
        | undefined;
      if (
        !row ||
        row.role !== "tresorium_worker" ||
        row.rolsuper !== false ||
        row.rolbypassrls !== false
      ) {
        throw new ForbiddenError(
          `Expected non-privileged tresorium_worker role, got ${String(row?.role)}`,
          { code: "PRIVILEGED_WORKER_ROLE_FORBIDDEN" },
        );
      }
      return row.role;
    },

    async supervise() {
      if (!boss) {
        throw new Error("Job runtime is not started");
      }
      await boss.supervise();
    },

    async detectSchemaDrift() {
      if (!boss) {
        throw new Error("Job runtime is not started");
      }
      return await boss.detectSchemaDrift();
    },

    async start(startOptions: JobRuntimeStartOptions = {}) {
      if (running) return;
      stopping = false;
      shutdownController = new AbortController();

      const pool = await ensurePool();
      await runtime.verifyWorkerRole();

      const workerBossDb = createWorkerBossDb(pool);
      const instance = new PgBoss({
        schema,
        migrate: false,
        createSchema: false,
        db: workerBossDb,
        schedule: startOptions.startWorker !== false,
        supervise: options.supervise ?? true,
        reindex: false,
        monitorVacuum: false,
        persistQueueStats: false,
        persistWarnings: false,
        registerInstance: true,
        instanceName: "tresorium-worker",
      });

      instance.on("error", (err) => {
        options.logger?.error?.({ err }, "pg-boss runtime error");
      });

      await instance.start();

      // Ensure queues exist with partition=false (INSERT ON CONFLICT DO NOTHING, zero DDL)
      await instance.createQueue(deadLetterQueueName, {
        policy: "standard",
        partition: false,
        retryLimit: 0,
        retryDelay: 0,
        retryBackoff: false,
        expireInSeconds: 900,
        retentionSeconds: 2_592_000,
        deleteAfterSeconds: 2_592_000,
      });
      await instance.createQueue(queueName, {
        policy: "standard",
        partition: false,
        retryLimit: 0,
        retryDelay: 0,
        retryBackoff: false,
        expireInSeconds: 300,
        retentionSeconds: 1_209_600,
        deleteAfterSeconds: 604_800,
      });

      boss = instance;
      running = true;
      workerRegistered = false;

      if (startOptions.startWorker !== false) {
        await instance.work<{ jobId?: string }>(
          queueName,
          {
            pollingIntervalSeconds,
            localConcurrency,
            batchSize: 1,
          },
          async (jobs) => {
            const job = jobs[0];
            if (!job) return;
            const jobId = job.data?.jobId;
            if (typeof jobId !== "string" || !isUuid(jobId)) {
              throw createSanitizedBossError(
                "INVALID_JOB_PAYLOAD",
                "Invalid pg-boss payload: missing jobId",
              );
            }

            const jobAbort = new AbortController();
            const propagateAbort = (source: AbortSignal) => {
              if (!jobAbort.signal.aborted) {
                jobAbort.abort(
                  source.reason instanceof Error
                    ? source.reason
                    : new JobShutdownError(),
                );
              }
            };

            if (stopping || shutdownController.signal.aborted) {
              jobAbort.abort(new JobShutdownError());
            }

            const onBossAbort = () => propagateAbort(job.signal);
            const onShutdownAbort = () =>
              propagateAbort(shutdownController.signal);
            job.signal.addEventListener("abort", onBossAbort, { once: true });
            shutdownController.signal.addEventListener(
              "abort",
              onShutdownAbort,
              { once: true },
            );

            const workPromise = (async () => {
              try {
                const outcome = await runJobWithResult(jobId, {
                  pool,
                  bootstrapDb: options.bootstrapDb,
                  ...(options.entitlementProvider
                    ? { entitlementProvider: options.entitlementProvider }
                    : {}),
                  ...(options.entitlementsMode
                    ? { entitlementsMode: options.entitlementsMode }
                    : {}),
                  ...(options.now ? { now: options.now } : {}),
                  ...(options.logger ? { logger: options.logger } : {}),
                  handlers: options.handlers,
                  signal: jobAbort.signal,
                  leaseMs: undefined,
                  pgbossJobId: job.id,
                  shutdownRequeueDelayMs,
                  retryBaseDelayMs,
                  retryMaxDelayMs,
                  rethrowOnFailure: false,
                });

                if (outcome.outcome === "dead_letter") {
                  // Mirror ONLY the opaque job UUID into pg-boss DLQ for observability
                  await instance
                    .send(deadLetterQueueName, { jobId })
                    .catch(() => undefined);
                  throw createSanitizedBossError(
                    outcome.errorCode ?? "JOB_DEAD_LETTER",
                    outcome.errorMessage ?? "Job exhausted retries",
                  );
                }

                if (outcome.outcome === "retry_scheduled") {
                  throw createSanitizedBossError(
                    outcome.errorCode ?? "JOB_RETRY_SCHEDULED",
                    outcome.errorMessage ?? "Job failed; retry scheduled",
                  );
                }
              } catch (err) {
                if (err instanceof JobShutdownError) {
                  throw createSanitizedBossError(
                    "JOB_SHUTDOWN_ABORTED",
                    "Worker shutting down; job requeued",
                  );
                }
                if (err instanceof Error && err.name === "JobDeliveryError") {
                  throw err;
                }
                throw createSanitizedBossError(
                  extractErrorCode(err),
                  sanitizeErrorMessage(err),
                );
              } finally {
                job.signal.removeEventListener("abort", onBossAbort);
                shutdownController.signal.removeEventListener(
                  "abort",
                  onShutdownAbort,
                );
              }
            })();

            activeJobs.add(workPromise);
            try {
              await workPromise;
            } finally {
              activeJobs.delete(workPromise);
            }
          },
        );
        workerRegistered = true;
      }

      activeJobRuntime = runtime;

      // Immediately flush any pending outbox rows left by a prior crash
      await flushOutbox().catch((err) => {
        options.logger?.warn?.({ err }, "Initial job outbox flush failed");
      });

      if (startOptions.startWorker !== false) {
        await syncTresoStagedCleanupSchedule(instance, pool, {
          ...(options.documentStorage ? { storage: options.documentStorage } : {}),
          ...(options.logger ? { logger: options.logger } : {}),
        }).catch((err) => {
          options.logger?.warn?.(
            { err },
            "Failed to register hourly Treso staged document cleanup schedule",
          );
        });

        await syncSubscriptionSplitsAccrueSchedule(instance, pool, {
          ...(options.entitlementProvider
            ? { entitlementProvider: options.entitlementProvider }
            : {}),
          ...(options.now ? { now: options.now } : {}),
          ...(options.logger ? { logger: options.logger } : {}),
        }).catch((err) => {
          options.logger?.warn?.(
            { err },
            "Failed to register daily subscription splits accrual schedule",
          );
        });

        await syncPendingStorageDeletesSchedule(instance, {
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          ...(options.documentStorage
            ? { storage: options.documentStorage }
            : {}),
          ...(options.now ? { now: options.now } : {}),
          ...(options.logger ? { logger: options.logger } : {}),
        }).catch((err) => {
          options.logger?.warn?.(
            { err },
            "Failed to register periodic pending GDPR storage delete drain schedule",
          );
        });

        if (options.enableUnverifiedUserCleanup === true) {
          await syncUnverifiedUserCleanupSchedule(instance, {
            ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
            ...(options.logger ? { logger: options.logger } : {}),
          }).catch((err) => {
            options.logger?.warn?.(
              { err },
              "Failed to register daily unverified user cleanup schedule",
            );
          });
        }

        if (options.mailer) {
          await syncTrialLifecycleRemindersSchedule(instance, {
            ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
            mailer: options.mailer,
            ...(options.appUrl !== undefined ? { appUrl: options.appUrl } : {}),
            ...(options.now ? { now: options.now } : {}),
            ...(options.logger ? { logger: options.logger } : {}),
          }).catch((err) => {
            options.logger?.warn?.(
              { err },
              "Failed to register daily trial lifecycle reminders schedule",
            );
          });
        }

        outboxTimer = setInterval(() => {
          void flushOutbox().catch((err) => {
            options.logger?.warn?.({ err }, "Job outbox relay pass failed");
          });
        }, outboxPollIntervalMs);
        outboxTimer.unref?.();

        scheduleTimer = setInterval(() => {
          void runScheduleTick().catch((err) => {
            options.logger?.warn?.({ err }, "Job schedule tick failed");
          });
        }, schedulePollIntervalMs);
        scheduleTimer.unref?.();
      }
    },

    async stop(stopOptions: JobRuntimeStopOptions = {}) {
      if (activeJobRuntime === runtime) {
        activeJobRuntime = null;
      }

      if (!running && !boss && !ownedPool) {
        return;
      }

      stopping = true;

      if (outboxTimer) {
        clearInterval(outboxTimer);
        outboxTimer = null;
      }
      if (scheduleTimer) {
        clearInterval(scheduleTimer);
        scheduleTimer = null;
      }

      const graceful = stopOptions.graceful ?? true;
      const graceTimeoutMs = Math.max(
        50,
        Math.trunc(stopOptions.timeoutMs ?? defaultShutdownGraceTimeoutMs),
      );

      const currentBoss = boss;

      // 1. Immediately stop fetching any new jobs from pg-boss
      if (currentBoss && workerRegistered) {
        await currentBoss
          .offWork(queueName, { wait: false })
          .catch(() => undefined);
        await currentBoss
          .offWork(TRESO_STAGED_CLEANUP_QUEUE, { wait: false })
          .catch(() => undefined);
        await currentBoss
          .offWork(SUBSCRIPTION_SPLITS_ACCRUE_QUEUE, { wait: false })
          .catch(() => undefined);
        await currentBoss
          .offWork(UNVERIFIED_USER_CLEANUP_QUEUE, { wait: false })
          .catch(() => undefined);
        await currentBoss
          .offWork(TRIAL_LIFECYCLE_REMINDERS_QUEUE, { wait: false })
          .catch(() => undefined);
        await currentBoss
          .offWork(PENDING_STORAGE_DELETES_QUEUE, { wait: false })
          .catch(() => undefined);
        workerRegistered = false;
      }

      // 2. Wait for in-flight outbox/schedule ticks and active jobs up to grace timeout,
      //    then abort remaining active jobs cleanly so locks are released promptly.
      if (!graceful && !shutdownController.signal.aborted) {
        shutdownController.abort(new JobShutdownError());
      }

      if (activeJobs.size > 0) {
        let graceTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled([...activeJobs]),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(() => {
              if (!shutdownController.signal.aborted) {
                shutdownController.abort(new JobShutdownError());
              }
              resolve();
            }, graceTimeoutMs);
            graceTimer.unref?.();
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);

        if (activeJobs.size > 0) {
          let settleTimer: NodeJS.Timeout | undefined;
          await Promise.race([
            Promise.allSettled([...activeJobs]),
            new Promise<void>((resolve) => {
              settleTimer = setTimeout(resolve, 1_000);
              settleTimer.unref?.();
            }),
          ]);
          if (settleTimer) clearTimeout(settleTimer);
        }
      }

      await Promise.allSettled([
        flushInFlight ?? Promise.resolve(),
        scheduleInFlight ?? Promise.resolve(),
      ]);

      // 3. Stop pg-boss (releases active locks via failWip and marks instance stopped)
      if (currentBoss) {
        boss = null;
        await currentBoss
          .stop({
            close: false,
            graceful,
            timeout: Math.max(1_000, graceTimeoutMs),
          })
          .catch(() => undefined);
      }

      running = false;

      if (ownedPool) {
        const poolToClose = ownedPool;
        ownedPool = null;
        workerPool = null;
        await poolToClose.end().catch(() => undefined);
      } else {
        workerPool = null;
      }
    },

    flushOutbox,
    tickSchedules: runScheduleTick,
    dispatchJobId,

    async cancelPendingJob(
      jobId: Id,
      expectedRevision: bigint,
      cancelReason: string,
    ): Promise<boolean> {
      if (!isUuid(jobId)) return false;
      const pool = await ensurePool();
      return await cancelPendingOutboxJob(
        pool,
        jobId,
        expectedRevision,
        cancelReason,
      );
    },

    async expeditePendingJob(
      jobId: Id,
      expectedRevision: bigint,
    ): Promise<boolean> {
      if (!isUuid(jobId)) return false;
      const pool = await ensurePool();
      const updated = await expeditePendingOutboxJob(
        pool,
        jobId,
        expectedRevision,
      );
      if (updated && running && !stopping && boss) {
        await dispatchJobId(jobId).catch(() => undefined);
      }
      return updated;
    },
  };

  return runtime;
}

/**
 * Cancels pending/retry outbox jobs in the given scope targeting any of the
 * provided resource IDs (for example voided transactions after import rollback).
 */
export async function cancelPendingJobsForResources(
  tx: Tx,
  scope: { readonly workspace_id: Id; readonly scope_id: Id },
  resourceIds: readonly Id[],
  cancelReason: string,
): Promise<number> {
  const uniqueIds = Array.from(new Set(resourceIds.filter((id) => isUuid(id))));
  if (uniqueIds.length === 0) {
    return 0;
  }

  const normalizedReason = cancelReason.trim().slice(0, 120) || "import_rollback";
  const res = await tx.client.query(
    `UPDATE public.job_outbox
     SET status = 'cancelled',
         cancelled_at = now(),
         cancel_reason = $4::text,
         lease_expires_at = NULL,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND resource_id = ANY($3::uuid[])
       AND status IN ('pending', 'dispatched', 'retry')`,
    [scope.workspace_id, scope.scope_id, uniqueIds, normalizedReason],
  );
  return res.rowCount ?? 0;
}
