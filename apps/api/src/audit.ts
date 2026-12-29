import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  type Id,
  type Instant,
  isUuid,
  isVisibility,
  redactCanonicalCredentialsInText,
  type Scope,
} from "@tresorium/core";
import pg from "pg";
import {
  deriveDomainKey,
  encodeCanonicalAad,
  type KekKeyring,
  loadKeyringFromEnv,
} from "./vault.js";

const { Pool } = pg;

const AUDIT_CHAIN_FORMAT_VERSION = 1;
const GENESIS_PREV_HASH = Buffer.alloc(32, 0);
const ACTION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const MAX_IP_LENGTH = 64;
const MAX_USER_AGENT_LENGTH = 256;
const SENSITIVE_UA_PATTERN =
  /(?:authorization\s*[:=]\s*[!#$%&'*+\-.^_`|~0-9a-z]+\s+(?:,\s*)*[!#$%&'*+\-.^_`|~0-9a-z]+\s*=\s*(?:"(?:[^"\\]|\\[\s\S])*"|[^\s,]+)(?:(?:(?:\s*,)+\s*|\s+)[!#$%&'*+\-.^_`|~0-9a-z]+\s*=\s*(?:"(?:[^"\\]|\\[\s\S])*"|[^\s,]+))*(?:\s*,)*|authorization\s*[:=]\s*(?:(?:bearer|basic|digest|token)\s+)?\S+|bearer\s+\S+|(?:cookie|password|passwd|secret|token|apikey|api_key)\s*[:=]\s*\S+)/gi;

export const AUDIT_RESULTS = ["success", "denied", "error"] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

export const AUDIT_ACTIONS = {
  // Authentication & session lifecycle
  AUTH_SIGN_UP: "auth.sign_up",
  AUTH_SIGN_IN_PASSWORD: "auth.sign_in.password",
  AUTH_SIGN_IN_PASSWORD_CHALLENGE: "auth.sign_in.password_challenge",
  AUTH_SIGN_IN_PASSKEY: "auth.sign_in.passkey",
  AUTH_SIGN_IN_TOTP: "auth.sign_in.totp",
  AUTH_SIGN_IN_RECOVERY: "auth.sign_in.recovery",
  AUTH_SIGN_OUT: "auth.sign_out",
  AUTH_REAUTHENTICATE: "auth.reauthenticate",
  AUTH_ORIGIN_DENIED: "auth.origin.denied",
  AUTH_PATH_DENIED: "auth.path.denied",
  AUTH_SESSION_DENIED: "auth.session.denied",
  AUTH_SESSION_REVOKE: "auth.session.revoke",
  AUTH_REFRESH_ROTATED: "auth.refresh.rotated",
  AUTH_REFRESH_REUSE_DETECTED: "auth.refresh.reuse_detected",
  AUTH_REFRESH_DENIED: "auth.refresh.denied",
  AUTH_PAT_CREATE: "auth.pat.create",
  AUTH_PAT_REVOKE: "auth.pat.revoke",
  AUTH_PAT_DENIED: "auth.pat.denied",
  AUTH_INBOX_PAT_CREATE: "auth.inbox_pat.create",
  AUTH_INBOX_PAT_REVOKE: "auth.inbox_pat.revoke",
  AUTH_INBOX_PAT_DENIED: "auth.inbox_pat.denied",
  AUTH_SCOPE_DENIED: "auth.scope.denied",
  AUTH_CSRF_DENIED: "auth.csrf.denied",
  AUTH_RATE_LIMIT_EXCEEDED: "auth.rate_limit.exceeded",

  // Credential & MFA changes
  AUTH_EMAIL_VERIFY: "auth.email.verify",
  AUTH_PASSWORD_RESET_REQUEST: "auth.password.reset_request",
  AUTH_PASSWORD_RESET: "auth.password.reset",
  AUTH_PASSWORD_CHANGE: "auth.password.change",
  AUTH_MFA_TOTP_ENABLE: "auth.mfa.totp_enable",
  AUTH_MFA_TOTP_VERIFY_SETUP: "auth.mfa.totp_verify_setup",
  AUTH_MFA_TOTP_URI_VIEW: "auth.mfa.totp_uri_view",
  AUTH_MFA_TOTP_DISABLE: "auth.mfa.totp_disable",
  AUTH_MFA_BACKUP_CODES_REGENERATE: "auth.mfa.backup_codes_regenerate",
  AUTH_MFA_PASSKEY_REGISTER: "auth.mfa.passkey_register",
  AUTH_MFA_PASSKEY_DELETE: "auth.mfa.passkey_delete",
  AUTH_MFA_PASSKEY_UPDATE: "auth.mfa.passkey_update",
  AUTH_MFA_REAUTH_DENIED: "auth.mfa.reauth_denied",

  // Permissions, banking, exports, and family events
  PERMISSIONS_ROLE_CHANGE: "permissions.role_change",
  PERMISSIONS_MEMBER_REVOKE: "permissions.member_revoke",
  BANK_CONNECTION_CREATE: "bank.connection_create",
  BANK_CONNECTION_RECONNECT: "bank.connection_reconnect",
  BANK_SYNC_RUN: "bank.sync_run",
  BANK_CONSENT_REMINDER: "bank.consent_reminder",
  BANK_CONNECTION_REVOKE: "bank.connection_revoke",
  BANK_CONFIG_DELETE: "bank.config_delete",
  EXPORT_GENERATE: "export.generate",
  EXPORT_DOWNLOAD: "export.download",
  EXPORT_ABORTED: "export.aborted",
  RESTORE_PREVIEW: "restore.preview",
  RESTORE_COMMIT: "restore.commit",
  RESTORE_ABORTED: "restore.aborted",
  FAMILY_WORKSPACE_CREATE: "family.workspace_create",
  FAMILY_INVITE_CREATE: "family.invite_create",
  FAMILY_INVITE_REVOKE: "family.invite_revoke",
  FAMILY_INVITE_ACCEPT: "family.invite_accept",
  FAMILY_MEMBER_JOIN: "family.member_join",
  FAMILY_MEMBER_LEAVE: "family.member_leave",
  SETTLEMENT_SHARE: "settlement.share",
  SETTLEMENT_REPUBLISH: "settlement.republish",
  SETTLEMENT_REVOKE: "settlement.revoke",
  IMPORT_ROLLBACK: "import.rollback",
  SUBSCRIPTION_CREATE: "subscription.create",
  SUBSCRIPTION_UPDATE: "subscription.update",
  SUBSCRIPTION_CANCEL: "subscription.cancel",
  SUBSCRIPTION_ALERTS_EVALUATE: "subscription.alerts_evaluate",
  SUBSCRIPTION_SPLIT_UPSERT: "subscription_split.upsert",
  SUBSCRIPTION_SPLIT_DELETE: "subscription_split.delete",
  SUBSCRIPTION_SPLIT_ACCRUE: "subscription_split.accrue",
  SCHEDULED_FLOW_CREATE: "scheduled_flow.create",
  SCHEDULED_FLOW_UPDATE: "scheduled_flow.update",
  SCHEDULED_FLOW_DELETE: "scheduled_flow.delete",
  GOAL_CREATE: "goal.create",
  GOAL_UPDATE: "goal.update",
  GOAL_ARCHIVE: "goal.archive",
  GOAL_UNARCHIVE: "goal.unarchive",
  GOAL_DELETE: "goal.delete",
  GOAL_ALLOCATION_CREATE: "goal.allocation_create",
  GOAL_ALLOCATION_RELEASE: "goal.allocation_release",
  DOCUMENT_SANITIZE: "document.sanitize",
  DOCUMENT_UPLOAD: "document.upload",
  DOCUMENT_UPDATE: "document.update",
  DOCUMENT_LINKS_UPDATE: "document.links_update",
  DOCUMENT_ITEMS_UPDATE: "document.items_update",
  DOCUMENT_ITEMS_APPLY: "document.items_apply",
  DOCUMENT_TRANSACTION_CREATE: "document.transaction_create",
  DOCUMENT_DELETE: "document.delete",
  DOCUMENT_TICKET_ISSUE: "document.ticket_issue",
  DOCUMENT_DOWNLOAD: "document.download",
  DOCUMENT_WARRANTY_ALERT_ACKNOWLEDGE: "document.warranty_alert_acknowledge",
  DOCUMENT_WARRANTY_ALERTS_EVALUATE: "document.warranty_alerts_evaluate",
  AI_SETTINGS_UPDATE: "ai.settings_update",
  AI_KEY_DELETE: "ai.key_delete",
  AI_CONSENT_REVOKE: "ai.consent_revoke",
  AI_TRANSPORT_REQUEST: "ai.transport_request",
  AI_DRAFT_CREATE: "ai.draft_create",
  AI_DRAFT_APPROVE: "ai.draft_approve",
  AI_DRAFT_REJECT: "ai.draft_reject",
  AI_PROPOSAL_CREATE: "ai.proposal_create",
  AI_PROPOSAL_APPROVE: "ai.proposal_approve",
  AI_PROPOSAL_REJECT: "ai.proposal_reject",
  MCP_TOOL_CALL: "mcp.tool_call",
  JOB_RETRY: "jobs.retry",
  INSTRUMENT_UPSERT: "instrument.upsert",
  PORTFOLIO_CREATE: "portfolio.create",
  PORTFOLIO_UPDATE: "portfolio.update",
  TRADE_RECORD: "trade.record",
  TRADE_LINK_CASH: "trade.link_cash",
  TRADE_VOID: "trade.void",
  BROKER_IMPORT_COMMIT: "broker.import_commit",
  PORTFOLIO_LOTS_RECOMPUTE: "portfolio.lots_recompute",
  DIVIDEND_RECORD: "dividend.record",
  QUOTES_IMPORT_CSV: "quotes.import_csv",
  MARKET_PROVIDER_CONFIGURE: "market_provider.configure",
  MARKET_PROVIDER_DELETE: "market_provider.delete",
  MARKET_PROVIDER_TEST: "market_provider.test",
  VALUATIONS_BATCH_SAVE: "valuations.batch_save",
  VALUATIONS_REFRESH_RUN: "valuations.refresh_run",
  CRYPTO_ADDRESS_REGISTER: "crypto.address_register",
  CRYPTO_ADDRESS_REFRESH: "crypto.address_refresh",
  CRYPTO_ADDRESS_ARCHIVE: "crypto.address_archive",
  CRYPTO_MANUAL_POSITION_CREATE: "crypto.manual_position_create",
  CRYPTO_EXCHANGE_CSV_IMPORT: "crypto.exchange_csv_import",
  CRYPTO_RECONCILE: "crypto.reconcile",
  METAL_LOT_CREATE: "metal.lot_create",
  METAL_LOT_UPDATE: "metal.lot_update",
  METAL_LOT_ARCHIVE: "metal.lot_archive",
  PROPERTY_CREATE: "asset.property_create",
  PROPERTY_UPDATE: "asset.property_update",
  APPRAISAL_RECORD: "asset.appraisal_record",
  LOAN_CREATE: "asset.loan_create",
  LOAN_UPDATE: "asset.loan_update",
  LOAN_INSTALLMENT_RECORD: "asset.loan_installment_record",
  NET_WORTH_BACKFILL: "net_worth.backfill",
  NET_WORTH_PUBLISH: "net_worth.publish",
  CONTRIBUTION_CREATE: "retirement.contribution_create",
  CONTRIBUTION_DELETE: "retirement.contribution_delete",
  MACRO_SERIES_SYNC: "macro.series_sync",
  MACRO_SCOPE_OVERRIDE: "macro.scope_override",
  BOND_POSITION_CREATE: "bonds.position_create",
  BOND_POSITION_REDEEM: "bonds.position_redeem",
  TAX_PIT38_EXPORT: "tax.pit38_export",
  TAX_RENTAL_PROFILE_UPSERT: "tax.rental_profile_upsert",
  PERSONAL_INFLATION_BASKET_UPDATE: "personal_inflation.basket_update",
  PERSONAL_INFLATION_CONSENT_REVOKE: "personal_inflation.consent_revoke",
  EMERGENCY_ITEM_CREATE: "emergency_vault.item_create",
  EMERGENCY_ITEM_UPDATE: "emergency_vault.item_update",
  EMERGENCY_EXPORT_GRANT: "emergency_vault.export_grant",
  EMERGENCY_EXPORT_HTML: "emergency_vault.export_html",
  EMERGENCY_EXPORT_BUNDLE: "emergency_vault.export_bundle",
  EMERGENCY_EXPORT_ABORTED: "emergency_vault.export_aborted",
  EMERGENCY_REVIEW_EVALUATE: "emergency_vault.review_evaluate",
  EMERGENCY_REVIEW_DUE: "emergency_vault.review_due",
  ALLOWANCE_PROGRAM_CREATE: "family_allowances.program_create",
  ALLOWANCE_GRANT: "family_allowances.grant",
  ALLOWANCE_RECONCILE: "family_allowances.reconcile",
  ALLOWANCE_GUARDIAN_ASSIGN: "family_allowances.guardian_assign",
  ALLOWANCE_GUARDIAN_REVOKE: "family_allowances.guardian_revoke",
  BUSINESS_WORKSPACE_CREATE: "business.workspace_create",
  BUSINESS_WORKSPACE_UPDATE: "business.workspace_update",
  BUSINESS_OWNER_TRANSFER_MARK: "business.owner_transfer_mark",
  BUSINESS_RESERVES_UPSERT: "business.reserves_upsert",
  BUSINESS_PROFILE_UPDATE: "business.profile_update",
  BUSINESS_RESERVE_PAYMENT_CREATE: "business.reserve_payment_create",
  BUSINESS_INVOICE_CONFIRM: "business.invoice_confirm",
  BUSINESS_COST_ALLOCATION_CREATE: "business.cost_allocation_create",
  ACCOUNTANT_PACK_EXPORT: "business.accountant_pack_export",
  ACCOUNTANT_PACK_ABORTED: "business.accountant_pack_aborted",
  ACCOUNT_DELETE: "account.delete",
  OPERATOR_ACCOUNT_DELETE: "operator.account_delete",
} as const;

export interface AuditEvent {
  readonly actor: Id | null;
  readonly action: string;
  readonly result: AuditResult;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly at: Instant;
  readonly scope?: Scope | null;
}

export interface AuditClient {
  query: pg.PoolClient["query"];
  release(err?: Error | boolean): void;
}

export interface AuditPoolLike {
  connect(): Promise<AuditClient>;
}

export type AuditDb = pg.Pool | AuditPoolLike;

export interface AuditOptions {
  readonly db?: AuditDb;
}

export interface AuditCheckpointOptions {
  readonly db?: AuditDb;
  readonly keyring?: KekKeyring;
}

export interface AuditVerifyOptions {
  readonly db?: AuditDb;
  readonly keyring?: KekKeyring;
}

export interface AuditCheckpoint {
  readonly id: Id;
  readonly lastSeq: bigint;
  readonly headHash: Uint8Array;
  readonly eventCount: bigint;
  readonly keyVersion: number;
  readonly signature: Uint8Array;
  readonly createdAt: Instant;
}

export interface AuditChainVerification {
  readonly ok: boolean;
  readonly eventCount: number;
  readonly checkpointCount: number;
  readonly headHashHex: string | null;
  readonly error?: string;
}

interface ResolvedAuditPoolConfig {
  readonly key: string;
  readonly config: pg.PoolConfig;
}

let configuredAuditPool: AuditDb | null = null;
let ownedAuditPool: { key: string; pool: pg.Pool } | null = null;
let defaultAuditKeyring: KekKeyring | null = null;

export function setDefaultAuditPool(db: AuditDb | null): void {
  configuredAuditPool = db;
}

export function setDefaultAuditKeyring(keyring: KekKeyring | null): void {
  defaultAuditKeyring = keyring;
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

function resolveAuditPoolConfig(
  connectionString?: string,
): ResolvedAuditPoolConfig {
  if (connectionString !== undefined) {
    const trimmed = connectionString.trim();
    if (!trimmed) {
      throw new Error("Audit connectionString is empty");
    }
    return {
      key: `url:${trimmed}`,
      config: {
        connectionString: trimmed,
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_audit",
      },
    };
  }

  const auditUrl =
    process.env.AUDIT_DATABASE_URL?.trim() ||
    readSecretFile(process.env.AUDIT_DATABASE_URL_FILE, "AUDIT_DATABASE_URL_FILE");
  if (auditUrl) {
    return {
      key: `url:${auditUrl}`,
      config: {
        connectionString: auditUrl,
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_audit",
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
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_audit",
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
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_audit",
      },
    };
  }

  throw new Error(
    "Database configuration missing for audit log: set AUDIT_DATABASE_URL, DATABASE_URL, PGHOST, or pass options.db",
  );
}

export function createAuditPool(connectionString?: string): pg.Pool {
  const { config } = resolveAuditPoolConfig(connectionString);
  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  return pool;
}

async function getDefaultAuditPool(): Promise<AuditDb> {
  if (configuredAuditPool) {
    return configuredAuditPool;
  }

  const { key, config } = resolveAuditPoolConfig();
  if (ownedAuditPool && ownedAuditPool.key === key) {
    return ownedAuditPool.pool;
  }

  if (ownedAuditPool) {
    const previous = ownedAuditPool.pool;
    ownedAuditPool = null;
    await previous.end().catch(() => undefined);
  }

  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  ownedAuditPool = { key, pool };
  return pool;
}

export async function closeAuditPool(): Promise<void> {
  configuredAuditPool = null;
  if (!ownedAuditPool) return;
  const { pool } = ownedAuditPool;
  ownedAuditPool = null;
  await pool.end();
}

async function withAuditTx<T>(
  db: AuditDb | undefined,
  fn: (client: AuditClient) => Promise<T>,
  txOptions: { readonly readOnlyRepeatableRead?: boolean } = {},
): Promise<T> {
  const pool = db ?? (await getDefaultAuditPool());
  const client = await pool.connect();
  let inTransaction = false;
  let destroyClient = false;
  try {
    await client.query(
      txOptions.readOnlyRepeatableRead
        ? "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
        : "BEGIN",
    );
    inTransaction = true;
    await client.query("SET LOCAL ROLE tresorium_audit");
    const result = await fn(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
        inTransaction = false;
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

export function sanitizeAuditIp(ip: string | null | undefined): string | null {
  if (ip === null || ip === undefined) return null;
  const cleaned = String(ip)
    .replace(/[\r\n\t\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!cleaned) return null;
  const firstHop = cleaned.split(",")[0]?.trim() ?? "";
  if (!firstHop || /\s/.test(firstHop)) return null;
  return firstHop.slice(0, MAX_IP_LENGTH);
}

export function sanitizeAuditUserAgent(
  userAgent: string | null | undefined,
): string | null {
  if (userAgent === null || userAgent === undefined) return null;
  const normalized = String(userAgent).replace(
    /[\r\n\t\u0000-\u001f\u007f]+/g,
    " ",
  );
  const stripped = redactCanonicalCredentialsInText(normalized)
    .replace(SENSITIVE_UA_PATTERN, "[redacted]")
    .trim();
  if (!stripped) return null;
  return stripped.slice(0, MAX_USER_AGENT_LENGTH);
}

function normalizeAuditEvent(event: AuditEvent): {
  actor: Id | null;
  action: string;
  result: AuditResult;
  ip: string | null;
  userAgent: string | null;
  occurredAtIso: string;
  scope: Scope | null;
} {
  if (!event || typeof event !== "object") {
    throw new TypeError("AuditEvent must be an object");
  }

  let actor: Id | null = null;
  if (event.actor !== null && event.actor !== undefined) {
    if (!isUuid(event.actor)) {
      throw new RangeError("AuditEvent.actor must be null or a valid UUID");
    }
    actor = event.actor;
  }

  if (typeof event.action !== "string" || !ACTION_PATTERN.test(event.action)) {
    throw new RangeError(
      `Invalid AuditEvent.action "${String(event.action)}": expected lowercase dotted action identifier`,
    );
  }

  if (
    typeof event.result !== "string" ||
    !(AUDIT_RESULTS as readonly string[]).includes(event.result)
  ) {
    throw new RangeError(
      `Invalid AuditEvent.result "${String(event.result)}": expected success, denied, or error`,
    );
  }

  const parsedDate = new Date(event.at);
  if (Number.isNaN(parsedDate.getTime())) {
    throw new RangeError(`Invalid AuditEvent.at timestamp: ${String(event.at)}`);
  }

  let scope: Scope | null = null;
  if (event.scope !== null && event.scope !== undefined) {
    if (
      !isUuid(event.scope.workspace_id) ||
      !isUuid(event.scope.scope_id) ||
      !isUuid(event.scope.owner_user_id) ||
      !isVisibility(event.scope.visibility)
    ) {
      throw new RangeError("Invalid AuditEvent.scope descriptor");
    }
    // Whitelist ONLY canonical Scope identifiers (drop any accidental extra properties)
    scope = {
      workspace_id: event.scope.workspace_id,
      scope_id: event.scope.scope_id,
      owner_user_id: event.scope.owner_user_id,
      visibility: event.scope.visibility,
    };
  }

  return {
    actor,
    action: event.action,
    result: event.result,
    ip: sanitizeAuditIp(event.ip),
    userAgent: sanitizeAuditUserAgent(event.userAgent),
    occurredAtIso: parsedDate.toISOString(),
    scope,
  };
}

function computeAuditRowHash(fields: {
  id: string;
  actor: string | null;
  action: string;
  result: string;
  ip: string | null;
  userAgent: string | null;
  occurredAtIso: string;
  workspaceId: string | null;
  scopeId: string | null;
  scopeOwnerUserId: string | null;
  scopeVisibility: string | null;
  prevHash: Buffer;
}): Buffer {
  const payload = encodeCanonicalAad([
    AUDIT_CHAIN_FORMAT_VERSION,
    "audit_event",
    fields.id,
    fields.actor ?? "",
    fields.action,
    fields.result,
    fields.ip ?? "",
    fields.userAgent ?? "",
    fields.occurredAtIso,
    fields.workspaceId ?? "",
    fields.scopeId ?? "",
    fields.scopeOwnerUserId ?? "",
    fields.scopeVisibility ?? "",
    fields.prevHash.toString("hex"),
  ]);
  return crypto.createHash("sha256").update(payload).digest();
}

function resolveSigningRootMaterial(
  keyringOverride?: KekKeyring,
  requestedVersion?: number,
): { version: number; rootKey: Uint8Array } {
  const explicit = keyringOverride ?? defaultAuditKeyring;
  if (explicit) {
    const version = requestedVersion ?? explicit.activeVersion;
    const key = explicit.keys.get(version);
    if (!key) {
      throw new Error(
        `Audit signing KEK version ${version} is not available in keyring`,
      );
    }
    return { version, rootKey: key };
  }

  if (
    process.env.TRESORIUM_KEK_JSON?.trim() ||
    process.env.TRESORIUM_KEK_FILE !== undefined
  ) {
    const envKeyring = loadKeyringFromEnv();
    const version = requestedVersion ?? envKeyring.activeVersion;
    const key = envKeyring.keys.get(version);
    if (!key) {
      throw new Error(
        `Audit signing KEK version ${version} is not available in environment keyring`,
      );
    }
    return { version, rootKey: key };
  }

  const masterKeyRaw =
    process.env.MASTER_ENCRYPTION_KEY?.trim() ||
    readSecretFile(
      process.env.MASTER_ENCRYPTION_KEY_FILE,
      "MASTER_ENCRYPTION_KEY_FILE",
    );
  if (masterKeyRaw) {
    const version = requestedVersion ?? 1;
    if (version !== 1) {
      throw new Error(
        `Audit signing KEK version ${version} is not available with standalone MASTER_ENCRYPTION_KEY`,
      );
    }
    const derived = crypto
      .createHash("sha256")
      .update("tresorium:master_key:v1:", "utf8")
      .update(masterKeyRaw, "utf8")
      .digest();
    return { version: 1, rootKey: new Uint8Array(derived) };
  }

  throw new Error(
    "Audit signing key not configured: pass options.keyring, set TRESORIUM_KEK_JSON / TRESORIUM_KEK_FILE, or set MASTER_ENCRYPTION_KEY_FILE",
  );
}

function signCheckpointPayload(params: {
  lastSeq: bigint;
  headHash: Buffer;
  eventCount: bigint;
  keyVersion: number;
  keyring?: KekKeyring;
}): Buffer {
  const { rootKey } = resolveSigningRootMaterial(
    params.keyring,
    params.keyVersion,
  );
  const signingKey = deriveDomainKey(rootKey, "signing", params.keyVersion);
  try {
    const message = encodeCanonicalAad([
      AUDIT_CHAIN_FORMAT_VERSION,
      "audit_checkpoint",
      params.lastSeq.toString(),
      params.headHash.toString("hex"),
      params.eventCount.toString(),
      params.keyVersion,
    ]);
    return crypto.createHmac("sha256", signingKey).update(message).digest();
  } finally {
    signingKey.fill(0);
  }
}

export async function audit(
  event: AuditEvent,
  options: AuditOptions = {},
): Promise<void> {
  const normalized = normalizeAuditEvent(event);
  const eventId = crypto.randomUUID();

  await withAuditTx(options.db, async (client) => {
    // Serialize appends so the hash chain remains strictly linear under concurrency
    await client.query(
      "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tresorium:audit:chain', 0))",
    );

    const headRes = await client.query<{ row_hash: Buffer }>(
      "SELECT row_hash FROM public.audit_events ORDER BY seq DESC LIMIT 1",
    );
    const prevHash = headRes.rows[0]?.row_hash
      ? Buffer.from(headRes.rows[0].row_hash)
      : GENESIS_PREV_HASH;

    const rowHash = computeAuditRowHash({
      id: eventId,
      actor: normalized.actor,
      action: normalized.action,
      result: normalized.result,
      ip: normalized.ip,
      userAgent: normalized.userAgent,
      occurredAtIso: normalized.occurredAtIso,
      workspaceId: normalized.scope?.workspace_id ?? null,
      scopeId: normalized.scope?.scope_id ?? null,
      scopeOwnerUserId: normalized.scope?.owner_user_id ?? null,
      scopeVisibility: normalized.scope?.visibility ?? null,
      prevHash,
    });

    await client.query(
      `INSERT INTO public.audit_events (
         id,
         actor_user_id,
         action,
         result,
         ip,
         user_agent,
         occurred_at,
         workspace_id,
         scope_id,
         scope_owner_user_id,
         scope_visibility,
         prev_hash,
         row_hash
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::text,
         $4::text,
         $5::text,
         $6::text,
         $7::timestamptz,
         $8::uuid,
         $9::uuid,
         $10::uuid,
         $11::text,
         $12::bytea,
         $13::bytea
       )`,
      [
        eventId,
        normalized.actor,
        normalized.action,
        normalized.result,
        normalized.ip,
        normalized.userAgent,
        normalized.occurredAtIso,
        normalized.scope?.workspace_id ?? null,
        normalized.scope?.scope_id ?? null,
        normalized.scope?.owner_user_id ?? null,
        normalized.scope?.visibility ?? null,
        prevHash,
        rowHash,
      ],
    );
  });
}

interface CheckpointDbRow {
  id: string;
  last_seq: string;
  head_hash: Buffer;
  event_count: string;
  key_version: number;
  signature: Buffer;
  created_at: Date | string;
}

function mapCheckpointRow(row: CheckpointDbRow): AuditCheckpoint {
  return {
    id: row.id,
    lastSeq: BigInt(row.last_seq),
    headHash: new Uint8Array(row.head_hash),
    eventCount: BigInt(row.event_count),
    keyVersion: Number(row.key_version),
    signature: new Uint8Array(row.signature),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function createAuditCheckpoint(
  options: AuditCheckpointOptions = {},
): Promise<AuditCheckpoint> {
  const { version: keyVersion } = resolveSigningRootMaterial(options.keyring);

  return await withAuditTx(options.db, async (client) => {
    await client.query(
      "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tresorium:audit:chain', 0))",
    );

    const headRes = await client.query<{
      seq: string;
      row_hash: Buffer;
      event_count: string;
    }>(
      `SELECT
         e.seq::text AS seq,
         e.row_hash,
         (SELECT COUNT(*)::text FROM public.audit_events WHERE seq <= e.seq) AS event_count
       FROM public.audit_events AS e
       ORDER BY e.seq DESC
       LIMIT 1`,
    );

    const head = headRes.rows[0];
    if (!head) {
      throw new Error(
        "Cannot create audit checkpoint: public.audit_events is empty",
      );
    }

    const lastSeq = BigInt(head.seq);
    const existingRes = await client.query<CheckpointDbRow>(
      `SELECT id, last_seq::text AS last_seq, head_hash, event_count::text AS event_count,
              key_version, signature, created_at
       FROM public.audit_checkpoints
       WHERE last_seq = $1::bigint
       LIMIT 1`,
      [lastSeq.toString()],
    );
    if (existingRes.rows[0]) {
      return mapCheckpointRow(existingRes.rows[0]);
    }

    const headHash = Buffer.from(head.row_hash);
    const eventCount = BigInt(head.event_count);
    const signature = signCheckpointPayload({
      lastSeq,
      headHash,
      eventCount,
      keyVersion,
      keyring: options.keyring,
    });

    const inserted = await client.query<CheckpointDbRow>(
      `INSERT INTO public.audit_checkpoints (
         last_seq, head_hash, event_count, key_version, signature
       )
       VALUES ($1::bigint, $2::bytea, $3::bigint, $4::integer, $5::bytea)
       RETURNING id, last_seq::text AS last_seq, head_hash, event_count::text AS event_count,
                 key_version, signature, created_at`,
      [
        lastSeq.toString(),
        headHash,
        eventCount.toString(),
        keyVersion,
        signature,
      ],
    );

    return mapCheckpointRow(inserted.rows[0]!);
  });
}

interface AuditEventDbRow {
  seq: string;
  id: string;
  actor_user_id: string | null;
  action: string;
  result: string;
  ip: string | null;
  user_agent: string | null;
  occurred_at: Date | string;
  workspace_id: string | null;
  scope_id: string | null;
  scope_owner_user_id: string | null;
  scope_visibility: string | null;
  prev_hash: Buffer;
  row_hash: Buffer;
}

export async function verifyAuditChain(
  options: AuditVerifyOptions = {},
): Promise<AuditChainVerification> {
  return await withAuditTx(
    options.db,
    async (client) => {
    const eventsRes = await client.query<AuditEventDbRow>(
      `SELECT e.seq::text AS seq, e.id, e.actor_user_id, e.action, e.result, e.ip, e.user_agent,
              e.occurred_at, e.workspace_id, e.scope_id, e.scope_owner_user_id, e.scope_visibility,
              e.prev_hash, e.row_hash
       FROM public.audit_events AS e
       ORDER BY e.seq ASC`,
    );

    const checkpointsRes = await client.query<CheckpointDbRow>(
      `SELECT c.id, c.last_seq::text AS last_seq, c.head_hash, c.event_count::text AS event_count,
              c.key_version, c.signature, c.created_at
       FROM public.audit_checkpoints AS c
       ORDER BY c.last_seq ASC`,
    );

    let expectedPrevHash = GENESIS_PREV_HASH;
    const hashBySeq = new Map<string, { hash: Buffer; count: bigint }>();
    let runningCount = 0n;

    for (const row of eventsRes.rows) {
      runningCount += 1n;
      const actualPrev = Buffer.from(row.prev_hash);
      const actualRowHash = Buffer.from(row.row_hash);

      if (
        actualPrev.byteLength !== expectedPrevHash.byteLength ||
        !crypto.timingSafeEqual(actualPrev, expectedPrevHash)
      ) {
        return {
          ok: false,
          eventCount: eventsRes.rows.length,
          checkpointCount: checkpointsRes.rows.length,
          headHashHex: null,
          error: `Audit hash chain discontinuity at seq=${row.seq}`,
        };
      }

      const recomputed = computeAuditRowHash({
        id: row.id,
        actor: row.actor_user_id,
        action: row.action,
        result: row.result,
        ip: row.ip,
        userAgent: row.user_agent,
        occurredAtIso: new Date(row.occurred_at).toISOString(),
        workspaceId: row.workspace_id,
        scopeId: row.scope_id,
        scopeOwnerUserId: row.scope_owner_user_id,
        scopeVisibility: row.scope_visibility,
        prevHash: actualPrev,
      });

      if (
        actualRowHash.byteLength !== recomputed.byteLength ||
        !crypto.timingSafeEqual(actualRowHash, recomputed)
      ) {
        return {
          ok: false,
          eventCount: eventsRes.rows.length,
          checkpointCount: checkpointsRes.rows.length,
          headHashHex: null,
          error: `Audit row hash mismatch at seq=${row.seq}`,
        };
      }

      hashBySeq.set(row.seq, { hash: actualRowHash, count: runningCount });
      expectedPrevHash = actualRowHash;
    }

    for (const cp of checkpointsRes.rows) {
      const target = hashBySeq.get(cp.last_seq);
      if (!target) {
        return {
          ok: false,
          eventCount: eventsRes.rows.length,
          checkpointCount: checkpointsRes.rows.length,
          headHashHex: null,
          error: `Audit checkpoint references missing seq=${cp.last_seq}`,
        };
      }

      const cpHeadHash = Buffer.from(cp.head_hash);
      if (
        cpHeadHash.byteLength !== target.hash.byteLength ||
        !crypto.timingSafeEqual(cpHeadHash, target.hash)
      ) {
        return {
          ok: false,
          eventCount: eventsRes.rows.length,
          checkpointCount: checkpointsRes.rows.length,
          headHashHex: null,
          error: `Audit checkpoint head_hash mismatch at seq=${cp.last_seq}`,
        };
      }

      if (BigInt(cp.event_count) !== target.count) {
        return {
          ok: false,
          eventCount: eventsRes.rows.length,
          checkpointCount: checkpointsRes.rows.length,
          headHashHex: null,
          error: `Audit checkpoint event_count mismatch at seq=${cp.last_seq}`,
        };
      }

      const expectedSig = signCheckpointPayload({
        lastSeq: BigInt(cp.last_seq),
        headHash: cpHeadHash,
        eventCount: BigInt(cp.event_count),
        keyVersion: Number(cp.key_version),
        keyring: options.keyring,
      });
      const actualSig = Buffer.from(cp.signature);
      if (
        actualSig.byteLength !== expectedSig.byteLength ||
        !crypto.timingSafeEqual(actualSig, expectedSig)
      ) {
        return {
          ok: false,
          eventCount: eventsRes.rows.length,
          checkpointCount: checkpointsRes.rows.length,
          headHashHex: null,
          error: `Audit checkpoint signature invalid at seq=${cp.last_seq}`,
        };
      }
    }

    return {
      ok: true,
      eventCount: eventsRes.rows.length,
      checkpointCount: checkpointsRes.rows.length,
      headHashHex:
        eventsRes.rows.length > 0 ? expectedPrevHash.toString("hex") : null,
    };
    },
    { readOnlyRepeatableRead: true },
  );
}
