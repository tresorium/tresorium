import crypto from "node:crypto";
import {
  type BankConnectionDto,
  BankConnectionIdParamsSchema,
  type BankReminderWindowDto,
  type BankSyncSkipReasonDto,
  SyncBankConnectionResponseSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  type BankRef,
  type BankRow,
  type BankSyncProvider,
  canonicalizeAnonymousRowRef,
  ConflictError,
  type Ctx,
  type Day,
  DomainError,
  expandAnonymousRowRefVariants,
  type Id,
  type Instant,
  isUuid,
  maskCardSecretsInImportedText,
  type Money,
  type MoneyTx,
  NotConfiguredError,
  NotFoundError,
  normalizeCurrency,
  reconcileDetailed,
  recordBookingConfirmations,
  type Scope,
  type SupportedCurrency,
  ValidationError,
} from "@tresorium/core";
import { classifyWithOrigin, loadActiveScopeRules } from "@tresorium/core/rules";
import {
  getDefaultScopePool,
  registerAfterCommit,
  type ScopeClient,
  type ScopeDb,
  type ScopeDbRole,
  type Tx,
  withScope,
} from "@tresorium/db";
import {
  BankConsentExpiredError,
  BankRateLimitError,
  DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS,
  ENABLE_BANKING_PROVIDER_ID,
  EnableBankingHttpError,
  enqueueMarketGap,
  type FixOptions,
  type FxQuote,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { recalculateScopeWealthFromDays } from "./backfill.js";
import { refreshScopeBudgetsAfterRollback } from "./budgets.js";
import {
  ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE,
  BANK_SYNC_CONNECTION_JOB_KIND,
  BANK_SYNC_INTERVAL_SECONDS,
  BANK_SYNC_SCHEDULE_KEY,
  type BankAccountLinkDbRow,
  type BankConnectionDbRow,
  disableBankConnectionSchedule,
  extractBankErrorCode,
  loadConnectionWithLinks,
  openBankConnectionSession,
  resolveProviderInTx,
  sanitizeBankErrorMessage,
  scheduleBankConnectionSync,
} from "./banks.js";
import {
  enqueueJob,
  getDefaultJobsPool,
  getJobHandler,
  type JobHandler,
  registerJobHandler,
} from "./jobs.js";
import { registerV1Route } from "./routes.js";
import type { KekKeyring } from "./vault.js";

export {
  BANK_SYNC_CONNECTION_JOB_KIND,
  BANK_SYNC_INTERVAL_SECONDS,
  BANK_SYNC_SCHEDULE_KEY,
  disableBankConnectionSchedule,
  scheduleBankConnectionSync,
};

export const CONSENT_REMINDER_WINDOWS = [14, 7, 1] as const;
export const BANK_SYNC_OVERLAP_DAYS = 3 as const;
export const BANK_SYNC_DEFAULT_LOOKBACK_DAYS = 90 as const;
export const DEFAULT_MAX_PAGES_PER_ACCOUNT = 100;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const activeInProcessSyncs = new Set<string>();

export class SyncCursorLoopError extends DomainError {
  readonly cursor: string | null;

  constructor(
    message = "Bank pagination returned a repeated continuation cursor; sync aborted",
    options: { readonly cursor?: string | null; readonly cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 502,
      code: "SYNC_CURSOR_LOOP",
      cause: options.cause,
    });
    this.cursor = options.cursor ?? null;
  }
}

class SimulatedPageCommitHookError extends Error {
  readonly originalError: unknown;

  constructor(originalError: unknown) {
    super("onAfterPageCommit hook threw");
    this.originalError = originalError;
  }
}

export interface SyncAfterPageCommitInfo {
  readonly linkId: Id;
  readonly remoteAccountUid: string;
  readonly pageNumber: number;
  readonly nextCursor: string | null;
  readonly newlyPostedCount: number;
}

export interface SyncOptions {
  readonly pool?: ScopeDb;
  readonly role?: ScopeDbRole;
  readonly expectedEpoch?: bigint;
  readonly keyring?: KekKeyring;
  readonly bankSyncProvider?: BankSyncProvider;
  readonly bankCallbackUrl?: string;
  readonly baseUrl?: string;
  readonly fxOptions?: FixOptions;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly now?: () => Date;
  readonly maxPagesPerAccount?: number;
  /** Optional test hook executed strictly after each page commits cleanly. */
  readonly onAfterPageCommit?: (
    info: SyncAfterPageCommitInfo,
  ) => Promise<void> | void;
  /** Optional test hook executed inside the page transaction right before persisting review_required rows. */
  readonly onBeforePersistReview?: () => Promise<void> | void;
}

export interface SyncConnectionResult {
  readonly connectionId: Id;
  readonly bookedCount: number;
  readonly duplicateCount: number;
  readonly pendingCount: number;
  readonly remindersEmitted: BankReminderWindowDto[];
  readonly skippedReason: BankSyncSkipReasonDto | null;
  readonly retryAfterAt: Instant | null;
}

export interface CreateBankSyncJobHandlerOptions {
  readonly pool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly bankSyncProvider?: BankSyncProvider;
  readonly bankCallbackUrl?: string;
  readonly baseUrl?: string;
  readonly fxOptions?: FixOptions;
  readonly now?: () => Date;
}

export interface RegisterBankSyncRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly bankSyncProvider?: BankSyncProvider;
  readonly bankCallbackUrl?: string;
  readonly baseUrl?: string;
  readonly fxOptions?: FixOptions;
}

interface NativePlainDate {
  add(duration: { readonly days: number }): NativePlainDate;
  toString(): string;
}

interface NativeTemporalNamespace {
  readonly PlainDate: {
    from(isoDay: string): NativePlainDate;
  };
}

function shiftIsoDay(day: Day, deltaDays: number): Day {
  const safeDay = assertIsoDay(day);
  const temporal = (
    globalThis as unknown as { readonly Temporal?: NativeTemporalNamespace }
  ).Temporal;
  if (temporal?.PlainDate) {
    return temporal.PlainDate.from(safeDay).add({ days: deltaDays }).toString();
  }
  const ms = Date.parse(`${safeDay}T00:00:00.000Z`) + deltaDays * MS_PER_DAY;
  return new Date(ms).toISOString().slice(0, 10);
}

function clampDayMax(day: Day, maxDay: Day): Day {
  return day > maxDay ? maxDay : day;
}

