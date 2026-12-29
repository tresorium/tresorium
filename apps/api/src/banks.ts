import crypto from "node:crypto";
import {
  type BankAccountLinkDto,
  BankCallbackQuerySchema,
  type BankConnectionDto,
  BankConnectionIdParamsSchema,
  BankConnectionResponseSchema,
  type BankCredentialSourceDto,
  type BankPsuTypeDto,
  type BankReminderWindowDto,
  type BankStatusResponseDto,
  BankStatusResponseSchema,
  ConnectBankBodySchema,
  ConnectBankResponseSchema,
  DisconnectBankConnectionResponseSchema,
  ListBankAspspsQuerySchema,
  ListBankAspspsResponseSchema,
  ListBankConnectionsQuerySchema,
  ListBankConnectionsResponseSchema,
  MapBankAccountsBodySchema,
  PutBankConfigBodySchema,
  ReconnectBankBodySchema,
  ReconnectBankResponseSchema,
} from "@tresorium/contracts";
import {
  type BankSyncProvider,
  ConflictError,
  DomainError,
  type EntitlementProvider,
  ForbiddenError,
  type Id,
  isUuid,
  isVisibility,
  NotConfiguredError,
  NotFoundError,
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
import {
  createEnableProvider,
  DEFAULT_CONSENT_VALIDITY_DAYS,
  ENABLE_BANKING_PROVIDER_ID,
  type EnableBankSyncProvider,
  EnableBankingHttpError,
  normalizeRsaPrivateKeyToPkcs8,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  cancelPendingOutboxJob,
  enqueueJob,
  expeditePendingOutboxJob,
  getDefaultJobsPool,
  getJobHandler,
  type JobHandler,
  type JobRuntime,
  registerJobHandler,
  upsertJobSchedule,
} from "./jobs.js";
import { registerV1Route } from "./routes.js";
import {
  AuthFailedError,
  type Envelope,
  type KekKeyring,
  open,
  seal,
} from "./vault.js";
import { DEFAULT_VIEW, parseViewParam, visibleScopes } from "./visibility.js";

export const BANK_REVOKE_SESSION_JOB_KIND = "banks.revoke_session" as const;
export const BANK_SYNC_CONNECTION_JOB_KIND = "banks.sync_connection" as const;
export const BANK_SYNC_SCHEDULE_KEY = "sync_6h" as const;
export const BANK_SYNC_INTERVAL_SECONDS = 6 * 60 * 60;
export const ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE =
  "ACCOUNT_MAPPING_CONFIRMATION_REQUIRED" as const;

const SEALED_SESSION_VERSION = 1;
const SEALED_CREDENTIAL_VERSION = 1;
const DEFAULT_CALLBACK_PATH = "/api/v1/banks/callback" as const;
const DEFAULT_SYNC_INTERVAL_HOURS = 6;
const RECONNECT_STATE_RE =
  /^r\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{16,128}$/i;
// Fallback worker delay exceeds the 30s Enable Banking HTTP timeout so live Phase 2
// requests finish single-flight while any post-Phase-1 crash is recovered automatically.
const REVOKE_FALLBACK_DELAY_MS = 60_000;
const SENSITIVE_LOG_VALUE_RE =
  /(?:authorization\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?[^\s,;]+|bearer\s+\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN[\s\S]*?PRIVATE KEY-----)/gi;

const SAFE_CALLBACK_REDIRECT_ERROR_CODES = new Set([
  "BANK_AUTHORIZATION_DENIED",
  "BANK_CONFIG_CHANGED",
  "ENTITLEMENT_LIMIT_REACHED",
  "INVALID_BANK_STATE",
  "INVALID_BANK_SESSION",
  "NOT_CONFIGURED",
]);

function prefersHtmlNavigation(request: FastifyRequest): boolean {
  const accept = getHeaderSingle(request.headers.accept);
  if (!accept) return false;
  let htmlQ = -1;
  let jsonQ = -1;
  for (const rawPart of accept.split(",")) {
    const [rawType, ...params] = rawPart.trim().toLowerCase().split(";");
    const mediaType = rawType?.trim();
    if (!mediaType) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split("=");
      if (k === "q" && v !== undefined) {
        const parsed = Number.parseFloat(v);
        if (Number.isFinite(parsed)) {
          q = parsed;
        }
      }
    }
    if (mediaType === "text/html") htmlQ = Math.max(htmlQ, q);
    if (mediaType === "application/json") jsonQ = Math.max(jsonQ, q);
  }
  return htmlQ > 0 && htmlQ > jsonQ;
}

function mapCallbackErrorCodeForRedirect(err: unknown): string {
  if (err instanceof DomainError && SAFE_CALLBACK_REDIRECT_ERROR_CODES.has(err.code)) {
    return err.code;
  }
  return "BANK_PROVIDER_ERROR";
}

export class BankConsentStateError extends DomainError {
  constructor(
    message = "Invalid, expired, or already consumed bank consent state",
    options: { readonly code?: string; readonly cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 400,
      code: options.code ?? "INVALID_BANK_STATE",
      cause: options.cause,
    });
  }
}

export interface RegisterBankRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly entitlementProvider?: EntitlementProvider;
  readonly bankSyncProvider?: BankSyncProvider;
  readonly bankCallbackUrl?: string;
  readonly bankDispatcher?: Dispatcher;
  readonly baseUrl?: string;
  readonly getJobRuntime?: () => JobRuntime | null;
}

export interface CreateBankRevokeJobHandlerOptions {
  readonly pool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly bankSyncProvider?: BankSyncProvider;
  readonly bankCallbackUrl?: string;
  readonly baseUrl?: string;
}

interface SealedBankSessionV1 {
  readonly v: 1;
  readonly provider: typeof ENABLE_BANKING_PROVIDER_ID;
  readonly sessionId: string;
  readonly aspspName: string;
  readonly aspspCountry: string;
  readonly psuType: BankPsuTypeDto;
  readonly authorizedAt: string;
}

interface SealedProviderCredentialsV1 {
  readonly v: 1;
  readonly provider: typeof ENABLE_BANKING_PROVIDER_ID;
  readonly appId: string;
  readonly privateKeyPem: string;
}

interface ScopeRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
}

interface BankAuthStateDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
  readonly user_id: string;
  readonly provider: typeof ENABLE_BANKING_PROVIDER_ID;
  readonly aspsp_name: string;
  readonly aspsp_country: string;
  readonly psu_type: BankPsuTypeDto;
  readonly redirect_url: string;
  readonly valid_until: Date | string;
  readonly expires_at: Date | string;
  readonly created_at: Date | string;
}

export interface BankConnectionDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
  readonly connected_by_user_id: string;
  readonly provider: typeof ENABLE_BANKING_PROVIDER_ID;
  readonly aspsp_name: string;
  readonly aspsp_country: string;
  readonly psu_type: BankPsuTypeDto;
  readonly status: "active" | "revoking" | "revoked" | "expired" | "error";
  readonly valid_until: Date | string;
  readonly session_key_id: string | null;
  readonly session_dek_version: number | null;
  readonly session_nonce: Buffer | null;
  readonly session_tag: Buffer | null;
  readonly session_ciphertext: Buffer | null;
  readonly last_sync_at: Date | string | null;
  readonly last_success_at: Date | string | null;
  readonly next_sync_at: Date | string | null;
  readonly retry_after_at: Date | string | null;
  readonly last_error_code: string | null;
  readonly last_error: string | null;
  readonly reminder_windows_sent: readonly number[] | null;
  readonly revoked_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

export interface BankAccountLinkDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
  readonly bank_connection_id: string;
  readonly remote_account_uid: string;
  readonly account_id: string | null;
  readonly iban_masked: string | null;
  readonly account_name: string;
  readonly currency: string;
  readonly sync_cursor?: string | null;
  readonly active_sync_pass_id?: string | null;
  readonly active_sync_consumed_tx_ids?: readonly string[] | null;
  readonly watermark_date: Date | string | null;
  readonly last_balance_minor: string | null;
  readonly last_balance_currency: string | null;
  readonly last_balance_at: Date | string | null;
  readonly pending_count: number;
  readonly active: boolean;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface BankProviderCredentialsDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "shared";
  readonly provider: typeof ENABLE_BANKING_PROVIDER_ID;
  readonly app_id: string;
  readonly redirect_url: string | null;
  readonly secret_key_id: string;
  readonly secret_dek_version: number;
  readonly secret_nonce: Buffer;
  readonly secret_tag: Buffer;
  readonly secret_ciphertext: Buffer;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toOptionalIsoInstant(value: Date | string | null): string | null {
  return value === null ? null : toIsoInstant(value);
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

export function sanitizeBankErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Bank provider operation failed";
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(SENSITIVE_LOG_VALUE_RE, "[redacted]")
    .trim();
  return (cleaned || "Bank provider operation failed").slice(0, 500);
}

export function extractBankErrorCode(err: unknown): string {
  if (err instanceof DomainError && err.code) {
    return err.code.slice(0, 128);
  }
  if (err instanceof EnableBankingHttpError) {
    return err.code.slice(0, 128);
  }
  return "BANK_PROVIDER_ERROR";
}

function maskAppId(appId: string | null | undefined): string | null {
  if (!appId) return null;
  const trimmed = appId.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`;
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

function normalizeCallbackUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError("Invalid bank callback URL", {
      code: "INVALID_REDIRECT_URL",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ValidationError("Bank callback URL must use http or https", {
      code: "INVALID_REDIRECT_URL",
    });
  }
  if (parsed.search || parsed.hash) {
    throw new ValidationError(
      "Bank callback URL must not include query parameters or hash fragments",
      { code: "INVALID_REDIRECT_URL" },
    );
  }
  return parsed.toString();
}

function resolveDefaultCallbackUrl(options: {
  readonly bankCallbackUrl?: string;
  readonly baseUrl?: string;
}): string {
  const explicit =
    options.bankCallbackUrl?.trim() ||
    process.env.ENABLE_BANKING_REDIRECT_URL?.trim();
  if (explicit) {
    return normalizeCallbackUrl(explicit);
  }

  const baseOrigin =
    options.baseUrl?.trim() ||
    process.env.TRESORIUM_BASE_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    "http://localhost:3000";
  const normalizedOrigin = baseOrigin.replace(/\/+$/, "");
  return normalizeCallbackUrl(`${normalizedOrigin}${DEFAULT_CALLBACK_PATH}`);
}

function isEnableBankSyncProvider(
  candidate: BankSyncProvider | undefined,
): candidate is EnableBankSyncProvider {
  return (
    candidate !== undefined &&
    candidate !== null &&
    typeof candidate === "object" &&
    "providerId" in candidate &&
    (candidate as { providerId?: unknown }).providerId ===
      ENABLE_BANKING_PROVIDER_ID &&
    typeof (candidate as Partial<EnableBankSyncProvider>).listAspsps ===
      "function" &&
    typeof (candidate as Partial<EnableBankSyncProvider>).beginAuthorization ===
      "function" &&
    typeof (candidate as Partial<EnableBankSyncProvider>)
      .completeAuthorization === "function" &&
    typeof (candidate as Partial<EnableBankSyncProvider>).getSession ===
      "function" &&
    typeof (candidate as Partial<EnableBankSyncProvider>).revokeSession ===
      "function"
  );
}

function encodeSealedBankSession(payload: SealedBankSessionV1): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
}

function decodeSealedBankSession(bytes: Uint8Array): SealedBankSessionV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (err) {
    throw new AuthFailedError("AUTH_FAILED: Corrupted bank session payload", {
      cause: err,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthFailedError("AUTH_FAILED: Malformed bank session payload");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== SEALED_SESSION_VERSION ||
    obj.provider !== ENABLE_BANKING_PROVIDER_ID ||
    typeof obj.sessionId !== "string" ||
    obj.sessionId.trim().length === 0 ||
    typeof obj.aspspName !== "string" ||
    typeof obj.aspspCountry !== "string" ||
    (obj.psuType !== "personal" && obj.psuType !== "business") ||
    typeof obj.authorizedAt !== "string"
  ) {
    throw new AuthFailedError(
      "AUTH_FAILED: Bank session envelope failed integrity verification",
    );
  }
  return {
    v: 1,
    provider: ENABLE_BANKING_PROVIDER_ID,
    sessionId: obj.sessionId,
    aspspName: obj.aspspName,
    aspspCountry: obj.aspspCountry,
    psuType: obj.psuType,
    authorizedAt: obj.authorizedAt,
  };
}

function encodeSealedProviderCredentials(
  payload: SealedProviderCredentialsV1,
): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
}

function decodeSealedProviderCredentials(
  bytes: Uint8Array,
): SealedProviderCredentialsV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (err) {
    throw new AuthFailedError(
      "AUTH_FAILED: Corrupted bank provider credentials payload",
      { cause: err },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthFailedError(
      "AUTH_FAILED: Malformed bank provider credentials payload",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== SEALED_CREDENTIAL_VERSION ||
    obj.provider !== ENABLE_BANKING_PROVIDER_ID ||
    typeof obj.appId !== "string" ||
    obj.appId.trim().length === 0 ||
    typeof obj.privateKeyPem !== "string" ||
    obj.privateKeyPem.trim().length === 0
  ) {
    throw new AuthFailedError(
      "AUTH_FAILED: Bank provider credentials failed integrity verification",
    );
  }
  return {
    v: 1,
    provider: ENABLE_BANKING_PROVIDER_ID,
    appId: obj.appId,
    privateKeyPem: obj.privateKeyPem,
  };
}

async function resolveScopeByVisibility(
  tx: Tx,
  visibility: Visibility,
): Promise<Scope> {
  const view = visibility === "private" ? "mine" : "ours";
  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) {
    throw new ForbiddenError(
      `Target ${visibility} scope is not accessible in active workspace context`,
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  const res = await tx.client.query<ScopeRow>(
    `SELECT id, workspace_id, owner_user_id, visibility
     FROM public.scopes
     WHERE id = ANY($1::uuid[])
       AND visibility = $2::text
     ORDER BY id ASC
     LIMIT 1`,
    [scopeIds, visibility],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError(
      `Target ${visibility} scope is not accessible in active workspace context`,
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

async function resolveVaultCredentialsRow(
  tx: Tx,
): Promise<BankProviderCredentialsDbRow | null> {
  const res = await tx.client.query<BankProviderCredentialsDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            provider, app_id, redirect_url,
            secret_key_id, secret_dek_version,
            secret_nonce, secret_tag, secret_ciphertext
     FROM public.bank_provider_credentials
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND provider = $1::text
     LIMIT 1`,
    [ENABLE_BANKING_PROVIDER_ID],
  );
  return res.rows[0] ?? null;
}

