import crypto from "node:crypto";
import fastifyRateLimit, {
  type FastifyRateLimitOptions,
  type FastifyRateLimitStore,
  type FastifyRateLimitStoreCtor,
  normalizeIP,
} from "@fastify/rate-limit";
import {
  INBOX_PAT_SCOPE,
  InstantSchema,
  isValidInboxSource,
} from "@tresorium/contracts";
import {
  type Ctx,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  type Instant,
  isUuid,
  type Role,
  TRESORIUM_PAT_PREFIX,
  TRESORIUM_REFRESH_TOKEN_PREFIX,
  UnauthorizedError,
} from "@tresorium/core";
import { withScope } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest, RouteOptions } from "fastify";
import type pg from "pg";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  type AuthRuntime,
  type AuthSessionLifecycleHooks,
  appendSetCookie,
  authenticate,
  getAuthRuntime,
  getSessionFromRequest,
  isTrustedOrigin,
  requireFreshSession,
} from "./auth.js";
import {
  type ResolvedMembership,
  resolveDefaultMembershipWithEpoch,
  resolveMembershipWithEpoch,
} from "./bootstrap.js";
import { getV1RuntimeContext } from "./routes.js";

export const REFRESH_COOKIE_NAME = "tresorium.refresh_token";
export const CSRF_COOKIE_NAME = "tresorium.csrf_token";
export const WORKSPACE_COOKIE_NAME = "tresorium.workspace_id";

const REFRESH_TOKEN_PREFIX = TRESORIUM_REFRESH_TOKEN_PREFIX;
const PAT_TOKEN_PREFIX = TRESORIUM_PAT_PREFIX;
const DEFAULT_REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const DEFAULT_PAT_TTL_DAYS = 30;
const MAX_PAT_TTL_DAYS = 365;
const MIN_PAT_TTL_SECONDS = 60;
const DEFAULT_IP_RATE_LIMIT_MAX = 120;
const DEFAULT_IP_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_ACCOUNT_RATE_LIMIT_MAX = 60;
const DEFAULT_ACCOUNT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_INBOX_TOKEN_RATE_LIMIT_MAX = 30;
export const DEFAULT_INBOX_USER_RATE_LIMIT_MAX = 60;
export const DEFAULT_INBOX_IP_RATE_LIMIT_MAX = 120;
export const DEFAULT_INBOX_RATE_LIMIT_WINDOW_MS = 60_000;

const SCOPE_PATTERN = /^(read|write|admin):[a-z][a-z0-9_-]{0,63}$/;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const PAT_SCOPES = [
  "read:workspace",
  "read:export",
  "read:transactions",
  "write:transactions",
  "read:accounts",
  "write:accounts",
  "read:budgets",
  "write:budgets",
  "read:reports",
  "read:finance",
  "read:documents",
  "write:documents",
  "read:receipts",
  "write:receipts",
  "write:inbox",
  "read:security",
  "write:security",
  "admin:workspace",
  "admin:members",
] as const;

export type PatScope = (typeof PAT_SCOPES)[number];

export const SELECTABLE_PAT_SCOPES: readonly PatScope[] = [
  "read:transactions",
  "write:transactions",
  "read:accounts",
  "write:accounts",
  "read:budgets",
  "read:reports",
  "read:finance",
  "read:documents",
  "read:receipts",
  "write:receipts",
] as const;

export class TooManyRequestsError extends DomainError {
  readonly retryAfterSeconds: number;

  constructor(
    message = "Too many requests",
    options: { retryAfterSeconds?: number; code?: string; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 429,
      code: options.code ?? "TOO_MANY_REQUESTS",
      cause: options.cause,
    });
    this.retryAfterSeconds = Math.max(
      1,
      Math.ceil(options.retryAfterSeconds ?? 1),
    );
  }
}

export interface InboxRateLimitOptions {
  readonly enabled?: boolean;
  readonly tokenMax?: number;
  readonly userMax?: number;
  readonly ipMax?: number;
  readonly timeWindowMs?: number;
}

export interface ResolvedInboxRateLimitConfig {
  readonly enabled: boolean;
  readonly tokenMax: number;
  readonly userMax: number;
  readonly ipMax: number;
  readonly timeWindowMs: number;
}

export interface AccessRateLimitOptions {
  readonly enabled?: boolean;
  readonly ipMax?: number;
  readonly ipTimeWindowMs?: number;
  readonly accountMax?: number;
  readonly accountTimeWindowMs?: number;
  readonly inbox?: InboxRateLimitOptions | false;
}

export interface RotateOptions {
  readonly authPool?: pg.Pool;
  readonly auditDb?: AuditDb;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly ttlSeconds?: number;
  readonly sessionTtlSeconds?: number;
}

export interface IssueRefreshTokenParams {
  readonly userId: Id;
  readonly sessionId: string;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly ttlSeconds?: number;
}

export interface IssueRefreshTokenOptions {
  readonly authPool?: pg.Pool;
}

export interface IssuedRefreshToken {
  readonly token: string;
  readonly familyId: Id;
  readonly tokenId: Id;
  readonly expiresAt: Instant;
}

export interface AuthorizeOptions {
  readonly workspaceId?: Id;
  readonly requireSessionOnly?: boolean;
  readonly requirePatOnly?: boolean;
  readonly allowFallbackToDefaultOnStaleCookie?: boolean;
  readonly additionalScopes?: readonly string[];
}

export interface AuthorizedPatResult {
  readonly ctx: Ctx;
  readonly patId: Id;
  readonly patScopes: readonly string[];
  readonly inboxSource: string | null;
  readonly epoch: bigint;
}

type AccountLimiterFn = (
  request: FastifyRequest,
) => Promise<
  | { isAllowed: true; key: string }
  | {
      isAllowed: false;
      key: string;
      max: number;
      timeWindow: number;
      remaining: number;
      ttl: number;
      ttlInSeconds: number;
      isExceeded: boolean;
      isBanned: boolean;
    }
>;

export interface AccessRuntime {
  readonly authRuntime: AuthRuntime;
  readonly accountLimiter: AccountLimiterFn | null;
  readonly inboxRateLimit: ResolvedInboxRateLimitConfig;
  readonly authLifecycleHooks: AuthSessionLifecycleHooks;
}

const ACCOUNT_RATE_KEY_SYMBOL = Symbol("tresorium.accountRateLimitKey");
type RateLimitTaggedRequest = FastifyRequest & {
  [ACCOUNT_RATE_KEY_SYMBOL]?: string;
};

const accessRuntimeByServer = new WeakMap<FastifyInstance, AccessRuntime>();
let defaultAccessRuntime: AccessRuntime | null = null;

export function setDefaultAccessRuntime(runtime: AccessRuntime | null): void {
  defaultAccessRuntime = runtime;
}

export function isValidScope(scope: unknown): scope is string {
  return typeof scope === "string" && SCOPE_PATTERN.test(scope);
}