async function checkLiveSyncConnectionState(
  tx: Tx,
  connectionId: Id,
  expectedSessionTagHex: string,
): Promise<BankSyncSkipReasonDto | null> {
  const res = await tx.client.query<{
    status: string;
    last_error_code: string | null;
    session_tag_hex: string | null;
  }>(
    `SELECT status,
            last_error_code,
            encode(session_tag, 'hex') AS session_tag_hex
     FROM public.bank_connections
     WHERE id = $1::uuid
     FOR UPDATE`,
    [connectionId],
  );
  const row = res.rows[0];
  if (!row || row.status === "revoked" || row.status === "revoking") {
    return "revoked";
  }
  if (row.status === "expired") {
    return "expired";
  }
  if (
    row.last_error_code === ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE ||
    row.session_tag_hex !== expectedSessionTagHex
  ) {
    return "mapping_confirmation_required";
  }
  return null;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toOptionalIsoDay(value: Date | string | null): Day | null {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  return assertIsoDay(str);
}

function normalizeReminderArray(
  raw: readonly number[] | null | undefined,
): BankReminderWindowDto[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const valid = new Set<BankReminderWindowDto>();
  for (const v of raw) {
    const n = Number(v);
    if (n === 14 || n === 7 || n === 1) {
      valid.add(n);
    }
  }
  return CONSENT_REMINDER_WINDOWS.filter((w) => valid.has(w));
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

async function emitSyncAuditEvent(
  auditTarget: {
    readonly auditDb?: AuditDb;
    readonly auditEnabled: boolean;
  },
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
  },
): Promise<void> {
  if (!auditTarget.auditDb && !auditTarget.auditEnabled) return;
  try {
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: params.ip,
        userAgent: params.userAgent,
        at: new Date().toISOString(),
        ...(params.scope ? { scope: params.scope } : {}),
      },
      auditTarget.auditDb ? { db: auditTarget.auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never mask domain sync outcomes
  }
}

function scheduleSyncAudit(
  tx: Tx,
  auditTarget: {
    readonly auditDb?: AuditDb;
    readonly auditEnabled: boolean;
  },
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
  },
): void {
  if (!auditTarget.auditDb && !auditTarget.auditEnabled) return;
  registerAfterCommit(tx, () => emitSyncAuditEvent(auditTarget, params));
}

/**
 * M2-06 contract: computes due consent renewal reminder windows from `[14, 7, 1]`
 * days before `validUntil` relative to `now`, without assuming any fixed consent
 * length (works identically for 90-day, 180-day, or arbitrary ASPSP `valid_until`).
 *
 * When `alreadySent` is provided, previously emitted windows are filtered out so
 * each window in `[14, 7, 1]` is emitted strictly ONCE per consent.
 */
export function reminders(
  validUntil: Instant,
  now: Instant,
  alreadySent: readonly number[] = [],
): BankReminderWindowDto[] {
  const validUntilMs = Date.parse(validUntil);
  if (!Number.isFinite(validUntilMs)) {
    throw new ValidationError("Invalid validUntil timestamp for reminders()", {
      code: "INVALID_TIMESTAMP",
    });
  }
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new ValidationError("Invalid now timestamp for reminders()", {
      code: "INVALID_TIMESTAMP",
    });
  }

  const remainingMs = validUntilMs - nowMs;
  if (remainingMs <= 0) {
    return [];
  }

  const sentSet = new Set<number>(alreadySent.map((w) => Number(w)));
  const due: BankReminderWindowDto[] = [];
  for (const windowDays of CONSENT_REMINDER_WINDOWS) {
    if (remainingMs <= windowDays * MS_PER_DAY && !sentSet.has(windowDays)) {
      due.push(windowDays);
    }
  }
  return due;
}

interface ConnectionSyncLock {
  release(): Promise<void>;
}

/**
 * Acquires a non-transactional per-connection single-flight lock (in-process set
 * + PostgreSQL session advisory lock) so overlapping manual and scheduled syncs
 * never race while holding ZERO open DB transactions or row locks during HTTP I/O.
 */
async function tryAcquireConnectionSyncLock(
  pool: ScopeDb,
  connectionId: Id,
): Promise<ConnectionSyncLock | null> {
  const normalizedId = connectionId.toLowerCase();
  if (activeInProcessSyncs.has(normalizedId)) {
    return null;
  }
  activeInProcessSyncs.add(normalizedId);

  const lockKey = `tresorium:bank_sync:${normalizedId}`;
  let lockClient: ScopeClient | null = null;
  try {
    lockClient = await pool.connect();
    const res = await lockClient.query<{ acquired: boolean }>(
      "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1::text, 0)) AS acquired",
      [lockKey],
    );
    if (res.rows[0]?.acquired !== true) {
      lockClient.release();
      activeInProcessSyncs.delete(normalizedId);
      return null;
    }

    let released = false;
    const heldClient = lockClient;
    return {
      async release() {
        if (released) return;
        released = true;
        let destroy = false;
        try {
          await heldClient.query(
            "SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1::text, 0))",
            [lockKey],
          );
        } catch {
          destroy = true;
        } finally {
          heldClient.release(destroy);
          activeInProcessSyncs.delete(normalizedId);
        }
      },
    };
  } catch (err) {
    if (lockClient) {
      lockClient.release(true);
    }
    activeInProcessSyncs.delete(normalizedId);
    throw err;
  }
}

async function resolveSyncProviderInTx(
  tx: Tx,
  options: SyncOptions,
): Promise<BankSyncProvider> {
  if (options.bankSyncProvider !== undefined) {
    const candidate = options.bankSyncProvider;
    if (
      "isConfigured" in candidate &&
      typeof (candidate as { isConfigured?: unknown }).isConfigured === "function"
    ) {
      if (!(candidate as { isConfigured(): boolean }).isConfigured()) {
        throw new NotConfiguredError(
          "Enable Banking AIS provider is not configured",
          { code: "NOT_CONFIGURED" },
        );
      }
    }
    return candidate;
  }

  const resolved = await resolveProviderInTx(tx, {
    keyring: options.keyring,
    bankCallbackUrl: options.bankCallbackUrl,
    baseUrl: options.baseUrl,
  });
  if (!resolved.provider.isConfigured()) {
    throw new NotConfiguredError(
      "Enable Banking AIS provider is not configured",
      { code: "NOT_CONFIGURED" },
    );
  }
  return resolved.provider;
}

async function preparePageFxQuotes(params: {
  readonly ctx: Ctx;
  readonly pool: ScopeDb;
  readonly role?: ScopeDbRole;
  readonly expectedEpoch?: bigint;
  readonly accountCurrency: SupportedCurrency;
  readonly baseCurrency: SupportedCurrency;
  readonly workspaceCountry: string;
  readonly rows: readonly BankRow[];
  readonly fxOptions?: FixOptions;
}): Promise<ReadonlyMap<Day, FxQuote>> {
  const quotesByDay = new Map<Day, FxQuote>();
  if (
    params.accountCurrency === params.baseCurrency ||
    params.rows.length === 0
  ) {
    return quotesByDay;
  }

  const uniqueDays = [
    ...new Set(params.rows.map((r) => assertIsoDay(r.booked))),
  ].sort();

  const scopeOpts = {
    pool: params.pool,
    ...(params.role ? { role: params.role } : {}),
    ...(params.expectedEpoch !== undefined
      ? { expectedEpoch: params.expectedEpoch }
      : {}),
  };

  const shortScopedDb: MoneyTx = {
    query: (sql, queryParams) =>
      withScope(
        params.ctx,
        (rtx) => rtx.client.query(sql, queryParams as unknown[]),
        scopeOpts,
      ),
  };
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await withScope(
      params.ctx,
      (gtx) => enqueueMarketGap(gtx, gap),
      scopeOpts,
    );
  };

  for (const day of uniqueDays) {
    const quote = await fix(
      day,
      params.accountCurrency,
      params.baseCurrency,
      "ledger",
      {
        country: params.workspaceCountry,
        ...params.fxOptions,
        db: params.fxOptions?.db ?? shortScopedDb,
        gapRecorder: params.fxOptions?.gapRecorder ?? durableGapRecorder,
      },
    );
    quotesByDay.set(day, quote);
  }

  return quotesByDay;
}