interface ActiveBankCredentialIdentity {
  readonly source: BankCredentialSourceDto;
  readonly appId: string | null;
}

async function acquireBankConfigAdvisoryLock(
  tx: Tx,
  workspaceId: Id,
): Promise<void> {
  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:bank_config:' || $1::uuid::text, 0)
     )`,
    [workspaceId],
  );
}

async function countActiveBankConfigDependenciesInTx(tx: Tx): Promise<number> {
  const res = await tx.client.query<{ cnt: number }>(
    "SELECT app_rls.count_active_bank_config_dependencies() AS cnt",
  );
  return Number(res.rows[0]?.cnt ?? 0);
}

async function resolveActiveBankCredentialIdentity(
  tx: Tx,
  options: {
    readonly bankSyncProvider?: BankSyncProvider;
    readonly bankCallbackUrl?: string;
    readonly bankDispatcher?: Dispatcher;
    readonly baseUrl?: string;
  },
): Promise<ActiveBankCredentialIdentity> {
  const defaultCallbackUrl = resolveDefaultCallbackUrl(options);
  if (isEnableBankSyncProvider(options.bankSyncProvider)) {
    if (options.bankSyncProvider.isConfigured()) {
      return {
        source: "injected",
        appId: "injected",
      };
    }
  } else if (options.bankSyncProvider !== undefined) {
    return { source: "none", appId: null };
  }

  const vaultRow = await resolveVaultCredentialsRow(tx);
  if (vaultRow) {
    return {
      source: "vault",
      appId: vaultRow.app_id,
    };
  }

  const envProvider = createEnableProvider({
    redirectUrl: defaultCallbackUrl,
    ...(options.bankDispatcher ? { dispatcher: options.bankDispatcher } : {}),
  });
  if (envProvider.isConfigured()) {
    return {
      source: "env",
      appId: process.env.ENABLE_BANKING_APP_ID?.trim() || null,
    };
  }

  return { source: "none", appId: null };
}

export async function resolveProviderInTx(
  tx: Tx,
  options: {
    readonly bankSyncProvider?: BankSyncProvider;
    readonly keyring?: KekKeyring;
    readonly bankCallbackUrl?: string;
    readonly bankDispatcher?: Dispatcher;
    readonly baseUrl?: string;
  },
): Promise<{
  readonly provider: EnableBankSyncProvider;
  readonly source: BankCredentialSourceDto;
  readonly appId: string | null;
  readonly appIdMasked: string | null;
  readonly callbackUrl: string;
}> {
  const defaultCallbackUrl = resolveDefaultCallbackUrl(options);

  // 1. Explicitly injected Enable Banking provider (e.g., tests or custom runtime)
  if (isEnableBankSyncProvider(options.bankSyncProvider)) {
    if (options.bankSyncProvider.isConfigured()) {
      return {
        provider: options.bankSyncProvider,
        source: "injected",
        appId: "injected",
        appIdMasked: "configured",
        callbackUrl: defaultCallbackUrl,
      };
    }
  } else if (options.bankSyncProvider !== undefined) {
    // Non-Enable custom/unconfigured provider explicitly injected -> fail closed
    const unconfigured = createEnableProvider({
      redirectUrl: defaultCallbackUrl,
      ...(options.bankDispatcher ? { dispatcher: options.bankDispatcher } : {}),
    });
    return {
      provider: unconfigured,
      source: "none",
      appId: null,
      appIdMasked: null,
      callbackUrl: defaultCallbackUrl,
    };
  }

  // 2. Vault-sealed self-host workspace credentials (`public.bank_provider_credentials`)
  const vaultRow = await resolveVaultCredentialsRow(tx);
  if (vaultRow) {
    const sharedScope: Scope = {
      workspace_id: vaultRow.workspace_id,
      scope_id: vaultRow.scope_id,
      owner_user_id: vaultRow.owner_user_id,
      visibility: "shared",
    };
    const envelope: Envelope = {
      keyId: vaultRow.secret_key_id,
      version: Number(vaultRow.secret_dek_version),
      nonce: new Uint8Array(vaultRow.secret_nonce),
      tag: new Uint8Array(vaultRow.secret_tag),
      ciphertext: new Uint8Array(vaultRow.secret_ciphertext),
    };
    const plaintext = await open(tx, sharedScope, vaultRow.id, envelope, {
      ...(options.keyring ? { keyring: options.keyring } : {}),
    });
    const creds = decodeSealedProviderCredentials(plaintext);
    const resolvedCallbackUrl = vaultRow.redirect_url
      ? normalizeCallbackUrl(vaultRow.redirect_url)
      : defaultCallbackUrl;
    return {
      provider: createEnableProvider({
        appId: creds.appId,
        privateKeyPem: creds.privateKeyPem,
        redirectUrl: resolvedCallbackUrl,
        ...(options.bankDispatcher ? { dispatcher: options.bankDispatcher } : {}),
      }),
      source: "vault",
      appId: vaultRow.app_id,
      appIdMasked: maskAppId(creds.appId),
      callbackUrl: resolvedCallbackUrl,
    };
  }

  // 3. Environment-based self-host credentials (`ENABLE_BANKING_APP_ID` + RSA key/file)
  const envProvider = createEnableProvider({
    redirectUrl: defaultCallbackUrl,
    ...(options.bankDispatcher ? { dispatcher: options.bankDispatcher } : {}),
  });
  if (envProvider.isConfigured()) {
    const envAppId = process.env.ENABLE_BANKING_APP_ID?.trim() || null;
    return {
      provider: envProvider,
      source: "env",
      appId: envAppId,
      appIdMasked: maskAppId(envAppId ?? undefined),
      callbackUrl: defaultCallbackUrl,
    };
  }

  return {
    provider: envProvider,
    source: "none",
    appId: null,
    appIdMasked: null,
    callbackUrl: defaultCallbackUrl,
  };
}

function toOptionalIsoDay(value: Date | string | null): string | null {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : null;
}

function normalizeReminderWindowsSent(
  raw: readonly number[] | null | undefined,
): BankReminderWindowDto[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const validSet = new Set<BankReminderWindowDto>();
  for (const item of raw) {
    const n = Number(item);
    if (n === 14 || n === 7 || n === 1) {
      validSet.add(n);
    }
  }
  return ([14, 7, 1] as const).filter((w) => validSet.has(w));
}

async function loadLiveScheduleCaller(tx: Tx): Promise<{
  readonly userId: string;
  readonly role: string;
  readonly epoch: string;
  readonly currentRoleName: string;
} | null> {
  const res = await tx.client.query<{
    user_id: string | null;
    role: string | null;
    epoch: string | null;
    current_role_name: string;
  }>(
    `SELECT
       app_rls.ctx_user_id() AS user_id,
       app_rls.ctx_role() AS role,
       m.epoch::text AS epoch,
       current_user::text AS current_role_name
     FROM public.memberships AS m
     WHERE m.workspace_id = app_rls.ctx_workspace_id()
       AND m.user_id = app_rls.ctx_user_id()
       AND m.status = 'active'
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row?.user_id || !row.role || !row.epoch) {
    return null;
  }
  return {
    userId: row.user_id,
    role: row.role,
    epoch: row.epoch,
    currentRoleName: row.current_role_name,
  };
}