export function roleAllowsScope(role: Role, scope: string): boolean {
  if (!isValidScope(scope)) return false;
  const action = scope.slice(0, scope.indexOf(":"));
  switch (role) {
    case "owner":
      return action === "read" || action === "write" || action === "admin";
    case "member":
      return action === "read" || action === "write";
    case "viewer":
      return action === "read";
    default:
      return false;
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function generateOpaqueToken(prefix: string): string {
  return `${prefix}${crypto.randomBytes(32).toString("base64url")}`;
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseCookies(cookieHeader: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const rawValue = trimmed.slice(eqIdx + 1).trim();
    if (!map.has(name)) {
      map.set(name, rawValue);
    }
  }
  return map;
}

function extractRequestMeta(request: FastifyRequest): {
  ip: string | null;
  userAgent: string | null;
  at: Instant;
} {
  return {
    ip: sanitizeAuditIp(request.ip),
    userAgent: sanitizeAuditUserAgent(
      getHeaderSingle(request.headers["user-agent"]),
    ),
    at: new Date().toISOString(),
  };
}

async function safeAudit(
  auditDb: AuditDb | undefined,
  event: {
    actor: Id | null;
    action: string;
    result: AuditResult;
    ip: string | null;
    userAgent: string | null;
    at: Instant;
  },
  logger?: FastifyRequest["log"],
): Promise<void> {
  try {
    await audit(event, { db: auditDb });
  } catch (err) {
    logger?.error(
      { err, action: event.action, result: event.result },
      "Failed to write access audit event",
    );
  }
}

function isRequestSecure(
  request: FastifyRequest,
  authRuntime: AuthRuntime,
): boolean {
  return authRuntime.secureCookies || request.protocol === "https";
}

function formatRefreshSetCookie(
  value: string,
  options: { readonly secure: boolean; readonly maxAgeSeconds: number },
): string {
  const parts = [
    `${REFRESH_COOKIE_NAME}=${value}`,
    "Path=/api/auth",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.trunc(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function formatSessionSetCookie(
  cookieName: string,
  value: string,
  options: { readonly secure: boolean; readonly maxAgeSeconds: number },
): string {
  const mustBeSecure =
    options.secure || cookieName.startsWith("__Secure-");
  const parts = [
    `${cookieName}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.trunc(options.maxAgeSeconds))}`,
  ];
  if (mustBeSecure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function formatCsrfSetCookie(
  value: string,
  options: { readonly secure: boolean; readonly maxAgeSeconds: number },
): string {
  const parts = [
    `${CSRF_COOKIE_NAME}=${value}`,
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.trunc(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function formatWorkspaceSetCookie(
  value: string,
  options: { readonly secure: boolean; readonly maxAgeSeconds: number },
): string {
  const parts = [
    `${WORKSPACE_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.trunc(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function parseRequestedEpochHeader(request: FastifyRequest): bigint | null {
  const raw = getHeaderSingle(request.headers["x-workspace-epoch"])?.trim();
  if (!raw) return null;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new ForbiddenError("Invalid workspace epoch header", {
      code: "INVALID_MEMBERSHIP_EPOCH",
    });
  }
  return BigInt(raw);
}

export function createCsrfToken(sessionId: string, csrfSecret: Buffer): string {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const sig = crypto
    .createHmac("sha256", csrfSecret)
    .update(`csrf:v1:${sessionId}:${nonce}`, "utf8")
    .digest("base64url");
  return `${nonce}.${sig}`;
}

export function verifyCsrfToken(
  token: string,
  sessionId: string,
  csrfSecret: Buffer,
): boolean {
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [nonce, providedSig] = parts;
  if (!nonce || !providedSig) return false;
  const expectedSig = crypto
    .createHmac("sha256", csrfSecret)
    .update(`csrf:v1:${sessionId}:${nonce}`, "utf8")
    .digest("base64url");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.byteLength === bufB.byteLength && crypto.timingSafeEqual(bufA, bufB);
}

function validateApiOrigin(
  request: FastifyRequest,
  authRuntime: AuthRuntime,
  options: { readonly isCookieAuth: boolean },
): { ok: true } | { ok: false; reason: string } {
  const originHeader = getHeaderSingle(request.headers.origin);
  if (originHeader !== undefined) {
    if (!isTrustedOrigin(originHeader, authRuntime.trustedOrigins)) {
      return { ok: false, reason: "Untrusted Origin header" };
    }
    return { ok: true };
  }

  if (options.isCookieAuth && MUTATING_METHODS.has(request.method)) {
    const refererHeader = getHeaderSingle(request.headers.referer);
    if (refererHeader !== undefined) {
      if (!isTrustedOrigin(refererHeader, authRuntime.trustedOrigins)) {
        return { ok: false, reason: "Untrusted Referer header" };
      }
      return { ok: true };
    }

    const cookieHeader = getHeaderSingle(request.headers.cookie);
    if (cookieHeader && cookieHeader.trim().length > 0) {
      return {
        ok: false,
        reason:
          "Missing Origin or Referer header on cookie-authenticated mutating request",
      };
    }
  }

  return { ok: true };
}

function normalizeRateBucketKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) return "empty";
  if (trimmed.length <= 256) return trimmed;
  return `${trimmed.slice(0, 190)}:${sha256Hex(trimmed)}`;
}

export function createPgRateLimitStoreClass(
  authPool: pg.Pool,
): FastifyRateLimitStoreCtor {
  return class PgRateLimitStore implements FastifyRateLimitStore {
    private readonly options: FastifyRateLimitOptions;

    constructor(options: FastifyRateLimitOptions = {}) {
      this.options = options;
    }

    incr(
      key: string,
      callback: (
        error: Error | null,
        result?: { current: number; ttl: number },
      ) => void,
      timeWindow: number,
      _max: number,
    ): void {
      const bucketKey = normalizeRateBucketKey(String(key));
      const windowMs = Math.max(1000, Math.trunc(timeWindow));

      authPool
        .query<{ hit_count: number; ttl_ms: string }>(
          `INSERT INTO auth.rate_limits (bucket_key, hit_count, window_reset_at, updated_at)
           VALUES (
             $1::text,
             1,
             now() + ($2::bigint * interval '1 millisecond'),
             now()
           )
           ON CONFLICT (bucket_key) DO UPDATE
           SET
             hit_count = CASE
               WHEN auth.rate_limits.window_reset_at <= now() THEN 1
               ELSE auth.rate_limits.hit_count + 1
             END,
             window_reset_at = CASE
               WHEN auth.rate_limits.window_reset_at <= now()
                 THEN now() + ($2::bigint * interval '1 millisecond')
               ELSE auth.rate_limits.window_reset_at
             END,
             updated_at = now()
           RETURNING
             hit_count,
             GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (window_reset_at - now())) * 1000))::bigint AS ttl_ms`,
          [bucketKey, String(windowMs)],
        )
        .then((res) => {
          const row = res.rows[0];
          callback(null, {
            current: Number(row?.hit_count ?? 1),
            ttl: Math.max(1, Number(row?.ttl_ms ?? windowMs)),
          });
        })
        .catch((err) => {
          callback(err instanceof Error ? err : new Error(String(err)));
        });
    }

    read(
      key: string,
      callback: (
        error: Error | null,
        result?: { current: number; ttl: number },
      ) => void,
      timeWindow: number,
      _max: number,
    ): void {
      const bucketKey = normalizeRateBucketKey(String(key));
      const windowMs = Math.max(1000, Math.trunc(timeWindow));

      authPool
        .query<{ hit_count: number; ttl_ms: string }>(
          `SELECT
             hit_count,
             GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (window_reset_at - now())) * 1000))::bigint AS ttl_ms
           FROM auth.rate_limits
           WHERE bucket_key = $1::text
             AND window_reset_at > now()`,
          [bucketKey],
        )
        .then((res) => {
          const row = res.rows[0];
          if (!row) {
            callback(null, { current: 0, ttl: windowMs });
            return;
          }
          callback(null, {
            current: Number(row.hit_count),
            ttl: Math.max(1, Number(row.ttl_ms)),
          });
        })
        .catch((err) => {
          callback(err instanceof Error ? err : new Error(String(err)));
        });
    }

    decr(
      key: string,
      callback: (
        error: Error | null,
        result?: { current: number; ttl: number },
      ) => void,
      timeWindow: number,
      _max: number,
    ): void {
      const bucketKey = normalizeRateBucketKey(String(key));
      const windowMs = Math.max(1000, Math.trunc(timeWindow));

      authPool
        .query<{ hit_count: number; ttl_ms: string }>(
          `UPDATE auth.rate_limits
           SET hit_count = GREATEST(0, hit_count - 1),
               updated_at = now()
           WHERE bucket_key = $1::text
             AND window_reset_at > now()
           RETURNING
             hit_count,
             GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (window_reset_at - now())) * 1000))::bigint AS ttl_ms`,
          [bucketKey],
        )
        .then((res) => {
          const row = res.rows[0];
          if (!row) {
            callback(null, { current: 0, ttl: windowMs });
            return;
          }
          callback(null, {
            current: Number(row.hit_count),
            ttl: Math.max(1, Number(row.ttl_ms)),
          });
        })
        .catch((err) => {
          callback(err instanceof Error ? err : new Error(String(err)));
        });
    }

    child(
      routeOptions: RouteOptions & { path: string; prefix: string },
    ): FastifyRateLimitStore {
      return new PgRateLimitStore({ ...this.options, ...routeOptions });
    }
  };
}

function isApiPath(rawUrl: string): boolean {
  const pathname = rawUrl.split("?")[0] ?? rawUrl;
  return pathname === "/api" || pathname.startsWith("/api/");
}

function isInboxWebhookPath(rawUrl: string): boolean {
  const pathname = rawUrl.split("?")[0] ?? rawUrl;
  return pathname === "/api/v1/inbox";
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function resolveInboxRateLimitConfig(
  rateLimitOptions: AccessRateLimitOptions | false,
  inboxRateLimitOverride?: InboxRateLimitOptions | false,
): ResolvedInboxRateLimitConfig {
  const globalEnabled =
    rateLimitOptions !== false && rateLimitOptions.enabled !== false;
  const effectiveOpt =
    inboxRateLimitOverride !== undefined
      ? inboxRateLimitOverride
      : rateLimitOptions !== false
        ? rateLimitOptions.inbox
        : undefined;

  const enabled =
    effectiveOpt === false
      ? false
      : effectiveOpt !== undefined
        ? effectiveOpt.enabled !== false
        : globalEnabled;

  const inboxObj =
    effectiveOpt && typeof effectiveOpt === "object" ? effectiveOpt : undefined;

  const tokenMax = Math.max(
    1,
    Math.trunc(
      inboxObj?.tokenMax ??
        parsePositiveIntEnv(
          "TRESORIUM_INBOX_RATE_LIMIT_TOKEN_MAX",
          DEFAULT_INBOX_TOKEN_RATE_LIMIT_MAX,
        ),
    ),
  );
  const userMax = Math.max(
    1,
    Math.trunc(
      inboxObj?.userMax ??
        parsePositiveIntEnv(
          "TRESORIUM_INBOX_RATE_LIMIT_USER_MAX",
          DEFAULT_INBOX_USER_RATE_LIMIT_MAX,
        ),
    ),
  );
  const ipMax = Math.max(
    1,
    Math.trunc(
      inboxObj?.ipMax ??
        parsePositiveIntEnv(
          "TRESORIUM_INBOX_RATE_LIMIT_IP_MAX",
          DEFAULT_INBOX_IP_RATE_LIMIT_MAX,
        ),
    ),
  );
  const timeWindowMs = Math.max(
    1000,
    Math.trunc(
      inboxObj?.timeWindowMs ??
        parsePositiveIntEnv(
          "TRESORIUM_INBOX_RATE_LIMIT_WINDOW_MS",
          DEFAULT_INBOX_RATE_LIMIT_WINDOW_MS,
        ),
    ),
  );

  return {
    enabled,
    tokenMax,
    userMax,
    ipMax,
    timeWindowMs,
  };
}

async function incrementPgRateLimitBucket(
  authPool: pg.Pool,
  rawKey: string,
  timeWindowMs: number,
): Promise<{ readonly current: number; readonly ttlMs: number }> {
  const bucketKey = normalizeRateBucketKey(rawKey);
  const windowMs = Math.max(1000, Math.trunc(timeWindowMs));
  const res = await authPool.query<{ hit_count: number; ttl_ms: string }>(
    `INSERT INTO auth.rate_limits (bucket_key, hit_count, window_reset_at, updated_at)
     VALUES (
       $1::text,
       1,
       now() + ($2::bigint * interval '1 millisecond'),
       now()
     )
     ON CONFLICT (bucket_key) DO UPDATE
     SET
       hit_count = CASE
         WHEN auth.rate_limits.window_reset_at <= now() THEN 1
         ELSE auth.rate_limits.hit_count + 1
       END,
       window_reset_at = CASE
         WHEN auth.rate_limits.window_reset_at <= now()
           THEN now() + ($2::bigint * interval '1 millisecond')
         ELSE auth.rate_limits.window_reset_at
       END,
       updated_at = now()
     RETURNING
       hit_count,
       GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (window_reset_at - now())) * 1000))::bigint AS ttl_ms`,
    [bucketKey, String(windowMs)],
  );
  const row = res.rows[0];
  return {
    current: Number(row?.hit_count ?? 1),
    ttlMs: Math.max(1, Number(row?.ttl_ms ?? windowMs)),
  };
}

/**
 * Enforces the configurable PostgreSQL-backed per-IP rate limit for `POST /api/v1/inbox`
 * (default 120/min) using `auth.rate_limits`, preserving auth-runtime isolation so domain
 * `inbox.ts` never imports `auth.ts` or touches `authPool` directly.
 */
export async function enforceInboxIpRateLimit(
  request: FastifyRequest,
): Promise<void> {
  const accessRuntime =
    accessRuntimeByServer.get(request.server) ?? defaultAccessRuntime;
  if (!accessRuntime?.inboxRateLimit.enabled) return;

  const { ipMax, timeWindowMs } = accessRuntime.inboxRateLimit;
  const hit = await incrementPgRateLimitBucket(
    accessRuntime.authRuntime.authPool,
    `inbox:ip:${normalizeIP(request.ip)}`,
    timeWindowMs,
  );
  if (hit.current > ipMax) {
    const meta = extractRequestMeta(request);
    await safeAudit(
      accessRuntime.authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_RATE_LIMIT_EXCEEDED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new TooManyRequestsError(
      "Inbox IP rate limit exceeded. Please try again later.",
      {
        retryAfterSeconds: Math.max(1, Math.ceil(hit.ttlMs / 1000)),
      },
    );
  }
}

/**
 * Enforces configurable PostgreSQL-backed per-token (default 30/min) and per-user
 * (default 60/min) rate limits for `POST /api/v1/inbox` using `auth.rate_limits`.
 * Checks per-token first so one noisy token cannot exhaust the user's shared quota.
 */
export async function enforceInboxActorRateLimit(
  request: FastifyRequest,
  params: { readonly patId: Id; readonly userId: Id },
  accessRuntimeOverride?: AccessRuntime | null,
): Promise<void> {
  const accessRuntime =
    accessRuntimeOverride !== undefined
      ? accessRuntimeOverride
      : (accessRuntimeByServer.get(request.server) ?? defaultAccessRuntime);
  if (!accessRuntime?.inboxRateLimit.enabled) return;

  const { tokenMax, userMax, timeWindowMs } = accessRuntime.inboxRateLimit;
  const authPool = accessRuntime.authRuntime.authPool;

  const tokenHit = await incrementPgRateLimitBucket(
    authPool,
    `inbox:pat:${params.patId}`,
    timeWindowMs,
  );
  if (tokenHit.current > tokenMax) {
    const meta = extractRequestMeta(request);
    await safeAudit(
      accessRuntime.authRuntime.auditDb,
      {
        actor: params.userId,
        action: AUDIT_ACTIONS.AUTH_RATE_LIMIT_EXCEEDED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new TooManyRequestsError(
      "Inbox token rate limit exceeded. Please try again later.",
      {
        retryAfterSeconds: Math.max(1, Math.ceil(tokenHit.ttlMs / 1000)),
      },
    );
  }

  const userHit = await incrementPgRateLimitBucket(
    authPool,
    `inbox:user:${params.userId}`,
    timeWindowMs,
  );
  if (userHit.current > userMax) {
    const meta = extractRequestMeta(request);
    await safeAudit(
      accessRuntime.authRuntime.auditDb,
      {
        actor: params.userId,
        action: AUDIT_ACTIONS.AUTH_RATE_LIMIT_EXCEEDED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new TooManyRequestsError(
      "Inbox user rate limit exceeded. Please try again later.",
      {
        retryAfterSeconds: Math.max(1, Math.ceil(userHit.ttlMs / 1000)),
      },
    );
  }
}

function resolveAccessPools(
  options?: { readonly authPool?: pg.Pool; readonly auditDb?: AuditDb },
): { authPool: pg.Pool; auditDb?: AuditDb } {
  const fallbackAuth =
    defaultAccessRuntime?.authRuntime ?? getAuthRuntime() ?? null;
  const authPool = options?.authPool ?? fallbackAuth?.authPool;
  if (!authPool) {
    throw new UnauthorizedError("Access control database pool is not configured", {
      code: "ACCESS_NOT_CONFIGURED",
    });
  }
  const auditDb = options?.auditDb ?? fallbackAuth?.auditDb;
  return { authPool, auditDb };
}

export async function issueRefreshToken(
  params: IssueRefreshTokenParams,
  options: IssueRefreshTokenOptions = {},
): Promise<IssuedRefreshToken> {
  if (!isUuid(params.userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }
  if (!params.sessionId || params.sessionId.trim().length === 0) {
    throw new RangeError("Invalid sessionId: must be non-empty");
  }

  const { authPool } = resolveAccessPools(options);
  const ttlSeconds = Math.max(
    60,
    Math.trunc(params.ttlSeconds ?? DEFAULT_REFRESH_TTL_SECONDS),
  );
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const token = generateOpaqueToken(REFRESH_TOKEN_PREFIX);
  const tokenHash = sha256Hex(token);
  const sanitizedIp = sanitizeAuditIp(params.ip);
  const sanitizedUa = sanitizeAuditUserAgent(params.userAgent);

  const client = await authPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const familyRes = await client.query<{ id: string }>(
      `INSERT INTO auth.refresh_families (user_id, session_id, user_agent, ip_address)
       VALUES ($1::uuid, $2::text, $3::text, $4::text)
       RETURNING id`,
      [params.userId, params.sessionId.trim(), sanitizedUa, sanitizedIp],
    );
    const familyId = familyRes.rows[0]!.id;

    const tokenRes = await client.query<{ id: string }>(
      `INSERT INTO auth.refresh_tokens (family_id, user_id, session_id, token_hash, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::timestamptz)
       RETURNING id`,
      [familyId, params.userId, params.sessionId.trim(), tokenHash, expiresAt],
    );
    const tokenId = tokenRes.rows[0]!.id;

    await client.query("COMMIT");
    inTx = false;

    return {
      token,
      familyId,
      tokenId,
      expiresAt,
    };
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

async function revokeRefreshFamiliesForSessionInTx(
  client: pg.PoolClient,
  sessionId: string,
  userId: Id,
  reason: string,
): Promise<void> {
  // Lock matching parent families in deterministic order to serialize with rotate()
  const locked = await client.query<{ id: string }>(
    `SELECT id
     FROM auth.refresh_families
     WHERE user_id = $1::uuid
       AND (
         session_id = $2::text
         OR id IN (
           SELECT family_id
           FROM auth.refresh_tokens
           WHERE user_id = $1::uuid AND session_id = $2::text
         )
       )
     ORDER BY id ASC
     FOR UPDATE`,
    [userId, sessionId],
  );

  const familyIds = locked.rows.map((r) => r.id);
  if (familyIds.length === 0) return;

  await client.query(
    `UPDATE auth.refresh_families
     SET revoked_at = COALESCE(revoked_at, now()),
         revoke_reason = COALESCE(revoke_reason, $2::text)
     WHERE id = ANY($1::uuid[])`,
    [familyIds, reason],
  );

  await client.query(
    `UPDATE auth.refresh_tokens
     SET revoked_at = COALESCE(revoked_at, now())
     WHERE family_id = ANY($1::uuid[])
       AND revoked_at IS NULL`,
    [familyIds],
  );
}

export async function revokeRefreshFamiliesForSession(
  sessionId: string,
  userId: Id,
  reason: string,
  authPool: pg.Pool,
): Promise<void> {
  const client = await authPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    await revokeRefreshFamiliesForSessionInTx(client, sessionId, userId, reason);

    await client.query("COMMIT");
    inTx = false;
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

async function revokeRefreshFamilyByToken(
  refreshToken: string,
  reason: string,
  authPool: pg.Pool,
): Promise<void> {
  const trimmed = refreshToken.trim();
  if (!trimmed) return;
  const tokenHash = sha256Hex(trimmed);
  const client = await authPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const locked = await client.query<{ id: string }>(
      `SELECT rf.id
       FROM auth.refresh_tokens AS rt
       JOIN auth.refresh_families AS rf ON rf.id = rt.family_id
       WHERE rt.token_hash = $1::text
       FOR UPDATE OF rf`,
      [tokenHash],
    );
    const familyId = locked.rows[0]?.id;
    if (familyId) {
      await client.query(
        `UPDATE auth.refresh_families
         SET revoked_at = COALESCE(revoked_at, now()),
             revoke_reason = COALESCE(revoke_reason, $2::text)
         WHERE id = $1::uuid`,
        [familyId, reason],
      );
      await client.query(
        `UPDATE auth.refresh_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE family_id = $1::uuid
           AND revoked_at IS NULL`,
        [familyId],
      );
    }

    await client.query("COMMIT");
    inTx = false;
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

async function revokeRefreshFamiliesForUser(params: {
  readonly userId: Id;
  readonly currentSessionId: string | null;
  readonly mode: "all" | "others" | "missing";
  readonly reason: string;
  readonly authPool: pg.Pool;
}): Promise<{ revokedCurrent: boolean }> {
  const client = await params.authPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    let locked: { rows: Array<{ id: string; session_id: string }> };
    if (params.mode === "all") {
      locked = await client.query<{ id: string; session_id: string }>(
        `SELECT id, session_id
         FROM auth.refresh_families
         WHERE user_id = $1::uuid
           AND revoked_at IS NULL
         ORDER BY id ASC
         FOR UPDATE`,
        [params.userId],
      );
    } else if (params.mode === "others") {
      locked = await client.query<{ id: string; session_id: string }>(
        `SELECT id, session_id
         FROM auth.refresh_families
         WHERE user_id = $1::uuid
           AND revoked_at IS NULL
           AND ($2::text IS NULL OR session_id <> $2::text)
         ORDER BY id ASC
         FOR UPDATE`,
        [params.userId, params.currentSessionId],
      );
    } else {
      // mode === "missing": revoke any family whose session_id no longer exists in auth."session"
      locked = await client.query<{ id: string; session_id: string }>(
        `SELECT rf.id, rf.session_id
         FROM auth.refresh_families AS rf
         WHERE rf.user_id = $1::uuid
           AND rf.revoked_at IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM auth."session" AS s
             WHERE s."userId" = rf.user_id
               AND s.id::text = rf.session_id
           )
         ORDER BY rf.id ASC
         FOR UPDATE`,
        [params.userId],
      );
    }

    const familyIds = locked.rows.map((r) => r.id);
    const revokedCurrent =
      params.mode === "all" ||
      (params.currentSessionId !== null &&
        locked.rows.some((r) => r.session_id === params.currentSessionId));

    if (familyIds.length > 0) {
      await client.query(
        `UPDATE auth.refresh_families
         SET revoked_at = COALESCE(revoked_at, now()),
             revoke_reason = COALESCE(revoke_reason, $2::text)
         WHERE id = ANY($1::uuid[])`,
        [familyIds, params.reason],
      );
      await client.query(
        `UPDATE auth.refresh_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE family_id = ANY($1::uuid[])
           AND revoked_at IS NULL`,
        [familyIds],
      );
    }

    await client.query("COMMIT");
    inTx = false;
    return { revokedCurrent };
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

interface RotateInternalResult {
  readonly nextToken: string;
  readonly userId: Id;
  readonly sessionId: string;
  readonly sessionToken: string;
}

async function rotateInternal(
  refresh: string,
  options: RotateOptions = {},
): Promise<RotateInternalResult> {
  const { authPool, auditDb } = resolveAccessPools(options);
  const ip = sanitizeAuditIp(options.ip);
  const userAgent = sanitizeAuditUserAgent(options.userAgent);
  const at = new Date().toISOString();

  if (typeof refresh !== "string" || refresh.trim().length === 0) {
    await safeAudit(auditDb, {
      actor: null,
      action: AUDIT_ACTIONS.AUTH_REFRESH_DENIED,
      result: "denied",
      ip,
      userAgent,
      at,
    });
    throw new UnauthorizedError("Invalid refresh token", {
      code: "INVALID_REFRESH_TOKEN",
    });
  }

  const tokenHash = sha256Hex(refresh.trim());
  const ttlSeconds = Math.max(
    60,
    Math.trunc(options.ttlSeconds ?? DEFAULT_REFRESH_TTL_SECONDS),
  );
  const sessionTtlSeconds = Math.max(
    60,
    Math.trunc(options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS),
  );

  const client = await authPool.connect();
  let inTx = false;
  let destroyClient = false;

  type RotateOutcome =
    | {
        kind: "rotated";
        nextToken: string;
        userId: Id;
        sessionId: string;
        sessionToken: string;
      }
    | { kind: "reuse"; userId: Id }
    | { kind: "expired"; userId: Id }
    | { kind: "unknown" };

  let outcome: RotateOutcome;

  try {
    await client.query("BEGIN");
    inTx = true;

    // Step 1: Lock the parent refresh_families row FIRST (strict total lock order:
    // refresh_families -> refresh_tokens, matching all session/family revocation paths).
    const lockedFamilyRes = await client.query<{ family_id: string }>(
      `SELECT rf.id AS family_id
       FROM auth.refresh_tokens AS rt
       JOIN auth.refresh_families AS rf ON rf.id = rt.family_id
       WHERE rt.token_hash = $1::text
       FOR UPDATE OF rf`,
      [tokenHash],
    );

    const lockedFamilyId = lockedFamilyRes.rows[0]?.family_id;

    // Step 2: Under the exclusive family lock, take a fresh READ COMMITTED snapshot of
    // BOTH auth.refresh_tokens (FOR UPDATE) and auth.refresh_families so any concurrent
    // rotation that committed while we waited on rf is guaranteed to be visible in rt.used_at
    // (PostgreSQL EPQ only refreshes tables locked by FOR UPDATE, never unlocked join peers).
    const lockedRes = lockedFamilyId
      ? await client.query<{
          token_id: string;
          family_id: string;
          user_id: string;
          session_id: string;
          used_at: Date | string | null;
          revoked_at: Date | string | null;
          is_expired: boolean;
          family_revoked_at: Date | string | null;
          family_created_at: Date | string;
          family_ip: string | null;
          family_ua: string | null;
        }>(
          `SELECT rt.id AS token_id,
                  rt.family_id,
                  rt.user_id,
                  rt.session_id,
                  rt.used_at,
                  rt.revoked_at,
                  (rt.expires_at <= now()) AS is_expired,
                  rf.revoked_at AS family_revoked_at,
                  rf.created_at AS family_created_at,
                  rf.ip_address AS family_ip,
                  rf.user_agent AS family_ua
           FROM auth.refresh_tokens AS rt
           JOIN auth.refresh_families AS rf ON rf.id = rt.family_id
           WHERE rt.token_hash = $1::text
             AND rf.id = $2::uuid
           FOR UPDATE OF rt`,
          [tokenHash, lockedFamilyId],
        )
      : { rows: [] };

    const locked = lockedRes.rows[0];
    if (!locked) {
      await client.query("COMMIT");
      inTx = false;
      outcome = { kind: "unknown" };
    } else if (
      locked.used_at !== null ||
      locked.revoked_at !== null ||
      locked.family_revoked_at !== null
    ) {
      // REUSE DETECTED (or replay against an already-revoked family):
      // atomically revoke the entire family AND delete all auth.session rows tied to it!
      await client.query(
        `UPDATE auth.refresh_families
         SET revoked_at = COALESCE(revoked_at, now()),
             revoke_reason = COALESCE(revoke_reason, 'reuse_detected')
         WHERE id = $1::uuid`,
        [locked.family_id],
      );
      await client.query(
        `UPDATE auth.refresh_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE family_id = $1::uuid
           AND revoked_at IS NULL`,
        [locked.family_id],
      );
      await client.query(
        `DELETE FROM auth."session"
         WHERE "userId" = $1::uuid
           AND id::text IN (
             SELECT session_id FROM auth.refresh_families WHERE id = $2::uuid
             UNION
             SELECT session_id FROM auth.refresh_tokens WHERE family_id = $2::uuid
           )`,
        [locked.user_id, locked.family_id],
      );
      await client.query("COMMIT");
      inTx = false;
      outcome = { kind: "reuse", userId: locked.user_id };
    } else if (locked.is_expired) {
      await client.query(
        `UPDATE auth.refresh_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE id = $1::uuid`,
        [locked.token_id],
      );
      await client.query("COMMIT");
      inTx = false;
      outcome = { kind: "expired", userId: locked.user_id };
    } else {
      // Atomic single-use CAS on the refresh token (both parent family and token are locked FOR UPDATE)
      const casRes = await client.query<{ id: string }>(
        `UPDATE auth.refresh_tokens
         SET used_at = now()
         WHERE id = $1::uuid
           AND used_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > now()
         RETURNING id`,
        [locked.token_id],
      );

      if (casRes.rows.length !== 1) {
        // Defense in depth: if token expired on the DB clock between statements, mark expired;
        // otherwise treat as reuse and revoke the entire family + sessions cleanly.
        const postCheck = await client.query<{
          used_at: Date | string | null;
          revoked_at: Date | string | null;
          is_expired: boolean;
        }>(
          `SELECT used_at, revoked_at, (expires_at <= now()) AS is_expired
           FROM auth.refresh_tokens
           WHERE id = $1::uuid`,
          [locked.token_id],
        );
        const postRow = postCheck.rows[0];
        if (
          postRow &&
          postRow.used_at === null &&
          postRow.revoked_at === null &&
          postRow.is_expired
        ) {
          await client.query(
            `UPDATE auth.refresh_tokens
             SET revoked_at = COALESCE(revoked_at, now())
             WHERE id = $1::uuid`,
            [locked.token_id],
          );
          await client.query("COMMIT");
          inTx = false;
          outcome = { kind: "expired", userId: locked.user_id };
        } else {
          await client.query(
            `UPDATE auth.refresh_families
             SET revoked_at = COALESCE(revoked_at, now()),
                 revoke_reason = COALESCE(revoke_reason, 'reuse_detected')
             WHERE id = $1::uuid`,
            [locked.family_id],
          );
          await client.query(
            `UPDATE auth.refresh_tokens
             SET revoked_at = COALESCE(revoked_at, now())
             WHERE family_id = $1::uuid
               AND revoked_at IS NULL`,
            [locked.family_id],
          );
          await client.query(
            `DELETE FROM auth."session"
             WHERE "userId" = $1::uuid
               AND id::text IN (
                 SELECT session_id FROM auth.refresh_families WHERE id = $2::uuid
                 UNION
                 SELECT session_id FROM auth.refresh_tokens WHERE family_id = $2::uuid
               )`,
            [locked.user_id, locked.family_id],
          );
          await client.query("COMMIT");
          inTx = false;
          outcome = { kind: "reuse", userId: locked.user_id };
        }
      } else {
        const nextToken = generateOpaqueToken(REFRESH_TOKEN_PREFIX);
        const nextHash = sha256Hex(nextToken);
        const nextExpiresAt = new Date(
          Date.now() + ttlSeconds * 1000,
        ).toISOString();
        const nextSessionExpiresAt = new Date(
          Date.now() + sessionTtlSeconds * 1000,
        ).toISOString();

        // Extend the existing session row if still present; if Better Auth naturally pruned it
        // after Day-7 expiry (while rf.revoked_at IS NULL — never explicitly signed out/revoked!),
        // mint a fresh server-side session row bound to the same active family.
        const sessionUpdate = await client.query<{ id: string; token: string }>(
          `UPDATE auth."session"
           SET "expiresAt" = $1::timestamptz,
               "updatedAt" = now()
           WHERE id::text = $2::text
             AND "userId" = $3::uuid
           RETURNING id, token`,
          [nextSessionExpiresAt, locked.session_id, locked.user_id],
        );

        let activeSessionId: string;
        let activeSessionToken: string;

        if (sessionUpdate.rowCount === 1 && sessionUpdate.rows[0]) {
          activeSessionId = sessionUpdate.rows[0].id;
          activeSessionToken = sessionUpdate.rows[0].token;
        } else {
          const freshSessionToken = crypto.randomBytes(32).toString("base64url");
          // Preserve original authentication timestamp (rf.created_at), NEVER now(),
          // so Day-8 refresh renewal cannot bypass freshAgeSeconds re-authentication!
          const preservedCreatedAt = new Date(
            locked.family_created_at,
          ).toISOString();
          const createdSession = await client.query<{
            id: string;
            token: string;
          }>(
            `INSERT INTO auth."session" (
               "expiresAt", token, "createdAt", "updatedAt", "ipAddress", "userAgent", "userId"
             )
             VALUES ($1::timestamptz, $2::text, $3::timestamptz, now(), $4::text, $5::text, $6::uuid)
             RETURNING id, token`,
            [
              nextSessionExpiresAt,
              freshSessionToken,
              preservedCreatedAt,
              ip ?? locked.family_ip,
              userAgent ?? locked.family_ua,
              locked.user_id,
            ],
          );
          activeSessionId = createdSession.rows[0]!.id;
          activeSessionToken = createdSession.rows[0]!.token;

          await client.query(
            `UPDATE auth.refresh_families
             SET session_id = $1::text
             WHERE id = $2::uuid`,
            [activeSessionId, locked.family_id],
          );
        }

        const insertedRes = await client.query<{ id: string }>(
          `INSERT INTO auth.refresh_tokens (family_id, user_id, session_id, token_hash, expires_at)
           VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::timestamptz)
           RETURNING id`,
          [
            locked.family_id,
            locked.user_id,
            activeSessionId,
            nextHash,
            nextExpiresAt,
          ],
        );
        const nextTokenId = insertedRes.rows[0]!.id;

        await client.query(
          `UPDATE auth.refresh_tokens
           SET replaced_by_id = $1::uuid
           WHERE id = $2::uuid`,
          [nextTokenId, locked.token_id],
        );

        await client.query("COMMIT");
        inTx = false;
        outcome = {
          kind: "rotated",
          nextToken,
          userId: locked.user_id,
          sessionId: activeSessionId,
          sessionToken: activeSessionToken,
        };
      }
    }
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

  switch (outcome.kind) {
    case "rotated":
      await safeAudit(auditDb, {
        actor: outcome.userId,
        action: AUDIT_ACTIONS.AUTH_REFRESH_ROTATED,
        result: "success",
        ip,
        userAgent,
        at,
      });
      return {
        nextToken: outcome.nextToken,
        userId: outcome.userId,
        sessionId: outcome.sessionId,
        sessionToken: outcome.sessionToken,
      };

    case "reuse":
      await safeAudit(auditDb, {
        actor: outcome.userId,
        action: AUDIT_ACTIONS.AUTH_REFRESH_REUSE_DETECTED,
        result: "denied",
        ip,
        userAgent,
        at,
      });
      throw new UnauthorizedError(
        "Refresh token reuse detected; session family revoked",
        { code: "REFRESH_TOKEN_REUSE" },
      );

    case "expired":
      await safeAudit(auditDb, {
        actor: outcome.userId,
        action: AUDIT_ACTIONS.AUTH_REFRESH_DENIED,
        result: "denied",
        ip,
        userAgent,
        at,
      });
      throw new UnauthorizedError("Refresh token expired", {
        code: "REFRESH_TOKEN_EXPIRED",
      });

    case "unknown":
      await safeAudit(auditDb, {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_REFRESH_DENIED,
        result: "denied",
        ip,
        userAgent,
        at,
      });
      throw new UnauthorizedError("Invalid refresh token", {
        code: "INVALID_REFRESH_TOKEN",
      });
  }
}

export async function rotate(
  refresh: string,
  options: RotateOptions = {},
): Promise<string> {
  const rotated = await rotateInternal(refresh, options);
  return rotated.nextToken;
}

async function enforceAccountRateLimit(
  request: FastifyRequest,
  accessRuntime: AccessRuntime | null,
  bucketKey: string,
  actorUserId: Id | null,
): Promise<void> {
  if (!accessRuntime?.accountLimiter) return;
  const tagged = request as RateLimitTaggedRequest;
  tagged[ACCOUNT_RATE_KEY_SYMBOL] = bucketKey;
  const result = await accessRuntime.accountLimiter(request);
  if (!result.isAllowed && result.isExceeded) {
    const meta = extractRequestMeta(request);
    await safeAudit(
      accessRuntime.authRuntime.auditDb,
      {
        actor: actorUserId,
        action: AUDIT_ACTIONS.AUTH_RATE_LIMIT_EXCEEDED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new TooManyRequestsError(
      "Account rate limit exceeded. Please try again later.",
      {
        retryAfterSeconds: Math.max(1, result.ttlInSeconds),
      },
    );
  }
}

async function authorizePatInternal(
  request: FastifyRequest,
  requiredScopes: readonly string[],
  options: AuthorizeOptions,
  accessRuntime: AccessRuntime | null,
  authRuntime: AuthRuntime,
  authHeader: string,
): Promise<AuthorizedPatResult> {
  const meta = extractRequestMeta(request);
  if (options.requireSessionOnly) {
    throw new ForbiddenError(
      "This endpoint requires an interactive browser session",
      { code: "SESSION_REQUIRED" },
    );
  }

  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader);
  if (!bearerMatch?.[1]) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_PAT_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new UnauthorizedError("Invalid Authorization header format", {
      code: "INVALID_AUTHORIZATION",
    });
  }

  // If an explicit Origin header is sent (browser CORS probe), enforce strict trusted origin -> 403
  const originCheck = validateApiOrigin(request, authRuntime, {
    isCookieAuth: false,
  });
  if (!originCheck.ok) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(originCheck.reason, { code: "INVALID_ORIGIN" });
  }

  const tokenHash = sha256Hex(bearerMatch[1]);
  const patRes = await authRuntime.authPool.query<{
    id: string;
    user_id: string;
    workspace_id: string;
    scopes: string[];
    inbox_source: string | null;
    expires_at: Date | string;
    revoked_at: Date | string | null;
  }>(
    `SELECT id, user_id, workspace_id, scopes, inbox_source, expires_at, revoked_at
     FROM auth.personal_access_tokens
     WHERE token_hash = $1::text
     LIMIT 1`,
    [tokenHash],
  );

  const pat = patRes.rows[0];
  const patScopesRaw = pat && Array.isArray(pat.scopes) ? [...pat.scopes] : [];
  const isInboxPat =
    pat !== undefined &&
    (pat.inbox_source !== null || patScopesRaw.includes(INBOX_PAT_SCOPE));
  const requestsInboxScope = requiredScopes.includes(INBOX_PAT_SCOPE);
  const deniedAuditAction =
    isInboxPat || requestsInboxScope
      ? AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED
      : AUDIT_ACTIONS.AUTH_PAT_DENIED;
  const scopeDeniedAuditAction =
    isInboxPat || requestsInboxScope
      ? AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED
      : AUDIT_ACTIONS.AUTH_SCOPE_DENIED;

  if (
    !pat ||
    pat.revoked_at !== null ||
    new Date(pat.expires_at).getTime() <= Date.now()
  ) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: pat && isUuid(pat.user_id) ? pat.user_id : null,
        action: deniedAuditAction,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new UnauthorizedError(
      "Invalid, revoked, or expired personal access token",
      { code: "INVALID_PAT" },
    );
  }

  if (
    isInboxPat &&
    requestsInboxScope &&
    accessRuntime?.inboxRateLimit.enabled
  ) {
    await enforceInboxActorRateLimit(
      request,
      {
        patId: pat.id,
        userId: pat.user_id,
      },
      accessRuntime,
    );
  } else {
    await enforceAccountRateLimit(
      request,
      accessRuntime,
      `acct:${pat.user_id}`,
      pat.user_id,
    );
  }

  const requestedWorkspaceId =
    options.workspaceId ??
    getHeaderSingle(request.headers["x-workspace-id"])?.trim();
  if (
    requestedWorkspaceId &&
    requestedWorkspaceId !== pat.workspace_id
  ) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: pat.user_id,
        action: scopeDeniedAuditAction,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(
      "Personal access token is bound to a different workspace",
      { code: "WORKSPACE_MISMATCH" },
    );
  }

  // Resolve LIVE active workspace membership, role & epoch (never cached on PAT!)
  const resolved = await resolveMembershipWithEpoch(
    pat.user_id,
    pat.workspace_id,
    authRuntime.bootstrapDb,
  );
  const requestedEpoch = parseRequestedEpochHeader(request);
  if (requestedEpoch !== null && resolved.epoch !== requestedEpoch) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: resolved.ctx.user_id,
        action: scopeDeniedAuditAction,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError("Workspace membership epoch has changed", {
      code: "MEMBERSHIP_EPOCH_CHANGED",
    });
  }
  const ctx = resolved.ctx;

  // Strict Inbox PAT isolation: write:inbox PATs can ONLY authorize sole write:inbox
  // with a valid non-empty inbox_source, and regular PATs can NEVER authorize write:inbox.
  const requiresOnlyInboxScope =
    requiredScopes.length === 1 && requiredScopes[0] === INBOX_PAT_SCOPE;
  const inboxIsolationFailed =
    (isInboxPat &&
      (!requiresOnlyInboxScope ||
        pat.inbox_source === null ||
        !isValidInboxSource(pat.inbox_source) ||
        patScopesRaw.length !== 1 ||
        patScopesRaw[0] !== INBOX_PAT_SCOPE)) ||
    (!isInboxPat && requestsInboxScope);

  // Effective permissions = PAT scopes ∩ live role permissions (every required scope must pass)
  const patScopes = patScopesRaw;
  const hasPatScope = requiredScopes.every((reqScope) =>
    patScopes.includes(reqScope),
  );
  const hasRoleScope = requiredScopes.every((reqScope) =>
    roleAllowsScope(ctx.role, reqScope),
  );
  if (inboxIsolationFailed || !hasPatScope || !hasRoleScope) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: ctx.user_id,
        action: scopeDeniedAuditAction,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(
      "Insufficient permissions for requested scope",
      { code: "INSUFFICIENT_SCOPE" },
    );
  }

  // Best-effort last_used_at stamp
  await authRuntime.authPool
    .query(
      "UPDATE auth.personal_access_tokens SET last_used_at = now() WHERE id = $1::uuid",
      [pat.id],
    )
    .catch(() => undefined);

  return {
    ctx,
    patId: pat.id,
    patScopes,
    inboxSource: pat.inbox_source,
    epoch: resolved.epoch,
  };
}

/**
 * Strictly authenticates a Personal Access Token (PAT) via `Authorization: Bearer <pat>`
 * ONLY — rejecting cookie-only browser sessions (`403 PAT_REQUIRED`) and unauthenticated
 * requests (`401 UNAUTHORIZED`). Enforces SHA-256 hash verification, expiry, revocation,
 * live workspace membership & epoch, and `PAT scopes ∩ live role permissions`.
 */
export async function authorizePat(
  request: FastifyRequest,
  scope: string,
  options: Omit<AuthorizeOptions, "requireSessionOnly" | "requirePatOnly"> = {},
): Promise<AuthorizedPatResult> {
  const requiredScopes: string[] = [];
  for (const candidate of [scope, ...(options.additionalScopes ?? [])]) {
    if (!isValidScope(candidate)) {
      throw new ForbiddenError("Invalid authorization scope", {
        code: "INVALID_SCOPE",
      });
    }
    if (!requiredScopes.includes(candidate)) {
      requiredScopes.push(candidate);
    }
  }

  const accessRuntime =
    accessRuntimeByServer.get(request.server) ?? defaultAccessRuntime;
  const authRuntime =
    accessRuntime?.authRuntime ?? getAuthRuntime(request.server);
  if (!authRuntime) {
    throw new UnauthorizedError("Authentication is not configured", {
      code: "AUTH_NOT_CONFIGURED",
    });
  }

  const meta = extractRequestMeta(request);
  const authHeader = getHeaderSingle(request.headers.authorization)?.trim();
  if (!authHeader || authHeader.length === 0) {
    const cookieHeader = getHeaderSingle(request.headers.cookie)?.trim();
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_PAT_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    if (cookieHeader && cookieHeader.length > 0) {
      throw new ForbiddenError(
        "This endpoint requires a scoped Personal Access Token (Authorization: Bearer)",
        { code: "PAT_REQUIRED" },
      );
    }
    throw new UnauthorizedError(
      "Bearer personal access token required",
      { code: "UNAUTHORIZED" },
    );
  }

  return authorizePatInternal(
    request,
    requiredScopes,
    { ...options, requirePatOnly: true },
    accessRuntime,
    authRuntime,
    authHeader,
  );
}

/**
 * Re-verifies an already-authenticated `write:inbox` PAT against `auth.personal_access_tokens`
 * inside the write transaction AFTER advisory locks are acquired, closing the concurrent
 * revocation / expiry window while keeping `authPool` strictly encapsulated in `access.ts`.
 */
export async function assertInboxPatActive(
  server: FastifyInstance | undefined,
  params: {
    readonly patId: Id;
    readonly workspaceId: Id;
    readonly userId: Id;
    readonly source: string;
  },
): Promise<void> {
  const accessRuntime =
    (server ? accessRuntimeByServer.get(server) : undefined) ??
    defaultAccessRuntime;
  const authRuntime =
    accessRuntime?.authRuntime ?? (server ? getAuthRuntime(server) : null);
  if (!authRuntime) {
    if (server) {
      throw new UnauthorizedError("Authentication is not configured", {
        code: "AUTH_NOT_CONFIGURED",
      });
    }
    return;
  }

  const patRes = await authRuntime.authPool.query<{
    id: string;
    scopes: string[];
    inbox_source: string | null;
    expires_at: Date | string;
    revoked_at: Date | string | null;
  }>(
    `SELECT id, scopes, inbox_source, expires_at, revoked_at
     FROM auth.personal_access_tokens
     WHERE id = $1::uuid
       AND workspace_id = $2::uuid
       AND user_id = $3::uuid
     LIMIT 1`,
    [params.patId, params.workspaceId, params.userId],
  );
  const pat = patRes.rows[0];
  if (
    !pat ||
    pat.revoked_at !== null ||
    new Date(pat.expires_at).getTime() <= Date.now()
  ) {
    throw new UnauthorizedError(
      "Invalid, revoked, or expired personal access token",
      { code: "INVALID_PAT" },
    );
  }
  const scopes = Array.isArray(pat.scopes) ? pat.scopes : [];
  if (
    pat.inbox_source !== params.source ||
    scopes.length !== 1 ||
    scopes[0] !== INBOX_PAT_SCOPE
  ) {
    throw new ForbiddenError(
      "Insufficient permissions for inbox ingestion",
      { code: "INSUFFICIENT_SCOPE" },
    );
  }
}

/**
 * Re-verifies an already-authenticated `read:finance` PAT against
 * `auth.personal_access_tokens` immediately before executing a read-only MCP
 * report tool, ensuring revoked/expired PATs or Inbox (`write:inbox`) PATs
 * fail closed even if revoked concurrently after initial request authentication.
 */
export async function assertReadFinancePatActive(
  server: FastifyInstance | undefined,
  params: {
    readonly patId: Id;
    readonly workspaceId: Id;
    readonly userId: Id;
  },
): Promise<void> {
  const accessRuntime =
    (server ? accessRuntimeByServer.get(server) : undefined) ??
    defaultAccessRuntime;
  const authRuntime =
    accessRuntime?.authRuntime ?? (server ? getAuthRuntime(server) : null);
  if (!authRuntime) {
    if (server) {
      throw new UnauthorizedError("Authentication is not configured", {
        code: "AUTH_NOT_CONFIGURED",
      });
    }
    return;
  }

  const patRes = await authRuntime.authPool.query<{
    id: string;
    scopes: string[];
    inbox_source: string | null;
    expires_at: Date | string;
    revoked_at: Date | string | null;
  }>(
    `SELECT id, scopes, inbox_source, expires_at, revoked_at
     FROM auth.personal_access_tokens
     WHERE id = $1::uuid
       AND workspace_id = $2::uuid
       AND user_id = $3::uuid
     LIMIT 1`,
    [params.patId, params.workspaceId, params.userId],
  );
  const pat = patRes.rows[0];
  if (
    !pat ||
    pat.revoked_at !== null ||
    new Date(pat.expires_at).getTime() <= Date.now()
  ) {
    throw new UnauthorizedError(
      "Invalid, revoked, or expired personal access token",
      { code: "INVALID_PAT" },
    );
  }
  const scopes = Array.isArray(pat.scopes) ? pat.scopes : [];
  if (
    pat.inbox_source !== null ||
    scopes.includes(INBOX_PAT_SCOPE) ||
    !scopes.includes("read:finance")
  ) {
    throw new ForbiddenError(
      "Insufficient permissions for read-only financial MCP tools",
      { code: "INSUFFICIENT_SCOPE" },
    );
  }
}

/**
 * Account-scoped interactive session authenticator (WITHOUT requiring an active
 * workspace membership). Used by `DELETE /api/v1/account` so an invited-only
 * member who has been removed from their last household can still self-delete.
 * Rejects PAT Bearer tokens (`403 SESSION_REQUIRED`), validates Origin/Referer,
 * authenticates the Better Auth session (`401`), enforces per-account rate
 * limiting, and verifies the double-submit session-bound CSRF token on mutating
 * methods.
 */
export async function authorizeAccountSession(
  request: FastifyRequest,
): Promise<{ readonly userId: Id }> {
  const accessRuntime =
    accessRuntimeByServer.get(request.server) ?? defaultAccessRuntime;
  const authRuntime =
    accessRuntime?.authRuntime ?? getAuthRuntime(request.server);
  if (!authRuntime) {
    throw new UnauthorizedError("Authentication is not configured", {
      code: "AUTH_NOT_CONFIGURED",
    });
  }

  const meta = extractRequestMeta(request);
  const authHeader = getHeaderSingle(request.headers.authorization)?.trim();
  if (authHeader !== undefined && authHeader.length > 0) {
    throw new ForbiddenError(
      "This endpoint requires an interactive browser session",
      { code: "SESSION_REQUIRED" },
    );
  }

  const originCheck = validateApiOrigin(request, authRuntime, {
    isCookieAuth: true,
  });
  if (!originCheck.ok) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(originCheck.reason, { code: "INVALID_ORIGIN" });
  }

  const userId = await authenticate(request);

  await enforceAccountRateLimit(
    request,
    accessRuntime,
    `acct:${userId}`,
    userId,
  );

  if (MUTATING_METHODS.has(request.method)) {
    const activeSession = await getSessionFromRequest(request, authRuntime);
    if (!activeSession) {
      throw new UnauthorizedError("Valid authenticated session required", {
        code: "UNAUTHORIZED",
      });
    }

    const cookies = parseCookies(getHeaderSingle(request.headers.cookie));
    const csrfCookie = cookies.get(CSRF_COOKIE_NAME) ?? "";
    const csrfHeader =
      getHeaderSingle(request.headers["x-csrf-token"])?.trim() ?? "";

    const csrfValid =
      csrfCookie.length > 0 &&
      csrfHeader.length > 0 &&
      timingSafeStringEqual(csrfCookie, csrfHeader) &&
      verifyCsrfToken(
        csrfHeader,
        activeSession.session.id,
        authRuntime.csrfSecret,
      );

    if (!csrfValid) {
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: userId,
          action: AUDIT_ACTIONS.AUTH_CSRF_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      throw new ForbiddenError("Invalid or missing CSRF token", {
        code: "INVALID_CSRF_TOKEN",
      });
    }
  }

  return { userId };
}

export async function authorize(
  request: FastifyRequest,
  scope: string,
  options: AuthorizeOptions = {},
): Promise<Ctx> {
  if (options.requirePatOnly) {
    const patResult = await authorizePat(request, scope, options);
    return patResult.ctx;
  }

  const requiredScopes: string[] = [];
  for (const candidate of [scope, ...(options.additionalScopes ?? [])]) {
    if (!isValidScope(candidate)) {
      throw new ForbiddenError("Invalid authorization scope", {
        code: "INVALID_SCOPE",
      });
    }
    if (!requiredScopes.includes(candidate)) {
      requiredScopes.push(candidate);
    }
  }

  const accessRuntime =
    accessRuntimeByServer.get(request.server) ?? defaultAccessRuntime;
  const authRuntime =
    accessRuntime?.authRuntime ?? getAuthRuntime(request.server);
  if (!authRuntime) {
    throw new UnauthorizedError("Authentication is not configured", {
      code: "AUTH_NOT_CONFIGURED",
    });
  }

  const meta = extractRequestMeta(request);
  const authHeader = getHeaderSingle(request.headers.authorization)?.trim();

  // 1. Personal Access Token (PAT) Bearer path
  if (authHeader !== undefined && authHeader.length > 0) {
    const patResult = await authorizePatInternal(
      request,
      requiredScopes,
      options,
      accessRuntime,
      authRuntime,
      authHeader,
    );
    return patResult.ctx;
  }

  // 2. Session Cookie path
  // Dedicated write:inbox scope MUST NEVER fall back to cookie sessions
  if (requiredScopes.includes(INBOX_PAT_SCOPE)) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(
      "Scope 'write:inbox' requires a dedicated Inbox Personal Access Token (Authorization: Bearer)",
      { code: "PAT_REQUIRED" },
    );
  }

  // Enforce strict Origin/Referer validation BEFORE authenticate() so API routes return 403 on bad Origin
  const originCheck = validateApiOrigin(request, authRuntime, {
    isCookieAuth: true,
  });
  if (!originCheck.ok) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(originCheck.reason, { code: "INVALID_ORIGIN" });
  }

  // Consume authenticate(request) from M1-05 for server-side session verification (401 on invalid/revoked)
  const userId = await authenticate(request);

  await enforceAccountRateLimit(
    request,
    accessRuntime,
    `acct:${userId}`,
    userId,
  );

  // Enforce CSRF double-submit + session-bound HMAC verification on mutating HTTP methods
  if (MUTATING_METHODS.has(request.method)) {
    const activeSession = await getSessionFromRequest(request, authRuntime);
    if (!activeSession) {
      throw new UnauthorizedError("Valid authenticated session required", {
        code: "UNAUTHORIZED",
      });
    }

    const cookies = parseCookies(getHeaderSingle(request.headers.cookie));
    const csrfCookie = cookies.get(CSRF_COOKIE_NAME) ?? "";
    const csrfHeader =
      getHeaderSingle(request.headers["x-csrf-token"])?.trim() ?? "";

    const csrfValid =
      csrfCookie.length > 0 &&
      csrfHeader.length > 0 &&
      timingSafeStringEqual(csrfCookie, csrfHeader) &&
      verifyCsrfToken(csrfHeader, activeSession.session.id, authRuntime.csrfSecret);

    if (!csrfValid) {
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: userId,
          action: AUDIT_ACTIONS.AUTH_CSRF_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      throw new ForbiddenError("Invalid or missing CSRF token", {
        code: "INVALID_CSRF_TOKEN",
      });
    }
  }

  // Resolve workspace context LIVE from server-side membership (client NEVER supplies role!)
  const headerWorkspaceId =
    options.workspaceId ??
    getHeaderSingle(request.headers["x-workspace-id"])?.trim();
  const requestCookies = parseCookies(getHeaderSingle(request.headers.cookie));
  const cookieWorkspaceId = requestCookies.get(WORKSPACE_COOKIE_NAME)?.trim();
  const requestedWorkspaceId =
    headerWorkspaceId || cookieWorkspaceId || undefined;
  const workspaceFromCookieOnly =
    !headerWorkspaceId && Boolean(cookieWorkspaceId);

  let resolved: ResolvedMembership;
  if (requestedWorkspaceId) {
    if (!isUuid(requestedWorkspaceId)) {
      if (
        workspaceFromCookieOnly &&
        options.allowFallbackToDefaultOnStaleCookie
      ) {
        resolved = await resolveDefaultMembershipWithEpoch(
          userId,
          authRuntime.bootstrapDb,
        );
      } else {
        throw new ForbiddenError("Invalid workspace identifier", {
          code: "INVALID_WORKSPACE",
        });
      }
    } else {
      try {
        resolved = await resolveMembershipWithEpoch(
          userId,
          requestedWorkspaceId,
          authRuntime.bootstrapDb,
        );
      } catch (err) {
        if (
          err instanceof ForbiddenError &&
          workspaceFromCookieOnly &&
          options.allowFallbackToDefaultOnStaleCookie
        ) {
          resolved = await resolveDefaultMembershipWithEpoch(
            userId,
            authRuntime.bootstrapDb,
          );
        } else {
          throw err;
        }
      }
    }
  } else {
    resolved = await resolveDefaultMembershipWithEpoch(
      userId,
      authRuntime.bootstrapDb,
    );
  }

  const requestedEpoch = parseRequestedEpochHeader(request);
  if (requestedEpoch !== null && resolved.epoch !== requestedEpoch) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: resolved.ctx.user_id,
        action: AUDIT_ACTIONS.AUTH_SCOPE_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError("Workspace membership epoch has changed", {
      code: "MEMBERSHIP_EPOCH_CHANGED",
    });
  }

  const ctx = resolved.ctx;

  if (!requiredScopes.every((reqScope) => roleAllowsScope(ctx.role, reqScope))) {
    await safeAudit(
      authRuntime.auditDb,
      {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.AUTH_SCOPE_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError("Insufficient workspace role for requested scope", {
      code: "INSUFFICIENT_SCOPE",
    });
  }

  return ctx;
}

export async function setupAccessControl(
  app: FastifyInstance,
  authRuntime: AuthRuntime,
  rateLimitOptions: AccessRateLimitOptions | false = {},
  inboxRateLimitOptions?: InboxRateLimitOptions | false,
): Promise<AccessRuntime> {
  const rateLimitEnabled =
    rateLimitOptions !== false && rateLimitOptions.enabled !== false;
  const inboxRateLimit = resolveInboxRateLimitConfig(
    rateLimitOptions,
    inboxRateLimitOptions,
  );

  let accountLimiter: AccountLimiterFn | null = null;

  if (rateLimitEnabled) {
    const ipMax = Math.max(
      1,
      Math.trunc(rateLimitOptions.ipMax ?? DEFAULT_IP_RATE_LIMIT_MAX),
    );
    const ipTimeWindowMs = Math.max(
      1000,
      Math.trunc(
        rateLimitOptions.ipTimeWindowMs ?? DEFAULT_IP_RATE_LIMIT_WINDOW_MS,
      ),
    );
    const accountMax = Math.max(
      1,
      Math.trunc(
        rateLimitOptions.accountMax ?? DEFAULT_ACCOUNT_RATE_LIMIT_MAX,
      ),
    );
    const accountTimeWindowMs = Math.max(
      1000,
      Math.trunc(
        rateLimitOptions.accountTimeWindowMs ??
          DEFAULT_ACCOUNT_RATE_LIMIT_WINDOW_MS,
      ),
    );

    const PgStore = createPgRateLimitStoreClass(authRuntime.authPool);

    await app.register(fastifyRateLimit, {
      global: true,
      max: ipMax,
      timeWindow: ipTimeWindowMs,
      store: PgStore,
      keyGenerator: (req) => `ip:${normalizeIP(req.ip)}`,
      allowList: (req) =>
        !isApiPath(req.url) ||
        (inboxRateLimit.enabled &&
          req.method === "POST" &&
          isInboxWebhookPath(req.url)),
      errorResponseBuilder: (_req, context) =>
        new TooManyRequestsError(
          `Rate limit exceeded, retry in ${context.after}`,
          { retryAfterSeconds: Math.max(1, Math.ceil(context.ttl / 1000)) },
        ),
      onExceeded: (req) => {
        const meta = extractRequestMeta(req);
        void safeAudit(
          authRuntime.auditDb,
          {
            actor: null,
            action: AUDIT_ACTIONS.AUTH_RATE_LIMIT_EXCEEDED,
            result: "denied",
            ...meta,
          },
          req.log,
        );
      },
    });

    accountLimiter = app.createRateLimit({
      store: PgStore,
      max: accountMax,
      timeWindow: accountTimeWindowMs,
      allowList: [],
      keyGenerator: (req) => {
        const tagged = req as RateLimitTaggedRequest;
        return tagged[ACCOUNT_RATE_KEY_SYMBOL] ?? `acct:ip:${req.ip}`;
      },
    });
  }

  let runtimeRef: AccessRuntime | null = null;

  const authLifecycleHooks: AuthSessionLifecycleHooks = {
    async onBeforeSignIn({ request, email }) {
      if (!email || !email.trim()) return;
      const normalizedEmail = email.trim().toLowerCase();
      await enforceAccountRateLimit(
        request,
        runtimeRef,
        `acct_email:${sha256Hex(normalizedEmail)}`,
        null,
      );
    },
    async onBeforeEmailAction({ request, action, email }) {
      if (!email || !email.trim()) return;
      const normalizedEmail = email.trim().toLowerCase();
      await enforceAccountRateLimit(
        request,
        runtimeRef,
        `acct_${action}:${sha256Hex(normalizedEmail)}`,
        null,
      );
    },
    async onBeforeMfaVerify({ request, userId }) {
      if (!userId) return;
      await enforceAccountRateLimit(
        request,
        runtimeRef,
        `acct_mfa:${userId}`,
        userId,
      );
    },
    async onSessionCreated({ request, reply, sessionId, userId, ip, userAgent }) {
      const issued = await issueRefreshToken(
        {
          userId,
          sessionId,
          ip,
          userAgent,
          ttlSeconds: DEFAULT_REFRESH_TTL_SECONDS,
        },
        { authPool: authRuntime.authPool },
      );
      const secure = isRequestSecure(request, authRuntime);
      appendSetCookie(
        reply,
        formatRefreshSetCookie(issued.token, {
          secure,
          maxAgeSeconds: DEFAULT_REFRESH_TTL_SECONDS,
        }),
      );
      const csrfToken = createCsrfToken(sessionId, authRuntime.csrfSecret);
      appendSetCookie(
        reply,
        formatCsrfSetCookie(csrfToken, {
          secure,
          maxAgeSeconds: DEFAULT_REFRESH_TTL_SECONDS,
        }),
      );
      appendSetCookie(
        reply,
        formatWorkspaceSetCookie("", { secure, maxAgeSeconds: 0 }),
      );
    },
    async onSessionSignedOut({
      request,
      reply,
      sessionId,
      userId,
      refreshToken,
    }) {
      if (sessionId && userId) {
        await revokeRefreshFamiliesForSession(
          sessionId,
          userId,
          "sign_out",
          authRuntime.authPool,
        );
      }
      if (refreshToken) {
        await revokeRefreshFamilyByToken(
          refreshToken,
          "sign_out",
          authRuntime.authPool,
        );
      }
      const secure = isRequestSecure(request, authRuntime);
      appendSetCookie(
        reply,
        formatRefreshSetCookie("", { secure, maxAgeSeconds: 0 }),
      );
      appendSetCookie(
        reply,
        formatCsrfSetCookie("", { secure, maxAgeSeconds: 0 }),
      );
      appendSetCookie(
        reply,
        formatWorkspaceSetCookie("", { secure, maxAgeSeconds: 0 }),
      );
    },
    async onSessionsRevoked({
      request,
      reply,
      userId,
      currentSessionId,
      mode,
      reason,
    }) {
      const { revokedCurrent } = await revokeRefreshFamiliesForUser({
        userId,
        currentSessionId,
        mode,
        reason,
        authPool: authRuntime.authPool,
      });
      if (revokedCurrent) {
        const secure = isRequestSecure(request, authRuntime);
        appendSetCookie(
          reply,
          formatRefreshSetCookie("", { secure, maxAgeSeconds: 0 }),
        );
        appendSetCookie(
          reply,
          formatCsrfSetCookie("", { secure, maxAgeSeconds: 0 }),
        );
        appendSetCookie(
          reply,
          formatWorkspaceSetCookie("", { secure, maxAgeSeconds: 0 }),
        );
      }
    },
  };

  const accessRuntime: AccessRuntime = {
    authRuntime,
    accountLimiter,
    inboxRateLimit,
    authLifecycleHooks,
  };
  runtimeRef = accessRuntime;
  accessRuntimeByServer.set(app, accessRuntime);
  defaultAccessRuntime = accessRuntime;

  app.addHook("onClose", async () => {
    if (defaultAccessRuntime === accessRuntime) {
      defaultAccessRuntime = null;
    }
  });

  return accessRuntime;
}

export function registerAccessRoutes(
  app: FastifyInstance,
  accessRuntime: AccessRuntime,
): void {
  const { authRuntime } = accessRuntime;

  // 1. CSRF synchronizer/double-submit token issuer (session-bound HMAC; stable across tabs!)
  app.get("/api/security/csrf", async (request, reply) => {
    const originCheck = validateApiOrigin(request, authRuntime, {
      isCookieAuth: true,
    });
    if (!originCheck.ok) {
      throw new ForbiddenError(originCheck.reason, { code: "INVALID_ORIGIN" });
    }

    const session = await getSessionFromRequest(request, authRuntime);
    if (!session) {
      throw new UnauthorizedError("Valid authenticated session required", {
        code: "UNAUTHORIZED",
      });
    }

    const cookies = parseCookies(getHeaderSingle(request.headers.cookie));
    const existingCsrf = cookies.get(CSRF_COOKIE_NAME);
    const csrfToken =
      existingCsrf &&
      verifyCsrfToken(existingCsrf, session.session.id, authRuntime.csrfSecret)
        ? existingCsrf
        : createCsrfToken(session.session.id, authRuntime.csrfSecret);

    const secure = isRequestSecure(request, authRuntime);
    appendSetCookie(
      reply,
      formatCsrfSetCookie(csrfToken, {
        secure,
        maxAgeSeconds: DEFAULT_REFRESH_TTL_SECONDS,
      }),
    );

    return reply.code(200).send({ csrfToken });
  });

  // 2. Atomic single-use refresh token rotation endpoint (static route takes precedence over /api/auth/*)
  app.post("/api/auth/refresh", async (request, reply) => {
    const meta = extractRequestMeta(request);
    const cookies = parseCookies(getHeaderSingle(request.headers.cookie));
    const refreshFromCookie = cookies.get(REFRESH_COOKIE_NAME);
    const body = request.body as { refreshToken?: unknown } | undefined;
    const refreshFromBody =
      typeof body?.refreshToken === "string" && body.refreshToken.trim().length > 0
        ? body.refreshToken.trim()
        : undefined;
    const usingCookie = refreshFromCookie !== undefined;
    const refreshToken = refreshFromCookie ?? refreshFromBody ?? "";

    const originCheck = validateApiOrigin(request, authRuntime, {
      isCookieAuth: usingCookie,
    });
    if (!originCheck.ok) {
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: null,
          action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      throw new ForbiddenError(originCheck.reason, { code: "INVALID_ORIGIN" });
    }

    const activeSession = await getSessionFromRequest(request, authRuntime);
    let tokenMeta: { user_id: string; session_id: string } | null = null;
    if (refreshToken.trim().length > 0) {
      const tokenLookup = await authRuntime.authPool.query<{
        user_id: string;
        session_id: string;
      }>(
        "SELECT user_id, session_id FROM auth.refresh_tokens WHERE token_hash = $1::text LIMIT 1",
        [sha256Hex(refreshToken.trim())],
      );
      tokenMeta = tokenLookup.rows[0] ?? null;
    }

    const rateUserId =
      activeSession?.user.id ??
      (tokenMeta && isUuid(tokenMeta.user_id) ? tokenMeta.user_id : null);
    if (rateUserId) {
      await enforceAccountRateLimit(
        request,
        accessRuntime,
        `acct:${rateUserId}`,
        rateUserId,
      );
    }

    // Cross-session mismatch guard: if an active session cookie IS present, it MUST match
    // the refresh token's session_id (prevents Session A from rotating Session B or desyncing cookies)
    if (
      activeSession &&
      (!tokenMeta || activeSession.session.id !== tokenMeta.session_id)
    ) {
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: activeSession.user.id,
          action: AUDIT_ACTIONS.AUTH_CSRF_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      throw new ForbiddenError(
        "Refresh token does not match the active session",
        { code: "SESSION_MISMATCH" },
      );
    }

    if (usingCookie) {
      const csrfCookie = cookies.get(CSRF_COOKIE_NAME) ?? "";
      const csrfHeader =
        getHeaderSingle(request.headers["x-csrf-token"])?.trim() ?? "";
      // Bind CSRF verification strictly to tokenMeta.session_id (fail closed -> zero existence oracle)
      const expectedSessionId = tokenMeta?.session_id ?? null;

      const csrfMatches =
        csrfCookie.length > 0 &&
        csrfHeader.length > 0 &&
        timingSafeStringEqual(csrfCookie, csrfHeader) &&
        expectedSessionId !== null &&
        verifyCsrfToken(
          csrfHeader,
          expectedSessionId,
          authRuntime.csrfSecret,
        );

      if (!csrfMatches) {
        await safeAudit(
          authRuntime.auditDb,
          {
            actor: rateUserId,
            action: AUDIT_ACTIONS.AUTH_CSRF_DENIED,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        throw new ForbiddenError("Invalid or missing CSRF token", {
          code: "INVALID_CSRF_TOKEN",
        });
      }
    }

    const secure = isRequestSecure(request, authRuntime);
    try {
      const rotated = await rotateInternal(refreshToken, {
        authPool: authRuntime.authPool,
        auditDb: authRuntime.auditDb,
        ip: meta.ip,
        userAgent: meta.userAgent,
      });

      appendSetCookie(
        reply,
        formatRefreshSetCookie(rotated.nextToken, {
          secure,
          maxAgeSeconds: DEFAULT_REFRESH_TTL_SECONDS,
        }),
      );

      // Emit authoritative server-signed Better Auth session cookie under the authoritative name
      // (never reflect unvalidated client-supplied session cookies!)
      const signedSessionValue = authRuntime.signSessionTokenCookieValue(
        rotated.sessionToken,
      );
      appendSetCookie(
        reply,
        formatSessionSetCookie(
          authRuntime.sessionCookieName,
          signedSessionValue,
          {
            secure,
            maxAgeSeconds: DEFAULT_SESSION_TTL_SECONDS,
          },
        ),
      );

      // Emit matching 30-day CSRF cookie bound to rotated.sessionId (preserving valid existing token when sessionId unchanged)
      const existingCsrf = cookies.get(CSRF_COOKIE_NAME);
      const csrfToken =
        existingCsrf &&
        verifyCsrfToken(existingCsrf, rotated.sessionId, authRuntime.csrfSecret)
          ? existingCsrf
          : createCsrfToken(rotated.sessionId, authRuntime.csrfSecret);
      appendSetCookie(
        reply,
        formatCsrfSetCookie(csrfToken, {
          secure,
          maxAgeSeconds: DEFAULT_REFRESH_TTL_SECONDS,
        }),
      );

      return reply.code(200).send({ ok: true });
    } catch (err) {
      // Clear stale/compromised refresh cookie on failure
      appendSetCookie(
        reply,
        formatRefreshSetCookie("", { secure, maxAgeSeconds: 0 }),
      );
      throw err;
    }
  });

  // 3. Active device sessions list
  app.get("/api/security/sessions", async (request, reply) => {
    const ctx = await authorize(request, "read:security", {
      requireSessionOnly: true,
    });
    const currentSession = await getSessionFromRequest(request, authRuntime);

    const rowsRes = await authRuntime.authPool.query<{
      id: string;
      ip_address: string | null;
      user_agent: string | null;
      created_at: Date | string;
      updated_at: Date | string;
      expires_at: Date | string;
      has_refresh_family: boolean;
    }>(
      `SELECT
         s.id,
         s."ipAddress" AS ip_address,
         s."userAgent" AS user_agent,
         s."createdAt" AS created_at,
         s."updatedAt" AS updated_at,
         s."expiresAt" AS expires_at,
         EXISTS (
           SELECT 1
           FROM auth.refresh_families AS rf
           WHERE rf.user_id = s."userId"
             AND rf.session_id = s.id::text
             AND rf.revoked_at IS NULL
         ) AS has_refresh_family
       FROM auth."session" AS s
       WHERE s."userId" = $1::uuid
         AND s."expiresAt" > now()
       ORDER BY s."updatedAt" DESC`,
      [ctx.user_id],
    );

    return reply.code(200).send({
      sessions: rowsRes.rows.map((row) => ({
        id: row.id,
        ipAddress: row.ip_address,
        userAgent: row.user_agent,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
        current: currentSession?.session.id === row.id,
        hasRefreshFamily: Boolean(row.has_refresh_family),
      })),
    });
  });

  // 4. Revoke a specific device session (+ its entire refresh family) in one atomic transaction
  // Any active role (including viewer) may revoke their own device sessions
  app.delete<{ Params: { id: string } }>(
    "/api/security/sessions/:id",
    async (request, reply) => {
      const ctx = await authorize(request, "read:security", {
        requireSessionOnly: true,
      });
      const meta = extractRequestMeta(request);
      const targetSessionId = request.params.id;
      if (!isUuid(targetSessionId)) {
        return reply
          .code(400)
          .send({ error: "Invalid session id", code: "INVALID_SESSION_ID" });
      }

      const client = await authRuntime.authPool.connect();
      let inTx = false;
      let destroyClient = false;
      let deletedCount = 0;
      try {
        await client.query("BEGIN");
        inTx = true;

        // Lock and revoke parent refresh families FIRST (same lock order as rotate()), then delete session
        await revokeRefreshFamiliesForSessionInTx(
          client,
          targetSessionId,
          ctx.user_id,
          "device_revoked",
        );

        const deleted = await client.query<{ id: string }>(
          'DELETE FROM auth."session" WHERE id = $1::uuid AND "userId" = $2::uuid RETURNING id',
          [targetSessionId, ctx.user_id],
        );
        deletedCount = deleted.rows.length;

        if (deletedCount === 0) {
          await client.query("ROLLBACK");
          inTx = false;
        } else {
          await client.query("COMMIT");
          inTx = false;
        }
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

      if (deletedCount === 0) {
        return reply
          .code(404)
          .send({ error: "Session not found", code: "SESSION_NOT_FOUND" });
      }

      await safeAudit(
        authRuntime.auditDb,
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.AUTH_SESSION_REVOKE,
          result: "success",
          ...meta,
        },
        request.log,
      );

      return reply.code(200).send({
        ok: true,
        revokedSessionId: targetSessionId,
      });
    },
  );

  // 5. List Personal Access Tokens for current user & workspace (never exposes token_hash)
  app.get("/api/security/tokens", async (request, reply) => {
    const ctx = await authorize(request, "read:security", {
      requireSessionOnly: true,
    });

    const res = await authRuntime.authPool.query<{
      id: string;
      name: string;
      token_prefix: string;
      workspace_id: string;
      scopes: string[];
      inbox_source: string | null;
      expires_at: Date | string;
      last_used_at: Date | string | null;
      revoked_at: Date | string | null;
      created_at: Date | string;
    }>(
      `SELECT id, name, token_prefix, workspace_id, scopes, inbox_source,
              expires_at, last_used_at, revoked_at, created_at
       FROM auth.personal_access_tokens
       WHERE user_id = $1::uuid
         AND workspace_id = $2::uuid
       ORDER BY created_at DESC`,
      [ctx.user_id, ctx.workspace_id],
    );

    reply.header("cache-control", "no-store");
    reply.header("pragma", "no-cache");
    return reply.code(200).send({
      tokens: res.rows.map((row) => ({
        id: row.id,
        name: row.name,
        tokenPrefix: row.token_prefix,
        workspaceId: row.workspace_id,
        scopes: row.scopes,
        inboxSource: row.inbox_source,
        expiresAt: new Date(row.expires_at).toISOString(),
        lastUsedAt: row.last_used_at
          ? new Date(row.last_used_at).toISOString()
          : null,
        revokedAt: row.revoked_at
          ? new Date(row.revoked_at).toISOString()
          : null,
        createdAt: new Date(row.created_at).toISOString(),
      })),
    });
  });

  // 6. Mint a new scoped Personal Access Token (plaintext returned ONCE; requires fresh re-auth)
  // Any active role (including viewer) may mint PATs bounded by their live role's allowed scopes;
  // write:inbox PATs require owner/member role, sole scope write:inbox, valid inboxSource, and enabled inbox module.
  app.post("/api/security/tokens", async (request, reply) => {
    const ctx = await authorize(request, "read:security", {
      requireSessionOnly: true,
    });
    const meta = extractRequestMeta(request);

    const body = request.body as
      | {
          name?: unknown;
          scopes?: unknown;
          inboxSource?: unknown;
          expiresAt?: unknown;
          expiresInDays?: unknown;
          expiresInSeconds?: unknown;
        }
      | undefined;

    const looksLikeInboxToken =
      (Array.isArray(body?.scopes) &&
        body.scopes.includes(INBOX_PAT_SCOPE)) ||
      (body?.inboxSource !== undefined && body?.inboxSource !== null);
    const createAuditAction = looksLikeInboxToken
      ? AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE
      : AUDIT_ACTIONS.AUTH_PAT_CREATE;

    // Require fresh session (same re-authentication freshness window as MFA mutations)
    await requireFreshSession(request, {
      runtime: authRuntime,
      expectedUserId: ctx.user_id,
      auditAction: createAuditAction,
    });

    const rawName = typeof body?.name === "string" ? body.name.trim() : "";
    if (!rawName || rawName.length > 128) {
      return reply.code(400).send({
        error: "Token name must be between 1 and 128 characters",
        code: "INVALID_TOKEN_NAME",
      });
    }

    if (!Array.isArray(body?.scopes) || body.scopes.length === 0) {
      return reply.code(400).send({
        error: "At least one valid scope is required",
        code: "INVALID_SCOPES",
      });
    }

    const uniqueScopes: string[] = [];
    const seen = new Set<string>();
    for (const entry of body.scopes) {
      if (!isValidScope(entry)) {
        return reply.code(400).send({
          error: `Invalid scope format: ${String(entry)}`,
          code: "INVALID_SCOPES",
        });
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        uniqueScopes.push(entry);
      }
    }

    const hasInboxScope = uniqueScopes.includes(INBOX_PAT_SCOPE);
    const hasInboxSourceInput =
      body?.inboxSource !== undefined && body?.inboxSource !== null;

    if (hasInboxScope && uniqueScopes.length > 1) {
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply.code(422).send({
        error:
          "Inbox personal access tokens must use 'write:inbox' as their sole scope and cannot be combined with other scopes",
        code: "INBOX_PAT_SCOPE_ISOLATION",
      });
    }

    if (!hasInboxScope && hasInboxSourceInput) {
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply.code(422).send({
        error:
          "inboxSource is only allowed on dedicated 'write:inbox' personal access tokens",
        code: "INBOX_PAT_SCOPE_ISOLATION",
      });
    }

    let normalizedInboxSource: string | null = null;
    if (hasInboxScope) {
      if (!hasInboxSourceInput) {
        await safeAudit(
          authRuntime.auditDb,
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        return reply.code(422).send({
          error:
            "Inbox personal access tokens require a non-empty inboxSource identifier",
          code: "INBOX_SOURCE_REQUIRED",
        });
      }
      if (typeof body.inboxSource !== "string") {
        await safeAudit(
          authRuntime.auditDb,
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        return reply.code(422).send({
          error: "Invalid inboxSource identifier",
          code: "INVALID_INBOX_SOURCE",
        });
      }
      const trimmedSource = body.inboxSource.trim();
      if (!isValidInboxSource(trimmedSource)) {
        await safeAudit(
          authRuntime.auditDb,
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        return reply.code(422).send({
          error:
            "inboxSource must be 1-64 lowercase alphanumeric characters ('.', '_', '-' allowed)",
          code: "INVALID_INBOX_SOURCE",
        });
      }
      normalizedInboxSource = trimmedSource;
    }

    // Never allow minting a PAT with scopes exceeding the user's current role (viewer cannot mint write:inbox)
    for (const requestedScope of uniqueScopes) {
      if (!roleAllowsScope(ctx.role, requestedScope)) {
        await safeAudit(
          authRuntime.auditDb,
          {
            actor: ctx.user_id,
            action: createAuditAction,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        throw new ForbiddenError(
          `Role '${ctx.role}' cannot mint a token with scope '${requestedScope}'`,
          { code: "INSUFFICIENT_SCOPE" },
        );
      }
    }

    let expiresAt: string;
    if (body?.expiresAt !== undefined) {
      if (
        body.expiresAt === null ||
        typeof body.expiresAt !== "string" ||
        body?.expiresInDays !== undefined ||
        body?.expiresInSeconds !== undefined
      ) {
        return reply.code(422).send({
          error:
            "Provide a valid ISO-8601 expiresAt timestamp without expiresInDays or expiresInSeconds",
          code: "INVALID_EXPIRY",
        });
      }
      const parsedInstant = InstantSchema.safeParse(body.expiresAt.trim());
      if (!parsedInstant.success) {
        return reply.code(422).send({
          error: "expiresAt must be a valid ISO-8601 UTC timestamp",
          code: "INVALID_EXPIRY",
        });
      }
      const targetMs = new Date(parsedInstant.data).getTime();
      const deltaMs = targetMs - Date.now();
      if (
        !Number.isFinite(targetMs) ||
        deltaMs < MIN_PAT_TTL_SECONDS * 1000 ||
        deltaMs > MAX_PAT_TTL_DAYS * 86400 * 1000
      ) {
        return reply.code(422).send({
          error: `expiresAt must be between ${MIN_PAT_TTL_SECONDS} seconds and ${MAX_PAT_TTL_DAYS} days in the future`,
          code: "INVALID_EXPIRY",
        });
      }
      expiresAt = new Date(targetMs).toISOString();
    } else if (body?.expiresInSeconds !== undefined) {
      if (body.expiresInSeconds === null) {
        return reply.code(400).send({
          error: `expiresInSeconds must be between ${MIN_PAT_TTL_SECONDS} and ${MAX_PAT_TTL_DAYS * 86400}`,
          code: "INVALID_EXPIRY",
        });
      }
      const parsed = Number(body.expiresInSeconds);
      if (
        !Number.isFinite(parsed) ||
        parsed < MIN_PAT_TTL_SECONDS ||
        parsed > MAX_PAT_TTL_DAYS * 86400
      ) {
        return reply.code(400).send({
          error: `expiresInSeconds must be between ${MIN_PAT_TTL_SECONDS} and ${MAX_PAT_TTL_DAYS * 86400}`,
          code: "INVALID_EXPIRY",
        });
      }
      expiresAt = new Date(Date.now() + Math.trunc(parsed) * 1000).toISOString();
    } else {
      if (body?.expiresInDays === null) {
        return reply.code(400).send({
          error: `expiresInDays must be between 1 and ${MAX_PAT_TTL_DAYS}`,
          code: "INVALID_EXPIRY",
        });
      }
      const days =
        body?.expiresInDays !== undefined
          ? Number(body.expiresInDays)
          : DEFAULT_PAT_TTL_DAYS;
      if (!Number.isFinite(days) || days < 1 || days > MAX_PAT_TTL_DAYS) {
        return reply.code(400).send({
          error: `expiresInDays must be between 1 and ${MAX_PAT_TTL_DAYS}`,
          code: "INVALID_EXPIRY",
        });
      }
      expiresAt = new Date(
        Date.now() + Math.trunc(days * 86400) * 1000,
      ).toISOString();
    }

    // Inbox PAT issuance requires the optional 'inbox' module to be explicitly enabled in the active workspace
    if (hasInboxScope) {
      const domainCtx = getV1RuntimeContext(request.server);
      const inboxEnabled = await withScope(
        ctx,
        (tx) => enabled(tx, "inbox"),
        domainCtx.scopePool ? { pool: domainCtx.scopePool } : {},
      );
      if (!inboxEnabled) {
        await safeAudit(
          authRuntime.auditDb,
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        throw new ForbiddenError(
          "Module 'inbox' is disabled for this workspace",
          { code: "MODULE_DISABLED" },
        );
      }
    }

    const plaintextToken = generateOpaqueToken(PAT_TOKEN_PREFIX);
    const tokenPrefix = plaintextToken.slice(0, 16);
    const tokenHash = sha256Hex(plaintextToken);

    const inserted = await authRuntime.authPool.query<{
      id: string;
      created_at: Date | string;
    }>(
      `INSERT INTO auth.personal_access_tokens (
         user_id, workspace_id, name, token_prefix, token_hash, scopes, inbox_source, expires_at
       )
       VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text[], $7::text, $8::timestamptz)
       RETURNING id, created_at`,
      [
        ctx.user_id,
        ctx.workspace_id,
        rawName,
        tokenPrefix,
        tokenHash,
        uniqueScopes,
        normalizedInboxSource,
        expiresAt,
      ],
    );

    await safeAudit(
      authRuntime.auditDb,
      {
        actor: ctx.user_id,
        action: createAuditAction,
        result: "success",
        ...meta,
      },
      request.log,
    );

    const row = inserted.rows[0]!;
    reply.header("cache-control", "no-store");
    reply.header("pragma", "no-cache");
    return reply.code(201).send({
      id: row.id,
      name: rawName,
      token: plaintextToken,
      tokenPrefix,
      workspaceId: ctx.workspace_id,
      scopes: uniqueScopes,
      inboxSource: normalizedInboxSource,
      expiresAt,
      createdAt: new Date(row.created_at).toISOString(),
    });
  });

  // 7. Revoke a Personal Access Token (any active role including viewer may revoke own PAT in active workspace,
  //    always available even after disabling optional modules such as 'inbox')
  app.delete<{ Params: { id: string } }>(
    "/api/security/tokens/:id",
    async (request, reply) => {
      const ctx = await authorize(request, "read:security", {
        requireSessionOnly: true,
      });
      const meta = extractRequestMeta(request);
      const tokenId = request.params.id;
      if (!isUuid(tokenId)) {
        return reply
          .code(400)
          .send({ error: "Invalid token id", code: "INVALID_TOKEN_ID" });
      }

      const updated = await authRuntime.authPool.query<{
        id: string;
        inbox_source: string | null;
      }>(
        `UPDATE auth.personal_access_tokens
         SET revoked_at = now()
         WHERE id = $1::uuid
           AND user_id = $2::uuid
           AND workspace_id = $3::uuid
           AND revoked_at IS NULL
         RETURNING id, inbox_source`,
        [tokenId, ctx.user_id, ctx.workspace_id],
      );

      if (updated.rows.length === 0) {
        return reply
          .code(404)
          .send({ error: "Personal access token not found", code: "PAT_NOT_FOUND" });
      }

      const isRevokedInboxPat = updated.rows[0]!.inbox_source !== null;
      await safeAudit(
        authRuntime.auditDb,
        {
          actor: ctx.user_id,
          action: isRevokedInboxPat
            ? AUDIT_ACTIONS.AUTH_INBOX_PAT_REVOKE
            : AUDIT_ACTIONS.AUTH_PAT_REVOKE,
          result: "success",
          ...meta,
        },
        request.log,
      );

      return reply.code(200).send({
        ok: true,
        revokedTokenId: tokenId,
      });
    },
  );
}