function extractRateLimitDetails(
  err: unknown,
  nowMs: number,
): { readonly retryAfterSeconds: number; readonly retryAfterAt: Instant } | null {
  if (err instanceof BankRateLimitError) {
    return {
      retryAfterSeconds: err.retryAfterSeconds,
      retryAfterAt: err.retryAfterAt,
    };
  }
  if (err instanceof EnableBankingHttpError && err.upstreamStatus === 429) {
    const secs =
      err.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS;
    return {
      retryAfterSeconds: secs,
      retryAfterAt: new Date(nowMs + secs * 1000).toISOString(),
    };
  }
  return null;
}

function isConsentExpiredError(err: unknown): boolean {
  if (err instanceof BankConsentExpiredError) return true;
  if (
    err instanceof EnableBankingHttpError &&
    (err.upstreamStatus === 401 ||
      err.upstreamStatus === 403 ||
      err.upstreamStatus === 404 ||
      err.upstreamStatus === 410)
  ) {
    return true;
  }
  return false;
}

interface LoadedSyncLink {
  readonly id: Id;
  readonly remoteAccountUid: string;
  readonly accountId: Id;
  readonly accountCurrency: SupportedCurrency;
  readonly syncCursor: string | null;
  readonly activeSyncPassId: Id | null;
  readonly activeSyncConsumedTxIds: readonly Id[];
  readonly watermarkDate: Day | null;
}

/**
 * Executes a full cursor-resumable, idempotent AIS synchronization pass for a
 * bank connection (`ref.id` = `bank_connections.id`), returning detailed metrics.
 */