export async function scheduleBankConnectionSync(
  tx: Tx,
  scope: Scope,
  connectionId: Id,
  options: { readonly nextRunAt?: Date } = {},
): Promise<void> {
  const caller = await loadLiveScheduleCaller(tx);
  const nextRunAt =
    options.nextRunAt ??
    new Date(Date.now() + BANK_SYNC_INTERVAL_SECONDS * 1000);

  const existingRes = await tx.client.query<{
    id: string;
    schedule_key: string;
    actor_user_id: string;
    enabled: boolean;
  }>(
    `SELECT id, schedule_key, actor_user_id, enabled
     FROM public.job_schedules
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND kind = $3::text
       AND resource_id = $4::uuid
     ORDER BY created_at ASC, id ASC`,
    [
      scope.workspace_id,
      scope.scope_id,
      BANK_SYNC_CONNECTION_JOB_KIND,
      connectionId,
    ],
  );
  const existingRows = existingRes.rows;

  // 1. Owner (on `tresorium_app` or `tresorium_worker`): DELETE any redundant
  // non-primary rows rather than hijacking their `actor_user_id`, then upsert `sync_6h`.
  if (caller && caller.role === "owner") {
    const hasNonPrimary = existingRows.some(
      (r) => r.schedule_key !== BANK_SYNC_SCHEDULE_KEY,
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
          scope.workspace_id,
          scope.scope_id,
          BANK_SYNC_CONNECTION_JOB_KIND,
          connectionId,
          BANK_SYNC_SCHEDULE_KEY,
        ],
      );
    }

    await upsertJobSchedule(
      {
        kind: BANK_SYNC_CONNECTION_JOB_KIND,
        resourceId: connectionId,
        scheduleKey: BANK_SYNC_SCHEDULE_KEY,
        intervalSeconds: BANK_SYNC_INTERVAL_SECONDS,
        nextRunAt,
        enabled: true,
        moduleKey: null,
      },
      { tx, scope },
    );
    return;
  }

  // 2. Worker executing under a non-owner member: delete own redundant non-primary
  // rows, disable any remaining cross-actor enabled non-primary rows, and upsert `sync_6h`.
  if (caller && caller.currentRoleName === "tresorium_worker") {
    const hasOwnNonPrimary = existingRows.some(
      (r) =>
        r.schedule_key !== BANK_SYNC_SCHEDULE_KEY &&
        r.actor_user_id === caller.userId,
    );
    if (hasOwnNonPrimary) {
      await tx.client.query(
        `DELETE FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
           AND resource_id = $4::uuid
           AND schedule_key <> $5::text
           AND actor_user_id = $6::uuid`,
        [
          scope.workspace_id,
          scope.scope_id,
          BANK_SYNC_CONNECTION_JOB_KIND,
          connectionId,
          BANK_SYNC_SCHEDULE_KEY,
          caller.userId,
        ],
      );
    }

    const hasOtherEnabledNonPrimary = existingRows.some(
      (r) =>
        r.schedule_key !== BANK_SYNC_SCHEDULE_KEY &&
        r.actor_user_id !== caller.userId &&
        r.enabled,
    );
    if (hasOtherEnabledNonPrimary) {
      await tx.client.query(
        `UPDATE public.job_schedules
         SET actor_user_id = $5::uuid,
             actor_role = $6::text,
             actor_epoch = $7::bigint,
             enabled = false,
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
           AND resource_id = $4::uuid
           AND schedule_key <> $8::text
           AND enabled = true`,
        [
          scope.workspace_id,
          scope.scope_id,
          BANK_SYNC_CONNECTION_JOB_KIND,
          connectionId,
          caller.userId,
          caller.role,
          caller.epoch,
          BANK_SYNC_SCHEDULE_KEY,
        ],
      );
    }

    await upsertJobSchedule(
      {
        kind: BANK_SYNC_CONNECTION_JOB_KIND,
        resourceId: connectionId,
        scheduleKey: BANK_SYNC_SCHEDULE_KEY,
        intervalSeconds: BANK_SYNC_INTERVAL_SECONDS,
        nextRunAt,
        enabled: true,
        moduleKey: null,
      },
      { tx, scope },
    );
    return;
  }

  // 3. Non-owner member on `tresorium_app`: rls_update_app forbids updating rows owned
  // by another actor. NEVER pass a scheduleKey occupied by another actor to upsertJobSchedule:
  // - If another actor already has an enabled schedule, remove any redundant own schedules and return.
  // - Otherwise prefer reusing an existing row owned by caller, else `sync_6h` if absent,
  //   else `sync_6h:<caller.userId>` if absent, else `sync_6h:<caller.userId>:<short-hex>`.
  if (caller && caller.currentRoleName === "tresorium_app") {
    const otherEnabled = existingRows.some(
      (r) => r.enabled && r.actor_user_id !== caller.userId,
    );
    if (otherEnabled) {
      const hasOwnRows = existingRows.some(
        (r) => r.actor_user_id === caller.userId,
      );
      if (hasOwnRows) {
        await tx.client.query(
          `DELETE FROM public.job_schedules
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND kind = $3::text
             AND resource_id = $4::uuid
             AND actor_user_id = $5::uuid`,
          [
            scope.workspace_id,
            scope.scope_id,
            BANK_SYNC_CONNECTION_JOB_KIND,
            connectionId,
            caller.userId,
          ],
        );
      }
      return;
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
    if (ownRows.length > 0) {
      const ownPrimary = ownRows.find(
        (r) => r.schedule_key === BANK_SYNC_SCHEDULE_KEY,
      );
      targetScheduleKey = ownPrimary
        ? BANK_SYNC_SCHEDULE_KEY
        : ownRows[0]!.schedule_key;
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
            scope.workspace_id,
            scope.scope_id,
            BANK_SYNC_CONNECTION_JOB_KIND,
            connectionId,
            caller.userId,
            targetScheduleKey,
          ],
        );
      }
    } else if (!foreignKeys.has(BANK_SYNC_SCHEDULE_KEY)) {
      targetScheduleKey = BANK_SYNC_SCHEDULE_KEY;
    } else {
      const baseMemberKey = `${BANK_SYNC_SCHEDULE_KEY}:${caller.userId}`;
      if (!foreignKeys.has(baseMemberKey)) {
        targetScheduleKey = baseMemberKey;
      } else {
        let candidate = `${baseMemberKey}:${crypto.randomBytes(4).toString("hex")}`;
        while (foreignKeys.has(candidate)) {
          candidate = `${baseMemberKey}:${crypto.randomBytes(4).toString("hex")}`;
        }
        targetScheduleKey = candidate;
      }
    }

    await upsertJobSchedule(
      {
        kind: BANK_SYNC_CONNECTION_JOB_KIND,
        resourceId: connectionId,
        scheduleKey: targetScheduleKey,
        intervalSeconds: BANK_SYNC_INTERVAL_SECONDS,
        nextRunAt,
        enabled: true,
        moduleKey: null,
      },
      { tx, scope },
    );
    return;
  }

  await upsertJobSchedule(
    {
      kind: BANK_SYNC_CONNECTION_JOB_KIND,
      resourceId: connectionId,
      scheduleKey: BANK_SYNC_SCHEDULE_KEY,
      intervalSeconds: BANK_SYNC_INTERVAL_SECONDS,
      nextRunAt,
      enabled: true,
      moduleKey: null,
    },
    { tx, scope },
  );
}

export async function disableBankConnectionSchedule(
  tx: Tx,
  scope: Scope,
  connectionId: Id,
): Promise<void> {
  const caller = await loadLiveScheduleCaller(tx);
  if (!caller) {
    return;
  }

  // 1. Owner (on `tresorium_app` or `tresorium_worker`): DELETE redundant non-primary
  // rows so their `actor_user_id` is never hijacked, and disable the primary `sync_6h` row.
  if (caller.role === "owner") {
    await tx.client.query(
      `DELETE FROM public.job_schedules
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND resource_id = $3::uuid
         AND kind LIKE 'banks.%'
         AND schedule_key <> $4::text`,
      [
        scope.workspace_id,
        scope.scope_id,
        connectionId,
        BANK_SYNC_SCHEDULE_KEY,
      ],
    );
    await tx.client.query(
      `UPDATE public.job_schedules
       SET actor_user_id = $4::uuid,
           actor_role = $5::text,
           actor_epoch = $6::bigint,
           enabled = false,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND resource_id = $3::uuid
         AND kind LIKE 'banks.%'
         AND schedule_key = $7::text
         AND enabled = true`,
      [
        scope.workspace_id,
        scope.scope_id,
        connectionId,
        caller.userId,
        caller.role,
        caller.epoch,
        BANK_SYNC_SCHEDULE_KEY,
      ],
    );
    return;
  }

  // 2. Worker executing under a non-owner member: delete own redundant non-primary rows,
  // and disable any remaining cross-actor enabled rows via `rls_update_worker`.
  if (caller.currentRoleName === "tresorium_worker") {
    await tx.client.query(
      `DELETE FROM public.job_schedules
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND resource_id = $3::uuid
         AND kind LIKE 'banks.%'
         AND schedule_key <> $4::text
         AND actor_user_id = $5::uuid`,
      [
        scope.workspace_id,
        scope.scope_id,
        connectionId,
        BANK_SYNC_SCHEDULE_KEY,
        caller.userId,
      ],
    );
    await tx.client.query(
      `UPDATE public.job_schedules
       SET actor_user_id = $4::uuid,
           actor_role = $5::text,
           actor_epoch = $6::bigint,
           enabled = false,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND resource_id = $3::uuid
         AND kind LIKE 'banks.%'
         AND enabled = true`,
      [
        scope.workspace_id,
        scope.scope_id,
        connectionId,
        caller.userId,
        caller.role,
        caller.epoch,
      ],
    );
    return;
  }

  // 3. Non-owner member on `tresorium_app`: delete own redundant non-primary rows
  // and disable own primary row cleanly under `rls_delete` / `rls_update_app`.
  // Any remaining cross-actor schedule is disabled by `tresorium_worker` with 0 upstream calls.
  await tx.client.query(
    `DELETE FROM public.job_schedules
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND resource_id = $3::uuid
       AND kind LIKE 'banks.%'
       AND schedule_key <> $4::text
       AND actor_user_id = $5::uuid`,
    [
      scope.workspace_id,
      scope.scope_id,
      connectionId,
      BANK_SYNC_SCHEDULE_KEY,
      caller.userId,
    ],
  );
  await tx.client.query(
    `UPDATE public.job_schedules
     SET actor_user_id = $4::uuid,
         actor_role = $5::text,
         actor_epoch = $6::bigint,
         enabled = false,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND resource_id = $3::uuid
       AND kind LIKE 'banks.%'
       AND actor_user_id = $4::uuid
       AND enabled = true`,
    [
      scope.workspace_id,
      scope.scope_id,
      connectionId,
      caller.userId,
      caller.role,
      caller.epoch,
    ],
  );
}

function parseReconnectConnectionId(rawState: string): Id | null {
  const match = RECONNECT_STATE_RE.exec(rawState);
  if (!match) return null;
  const candidate = match[1]!;
  return isUuid(candidate) ? candidate : null;
}

export function mapAccountLinkRow(row: BankAccountLinkDbRow): BankAccountLinkDto {
  return {
    id: row.id,
    bankConnectionId: row.bank_connection_id,
    remoteAccountUid: row.remote_account_uid,
    accountId: row.account_id,
    ibanMasked: row.iban_masked,
    accountName: row.account_name,
    currency: row.currency,
    watermarkDate: toOptionalIsoDay(row.watermark_date),
    lastBalanceMinor: row.last_balance_minor,
    lastBalanceCurrency: row.last_balance_currency,
    lastBalanceAt: toOptionalIsoInstant(row.last_balance_at),
    pendingCount: Number(row.pending_count),
    active: Boolean(row.active),
    createdAt: toIsoInstant(row.created_at),
    revision: String(row.revision),
  };
}

export function mapConnectionRow(
  row: BankConnectionDbRow,
  links: readonly BankAccountLinkDbRow[],
): BankConnectionDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    connectedByUserId: row.connected_by_user_id,
    provider: row.provider,
    aspspName: row.aspsp_name,
    aspspCountry: row.aspsp_country,
    psuType: row.psu_type,
    status: row.status,
    validUntil: toIsoInstant(row.valid_until),
    lastSyncAt: toOptionalIsoInstant(row.last_sync_at),
    lastSuccessAt: toOptionalIsoInstant(row.last_success_at),
    nextSyncAt: toOptionalIsoInstant(row.next_sync_at),
    retryAfterAt: toOptionalIsoInstant(row.retry_after_at),
    lastErrorCode: row.last_error_code,
    lastError: row.last_error,
    reminderWindowsSent: normalizeReminderWindowsSent(row.reminder_windows_sent),
    needsMappingConfirmation:
      row.last_error_code === ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE,
    revokedAt: toOptionalIsoInstant(row.revoked_at),
    createdAt: toIsoInstant(row.created_at),
    revision: String(row.revision),
    accounts: links.map(mapAccountLinkRow),
  };
}

export async function loadConnectionWithLinks(
  tx: Tx,
  connectionId: Id,
): Promise<BankConnectionDto | null> {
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
     LIMIT 1`,
    [connectionId],
  );
  const conn = connRes.rows[0];
  if (!conn) return null;

  const linksRes = await tx.client.query<BankAccountLinkDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            bank_connection_id, remote_account_uid, account_id, iban_masked,
            account_name, currency, sync_cursor, watermark_date,
            last_balance_minor::text AS last_balance_minor,
            last_balance_currency, last_balance_at, pending_count, active,
            created_at, revision::text AS revision
     FROM public.bank_account_links
     WHERE bank_connection_id = $1::uuid
     ORDER BY created_at ASC, id ASC`,
    [conn.id],
  );
  return mapConnectionRow(conn, linksRes.rows);
}

/**
 * Unseals the AES-256-GCM bank session envelope for a non-revoked connection
 * inside an active RLS-scoped transaction. Used by disconnect and M2-06 sync.
 */
export async function openBankConnectionSession(
  tx: Tx,
  row: Pick<
    BankConnectionDbRow,
    | "id"
    | "workspace_id"
    | "scope_id"
    | "owner_user_id"
    | "visibility"
    | "status"
    | "session_key_id"
    | "session_dek_version"
    | "session_nonce"
    | "session_tag"
    | "session_ciphertext"
  >,
  options: { readonly keyring?: KekKeyring } = {},
): Promise<SealedBankSessionV1> {
  if (
    row.status === "revoked" ||
    !row.session_key_id ||
    !row.session_dek_version ||
    !row.session_nonce ||
    !row.session_tag ||
    !row.session_ciphertext
  ) {
    throw new ConflictError("Bank connection session has already been erased", {
      code: "BANK_SESSION_ERASED",
    });
  }
  const connScope: Scope = {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
  const envelope: Envelope = {
    keyId: row.session_key_id,
    version: Number(row.session_dek_version),
    nonce: new Uint8Array(row.session_nonce),
    tag: new Uint8Array(row.session_tag),
    ciphertext: new Uint8Array(row.session_ciphertext),
  };
  const plaintext = await open(tx, connScope, row.id, envelope, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });
  return decodeSealedBankSession(plaintext);
}

async function emitBankAuditEvent(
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
    // Best-effort audit logging must never mask domain revocation or state transitions
  }
}

function scheduleBankAudit(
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
  registerAfterCommit(tx, () => emitBankAuditEvent(auditTarget, params));
}

/**
 * Durable M2-04 background worker handler (`banks.revoke_session`) that
 * completes remote Enable Banking `DELETE /sessions/{session_id}` on transient
 * upstream failure and atomically erases local sealed session material.
 * `moduleKey: null` guarantees consent revocation ALWAYS runs even when all
 * optional workspace modules are disabled.
 */
export function createBankRevokeJobHandler(
  options: CreateBankRevokeJobHandlerOptions = {},
): JobHandler<
  | { readonly skip: true }
  | { readonly skip: false; readonly scope: Scope }
> {
  const auditTarget = {
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled ?? Boolean(options.auditDb),
  };

  return {
    moduleKey: null,
    allowedRoles: ["owner", "member"],
    timeoutMs: 30_000,
    async prepare(exec) {
      if (!isUuid(exec.resourceId)) {
        return { skip: true };
      }

      // Always use the active worker pool executing this job (`exec.pool`), falling back
      // to an explicit override or the default `JOBS_DATABASE_URL` pool — NEVER `DATABASE_URL` app pool.
      const workerPool =
        exec.pool ?? options.pool ?? (await getDefaultJobsPool());

      const loaded = await withScope(
        exec.ctx,
        async (tx) => {
          const res = await tx.client.query<BankConnectionDbRow>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                    connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
                    status, valid_until,
                    session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext,
                    last_sync_at, last_success_at, next_sync_at, retry_after_at,
                    last_error_code, last_error, reminder_windows_sent,
                    revoked_at, created_at, revision::text AS revision
             FROM public.bank_connections
             WHERE id = $1::uuid
             LIMIT 1`,
            [exec.resourceId],
          );
          const row = res.rows[0];
          if (!row || row.status === "revoked") {
            return null;
          }
          const sealed = await openBankConnectionSession(tx, row, {
            ...(options.keyring ? { keyring: options.keyring } : {}),
          });
          const resolved = await resolveProviderInTx(tx, {
            bankSyncProvider: options.bankSyncProvider,
            keyring: options.keyring,
            bankCallbackUrl: options.bankCallbackUrl,
            baseUrl: options.baseUrl,
          });
          return {
            sessionId: sealed.sessionId,
            provider: resolved.provider,
            scope: {
              workspace_id: row.workspace_id,
              scope_id: row.scope_id,
              owner_user_id: row.owner_user_id,
              visibility: row.visibility,
            } satisfies Scope,
          };
        },
        {
          pool: workerPool,
          role: "tresorium_worker",
          expectedEpoch: exec.actorEpoch,
        },
      );

      if (!loaded) {
        return { skip: true };
      }

      // Remote DELETE runs strictly outside any DB transaction/lock
      await loaded.provider.revokeSession(loaded.sessionId);

      return {
        skip: false,
        scope: loaded.scope,
      };
    },
    async commit(tx, exec, prepared) {
      if (prepared.skip) {
        return;
      }

      await tx.client.query(
        `UPDATE public.bank_connections
         SET status = 'revoked',
             revoked_at = COALESCE(revoked_at, now()),
             session_key_id = NULL,
             session_dek_version = NULL,
             session_nonce = NULL,
             session_tag = NULL,
             session_ciphertext = NULL,
             next_sync_at = NULL,
             retry_after_at = NULL,
             last_error_code = NULL,
             last_error = NULL,
             revision = revision + 1
         WHERE id = $1::uuid
           AND status <> 'revoked'`,
        [exec.resourceId],
      );

      await tx.client.query(
        `UPDATE public.bank_account_links
         SET active = false,
             revision = revision + 1
         WHERE bank_connection_id = $1::uuid
           AND active = true`,
        [exec.resourceId],
      );

      await disableBankConnectionSchedule(tx, prepared.scope, exec.resourceId);

      scheduleBankAudit(tx, auditTarget, {
        actor: exec.ctx.user_id,
        action: AUDIT_ACTIONS.BANK_CONNECTION_REVOKE,
        result: "success",
        scope: prepared.scope,
        ip: null,
        userAgent: "tresorium-worker",
      });
    },
  };
}

export function registerBankRoutes(
  app: FastifyInstance,
  options: RegisterBankRoutesOptions = {},
): void {
  const auditTarget = {
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled ?? Boolean(options.auditDb),
  };

  // Register M2-04 durable consent revocation retry handler globally (restoring prior handler on close)
  const previousHandler = getJobHandler(BANK_REVOKE_SESSION_JOB_KIND);
  const revokeHandler = createBankRevokeJobHandler({
    ...(options.workerPool ? { pool: options.workerPool } : {}),
    keyring: options.keyring,
    auditDb: options.auditDb,
    auditEnabled: auditTarget.auditEnabled,
    bankSyncProvider: options.bankSyncProvider,
    bankCallbackUrl: options.bankCallbackUrl,
    baseUrl: options.baseUrl,
  });
  const unregisterHandler = registerJobHandler(
    BANK_REVOKE_SESSION_JOB_KIND,
    revokeHandler,
  );
  app.addHook("onClose", async () => {
    unregisterHandler();
    if (previousHandler && !getJobHandler(BANK_REVOKE_SESSION_JOB_KIND)) {
      registerJobHandler(BANK_REVOKE_SESSION_JOB_KIND, previousHandler);
    }
  });

  // 1. GET /api/v1/banks/status
  registerV1Route(app, {
    method: "GET",
    path: "/banks/status",
    scope: "read:accounts",
    summary:
      "Inspect Enable Banking AIS configuration status and fixed OAuth callback URL without performing outbound calls",
    tags: ["banks"],
    responseSchema: BankStatusResponseSchema,
    handler: async ({ ctx, withScope: runScoped }) => {
      const status: BankStatusResponseDto = await runScoped(async (tx) => {
        const defaultCallbackUrl = resolveDefaultCallbackUrl(options);
        if (isEnableBankSyncProvider(options.bankSyncProvider)) {
          const configured = options.bankSyncProvider.isConfigured();
          return {
            provider: ENABLE_BANKING_PROVIDER_ID,
            configured,
            source: configured ? "injected" : "none",
            appIdMasked: configured ? "configured" : null,
            callbackUrl: defaultCallbackUrl,
            canConfigure: ctx.role === "owner",
          };
        }

        const vaultRow =
          ctx.role === "owner" || ctx.role === "member"
            ? await resolveVaultCredentialsRow(tx)
            : null;
        if (vaultRow) {
          return {
            provider: ENABLE_BANKING_PROVIDER_ID,
            configured: true,
            source: "vault",
            appIdMasked: maskAppId(vaultRow.app_id),
            callbackUrl: vaultRow.redirect_url
              ? normalizeCallbackUrl(vaultRow.redirect_url)
              : defaultCallbackUrl,
            canConfigure: ctx.role === "owner",
          };
        }

        const envProvider = createEnableProvider({
          redirectUrl: defaultCallbackUrl,
        });
        if (envProvider.isConfigured()) {
          return {
            provider: ENABLE_BANKING_PROVIDER_ID,
            configured: true,
            source: "env",
            appIdMasked: maskAppId(process.env.ENABLE_BANKING_APP_ID),
            callbackUrl: defaultCallbackUrl,
            canConfigure: ctx.role === "owner",
          };
        }

        return {
          provider: ENABLE_BANKING_PROVIDER_ID,
          configured: false,
          source: "none",
          appIdMasked: null,
          callbackUrl: defaultCallbackUrl,
          canConfigure: ctx.role === "owner",
        };
      });

      return {
        statusCode: 200,
        body: status,
      };
    },
  });

  // 2. PUT /api/v1/banks/config (self-host owner stores appId + RSA private key sealed under shared DEK)
  registerV1Route(app, {
    method: "PUT",
    path: "/banks/config",
    scope: "admin:workspace",
    summary:
      "Store self-host Enable Banking app ID and RSA private key sealed under the workspace shared DEK (owner-only)",
    tags: ["banks"],
    bodySchema: PutBankConfigBodySchema,
    responseSchema: BankStatusResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const normalizedPkcs8 = normalizeRsaPrivateKeyToPkcs8(body.privateKeyPem);
      const redirectUrl =
        body.redirectUrl !== undefined && body.redirectUrl !== null
          ? normalizeCallbackUrl(body.redirectUrl)
          : null;

      const sharedScope = await resolveScopeByVisibility(tx!, "shared");
      await acquireBankConfigAdvisoryLock(tx!, ctx.workspace_id);
      const existing = await resolveVaultCredentialsRow(tx!);
      const defaultCallbackUrl = resolveDefaultCallbackUrl(options);
      const envProviderForCheck =
        existing === null
          ? createEnableProvider({
              redirectUrl: defaultCallbackUrl,
              ...(options.bankDispatcher
                ? { dispatcher: options.bankDispatcher }
                : {}),
            })
          : null;
      const currentEffectiveAppId = existing
        ? existing.app_id
        : envProviderForCheck?.isConfigured()
          ? (process.env.ENABLE_BANKING_APP_ID?.trim() || null)
          : null;

      if (currentEffectiveAppId !== null && currentEffectiveAppId !== body.appId) {
        const depCount = await countActiveBankConfigDependenciesInTx(tx!);
        if (depCount > 0) {
          throw new ConflictError(
            "Cannot replace Enable Banking app ID while active bank connections, authorizations, or revocation jobs exist",
            { code: "BANK_CONFIG_IN_USE" },
          );
        }
      }

      const recordId = existing?.id ?? crypto.randomUUID();

      const envelope = await seal(
        tx!,
        sharedScope,
        recordId,
        encodeSealedProviderCredentials({
          v: SEALED_CREDENTIAL_VERSION,
          provider: ENABLE_BANKING_PROVIDER_ID,
          appId: body.appId,
          privateKeyPem: normalizedPkcs8,
        }),
        options.keyring ? { keyring: options.keyring } : {},
      );

      if (existing) {
        await tx!.client.query(
          `UPDATE public.bank_provider_credentials
           SET app_id = $2::text,
               redirect_url = $3::text,
               secret_key_id = $4::uuid,
               secret_dek_version = $5::integer,
               secret_nonce = $6::bytea,
               secret_tag = $7::bytea,
               secret_ciphertext = $8::bytea,
               configured_by_user_id = $9::uuid,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid`,
          [
            recordId,
            body.appId,
            redirectUrl,
            envelope.keyId,
            envelope.version,
            Buffer.from(envelope.nonce),
            Buffer.from(envelope.tag),
            Buffer.from(envelope.ciphertext),
            ctx.user_id,
          ],
        );
      } else {
        await tx!.client.query(
          `INSERT INTO public.bank_provider_credentials (
             id, workspace_id, scope_id, owner_user_id, visibility,
             provider, app_id, redirect_url,
             secret_key_id, secret_dek_version,
             secret_nonce, secret_tag, secret_ciphertext,
             configured_by_user_id
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
             $5::text, $6::text, $7::text,
             $8::uuid, $9::integer,
             $10::bytea, $11::bytea, $12::bytea,
             $13::uuid
           )`,
          [
            recordId,
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            ENABLE_BANKING_PROVIDER_ID,
            body.appId,
            redirectUrl,
            envelope.keyId,
            envelope.version,
            Buffer.from(envelope.nonce),
            Buffer.from(envelope.tag),
            Buffer.from(envelope.ciphertext),
            ctx.user_id,
          ],
        );
      }

      return {
        statusCode: 200,
        body: {
          provider: ENABLE_BANKING_PROVIDER_ID,
          configured: true,
          source: "vault",
          appIdMasked: maskAppId(body.appId),
          callbackUrl: redirectUrl ?? defaultCallbackUrl,
          canConfigure: true,
        },
      };
    },
  });

  // 2b. DELETE /api/v1/banks/config (owner-only safe delete blocked when any workspace dependency exists)
  registerV1Route(app, {
    method: "DELETE",
    path: "/banks/config",
    scope: "admin:workspace",
    summary:
      "Remove vault-sealed Enable Banking credentials once no active bank connections, in-flight authorizations, or revocation jobs depend on them (owner-only)",
    tags: ["banks"],
    responseSchema: BankStatusResponseSchema,
    handler: async ({ request, ctx, tx }) => {
      await acquireBankConfigAdvisoryLock(tx!, ctx.workspace_id);
      const depCount = await countActiveBankConfigDependenciesInTx(tx!);
      if (depCount > 0) {
        throw new ConflictError(
          "Cannot delete Enable Banking configuration while active bank connections, authorizations, or revocation jobs exist",
          { code: "BANK_CONFIG_IN_USE" },
        );
      }

      const sharedScope = await resolveScopeByVisibility(tx!, "shared");
      await tx!.client.query(
        `DELETE FROM public.bank_provider_credentials
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND provider = $1::text`,
        [ENABLE_BANKING_PROVIDER_ID],
      );

      const meta = getRequestAuditMeta(request);
      scheduleBankAudit(tx!, auditTarget, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.BANK_CONFIG_DELETE,
        result: "success",
        scope: sharedScope,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
      });

      const defaultCallbackUrl = resolveDefaultCallbackUrl(options);
      if (isEnableBankSyncProvider(options.bankSyncProvider)) {
        const configured = options.bankSyncProvider.isConfigured();
        return {
          statusCode: 200,
          body: {
            provider: ENABLE_BANKING_PROVIDER_ID,
            configured,
            source: configured ? "injected" : "none",
            appIdMasked: configured ? "configured" : null,
            callbackUrl: defaultCallbackUrl,
            canConfigure: true,
          },
        };
      }

      const envProvider = createEnableProvider({
        redirectUrl: defaultCallbackUrl,
        ...(options.bankDispatcher ? { dispatcher: options.bankDispatcher } : {}),
      });
      if (envProvider.isConfigured()) {
        return {
          statusCode: 200,
          body: {
            provider: ENABLE_BANKING_PROVIDER_ID,
            configured: true,
            source: "env",
            appIdMasked: maskAppId(process.env.ENABLE_BANKING_APP_ID),
            callbackUrl: defaultCallbackUrl,
            canConfigure: true,
          },
        };
      }

      return {
        statusCode: 200,
        body: {
          provider: ENABLE_BANKING_PROVIDER_ID,
          configured: false,
          source: "none",
          appIdMasked: null,
          callbackUrl: defaultCallbackUrl,
          canConfigure: true,
        },
      };
    },
  });

  // 3. GET /api/v1/banks/aspsps?country=PL
  registerV1Route(app, {
    method: "GET",
    path: "/banks/aspsps",
    scope: "read:accounts",
    summary:
      "List real AIS-capable banks (ASPSPs) by ISO-3166 alpha-2 country code from Enable Banking",
    tags: ["banks"],
    querySchema: ListBankAspspsQuerySchema,
    responseSchema: ListBankAspspsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const { provider, country } = await runScoped(async (tx) => {
        const wsRes = await tx.client.query<{ country: string }>(
          "SELECT country FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1",
        );
        const resolvedCountry = (
          query.country ??
          wsRes.rows[0]?.country ??
          "PL"
        ).toUpperCase();
        const resolved = await resolveProviderInTx(tx, options);
        return {
          provider: resolved.provider,
          country: resolvedCountry,
        };
      });

      const aspsps = await provider.listAspsps(country, {
        ...(query.psuType ? { psuType: query.psuType } : {}),
      });

      return {
        statusCode: 200,
        body: {
          country,
          aspsps: aspsps.map((item) => ({
            name: item.name,
            country: item.country,
            logo: item.logo,
            bic: item.bic,
            maximumConsentValiditySeconds: item.maximumConsentValiditySeconds,
            psuTypes: [...item.psuTypes],
            beta: item.beta,
          })),
        },
      };
    },
  });

  // 4. POST /api/v1/banks/connect
  registerV1Route(app, {
    method: "POST",
    path: "/banks/connect",
    scope: "write:accounts",
    summary:
      "Start Enable Banking AIS authorization with single-use 10-minute state bound to caller, workspace, chosen scope, and fixed callback URL",
    tags: ["banks"],
    bodySchema: ConnectBankBodySchema,
    responseSchema: ConnectBankResponseSchema,
    prepare: async ({ ctx, body, withScope: runScoped }) => {
      const pre = await runScoped(async (tx) => {
        const targetScope = await resolveScopeByVisibility(tx, body.visibility);
        const resolved = await resolveProviderInTx(tx, options);
        if (!resolved.provider.isConfigured()) {
          throw new NotConfiguredError(
            "Enable Banking AIS provider is not configured",
            { code: "NOT_CONFIGURED" },
          );
        }

        if (options.entitlementProvider) {
          const grant = await options.entitlementProvider.get(ctx.workspace_id);
          if (grant.limits.connections !== null) {
            const cntRes = await tx.client.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt
               FROM public.bank_connections
               WHERE workspace_id = $1::uuid
                 AND status <> 'revoked'`,
              [ctx.workspace_id],
            );
            const activeCount = BigInt(cntRes.rows[0]?.cnt ?? "0");
            if (activeCount >= grant.limits.connections) {
              throw new ConflictError(
                "Workspace bank connection limit reached",
                { code: "ENTITLEMENT_LIMIT_REACHED" },
              );
            }
          }
        }

        return {
          targetScope,
          provider: resolved.provider,
          callbackUrl: resolved.callbackUrl,
          credentialIdentity: {
            source: resolved.source,
            appId: resolved.appId,
          } satisfies ActiveBankCredentialIdentity,
        };
      });

      const psuType: BankPsuTypeDto = body.psuType ?? "personal";
      const validDays = body.validDays ?? DEFAULT_CONSENT_VALIDITY_DAYS;
      const validUntil = new Date(
        Date.now() + validDays * 24 * 60 * 60 * 1000,
      ).toISOString();
      const rawState = crypto.randomBytes(32).toString("base64url");
      const stateHash = sha256Hex(rawState);

      // Call Enable Banking POST /auth strictly outside any DB transaction/lock
      const started = await pre.provider.beginAuthorization({
        aspspName: body.aspspName,
        aspspCountry: body.aspspCountry,
        state: rawState,
        redirectUrl: pre.callbackUrl,
        validUntil,
        psuType,
      });

      return {
        targetScope: pre.targetScope,
        callbackUrl: pre.callbackUrl,
        credentialIdentity: pre.credentialIdentity,
        stateHash,
        validUntil,
        psuType,
        authUrl: started.url,
      };
    },
    handler: async ({ ctx, body, prepared, tx }) => {
      // Phase 3: Serialize against concurrent config delete/replace and revalidate credential identity
      await acquireBankConfigAdvisoryLock(tx!, ctx.workspace_id);
      const currentIdentity = await resolveActiveBankCredentialIdentity(
        tx!,
        options,
      );
      if (
        currentIdentity.source !== prepared.credentialIdentity.source ||
        currentIdentity.appId !== prepared.credentialIdentity.appId
      ) {
        throw new ConflictError(
          "Workspace bank provider configuration changed while starting authorization",
          { code: "BANK_CONFIG_CHANGED" },
        );
      }

      const inserted = await tx!.client.query<{ expires_at: Date | string }>(
        `INSERT INTO public.bank_auth_states (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           user_id,
           provider,
           state_hash,
           aspsp_name,
           aspsp_country,
           psu_type,
           redirect_url,
           valid_until,
           created_at,
           expires_at
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::text,
           $7::text,
           $8::text,
           $9::text,
           $10::text,
           $11::text,
           $12::timestamptz,
           now(),
           now() + interval '10 minutes'
         )
         RETURNING expires_at`,
        [
          prepared.targetScope.workspace_id,
          prepared.targetScope.scope_id,
          prepared.targetScope.owner_user_id,
          prepared.targetScope.visibility,
          ctx.user_id,
          ENABLE_BANKING_PROVIDER_ID,
          prepared.stateHash,
          body.aspspName,
          body.aspspCountry,
          prepared.psuType,
          prepared.callbackUrl,
          prepared.validUntil,
        ],
      );

      return {
        statusCode: 201,
        body: {
          url: prepared.authUrl,
          expiresAt: toIsoInstant(inserted.rows[0]!.expires_at),
          aspspName: body.aspspName,
          aspspCountry: body.aspspCountry,
          visibility: body.visibility,
          psuType: prepared.psuType,
        },
      };
    },
  });

  // 5. GET /api/v1/banks/callback (session-bound, atomic single-use state check, sealed session, ZERO query logging)
  registerV1Route(app, {
    method: "GET",
    path: "/banks/callback",
    scope: "write:accounts",
    requireSessionOnly: true,
    idempotent: false,
    summary:
      "Complete Enable Banking AIS authorization callback (session-bound, atomic single-use state verification, vault-sealed session storage, zero query logging)",
    tags: ["banks"],
    querySchema: BankCallbackQuerySchema,
    responseSchema: BankConnectionResponseSchema,
    handler: async ({ request, ctx, query, withScope: runScoped }) => {
      const meta = getRequestAuditMeta(request);
      const isHtmlNav = prefersHtmlNavigation(request);

      const executeCallback = async (): Promise<{
        readonly connection: BankConnectionDto;
        readonly isReconnect: boolean;
      }> => {
        const rawState = query.state?.trim() ?? "";
        const rawCode = query.code?.trim() ?? "";
        const rawError = query.error?.trim() ?? "";
        const reconnectConnectionId = parseReconnectConnectionId(rawState);

        if (rawError.length > 0) {
          // Consume matching state if supplied so cancelled attempts cannot be replayed
          if (rawState.length > 0) {
            const stateHash = sha256Hex(rawState);
            await runScoped(async (tx) => {
              await tx.client.query(
                `UPDATE public.bank_auth_states
                 SET consumed_at = now(),
                     revision = revision + 1
                 WHERE workspace_id = $1::uuid
                   AND user_id = $2::uuid
                   AND state_hash = $3::text
                   AND consumed_at IS NULL`,
                [ctx.workspace_id, ctx.user_id, stateHash],
              );
            }).catch(() => undefined);
          }
          await emitBankAuditEvent(auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE,
            result: "denied",
            ip: meta.auditIp,
            userAgent: meta.auditUserAgent,
          });
          throw new BankConsentStateError(
            "Bank authorization was cancelled or denied by the bank",
            { code: "BANK_AUTHORIZATION_DENIED" },
          );
        }

        if (rawState.length === 0 || rawCode.length === 0) {
          throw new BankConsentStateError(
            "Missing required authorization code or state parameter",
            { code: "INVALID_BANK_STATE" },
          );
        }

        const stateHash = sha256Hex(rawState);

        // Phase 1: Atomically claim single-use state bound to (workspace_id, user_id, TTL <= 10 min)
        const claimed = await runScoped(async (tx) => {
          const updateRes = await tx.client.query<BankAuthStateDbRow>(
            `UPDATE public.bank_auth_states
             SET consumed_at = now(),
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND user_id = $2::uuid
               AND state_hash = $3::text
               AND consumed_at IS NULL
               AND expires_at > now()
             RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                       user_id, provider, aspsp_name, aspsp_country, psu_type,
                       redirect_url, valid_until, expires_at, created_at`,
            [ctx.workspace_id, ctx.user_id, stateHash],
          );
          const stateRow = updateRes.rows[0];
          if (!stateRow) {
            return null;
          }
          const resolved = await resolveProviderInTx(tx, options);
          return {
            stateRow,
            provider: resolved.provider,
            expectedCallbackUrl: resolved.callbackUrl,
            credentialIdentity: {
              source: resolved.source,
              appId: resolved.appId,
            } satisfies ActiveBankCredentialIdentity,
          };
        });

        if (!claimed) {
          await emitBankAuditEvent(auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE,
            result: "denied",
            ip: meta.auditIp,
            userAgent: meta.auditUserAgent,
          });
          throw new BankConsentStateError(
            "Invalid, expired, cross-user, cross-workspace, or already used bank consent state",
            { code: "INVALID_BANK_STATE" },
          );
        }

        if (claimed.stateRow.redirect_url !== claimed.expectedCallbackUrl) {
          await emitBankAuditEvent(auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE,
            result: "denied",
            ip: meta.auditIp,
            userAgent: meta.auditUserAgent,
          });
          throw new BankConsentStateError(
            "Callback redirect URL does not match bound consent state",
            { code: "INVALID_BANK_STATE" },
          );
        }

        // Phase 2: Exchange code ONCE strictly outside DB transaction/locks
        const authorized = await claimed.provider.completeAuthorization(rawCode);

        // Wrap ALL post-exchange work (getSession + Phase 3 persistence/limit check)
        // so ANY failure revokes the remote session best-effort and never orphans it.
        try {
          const verified = await claimed.provider.getSession(authorized.sessionId);

          if (verified.status !== "AUTHORIZED") {
            throw new EnableBankingHttpError(
              `Bank session verification failed (status=${verified.status})`,
              { upstreamStatus: 502, retryable: false },
            );
          }

          if (
            verified.aspspCountry !== null &&
            verified.aspspCountry !== claimed.stateRow.aspsp_country
          ) {
            throw new BankConsentStateError(
              "Authorized session ASPSP country does not match initiated consent",
              { code: "INVALID_BANK_SESSION" },
            );
          }

          // Phase 3: Persist vault-sealed session & discovered account links in chosen scope
          // (either creating a new connection or reconnecting an existing connection in place!)
          return await runScoped(async (tx) => {
            await acquireBankConfigAdvisoryLock(tx, ctx.workspace_id);
            const currentIdentity = await resolveActiveBankCredentialIdentity(
              tx,
              options,
            );
            if (
              currentIdentity.source !== claimed.credentialIdentity.source ||
              currentIdentity.appId !== claimed.credentialIdentity.appId
            ) {
              throw new ConflictError(
                "Workspace bank provider configuration changed during authorization callback",
                { code: "BANK_CONFIG_CHANGED" },
              );
            }

            const chosenScope: Scope = {
              workspace_id: claimed.stateRow.workspace_id,
              scope_id: claimed.stateRow.scope_id,
              owner_user_id: claimed.stateRow.owner_user_id,
              visibility: claimed.stateRow.visibility,
            };

            const validUntil = verified.validUntil || authorized.validUntil;
            const discoveredAccounts =
              authorized.accounts.length > 0
                ? authorized.accounts
                : verified.accountUids.map((uid) => ({
                    uid,
                    ibanMasked: null,
                    name: `Account ${uid.slice(0, 8)}`,
                    currency: "EUR",
                    cashAccountType: null,
                  }));

            if (reconnectConnectionId !== null) {
              const existingRes = await tx.client.query<BankConnectionDbRow>(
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
                [reconnectConnectionId],
              );
              const existingConn = existingRes.rows[0];
              if (
                !existingConn ||
                existingConn.status === "revoked" ||
                existingConn.status === "revoking" ||
                existingConn.workspace_id !== chosenScope.workspace_id ||
                existingConn.scope_id !== chosenScope.scope_id ||
                existingConn.owner_user_id !== chosenScope.owner_user_id ||
                existingConn.visibility !== chosenScope.visibility ||
                existingConn.aspsp_name !== claimed.stateRow.aspsp_name ||
                existingConn.aspsp_country !== claimed.stateRow.aspsp_country ||
                existingConn.psu_type !== claimed.stateRow.psu_type
              ) {
                throw new BankConsentStateError(
                  "Reconnect target bank connection is missing, revoked, or does not match bound consent state",
                  { code: "INVALID_BANK_SESSION" },
                );
              }

              const envelope = await seal(
                tx,
                chosenScope,
                existingConn.id,
                encodeSealedBankSession({
                  v: SEALED_SESSION_VERSION,
                  provider: ENABLE_BANKING_PROVIDER_ID,
                  sessionId: authorized.sessionId,
                  aspspName: claimed.stateRow.aspsp_name,
                  aspspCountry: claimed.stateRow.aspsp_country,
                  psuType: claimed.stateRow.psu_type,
                  authorizedAt: verified.authorizedAt ?? new Date().toISOString(),
                }),
                options.keyring ? { keyring: options.keyring } : {},
              );

              // Pause background sync until user explicitly confirms account mappings!
              await tx.client.query(
                `UPDATE public.bank_connections
                 SET status = 'active',
                     valid_until = $2::timestamptz,
                     session_key_id = $3::uuid,
                     session_dek_version = $4::integer,
                     session_nonce = $5::bytea,
                     session_tag = $6::bytea,
                     session_ciphertext = $7::bytea,
                     reminder_windows_sent = '{}'::integer[],
                     retry_after_at = NULL,
                     next_sync_at = NULL,
                     last_error_code = $8::text,
                     last_error = NULL,
                     revision = revision + 1
                 WHERE id = $1::uuid`,
                [
                  existingConn.id,
                  validUntil,
                  envelope.keyId,
                  envelope.version,
                  Buffer.from(envelope.nonce),
                  Buffer.from(envelope.tag),
                  Buffer.from(envelope.ciphertext),
                  ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE,
                ],
              );

              await disableBankConnectionSchedule(tx, chosenScope, existingConn.id);

              // Reconcile remote links WITHOUT duplicating existing links or local accounts!
              const existingLinksRes = await tx.client.query<BankAccountLinkDbRow>(
                `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                        bank_connection_id, remote_account_uid, account_id, iban_masked,
                        account_name, currency, sync_cursor, watermark_date,
                        last_balance_minor::text AS last_balance_minor,
                        last_balance_currency, last_balance_at, pending_count, active,
                        created_at, revision::text AS revision
                 FROM public.bank_account_links
                 WHERE bank_connection_id = $1::uuid
                 ORDER BY created_at ASC, id ASC`,
                [existingConn.id],
              );
              const existingByUid = new Map<string, BankAccountLinkDbRow>();
              for (const l of existingLinksRes.rows) {
                existingByUid.set(l.remote_account_uid, l);
              }
              const discoveredUids = new Set(discoveredAccounts.map((a) => a.uid));

              // Deactivate all links until user explicitly confirms account mappings
              await tx.client.query(
                `UPDATE public.bank_account_links
                 SET active = false,
                     sync_cursor = NULL,
                     active_sync_pass_id = NULL,
                     active_sync_consumed_tx_ids = NULL,
                     revision = revision + 1
                 WHERE bank_connection_id = $1::uuid`,
                [existingConn.id],
              );

              const obsoleteMappedLinks = existingLinksRes.rows.filter(
                (l) => !discoveredUids.has(l.remote_account_uid) && l.account_id !== null,
              );

              for (const acc of discoveredAccounts) {
                const match = existingByUid.get(acc.uid);
                if (match) {
                  await tx.client.query(
                    `UPDATE public.bank_account_links
                     SET iban_masked = COALESCE($2::text, iban_masked),
                         account_name = $3::text,
                         currency = $4::text,
                         active = false,
                         sync_cursor = NULL,
                         active_sync_pass_id = NULL,
                         active_sync_consumed_tx_ids = NULL,
                         revision = revision + 1
                     WHERE id = $1::uuid`,
                    [match.id, acc.ibanMasked, acc.name, acc.currency],
                  );
                } else {
                  // If bank rotated remote_account_uid on re-consent, carry suggested
                  // local account, watermark, and last balance onto the new link.
                  let carriedIdx = obsoleteMappedLinks.findIndex(
                    (old) =>
                      old.currency === acc.currency &&
                      acc.ibanMasked !== null &&
                      old.iban_masked === acc.ibanMasked,
                  );
                  if (carriedIdx < 0 && acc.ibanMasked === null) {
                    carriedIdx = obsoleteMappedLinks.findIndex(
                      (old) =>
                        old.currency === acc.currency &&
                        old.iban_masked === null &&
                        old.account_name === acc.name,
                    );
                  }
                  const carried =
                    carriedIdx >= 0
                      ? obsoleteMappedLinks.splice(carriedIdx, 1)[0]
                      : undefined;
                  await tx.client.query(
                    `INSERT INTO public.bank_account_links (
                       workspace_id,
                       scope_id,
                       owner_user_id,
                       visibility,
                       bank_connection_id,
                       remote_account_uid,
                       account_id,
                       iban_masked,
                       account_name,
                       currency,
                       watermark_date,
                       last_balance_minor,
                       last_balance_currency,
                       last_balance_at,
                       active
                     )
                     VALUES (
                       $1::uuid,
                       $2::uuid,
                       $3::uuid,
                       $4::text,
                       $5::uuid,
                       $6::text,
                       $7::uuid,
                       $8::text,
                       $9::text,
                       $10::text,
                       $11::date,
                       $12::bigint,
                       $13::text,
                       $14::timestamptz,
                       false
                     )`,
                    [
                      chosenScope.workspace_id,
                      chosenScope.scope_id,
                      chosenScope.owner_user_id,
                      chosenScope.visibility,
                      existingConn.id,
                      acc.uid,
                      carried?.account_id ?? null,
                      acc.ibanMasked,
                      acc.name,
                      acc.currency,
                      carried?.watermark_date
                        ? toOptionalIsoDay(carried.watermark_date)
                        : null,
                      carried?.last_balance_minor ?? null,
                      carried?.last_balance_currency ?? null,
                      carried?.last_balance_at
                        ? toIsoInstant(carried.last_balance_at)
                        : null,
                    ],
                  );
                }
              }

              // Delete all obsolete links absent from the new session's authorized
              // accounts (both rotated-UID predecessors and accounts deselected during
              // SCA) so they never duplicate in UI or brick the new consent on sync.
              const obsoleteLinkIds = existingLinksRes.rows
                .filter((l) => !discoveredUids.has(l.remote_account_uid))
                .map((l) => l.id);
              if (obsoleteLinkIds.length > 0) {
                await tx.client.query(
                  `DELETE FROM public.bank_account_links
                   WHERE bank_connection_id = $1::uuid
                     AND id = ANY($2::uuid[])`,
                  [existingConn.id, obsoleteLinkIds],
                );
              }

              scheduleBankAudit(tx, auditTarget, {
                actor: ctx.user_id,
                action: AUDIT_ACTIONS.BANK_CONNECTION_RECONNECT,
                result: "success",
                scope: chosenScope,
                ip: meta.auditIp,
                userAgent: meta.auditUserAgent,
              });

              const loaded = await loadConnectionWithLinks(tx, existingConn.id);
              if (!loaded) {
                throw new Error("Failed to read reconnected bank connection");
              }
              return { connection: loaded, isReconnect: true };
            }

            // Fresh connection flow: serialize concurrent creations & enforce entitlement limits
            await tx.client.query(
              "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))",
              [`tresorium:bank_connections_limit:${ctx.workspace_id}`],
            );

            if (options.entitlementProvider) {
              const grant = await options.entitlementProvider.get(
                ctx.workspace_id,
              );
              if (grant.limits.connections !== null) {
                const cntRes = await tx.client.query<{ cnt: string }>(
                  `SELECT COUNT(*)::text AS cnt
                   FROM public.bank_connections
                   WHERE workspace_id = $1::uuid
                     AND status <> 'revoked'`,
                  [ctx.workspace_id],
                );
                const activeCount = BigInt(cntRes.rows[0]?.cnt ?? "0");
                if (activeCount >= grant.limits.connections) {
                  throw new ConflictError(
                    "Workspace bank connection limit reached",
                    { code: "ENTITLEMENT_LIMIT_REACHED" },
                  );
                }
              }
            }

            const connectionId = crypto.randomUUID();
            const envelope = await seal(
              tx,
              chosenScope,
              connectionId,
              encodeSealedBankSession({
                v: SEALED_SESSION_VERSION,
                provider: ENABLE_BANKING_PROVIDER_ID,
                sessionId: authorized.sessionId,
                aspspName: claimed.stateRow.aspsp_name,
                aspspCountry: claimed.stateRow.aspsp_country,
                psuType: claimed.stateRow.psu_type,
                authorizedAt: verified.authorizedAt ?? new Date().toISOString(),
              }),
              options.keyring ? { keyring: options.keyring } : {},
            );

            await tx.client.query(
              `INSERT INTO public.bank_connections (
                 id,
                 workspace_id,
                 scope_id,
                 owner_user_id,
                 visibility,
                 connected_by_user_id,
                 provider,
                 aspsp_name,
                 aspsp_country,
                 psu_type,
                 status,
                 valid_until,
                 session_key_id,
                 session_dek_version,
                 session_nonce,
                 session_tag,
                 session_ciphertext,
                 next_sync_at
               )
               VALUES (
                 $1::uuid,
                 $2::uuid,
                 $3::uuid,
                 $4::uuid,
                 $5::text,
                 $6::uuid,
                 $7::text,
                 $8::text,
                 $9::text,
                 $10::text,
                 'active',
                 $11::timestamptz,
                 $12::uuid,
                 $13::integer,
                 $14::bytea,
                 $15::bytea,
                 $16::bytea,
                 now() + ($17::integer * interval '1 hour')
               )`,
              [
                connectionId,
                chosenScope.workspace_id,
                chosenScope.scope_id,
                chosenScope.owner_user_id,
                chosenScope.visibility,
                ctx.user_id,
                ENABLE_BANKING_PROVIDER_ID,
                claimed.stateRow.aspsp_name,
                claimed.stateRow.aspsp_country,
                claimed.stateRow.psu_type,
                validUntil,
                envelope.keyId,
                envelope.version,
                Buffer.from(envelope.nonce),
                Buffer.from(envelope.tag),
                Buffer.from(envelope.ciphertext),
                DEFAULT_SYNC_INTERVAL_HOURS,
              ],
            );

            for (const acc of discoveredAccounts) {
              await tx.client.query(
                `INSERT INTO public.bank_account_links (
                   workspace_id,
                   scope_id,
                   owner_user_id,
                   visibility,
                   bank_connection_id,
                   remote_account_uid,
                   account_id,
                   iban_masked,
                   account_name,
                   currency,
                   active
                 )
                 VALUES (
                   $1::uuid,
                   $2::uuid,
                   $3::uuid,
                   $4::text,
                   $5::uuid,
                   $6::text,
                   NULL,
                   $7::text,
                   $8::text,
                   $9::text,
                   true
                 )`,
                [
                  chosenScope.workspace_id,
                  chosenScope.scope_id,
                  chosenScope.owner_user_id,
                  chosenScope.visibility,
                  connectionId,
                  acc.uid,
                  acc.ibanMasked,
                  acc.name,
                  acc.currency,
                ],
              );
            }

            scheduleBankAudit(tx, auditTarget, {
              actor: ctx.user_id,
              action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE,
              result: "success",
              scope: chosenScope,
              ip: meta.auditIp,
              userAgent: meta.auditUserAgent,
            });

            const loaded = await loadConnectionWithLinks(tx, connectionId);
            if (!loaded) {
              throw new Error("Failed to read newly created bank connection");
            }
            return { connection: loaded, isReconnect: false };
          });
        } catch (err) {
          await claimed.provider
            .revokeSession(authorized.sessionId)
            .catch(() => undefined);
          throw err;
        }
      };

      try {
        const { connection, isReconnect } = await executeCallback();
        if (isHtmlNav) {
          return {
            statusCode: 302,
            redirectTo: isReconnect
              ? "/banks#bank_status=reconnected"
              : "/banks#bank_status=connected",
          };
        }
        return {
          statusCode: 200,
          body: { connection },
        };
      } catch (err) {
        if (isHtmlNav) {
          const safeCode = mapCallbackErrorCodeForRedirect(err);
          return {
            statusCode: 302,
            redirectTo: `/banks#bank_error=${encodeURIComponent(safeCode)}`,
          };
        }
        throw err;
      }
    },
  });

  // 6. GET /api/v1/banks/connections
  registerV1Route(app, {
    method: "GET",
    path: "/banks/connections",
    scope: "read:accounts",
    summary:
      "List visible Enable Banking AIS connections and discovered remote account links in active scope view",
    tags: ["banks"],
    querySchema: ListBankConnectionsQuerySchema,
    responseSchema: ListBankConnectionsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view = parseViewParam(query.view, DEFAULT_VIEW);
      const includeRevoked = query.includeRevoked === "true";

      const connections = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) return [];

        const connRes = await tx.client.query<BankConnectionDbRow>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
                  status, valid_until,
                  session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext,
                  last_sync_at, last_success_at, next_sync_at, retry_after_at,
                  last_error_code, last_error, reminder_windows_sent,
                  revoked_at, created_at, revision::text AS revision
           FROM public.bank_connections
           WHERE scope_id = ANY($1::uuid[])
             AND ($2::boolean OR status <> 'revoked')
           ORDER BY created_at DESC, id DESC`,
          [scopeIds, includeRevoked],
        );

        if (connRes.rows.length === 0) return [];
        const connIds = connRes.rows.map((r) => r.id);

        const linksRes = await tx.client.query<BankAccountLinkDbRow>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  bank_connection_id, remote_account_uid, account_id, iban_masked,
                  account_name, currency, sync_cursor, watermark_date,
                  last_balance_minor::text AS last_balance_minor,
                  last_balance_currency, last_balance_at, pending_count, active,
                  created_at, revision::text AS revision
           FROM public.bank_account_links
           WHERE bank_connection_id = ANY($1::uuid[])
           ORDER BY created_at ASC, id ASC`,
          [connIds],
        );

        const linksByConn = new Map<string, BankAccountLinkDbRow[]>();
        for (const link of linksRes.rows) {
          const list = linksByConn.get(link.bank_connection_id) ?? [];
          list.push(link);
          linksByConn.set(link.bank_connection_id, list);
        }

        return connRes.rows.map((row) =>
          mapConnectionRow(row, linksByConn.get(row.id) ?? []),
        );
      });

      return {
        statusCode: 200,
        body: { connections },
      };
    },
  });

  // 7. POST /api/v1/banks/connections/:id/accounts (strict same-scope account mapping)
  registerV1Route(app, {
    method: "POST",
    path: "/banks/connections/:id/accounts",
    scope: "write:accounts",
    summary:
      "Map discovered remote bank accounts strictly to local ledger accounts in the exact same scope",
    tags: ["banks"],
    paramsSchema: BankConnectionIdParamsSchema,
    bodySchema: MapBankAccountsBodySchema,
    responseSchema: BankConnectionResponseSchema,
    handler: async ({ params, body, tx }) => {
      const connRes = await tx!.client.query<BankConnectionDbRow>(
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
        [params.id],
      );
      const conn = connRes.rows[0];
      if (!conn) {
        throw new NotFoundError("Bank connection not found", {
          code: "NOT_FOUND",
        });
      }
      if (conn.status === "revoking" || conn.status === "revoked") {
        throw new ConflictError(
          "Cannot map accounts on a revoked or revoking bank connection",
          { code: "CONNECTION_REVOKED" },
        );
      }

      const existingLinksRes = await tx!.client.query<{ id: string }>(
        `SELECT id
         FROM public.bank_account_links
         WHERE bank_connection_id = $1::uuid`,
        [conn.id],
      );
      const validLinkIds = new Set(existingLinksRes.rows.map((r) => r.id));

      for (const mapping of body.mappings) {
        if (!validLinkIds.has(mapping.linkId)) {
          throw new NotFoundError(
            "Bank account link not found for this connection",
            { code: "BANK_ACCOUNT_LINK_NOT_FOUND" },
          );
        }

        if (mapping.accountId !== null) {
          const accRes = await tx!.client.query<{
            id: string;
            workspace_id: string;
            scope_id: string;
            owner_user_id: string;
            visibility: string;
            archived_at: Date | string | null;
          }>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility, archived_at
             FROM public.accounts
             WHERE id = $1::uuid
             LIMIT 1`,
            [mapping.accountId],
          );
          const acc = accRes.rows[0];
          if (!acc) {
            throw new NotFoundError("Target ledger account not found", {
              code: "ACCOUNT_NOT_FOUND",
            });
          }
          if (
            acc.workspace_id !== conn.workspace_id ||
            acc.scope_id !== conn.scope_id ||
            acc.owner_user_id !== conn.owner_user_id ||
            acc.visibility !== conn.visibility
          ) {
            throw new ValidationError(
              "Remote bank account can only be mapped to a local ledger account in the exact same scope",
              { code: "ACCOUNT_SCOPE_MISMATCH" },
            );
          }
          if (acc.archived_at !== null) {
            throw new ValidationError(
              "Cannot map remote bank account to an archived ledger account",
              { code: "ACCOUNT_ARCHIVED" },
            );
          }
        }

        await tx!.client.query(
          `UPDATE public.bank_account_links
           SET account_id = $2::uuid,
               active = ($2::uuid IS NOT NULL),
               revision = revision + 1
           WHERE id = $1::uuid
             AND bank_connection_id = $3::uuid`,
          [mapping.linkId, mapping.accountId, conn.id],
        );
      }

      const connScope: Scope = {
        workspace_id: conn.workspace_id,
        scope_id: conn.scope_id,
        owner_user_id: conn.owner_user_id,
        visibility: conn.visibility,
      };

      const activeMappedRes = await tx!.client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.bank_account_links
         WHERE bank_connection_id = $1::uuid
           AND active = true
           AND account_id IS NOT NULL`,
        [conn.id],
      );
      const hasMappedActiveLinks =
        Number.parseInt(activeMappedRes.rows[0]?.cnt ?? "0", 10) > 0;
      const consentStillValid =
        Date.parse(toIsoInstant(conn.valid_until)) > Date.now();
      const shouldResumeSync =
        hasMappedActiveLinks &&
        consentStillValid &&
        (conn.status === "active" || conn.status === "error");
      const nextSyncDate = new Date(
        Date.now() + BANK_SYNC_INTERVAL_SECONDS * 1000,
      );

      if (shouldResumeSync) {
        await tx!.client.query(
          `UPDATE public.bank_connections
           SET next_sync_at = COALESCE(next_sync_at, $2::timestamptz),
               last_error_code = CASE
                 WHEN last_error_code = $3::text THEN NULL
                 ELSE last_error_code
               END,
               last_error = CASE
                 WHEN last_error_code = $3::text THEN NULL
                 ELSE last_error
               END,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [
            conn.id,
            nextSyncDate.toISOString(),
            ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE,
          ],
        );
        await scheduleBankConnectionSync(tx!, connScope, conn.id, {
          nextRunAt: nextSyncDate,
        });
      } else {
        await tx!.client.query(
          `UPDATE public.bank_connections
           SET next_sync_at = NULL,
               last_error_code = CASE
                 WHEN last_error_code = $2::text THEN NULL
                 ELSE last_error_code
               END,
               last_error = CASE
                 WHEN last_error_code = $2::text THEN NULL
                 ELSE last_error
               END,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [conn.id, ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE],
        );
        await disableBankConnectionSchedule(tx!, connScope, conn.id);
      }

      const updated = await loadConnectionWithLinks(tx!, conn.id);
      if (!updated) {
        throw new NotFoundError("Bank connection not found", {
          code: "NOT_FOUND",
        });
      }

      return {
        statusCode: 200,
        body: { connection: updated },
      };
    },
  });

  // 7b. POST /api/v1/banks/connections/:id/reconnect (fresh consent bound to existing connection)
  registerV1Route(app, {
    method: "POST",
    path: "/banks/connections/:id/reconnect",
    scope: "write:accounts",
    summary:
      "Initiate fresh Enable Banking AIS authorization bound to an existing connection, requiring explicit account-mapping confirmation before resuming sync",
    tags: ["banks"],
    paramsSchema: BankConnectionIdParamsSchema,
    bodySchema: ReconnectBankBodySchema,
    responseSchema: ReconnectBankResponseSchema,
    prepare: async ({ params, body, withScope: runScoped }) => {
      const pre = await runScoped(async (tx) => {
        const res = await tx.client.query<BankConnectionDbRow>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
                  status, valid_until,
                  session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext,
                  last_sync_at, last_success_at, next_sync_at, retry_after_at,
                  last_error_code, last_error, reminder_windows_sent,
                  revoked_at, created_at, revision::text AS revision
           FROM public.bank_connections
           WHERE id = $1::uuid
           LIMIT 1`,
          [params.id],
        );
        const conn = res.rows[0];
        if (!conn) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }
        if (conn.status === "revoked" || conn.status === "revoking") {
          throw new ConflictError(
            "Revoked bank connections cannot be reconnected; start a new connection instead",
            { code: "CONNECTION_REVOKED" },
          );
        }

        const resolved = await resolveProviderInTx(tx, options);
        if (!resolved.provider.isConfigured()) {
          throw new NotConfiguredError(
            "Enable Banking AIS provider is not configured",
            { code: "NOT_CONFIGURED" },
          );
        }

        return {
          connectionId: conn.id,
          targetScope: {
            workspace_id: conn.workspace_id,
            scope_id: conn.scope_id,
            owner_user_id: conn.owner_user_id,
            visibility: conn.visibility,
          } satisfies Scope,
          aspspName: conn.aspsp_name,
          aspspCountry: conn.aspsp_country,
          psuType: conn.psu_type,
          provider: resolved.provider,
          callbackUrl: resolved.callbackUrl,
          credentialIdentity: {
            source: resolved.source,
            appId: resolved.appId,
          } satisfies ActiveBankCredentialIdentity,
        };
      });

      const validDays = body.validDays ?? DEFAULT_CONSENT_VALIDITY_DAYS;
      const validUntil = new Date(
        Date.now() + validDays * 24 * 60 * 60 * 1000,
      ).toISOString();
      const rawState = `r.${pre.connectionId}.${crypto.randomBytes(24).toString("base64url")}`;
      const stateHash = sha256Hex(rawState);

      const started = await pre.provider.beginAuthorization({
        aspspName: pre.aspspName,
        aspspCountry: pre.aspspCountry,
        state: rawState,
        redirectUrl: pre.callbackUrl,
        validUntil,
        psuType: pre.psuType,
      });

      return {
        connectionId: pre.connectionId,
        targetScope: pre.targetScope,
        aspspName: pre.aspspName,
        aspspCountry: pre.aspspCountry,
        psuType: pre.psuType,
        callbackUrl: pre.callbackUrl,
        credentialIdentity: pre.credentialIdentity,
        stateHash,
        validUntil,
        authUrl: started.url,
      };
    },
    handler: async ({ ctx, prepared, tx }) => {
      // Phase 3: Serialize against concurrent config delete/replace and revalidate credential + connection state
      await acquireBankConfigAdvisoryLock(tx!, ctx.workspace_id);
      const currentIdentity = await resolveActiveBankCredentialIdentity(
        tx!,
        options,
      );
      if (
        currentIdentity.source !== prepared.credentialIdentity.source ||
        currentIdentity.appId !== prepared.credentialIdentity.appId
      ) {
        throw new ConflictError(
          "Workspace bank provider configuration changed while reconnecting authorization",
          { code: "BANK_CONFIG_CHANGED" },
        );
      }

      const connCheck = await tx!.client.query<{ status: string }>(
        `SELECT status
         FROM public.bank_connections
         WHERE id = $1::uuid
         FOR UPDATE`,
        [prepared.connectionId],
      );
      const liveConn = connCheck.rows[0];
      if (!liveConn) {
        throw new NotFoundError("Bank connection not found", {
          code: "NOT_FOUND",
        });
      }
      if (liveConn.status === "revoked" || liveConn.status === "revoking") {
        throw new ConflictError(
          "Revoked bank connections cannot be reconnected; start a new connection instead",
          { code: "CONNECTION_REVOKED" },
        );
      }

      const inserted = await tx!.client.query<{ expires_at: Date | string }>(
        `INSERT INTO public.bank_auth_states (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           user_id,
           provider,
           state_hash,
           aspsp_name,
           aspsp_country,
           psu_type,
           redirect_url,
           valid_until,
           created_at,
           expires_at
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::text,
           $7::text,
           $8::text,
           $9::text,
           $10::text,
           $11::text,
           $12::timestamptz,
           now(),
           now() + interval '10 minutes'
         )
         RETURNING expires_at`,
        [
          prepared.targetScope.workspace_id,
          prepared.targetScope.scope_id,
          prepared.targetScope.owner_user_id,
          prepared.targetScope.visibility,
          ctx.user_id,
          ENABLE_BANKING_PROVIDER_ID,
          prepared.stateHash,
          prepared.aspspName,
          prepared.aspspCountry,
          prepared.psuType,
          prepared.callbackUrl,
          prepared.validUntil,
        ],
      );

      return {
        statusCode: 201,
        body: {
          connectionId: prepared.connectionId,
          url: prepared.authUrl,
          expiresAt: toIsoInstant(inserted.rows[0]!.expires_at),
          aspspName: prepared.aspspName,
          aspspCountry: prepared.aspspCountry,
          visibility: prepared.targetScope.visibility,
          psuType: prepared.psuType,
        },
      };
    },
  });

  // 8. DELETE /api/v1/banks/connections/:id (ALWAYS available via consent_revocation capability!)
  registerV1Route(app, {
    method: "DELETE",
    path: "/banks/connections/:id",
    scope: "write:accounts",
    capability: "consent_revocation",
    summary:
      "Immediately halt sync, revoke Enable Banking AIS session (with durable retry on transient upstream errors), erase local sealed secret, and emit audit event (always available)",
    tags: ["banks"],
    paramsSchema: BankConnectionIdParamsSchema,
    responseSchema: DisconnectBankConnectionResponseSchema,
    prepare: async ({ params, withScope: runScoped }) => {
      // Phase 1: Lock connection, immediately halt sync, unseal sessionId
      const phase1 = await runScoped(async (tx) => {
        const res = await tx.client.query<BankConnectionDbRow>(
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
          [params.id],
        );
        const conn = res.rows[0];
        if (!conn) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }

        if (conn.status === "revoked") {
          return {
            kind: "already_revoked" as const,
            connectionId: conn.id,
          };
        }

        const connScope: Scope = {
          workspace_id: conn.workspace_id,
          scope_id: conn.scope_id,
          owner_user_id: conn.owner_user_id,
          visibility: conn.visibility,
        };

        if (conn.status === "revoking") {
          const pendingJobRes = await tx.client.query<{ id: string }>(
            `SELECT id
             FROM public.job_outbox
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND kind = $3::text
               AND resource_id = $4::uuid
               AND status IN ('pending', 'dispatched', 'running', 'retry')
             LIMIT 1`,
            [
              conn.workspace_id,
              conn.scope_id,
              BANK_REVOKE_SESSION_JOB_KIND,
              conn.id,
            ],
          );
          if (pendingJobRes.rows[0]) {
            return {
              kind: "already_queued" as const,
              connectionId: conn.id,
              scope: connScope,
            };
          }
        }

        const sealed = await openBankConnectionSession(tx, conn, {
          ...(options.keyring ? { keyring: options.keyring } : {}),
        });
        const resolved = await resolveProviderInTx(tx, options);

        // Immediately halt all future syncs & deactivate links BEFORE external DELETE call
        await tx.client.query(
          `UPDATE public.bank_connections
           SET status = 'revoking',
               next_sync_at = NULL,
               retry_after_at = NULL,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [conn.id],
        );

        await tx.client.query(
          `UPDATE public.bank_account_links
           SET active = false,
               revision = revision + 1
           WHERE bank_connection_id = $1::uuid
             AND active = true`,
          [conn.id],
        );

        await disableBankConnectionSchedule(tx, connScope, conn.id);

        // Atomically claim single-flight revocation by enqueuing a delayed durable fallback
        // outbox job inside the SAME Phase 1 transaction:
        // - Concurrent DELETE requests see `status = 'revoking'` + active outbox row and
        //   immediately return `already_queued` with 0 duplicate upstream DELETE calls.
        // - If this process crashes between Phase 1 and Phase 2, the worker automatically
        //   picks up the job after REVOKE_FALLBACK_DELAY_MS and completes remote revocation.
        const fallbackJob = await enqueueJob(
          BANK_REVOKE_SESSION_JOB_KIND,
          conn.id,
          "revoke",
          {
            tx,
            scope: connScope,
            moduleKey: null,
            maxAttempts: 8,
            availableAt: new Date(Date.now() + REVOKE_FALLBACK_DELAY_MS),
            runtime: null,
          },
        );

        return {
          kind: "revoke_now" as const,
          connectionId: conn.id,
          scope: connScope,
          sessionId: sealed.sessionId,
          provider: resolved.provider,
          revokeJobId: fallbackJob.id,
          revokeJobRevision: fallbackJob.revision,
        };
      });

      if (phase1.kind === "already_revoked") {
        return {
          outcome: "already_revoked" as const,
          connectionId: phase1.connectionId,
        };
      }
      if (phase1.kind === "already_queued") {
        return {
          outcome: "already_queued" as const,
          connectionId: phase1.connectionId,
          scope: phase1.scope,
        };
      }

      // Phase 2: Attempt single remote DELETE /sessions/{session_id} outside any DB lock
      try {
        await phase1.provider.revokeSession(phase1.sessionId);
        return {
          outcome: "remote_revoked" as const,
          connectionId: phase1.connectionId,
          scope: phase1.scope,
          revokeJobId: phase1.revokeJobId,
          revokeJobRevision: phase1.revokeJobRevision,
        };
      } catch (err) {
        return {
          outcome: "retry_needed" as const,
          connectionId: phase1.connectionId,
          scope: phase1.scope,
          revokeJobId: phase1.revokeJobId,
          revokeJobRevision: phase1.revokeJobRevision,
          errorCode: extractBankErrorCode(err),
          errorMessage: sanitizeBankErrorMessage(err),
        };
      }
    },
    handler: async ({ request, ctx, prepared, tx }) => {
      const meta = getRequestAuditMeta(request);

      if (prepared.outcome === "already_revoked") {
        const existing = await loadConnectionWithLinks(
          tx!,
          prepared.connectionId,
        );
        if (!existing) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }
        return {
          statusCode: 200,
          body: {
            connection: existing,
            remoteRevoked: true,
            retryQueued: false,
          },
        };
      }

      if (prepared.outcome === "already_queued") {
        const existing = await loadConnectionWithLinks(
          tx!,
          prepared.connectionId,
        );
        if (!existing) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }
        if (existing.status === "revoked") {
          return {
            statusCode: 200,
            body: {
              connection: existing,
              remoteRevoked: true,
              retryQueued: false,
            },
          };
        }
        return {
          statusCode: 200,
          body: {
            connection: existing,
            remoteRevoked: false,
            retryQueued: true,
          },
        };
      }

      if (prepared.outcome === "remote_revoked") {
        const updateRes = await tx!.client.query(
          `UPDATE public.bank_connections
           SET status = 'revoked',
               revoked_at = COALESCE(revoked_at, now()),
               session_key_id = NULL,
               session_dek_version = NULL,
               session_nonce = NULL,
               session_tag = NULL,
               session_ciphertext = NULL,
               next_sync_at = NULL,
               retry_after_at = NULL,
               last_error_code = NULL,
               last_error = NULL,
               revision = revision + 1
           WHERE id = $1::uuid
             AND status <> 'revoked'`,
          [prepared.connectionId],
        );

        if ((updateRes.rowCount ?? 0) > 0) {
          scheduleBankAudit(tx!, auditTarget, {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.BANK_CONNECTION_REVOKE,
            result: "success",
            scope: prepared.scope,
            ip: meta.auditIp,
            userAgent: meta.auditUserAgent,
          });
        }

        // Best-effort cancel the delayed Phase 1 fallback outbox job post-commit
        // (even without an in-process worker pool, the worker handler skips any
        // `status = 'revoked'` connection with 0 upstream DELETE calls).
        registerAfterCommit(tx!, async () => {
          const runtime = options.getJobRuntime ? options.getJobRuntime() : null;
          if (runtime) {
            await runtime
              .cancelPendingJob(
                prepared.revokeJobId,
                prepared.revokeJobRevision,
                "completed_synchronously",
              )
              .catch(() => undefined);
          } else if (options.workerPool) {
            await cancelPendingOutboxJob(
              options.workerPool,
              prepared.revokeJobId,
              prepared.revokeJobRevision,
              "completed_synchronously",
            ).catch(() => undefined);
          }
        });

        const updated = await loadConnectionWithLinks(
          tx!,
          prepared.connectionId,
        );
        if (!updated) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }
        return {
          statusCode: 200,
          body: {
            connection: updated,
            remoteRevoked: true,
            retryQueued: false,
          },
        };
      }

      // Transient upstream failure: guard with `AND status <> 'revoked'` so a concurrent
      // completion can NEVER be clobbered, keep sync halted (`revoking`), record sanitized
      // error, expedite the already-enqueued Phase 1 outbox job for immediate worker retry,
      // and emit audit!
      const errUpdateRes = await tx!.client.query(
        `UPDATE public.bank_connections
         SET last_error_code = $2::text,
             last_error = $3::text,
             next_sync_at = NULL,
             revision = revision + 1
         WHERE id = $1::uuid
           AND status <> 'revoked'`,
        [
          prepared.connectionId,
          prepared.errorCode,
          prepared.errorMessage,
        ],
      );

      if ((errUpdateRes.rowCount ?? 0) === 0) {
        const latest = await loadConnectionWithLinks(tx!, prepared.connectionId);
        if (!latest) {
          throw new NotFoundError("Bank connection not found", {
            code: "NOT_FOUND",
          });
        }
        return {
          statusCode: 200,
          body: {
            connection: latest,
            remoteRevoked: true,
            retryQueued: false,
          },
        };
      }

      // Expedite the durable Phase 1 fallback job to run immediately instead of waiting 60s
      registerAfterCommit(tx!, async () => {
        const runtime = options.getJobRuntime ? options.getJobRuntime() : null;
        if (runtime) {
          await runtime
            .expeditePendingJob(
              prepared.revokeJobId,
              prepared.revokeJobRevision,
            )
            .catch(() => undefined);
        } else if (options.workerPool) {
          await expeditePendingOutboxJob(
            options.workerPool,
            prepared.revokeJobId,
            prepared.revokeJobRevision,
          ).catch(() => undefined);
        }
      });

      scheduleBankAudit(tx!, auditTarget, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.BANK_CONNECTION_REVOKE,
        result: "error",
        scope: prepared.scope,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
      });

      const updated = await loadConnectionWithLinks(tx!, prepared.connectionId);
      if (!updated) {
        throw new NotFoundError("Bank connection not found", {
          code: "NOT_FOUND",
        });
      }
      return {
        statusCode: 200,
        body: {
          connection: updated,
          remoteRevoked: false,
          retryQueued: true,
        },
      };
    },
  });
}

export function isValidBankVisibility(value: unknown): value is Visibility {
  return isVisibility(value);
}