export async function syncDetailed(
  ctx: Ctx,
  ref: BankRef,
  options: SyncOptions = {},
): Promise<SyncConnectionResult> {
  if (!ref || typeof ref !== "object" || !isUuid(ref.id)) {
    throw new ValidationError("BankRef.id must be a valid connection UUID", {
      code: "INVALID_BANK_CONNECTION_ID",
    });
  }

  const pool = options.pool ?? (await getDefaultScopePool());
  const scopeOpts = {
    pool,
    ...(options.role ? { role: options.role } : {}),
    ...(options.expectedEpoch !== undefined
      ? { expectedEpoch: options.expectedEpoch }
      : {}),
  };
  const auditTarget = {
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled ?? Boolean(options.auditDb),
  };
  const auditIp = options.auditIp ?? null;
  const auditUserAgent = options.auditUserAgent ?? null;

  const lock = await tryAcquireConnectionSyncLock(pool, ref.id);
  if (!lock) {
    return {
      connectionId: ref.id,
      bookedCount: 0,
      duplicateCount: 0,
      pendingCount: 0,
      remindersEmitted: [],
      skippedReason: "already_running",
      retryAfterAt: null,
    };
  }

  try {
    const now = options.now?.() ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const todayDay = assertIsoDay(nowIso.slice(0, 10));

    // Phase 1: Short RLS-scoped transaction to inspect connection state, enforce
    // revoked/expired/cooldown/confirmation gates, record idempotent reminders,
    // verify sealed session envelope, and collect active mapped account links.
    const phase1 = await withScope(
      ctx,
      async (tx) => {
        const connRes = await tx.client.query<BankConnectionDbRow>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
                  status, valid_until,
                  session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext,
                  last_sync_at, last_success_at, next_sync_at, retry_after_at,
                  last_error_code, last_error, reminder_windows_sent,
                  revoked_at, created_at, revision::text AS revision
           FROM public.bank_connections
           WHERE id = $1::uuid
           FOR UPDATE`,
          [ref.id],
        );
        const conn = connRes.rows[0];
        if (!conn) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }
        if (ref.provider && ref.provider !== conn.provider) {
          throw new ValidationError(
            `Bank provider mismatch: expected "${conn.provider}", got "${ref.provider}"`,
            { code: "PROVIDER_MISMATCH" },
          );
        }

        const connScope: Scope = {
          workspace_id: conn.workspace_id,
          scope_id: conn.scope_id,
          owner_user_id: conn.owner_user_id,
          visibility: conn.visibility,
        };

        // 1. Revoked / revoking -> permanently halted (0 upstream calls)
        if (conn.status === "revoked" || conn.status === "revoking") {
          await disableBankConnectionSchedule(tx, connScope, conn.id);
          return {
            kind: "skip" as const,
            skippedReason: "revoked" as const,
            remindersEmitted: [] as BankReminderWindowDto[],
            retryAfterAt: null,
          };
        }

        // 2. Expired status OR valid_until <= now -> mark expired, disable schedule (0 upstream calls)
        const validUntilIso = toIsoInstant(conn.valid_until);
        const validUntilMs = Date.parse(validUntilIso);
        if (conn.status === "expired" || validUntilMs <= nowMs) {
          if (conn.status !== "expired" || conn.next_sync_at !== null) {
            await tx.client.query(
              `UPDATE public.bank_connections
               SET status = 'expired',
                   next_sync_at = NULL,
                   retry_after_at = NULL,
                   last_error_code = COALESCE(last_error_code, 'BANK_CONSENT_EXPIRED'),
                   last_error = COALESCE(last_error, 'Bank consent has expired; reconnect required'),
                   revision = revision + 1
               WHERE id = $1::uuid
                 AND status <> 'revoked'`,
              [conn.id],
            );
          }
          await disableBankConnectionSchedule(tx, connScope, conn.id);
          return {
            kind: "skip" as const,
            skippedReason: "expired" as const,
            remindersEmitted: [] as BankReminderWindowDto[],
            retryAfterAt: null,
          };
        }

        // 3. Evaluate & persist idempotent consent renewal reminders [14, 7, 1]
        const alreadySent = normalizeReminderArray(conn.reminder_windows_sent);
        const newlyDueReminders = reminders(validUntilIso, nowIso, alreadySent);
        if (newlyDueReminders.length > 0) {
          const mergedSent = normalizeReminderArray([
            ...alreadySent,
            ...newlyDueReminders,
          ]);
          await tx.client.query(
            `UPDATE public.bank_connections
             SET reminder_windows_sent = $2::integer[],
                 revision = revision + 1
             WHERE id = $1::uuid`,
            [conn.id, mergedSent],
          );
          scheduleSyncAudit(tx, auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BANK_CONSENT_REMINDER,
            result: "success",
            scope: connScope,
            ip: auditIp,
            userAgent: auditUserAgent,
          });
        }

        // 4. Explicit account-mapping confirmation gate after reconnect (0 upstream calls)
        if (conn.last_error_code === ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE) {
          await disableBankConnectionSchedule(tx, connScope, conn.id);
          return {
            kind: "skip" as const,
            skippedReason: "mapping_confirmation_required" as const,
            remindersEmitted: newlyDueReminders,
            retryAfterAt: null,
          };
        }

        // 5. Retry-After cooldown gate (0 upstream calls while now < retry_after_at)
        if (conn.retry_after_at !== null) {
          const retryAfterIso = toIsoInstant(conn.retry_after_at);
          if (nowMs < Date.parse(retryAfterIso)) {
            return {
              kind: "skip" as const,
              skippedReason: "rate_limited" as const,
              remindersEmitted: newlyDueReminders,
              retryAfterAt: retryAfterIso,
            };
          }
        }

        // 6. Verify sealed session envelope integrity before any upstream call
        await openBankConnectionSession(tx, conn, {
          ...(options.keyring ? { keyring: options.keyring } : {}),
        });

        // 7. Load workspace currency/country & active mapped account links
        const wsRes = await tx.client.query<{
          base_currency: string;
          country: string;
        }>(
          `SELECT base_currency, country
           FROM public.workspaces
           WHERE id = $1::uuid
           LIMIT 1`,
          [conn.workspace_id],
        );
        const ws = wsRes.rows[0];
        if (!ws) {
          throw new NotFoundError("Workspace not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        const baseCurrency = normalizeCurrency(ws.base_currency);

        const linksRes = await tx.client.query<
          BankAccountLinkDbRow & {
            local_account_currency: string | null;
            local_account_archived_at: Date | string | null;
          }
        >(
          `SELECT l.id, l.workspace_id, l.scope_id, l.owner_user_id, l.visibility,
                  l.bank_connection_id, l.remote_account_uid, l.account_id, l.iban_masked,
                  l.account_name, l.currency, l.sync_cursor, l.active_sync_pass_id,
                  l.active_sync_consumed_tx_ids, l.watermark_date,
                  l.last_balance_minor::text AS last_balance_minor,
                  l.last_balance_currency, l.last_balance_at, l.pending_count, l.active,
                  l.created_at, l.revision::text AS revision,
                  a.currency AS local_account_currency,
                  a.archived_at AS local_account_archived_at
           FROM public.bank_account_links AS l
           LEFT JOIN public.accounts AS a
             ON a.workspace_id = l.workspace_id
            AND a.scope_id = l.scope_id
            AND a.id = l.account_id
           WHERE l.bank_connection_id = $1::uuid
           ORDER BY l.created_at ASC, l.id ASC`,
          [conn.id],
        );

        const syncableLinks: LoadedSyncLink[] = [];
        for (const row of linksRes.rows) {
          if (
            !row.active ||
            !row.account_id ||
            !row.local_account_currency ||
            row.local_account_archived_at !== null
          ) {
            continue;
          }
          const rawConsumedIds = Array.isArray(row.active_sync_consumed_tx_ids)
            ? row.active_sync_consumed_tx_ids.filter(
                (id): id is Id => typeof id === "string" && isUuid(id),
              )
            : [];
          syncableLinks.push({
            id: row.id,
            remoteAccountUid: row.remote_account_uid,
            accountId: row.account_id,
            accountCurrency: normalizeCurrency(row.local_account_currency),
            syncCursor: row.sync_cursor ?? null,
            activeSyncPassId:
              typeof row.active_sync_pass_id === "string" &&
              isUuid(row.active_sync_pass_id)
                ? row.active_sync_pass_id
                : null,
            activeSyncConsumedTxIds: rawConsumedIds,
            watermarkDate: toOptionalIsoDay(row.watermark_date),
          });
        }

        if (syncableLinks.length === 0) {
          await disableBankConnectionSchedule(tx, connScope, conn.id);
          return {
            kind: "skip" as const,
            skippedReason: "no_mapped_accounts" as const,
            remindersEmitted: newlyDueReminders,
            retryAfterAt: null,
          };
        }

        const provider = await resolveSyncProviderInTx(tx, options);
        const sessionTagHex = conn.session_tag
          ? Buffer.from(conn.session_tag).toString("hex")
          : "";

        await tx.client.query(
          `UPDATE public.bank_connections
           SET last_sync_at = $2::timestamptz,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [conn.id, nowIso],
        );

        return {
          kind: "proceed" as const,
          connectionId: conn.id,
          sessionTagHex,
          providerName: conn.provider,
          scope: connScope,
          baseCurrency,
          workspaceCountry: ws.country,
          provider,
          links: syncableLinks,
          remindersEmitted: newlyDueReminders,
        };
      },
      scopeOpts,
    );

    if (phase1.kind === "skip") {
      return {
        connectionId: ref.id,
        bookedCount: 0,
        duplicateCount: 0,
        pendingCount: 0,
        remindersEmitted: phase1.remindersEmitted,
        skippedReason: phase1.skippedReason,
        retryAfterAt: phase1.retryAfterAt,
      };
    }

    // Phase 2: Page-by-page pull & idempotent commit per active mapped account.
    // External HTTP calls run strictly OUTSIDE DB transactions; watermark_date
    // is NEVER advanced until ALL pages across ALL linked accounts succeed!
    const maxPages = Math.max(
      1,
      Math.trunc(options.maxPagesPerAccount ?? DEFAULT_MAX_PAGES_PER_ACCOUNT),
    );

    let totalBookedCount = 0;
    let totalDuplicateCount = 0;
    let totalPendingCount = 0;
    const finalWatermarks = new Map<Id, Day>();

    let currentLinkId: Id | null = null;
    let currentCursor: string | null = null;

    try {
      const maxAllowedSince = shiftIsoDay(todayDay, -BANK_SYNC_OVERLAP_DAYS);
      for (const link of phase1.links) {
        currentLinkId = link.id;
        const rawSince: Day = link.watermarkDate
          ? shiftIsoDay(link.watermarkDate, -BANK_SYNC_OVERLAP_DAYS)
          : shiftIsoDay(todayDay, -BANK_SYNC_DEFAULT_LOOKBACK_DAYS);
        const since: Day = clampDayMax(rawSince, maxAllowedSince);

        const isResumingPass =
          link.syncCursor !== null && link.activeSyncPassId !== null;
        // Legacy pre-042 checkpoints carry sync_cursor without active_sync_pass_id (and therefore
        // have no durable consumed-transaction set from page 1). Restart cleanly from page 1
        // (cursor = null) using the existing watermark_date so page 1 records pass ownership
        // and consumedTxIdsInPass before page 2 runs, preserving identical-purchase multiplicity.
        let cursor: string | null = isResumingPass ? link.syncCursor : null;
        currentCursor = cursor;
        const activeSyncPassId: Id = isResumingPass
          ? link.activeSyncPassId
          : crypto.randomUUID();
        const visitedCursors = new Set<string>();
        if (cursor !== null) {
          visitedCursors.add(cursor);
        }

        let pageNumber = 0;
        let maxBookedSeen: Day | null = null;
        const pendingSourceIds = new Set<string>();
        const bookedSourceIdsInPass = new Set<string>();
        const consumedTxIdsInPass = new Set<Id>(
          isResumingPass ? link.activeSyncConsumedTxIds : [],
        );
        let anonymousPendingCount = 0;

        while (true) {
          pageNumber += 1;
          currentCursor = cursor;
          if (pageNumber > maxPages) {
            throw new SyncCursorLoopError(
              `Bank pagination exceeded maximum page guard (${maxPages})`,
              { cursor },
            );
          }

          // Upstream HTTP call strictly outside any DB transaction/lock
          const page = await phase1.provider.pull(
            ctx,
            { id: link.remoteAccountUid, provider: phase1.providerName },
            since,
            cursor,
          );

          const rawNext =
            typeof page.next === "string" && page.next.trim().length > 0
              ? page.next.trim()
              : null;

          if (rawNext !== null) {
            if (rawNext === cursor || visitedCursors.has(rawNext)) {
              throw new SyncCursorLoopError(
                "Bank pagination returned a repeated continuation cursor; sync aborted",
                { cursor: rawNext },
              );
            }
            if (rawNext.length > 1024) {
              throw new SyncCursorLoopError(
                "Bank pagination continuation cursor exceeded 1024-character limit",
                { cursor: rawNext.slice(0, 64) },
              );
            }
            visitedCursors.add(rawNext);
          }

          const bookedRows: readonly BankRow[] = Array.isArray(page.rows)
            ? page.rows.map((row) => ({
                ...row,
                payee: maskCardSecretsInImportedText(row.payee),
                title: maskCardSecretsInImportedText(row.title),
              }))
            : [];
          for (const row of bookedRows) {
            const bookedDay = assertIsoDay(row.booked);
            if (maxBookedSeen === null || bookedDay > maxBookedSeen) {
              maxBookedSeen = bookedDay;
            }
            if (row.sourceId !== null) {
              bookedSourceIdsInPass.add(row.sourceId);
              pendingSourceIds.delete(row.sourceId);
            }
          }

          if (Array.isArray(page.pendingRows)) {
            for (const prow of page.pendingRows) {
              if (prow.sourceId !== null) {
                if (!bookedSourceIdsInPass.has(prow.sourceId)) {
                  pendingSourceIds.add(prow.sourceId);
                }
              } else {
                anonymousPendingCount += 1;
              }
            }
          } else if (typeof page.pendingCount === "number") {
            anonymousPendingCount += Math.max(0, Math.trunc(page.pendingCount));
          }
          const linkPendingCount =
            pendingSourceIds.size + anonymousPendingCount;

          const pageBalance: Money | null = page.balance ?? null;

          // Prepare FX quotes strictly OUTSIDE the write transaction
          const quotesByDay = await preparePageFxQuotes({
            ctx,
            pool,
            role: options.role,
            expectedEpoch: options.expectedEpoch,
            accountCurrency: link.accountCurrency,
            baseCurrency: phase1.baseCurrency,
            workspaceCountry: phase1.workspaceCountry,
            rows: bookedRows,
            fxOptions: options.fxOptions,
          });

          // Atomic page commit: reconcile BOOK rows + save sync_cursor + balance + pending_count.
          // NEVER advances watermark_date here!
          const pageCommit = await withScope(
            ctx,
            async (tx) => {
              const abortReason = await checkLiveSyncConnectionState(
                tx,
                phase1.connectionId,
                phase1.sessionTagHex,
              );
              if (abortReason !== null) {
                return {
                  aborted: true as const,
                  abortReason,
                  postedCount: 0,
                  duplicateCount: 0,
                  consumedTxIds: [] as Id[],
                };
              }

              const linkCheck = await tx.client.query<{ active: boolean }>(
                `SELECT active
                 FROM public.bank_account_links
                 WHERE id = $1::uuid
                   AND bank_connection_id = $2::uuid
                 FOR UPDATE`,
                [link.id, phase1.connectionId],
              );
              if (linkCheck.rows[0]?.active !== true) {
                return {
                  aborted: true as const,
                  abortReason: "mapping_confirmation_required" as const,
                  postedCount: 0,
                  duplicateCount: 0,
                  consumedTxIds: [] as Id[],
                };
              }

              let postedCount = 0;
              let duplicateCount = 0;
              const pageConsumedTxIds: Id[] = [];

              if (bookedRows.length > 0) {
                // Hash the COMPLETE untruncated cursor into a deterministic pageKey
                // (without ephemeral passId so anonymous review row_refs stay stable
                // across passes and restore), and prefix pageRef with `pass:<passId>:`
                // so cross-page durable consumption is strictly scoped to this traversal!
                const pageKey =
                  cursor !== null
                    ? `cursor:${crypto.createHash("sha256").update(cursor, "utf8").digest("hex")}`
                    : "page:1";
                const pageRef = `pass:${activeSyncPassId}:${pageKey}`;
                const scopeRules = await loadActiveScopeRules(
                  tx,
                  phase1.scope.workspace_id,
                  phase1.scope.scope_id,
                );
                const ruleById = new Map(
                  scopeRules.map((rule) => [rule.id, rule]),
                );
                const rec = await reconcileDetailed(
                  tx,
                  link.accountId,
                  bookedRows,
                  {
                    source: phase1.providerName,
                    onConflict: "hold",
                    deferConfirmations: true,
                    pageRef,
                    pageKey,
                    activeSyncPassId,
                    excludeConsumedTxIds: consumedTxIdsInPass,
                    confirmedAt: nowIso,
                    detectTransfers: true,
                    expectedAccountCurrency: link.accountCurrency,
                    expectedBaseCurrency: phase1.baseCurrency,
                    ...(scopeRules.length > 0
                      ? {
                          classifyRow: (row, accountId) => {
                            const hit = classifyWithOrigin(
                              row,
                              accountId,
                              scopeRules,
                            );
                            if (!hit) return null;
                            const matchedRule = ruleById.get(hit.ruleId);
                            const activePack =
                              matchedRule?.pack?.state === "active"
                                ? matchedRule.pack
                                : null;
                            return {
                              categoryId: hit.categoryId,
                              ruleId: hit.ruleId,
                              packId: activePack?.packId ?? null,
                              packVersion: activePack?.packVersion ?? null,
                            };
                          },
                        }
                      : {}),
                    ...(quotesByDay.size > 0 ? { quotesByDay } : {}),
                  },
                );
                await recordBookingConfirmations(tx, {
                  accountId: link.accountId,
                  batchId: null,
                  source: phase1.providerName,
                  result: rec,
                  confirmedAt: nowIso,
                  pageRef,
                  ...(options.onBeforePersistReview
                    ? { onBeforePersistReview: options.onBeforePersistReview }
                    : {}),
                });

                // Checkpoint durability guard: EVERY review_required row on this page MUST be
                // durably persisted in public.booking_confirmations (unresolved across BOTH
                // resolves_confirmation_id and booking_review_dismissals) BEFORE advancing
                // sync_cursor or watermark_date.
                // - Recognizes BOTH canonical suffix-form (`fp:<fp>:<booked>:<occ>:pg:<hash>`)
                //   AND restored/legacy prefix-form (`pg:<hash>:fp:<fp>:<booked>:<occ>`).
                // - Accepts current pass page_ref, prior pass page_ref for the exact same pageKey,
                //   or restored page_ref IS NULL (safe because anonymous row_ref embeds sha256(pageKey)).
                // - Named reviews (identified strictly via bank_row_payload->>'sourceId' IS NOT NULL)
                //   also accept prior page_ref on overlap retries across page boundaries.
                const pageInboxReviews = rec.inboxReviews ?? [];
                if (pageInboxReviews.length > 0) {
                  const expectedCanonicalRowRefs = [
                    ...new Set(
                      pageInboxReviews.map((r) =>
                        r.bankRow.sourceId !== null
                          ? r.rowRef
                          : canonicalizeAnonymousRowRef(r.rowRef),
                      ),
                    ),
                  ];
                  const queryRowRefs = expandAnonymousRowRefVariants(
                    expectedCanonicalRowRefs,
                  );
                  const priorNamedSourceRowRefs = [
                    ...new Set(
                      pageInboxReviews
                        .filter(
                          (r) =>
                            r.alreadyPersisted === true &&
                            r.bankRow.sourceId !== null,
                        )
                        .map((r) => r.rowRef),
                    ),
                  ];
                  const verifyRes = await tx.client.query<{
                    row_ref: string;
                    payload_source_id: string | null;
                  }>(
                    `SELECT DISTINCT
                       bc.row_ref,
                       (bc.bank_row_payload->>'sourceId') AS payload_source_id
                     FROM public.booking_confirmations AS bc
                     WHERE bc.workspace_id = $1::uuid
                       AND bc.scope_id = $2::uuid
                       AND bc.account_id = $3::uuid
                       AND bc.source = $4::text
                       AND bc.state = 'review_required'
                       AND bc.row_ref = ANY($5::text[])
                       AND (
                         bc.page_ref = $6::text
                         OR bc.page_ref IS NULL
                         OR bc.page_ref = $8::text
                         OR (
                           bc.page_ref ~ '^pass:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:'
                           AND substr(bc.page_ref, 43) = $8::text
                         )
                         OR (
                           bc.row_ref = ANY($7::text[])
                           AND (bc.bank_row_payload->>'sourceId') IS NOT NULL
                         )
                       )
                       AND NOT EXISTS (
                         SELECT 1
                         FROM public.booking_confirmations AS res
                         WHERE res.workspace_id = bc.workspace_id
                           AND res.scope_id = bc.scope_id
                           AND res.resolves_confirmation_id = bc.id
                       )
                       AND NOT EXISTS (
                         SELECT 1
                         FROM public.booking_review_dismissals AS brd
                         WHERE brd.workspace_id = bc.workspace_id
                           AND brd.scope_id = bc.scope_id
                           AND brd.confirmation_id = bc.id
                       )`,
                    [
                      phase1.scope.workspace_id,
                      phase1.scope.scope_id,
                      link.accountId,
                      phase1.providerName,
                      queryRowRefs,
                      pageRef,
                      priorNamedSourceRowRefs,
                      pageKey,
                    ],
                  );
                  const verifiedCanonicalRowRefs = new Set(
                    verifyRes.rows.map((r) =>
                      r.payload_source_id !== null
                        ? r.row_ref
                        : canonicalizeAnonymousRowRef(r.row_ref),
                    ),
                  );
                  const missingDurableReview = expectedCanonicalRowRefs.some(
                    (expected) => !verifiedCanonicalRowRefs.has(expected),
                  );
                  if (missingDurableReview) {
                    throw new ConflictError(
                      "Durable review_required confirmation missing; sync checkpoint blocked",
                      { code: "SYNC_REVIEW_PERSISTENCE_FAILED" },
                    );
                  }
                }

                const pageInboxMatches = rec.inboxMatches ?? [];
                if (pageInboxMatches.length > 0) {
                  const bankMatchDirtyDays: Day[] = [];
                  for (const match of pageInboxMatches) {
                    if (
                      match.oldBookedOn !== match.newBookedOn ||
                      match.fxUpdated
                    ) {
                      bankMatchDirtyDays.push(
                        match.oldBookedOn,
                        match.newBookedOn,
                      );
                    }
                  }
                  if (bankMatchDirtyDays.length > 0) {
                    await refreshScopeBudgetsAfterRollback(
                      tx,
                      phase1.scope.scope_id,
                      bankMatchDirtyDays,
                    );
                    await recalculateScopeWealthFromDays(
                      tx,
                      ctx,
                      phase1.scope,
                      bankMatchDirtyDays,
                    );
                  }
                }

                postedCount = rec.postedIds.length;
                duplicateCount = rec.duplicateIds.length;
                pageConsumedTxIds.push(...rec.postedIds, ...rec.duplicateIds);
              }

              // Persist cursor progress, active pass ID + consumed tx IDs (ONLY on
              // intermediate pages; cleared when traversal completes), balance, and
              // pending count WITHOUT touching watermark_date!
              const nextActiveSyncPassId: Id | null =
                rawNext !== null ? activeSyncPassId : null;
              const nextActiveSyncConsumedTxIds: Id[] | null =
                rawNext !== null
                  ? [...new Set([...consumedTxIdsInPass, ...pageConsumedTxIds])]
                  : null;
              if (pageBalance !== null) {
                await tx.client.query(
                  `UPDATE public.bank_account_links
                   SET sync_cursor = $2::text,
                       active_sync_pass_id = $3::uuid,
                       active_sync_consumed_tx_ids = $4::uuid[],
                       pending_count = $5::integer,
                       last_balance_minor = $6::bigint,
                       last_balance_currency = $7::text,
                       last_balance_at = $8::timestamptz,
                       revision = revision + 1
                   WHERE id = $1::uuid`,
                  [
                    link.id,
                    rawNext,
                    nextActiveSyncPassId,
                    nextActiveSyncConsumedTxIds,
                    linkPendingCount,
                    pageBalance.minor.toString(10),
                    normalizeCurrency(pageBalance.currency),
                    nowIso,
                  ],
                );
              } else {
                await tx.client.query(
                  `UPDATE public.bank_account_links
                   SET sync_cursor = $2::text,
                       active_sync_pass_id = $3::uuid,
                       active_sync_consumed_tx_ids = $4::uuid[],
                       pending_count = $5::integer,
                       revision = revision + 1
                   WHERE id = $1::uuid`,
                  [
                    link.id,
                    rawNext,
                    nextActiveSyncPassId,
                    nextActiveSyncConsumedTxIds,
                    linkPendingCount,
                  ],
                );
              }

              return {
                aborted: false as const,
                abortReason: null,
                postedCount,
                duplicateCount,
                consumedTxIds: pageConsumedTxIds,
              };
            },
            scopeOpts,
          );

          if (pageCommit.aborted) {
            return {
              connectionId: phase1.connectionId,
              bookedCount: totalBookedCount,
              duplicateCount: totalDuplicateCount,
              pendingCount: totalPendingCount,
              remindersEmitted: phase1.remindersEmitted,
              skippedReason: pageCommit.abortReason,
              retryAfterAt: null,
            };
          }

          for (const txId of pageCommit.consumedTxIds) {
            consumedTxIdsInPass.add(txId);
          }
          totalBookedCount += pageCommit.postedCount;
          totalDuplicateCount += pageCommit.duplicateCount;

          if (options.onAfterPageCommit) {
            try {
              await options.onAfterPageCommit({
                linkId: link.id,
                remoteAccountUid: link.remoteAccountUid,
                pageNumber,
                nextCursor: rawNext,
                newlyPostedCount: pageCommit.postedCount,
              });
            } catch (hookErr) {
              throw new SimulatedPageCommitHookError(hookErr);
            }
          }

          if (rawNext === null) {
            totalPendingCount += linkPendingCount;
            // Compute monotonic watermark candidate clamped strictly to <= todayDay
            // (applied ONLY in Phase 3!) so future/post-dated bookings never skip today.
            const clampedMaxBooked =
              maxBookedSeen !== null
                ? clampDayMax(maxBookedSeen, todayDay)
                : null;
            const clampedPriorWatermark =
              link.watermarkDate !== null
                ? clampDayMax(link.watermarkDate, todayDay)
                : null;
            const candidate: Day =
              clampedMaxBooked !== null
                ? clampedPriorWatermark !== null &&
                  clampedPriorWatermark > clampedMaxBooked
                  ? clampedPriorWatermark
                  : clampedMaxBooked
                : todayDay;
            finalWatermarks.set(link.id, clampDayMax(candidate, todayDay));
            break;
          }

          cursor = rawNext;
        }
      }
    } catch (err) {
      if (err instanceof SimulatedPageCommitHookError) {
        // Propagate simulated crash cleanly without mutating DB failure columns
        throw err.originalError;
      }

      const rateLimit = extractRateLimitDetails(err, nowMs);
      if (rateLimit !== null) {
        await withScope(
          ctx,
          async (tx) => {
            const abortReason = await checkLiveSyncConnectionState(
              tx,
              phase1.connectionId,
              phase1.sessionTagHex,
            );
            if (abortReason !== null) return;
            await tx.client.query(
              `UPDATE public.bank_connections
               SET retry_after_at = $2::timestamptz,
                   next_sync_at = GREATEST(COALESCE(next_sync_at, $2::timestamptz), $2::timestamptz),
                   last_error_code = 'BANK_RATE_LIMITED',
                   last_error = $3::text,
                   revision = revision + 1
               WHERE id = $1::uuid
                 AND status NOT IN ('revoked', 'revoking', 'expired')`,
              [
                phase1.connectionId,
                rateLimit.retryAfterAt,
                sanitizeBankErrorMessage(err),
              ],
            );
            scheduleSyncAudit(tx, auditTarget, {
              actor: ctx.user_id,
              action: AUDIT_ACTIONS.BANK_SYNC_RUN,
              result: "error",
              scope: phase1.scope,
              ip: auditIp,
              userAgent: auditUserAgent,
            });
          },
          scopeOpts,
        ).catch(() => undefined);
        throw err;
      }

      if (isConsentExpiredError(err)) {
        await withScope(
          ctx,
          async (tx) => {
            const abortReason = await checkLiveSyncConnectionState(
              tx,
              phase1.connectionId,
              phase1.sessionTagHex,
            );
            if (abortReason !== null) return;
            await tx.client.query(
              `UPDATE public.bank_connections
               SET status = 'expired',
                   next_sync_at = NULL,
                   retry_after_at = NULL,
                   last_error_code = 'BANK_CONSENT_EXPIRED',
                   last_error = $2::text,
                   revision = revision + 1
               WHERE id = $1::uuid
                 AND status <> 'revoked'`,
              [phase1.connectionId, sanitizeBankErrorMessage(err)],
            );
            await disableBankConnectionSchedule(
              tx,
              phase1.scope,
              phase1.connectionId,
            );
            scheduleSyncAudit(tx, auditTarget, {
              actor: ctx.user_id,
              action: AUDIT_ACTIONS.BANK_SYNC_RUN,
              result: "denied",
              scope: phase1.scope,
              ip: auditIp,
              userAgent: auditUserAgent,
            });
          },
          scopeOpts,
        ).catch(() => undefined);
        throw err;
      }

      if (err instanceof SyncCursorLoopError) {
        await withScope(
          ctx,
          async (tx) => {
            const abortReason = await checkLiveSyncConnectionState(
              tx,
              phase1.connectionId,
              phase1.sessionTagHex,
            );
            if (abortReason !== null) return;
            if (currentLinkId !== null) {
              // Reset broken cursor so future sync restarts cleanly from 3-day overlap,
              // while keeping watermark_date strictly unchanged!
              await tx.client.query(
                `UPDATE public.bank_account_links
                 SET sync_cursor = NULL,
                     active_sync_pass_id = NULL,
                     active_sync_consumed_tx_ids = NULL,
                     revision = revision + 1
                 WHERE id = $1::uuid`,
                [currentLinkId],
              );
            }
            await tx.client.query(
              `UPDATE public.bank_connections
               SET status = 'error',
                   last_error_code = 'SYNC_CURSOR_LOOP',
                   last_error = $2::text,
                   revision = revision + 1
               WHERE id = $1::uuid
                 AND status NOT IN ('revoked', 'revoking')`,
              [phase1.connectionId, sanitizeBankErrorMessage(err)],
            );
            scheduleSyncAudit(tx, auditTarget, {
              actor: ctx.user_id,
              action: AUDIT_ACTIONS.BANK_SYNC_RUN,
              result: "error",
              scope: phase1.scope,
              ip: auditIp,
              userAgent: auditUserAgent,
            });
          },
          scopeOpts,
        ).catch(() => undefined);
        throw err;
      }

      // Generic transient/upstream failure: preserve sync_cursor and watermark_date untouched,
      // EXCEPT when upstream rejected an active continuation_key with non-retryable 400/422
      // (expired cursor or midnight date_from shift) — clear sync_cursor while keeping
      // watermark_date unchanged so the next sync restarts cleanly from the overlap window.
      const shouldResetRejectedCursor =
        currentLinkId !== null &&
        currentCursor !== null &&
        err instanceof EnableBankingHttpError &&
        (err.upstreamStatus === 400 || err.upstreamStatus === 422);

      await withScope(
        ctx,
        async (tx) => {
          const abortReason = await checkLiveSyncConnectionState(
            tx,
            phase1.connectionId,
            phase1.sessionTagHex,
          );
          if (abortReason !== null) return;
          if (shouldResetRejectedCursor && currentLinkId !== null) {
            await tx.client.query(
              `UPDATE public.bank_account_links
               SET sync_cursor = NULL,
                   active_sync_pass_id = NULL,
                   active_sync_consumed_tx_ids = NULL,
                   revision = revision + 1
               WHERE id = $1::uuid`,
              [currentLinkId],
            );
          }
          await tx.client.query(
            `UPDATE public.bank_connections
             SET status = 'error',
                 last_error_code = $2::text,
                 last_error = $3::text,
                 revision = revision + 1
             WHERE id = $1::uuid
               AND status NOT IN ('revoked', 'revoking')`,
            [
              phase1.connectionId,
              extractBankErrorCode(err),
              sanitizeBankErrorMessage(err),
            ],
          );
          scheduleSyncAudit(tx, auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BANK_SYNC_RUN,
            result: "error",
            scope: phase1.scope,
            ip: auditIp,
            userAgent: auditUserAgent,
          });
        },
        scopeOpts,
      ).catch(() => undefined);
      throw err;
    }

    // Phase 3: Finalization transaction — ONLY reached when ALL pages across ALL
    // active mapped accounts succeeded! Advances watermark_date (clamped <= todayDay),
    // clears cursors & errors, updates last_success_at + next_sync_at (+6h), ensures
    // 6h recurring job schedule, and emits post-commit audit.
    const nextSyncDate = new Date(nowMs + BANK_SYNC_INTERVAL_SECONDS * 1000);
    const phase3AbortReason = await withScope(
      ctx,
      async (tx) => {
        const abortReason = await checkLiveSyncConnectionState(
          tx,
          phase1.connectionId,
          phase1.sessionTagHex,
        );
        if (abortReason !== null) {
          return abortReason;
        }

        for (const link of phase1.links) {
          let newWatermark = clampDayMax(
            finalWatermarks.get(link.id) ?? todayDay,
            todayDay,
          );
          // Also factor in latest posted bank transaction date <= todayDay
          // (covers crash+resume across pages while clamping future bookings!)
          const maxTxRes = await tx.client.query<{ max_day: string | null }>(
            `SELECT MAX(booked_on)::text AS max_day
             FROM public.transactions
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND account_id = $3::uuid
               AND source = $4::text
               AND status = 'posted'
               AND booked_on <= $5::date`,
            [
              phase1.scope.workspace_id,
              phase1.scope.scope_id,
              link.accountId,
              phase1.providerName,
              todayDay,
            ],
          );
          const maxTxDay = toOptionalIsoDay(maxTxRes.rows[0]?.max_day ?? null);
          if (maxTxDay !== null) {
            const clampedMaxTxDay = clampDayMax(maxTxDay, todayDay);
            if (clampedMaxTxDay > newWatermark) {
              newWatermark = clampedMaxTxDay;
            }
          }
          if (link.watermarkDate !== null) {
            const clampedPrior = clampDayMax(link.watermarkDate, todayDay);
            if (clampedPrior > newWatermark) {
              newWatermark = clampedPrior;
            }
          }
          newWatermark = clampDayMax(newWatermark, todayDay);

          await tx.client.query(
            `UPDATE public.bank_account_links
             SET sync_cursor = NULL,
                 active_sync_pass_id = NULL,
                 active_sync_consumed_tx_ids = NULL,
                 watermark_date = $2::date,
                 revision = revision + 1
             WHERE id = $1::uuid`,
            [link.id, newWatermark],
          );
        }

        await tx.client.query(
          `UPDATE public.bank_connections
           SET status = 'active',
               last_sync_at = $2::timestamptz,
               last_success_at = $2::timestamptz,
               next_sync_at = $3::timestamptz,
               retry_after_at = NULL,
               last_error_code = NULL,
               last_error = NULL,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [phase1.connectionId, nowIso, nextSyncDate.toISOString()],
        );

        await scheduleBankConnectionSync(
          tx,
          phase1.scope,
          phase1.connectionId,
          { nextRunAt: nextSyncDate },
        );

        scheduleSyncAudit(tx, auditTarget, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.BANK_SYNC_RUN,
          result: "success",
          scope: phase1.scope,
          ip: auditIp,
          userAgent: auditUserAgent,
        });

        return null;
      },
      scopeOpts,
    );

    return {
      connectionId: phase1.connectionId,
      bookedCount: totalBookedCount,
      duplicateCount: totalDuplicateCount,
      pendingCount: totalPendingCount,
      remindersEmitted: phase1.remindersEmitted,
      skippedReason: phase3AbortReason,
      retryAfterAt: null,
    };
  } finally {
    await lock.release();
  }
}

/**
 * M2-06 contract: idempotent cursor-resumable bank synchronization returning
 * the count of newly booked transactions committed to the ledger.
 */
export async function sync(
  ctx: Ctx,
  ref: BankRef,
  options: SyncOptions = {},
): Promise<number> {
  const result = await syncDetailed(ctx, ref, options);
  return result.bookedCount;
}

/**
 * M2-04 durable background worker handler for `banks.sync_connection`.
 * Runs under `tresorium_worker` with epoch fencing, handles rate-limit resume
 * scheduling via `enqueueJob` at `retryAfterAt`, and stops cleanly on expired consent.
 */
export function createBankSyncJobHandler(
  options: CreateBankSyncJobHandlerOptions = {},
): JobHandler<
  | { readonly outcome: "completed" }
  | { readonly outcome: "expired" }
  | { readonly outcome: "rate_limited"; readonly retryAfterAt: Instant }
> {
  return {
    moduleKey: null,
    allowedRoles: ["owner", "member"],
    timeoutMs: 120_000,
    async prepare(exec) {
      if (!isUuid(exec.resourceId)) {
        return { outcome: "completed" };
      }

      const workerPool =
        exec.pool ?? options.pool ?? (await getDefaultJobsPool());

      try {
        const res = await syncDetailed(
          exec.ctx,
          { id: exec.resourceId, provider: ENABLE_BANKING_PROVIDER_ID },
          {
            pool: workerPool,
            role: "tresorium_worker",
            expectedEpoch: exec.actorEpoch,
            keyring: options.keyring,
            bankSyncProvider: options.bankSyncProvider,
            bankCallbackUrl: options.bankCallbackUrl,
            baseUrl: options.baseUrl,
            fxOptions: options.fxOptions,
            auditDb: options.auditDb,
            auditEnabled: options.auditEnabled ?? Boolean(options.auditDb),
            auditIp: null,
            auditUserAgent: "tresorium-worker",
            now: options.now,
          },
        );
        if (res.skippedReason === "rate_limited" && res.retryAfterAt !== null) {
          return {
            outcome: "rate_limited",
            retryAfterAt: res.retryAfterAt,
          };
        }
        return { outcome: "completed" };
      } catch (err) {
        if (isConsentExpiredError(err)) {
          // Connection is already marked expired & schedule disabled; do not DLQ-retry!
          return { outcome: "expired" };
        }
        const rateLimit = extractRateLimitDetails(
          err,
          (options.now?.() ?? new Date()).getTime(),
        );
        if (rateLimit !== null) {
          return {
            outcome: "rate_limited",
            retryAfterAt: rateLimit.retryAfterAt,
          };
        }
        throw err;
      }
    },
    async commit(tx, exec, prepared) {
      if (prepared.outcome === "rate_limited") {
        await enqueueJob(
          BANK_SYNC_CONNECTION_JOB_KIND,
          exec.resourceId,
          `resume:${prepared.retryAfterAt}`,
          {
            tx,
            scope: exec.scope,
            moduleKey: null,
            availableAt: new Date(prepared.retryAfterAt),
          },
        );
      }
    },
  };
}

/**
 * Registers the `banks.sync_connection` durable job handler and the manual
 * `POST /api/v1/banks/connections/:id/sync` REST endpoint.
 */
export function registerBankSyncRoutes(
  app: FastifyInstance,
  options: RegisterBankSyncRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);

  const previousHandler = getJobHandler(BANK_SYNC_CONNECTION_JOB_KIND);
  const syncHandler = createBankSyncJobHandler({
    ...(options.workerPool ? { pool: options.workerPool } : {}),
    keyring: options.keyring,
    auditDb: options.auditDb,
    auditEnabled,
    bankSyncProvider: options.bankSyncProvider,
    bankCallbackUrl: options.bankCallbackUrl,
    baseUrl: options.baseUrl,
    fxOptions: options.fxOptions,
  });
  const unregisterHandler = registerJobHandler(
    BANK_SYNC_CONNECTION_JOB_KIND,
    syncHandler,
  );
  app.addHook("onClose", async () => {
    unregisterHandler();
    if (previousHandler && !getJobHandler(BANK_SYNC_CONNECTION_JOB_KIND)) {
      registerJobHandler(BANK_SYNC_CONNECTION_JOB_KIND, previousHandler);
    }
  });

  registerV1Route(app, {
    method: "POST",
    path: "/banks/connections/:id/sync",
    scope: "write:accounts",
    summary:
      "Trigger an idempotent cursor-resumable AIS balance and transaction sync for a bank connection",
    tags: ["banks"],
    paramsSchema: BankConnectionIdParamsSchema,
    responseSchema: SyncBankConnectionResponseSchema,
    prepare: async ({ request, ctx, params }) => {
      const meta = getRequestAuditMeta(request);
      return await syncDetailed(
        ctx,
        { id: params.id, provider: ENABLE_BANKING_PROVIDER_ID },
        {
          ...(options.scopePool ? { pool: options.scopePool } : {}),
          keyring: options.keyring,
          bankSyncProvider: options.bankSyncProvider,
          bankCallbackUrl: options.bankCallbackUrl,
          baseUrl: options.baseUrl,
          fxOptions: options.fxOptions,
          auditDb: options.auditDb,
          auditEnabled,
          auditIp: meta.auditIp,
          auditUserAgent: meta.auditUserAgent,
        },
      );
    },
    handler: async ({ params, prepared, tx }) => {
      const connection: BankConnectionDto | null =
        await loadConnectionWithLinks(tx!, params.id);
      if (!connection) {
        throw new NotFoundError("Bank connection not found", {
          code: "NOT_FOUND",
        });
      }
      return {
        statusCode: 200,
        body: {
          connection,
          bookedCount: prepared.bookedCount,
          duplicateCount: prepared.duplicateCount,
          pendingCount: prepared.pendingCount,
          remindersEmitted: prepared.remindersEmitted,
          skippedReason: prepared.skippedReason,
        },
      };
    },
  });
}
