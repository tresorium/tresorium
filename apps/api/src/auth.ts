import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { passkey } from "@better-auth/passkey";
import type { PublicAuthCapabilitiesResponseDto } from "@tresorium/contracts";
import {
  DomainError,
  ForbiddenError,
  type Id,
  isUuid,
  type Scope,
  UnauthorizedError,
} from "@tresorium/core";
import {
  getDefaultScopePool,
  type ScopeDb,
  withScope,
} from "@tresorium/db";
import argon2 from "argon2";
import { APIError, type BetterAuthPlugin, betterAuth } from "better-auth";
import { fromNodeHeaders } from "better-auth/node";
import { twoFactor } from "better-auth/plugins";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import pg from "pg";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  type BootstrapDb,
  checkSignupEligibility,
  claimRegistrationSlotOnVerification,
  getPendingSignupMetadata,
  provision,
  provisionOwnerWorkspaceIfEntitled,
  resolveDefaultMembershipWithEpoch,
  resolveMembershipWithEpoch,
  saveAccountConsent,
  savePendingSignupMetadata,
} from "./bootstrap.js";
import {
  type EntitlementsMode,
  parseEntitlementsModeFromEnv,
} from "./entitlements.js";
import { createSmtpMailerFromEnv, type SmtpMailer } from "./mail.js";
import {
  computeSensitiveExportRequestDigest,
  computeSessionDigest,
  isSensitiveExportPurpose,
  issueSensitiveExportGrant,
  MAX_SENSITIVE_EXPORT_GRANT_TTL_SECONDS,
  normalizeSensitiveExportParams,
  resolveSensitiveRequestWorkspaceId,
} from "./sensitiveExport.js";
import { verifyTurnstileToken } from "./turnstile.js";
import {
  type AuthSecretOptions,
  deriveDomainKey,
  type Envelope,
  type KekKeyring,
  loadKeyringFromEnv,
  openAuthSecret,
  sealAuthSecret,
  VaultError,
} from "./vault.js";

const { Pool } = pg;

export { UnauthorizedError };

export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456, // >= 19 MiB (OWASP Password Storage Cheat Sheet minimum for t=2, p=1)
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
} as const;

const VAULT_ENVELOPE_PREFIX = "trs1:";
const DEFAULT_FRESH_AGE_SECONDS = 300;
const MAX_PASSWORD_LENGTH = 128;
const DEFAULT_REAUTH_MAX_FAILED_ATTEMPTS = 5;
const DEFAULT_REAUTH_WINDOW_SECONDS = 60;
const CSRF_COOKIE_NAME = "tresorium.csrf_token";
const AUTH_BASE_PATH = "/api/auth";
const BETTER_AUTH_SECRET_HKDF_SALT = Buffer.from(
  "tresorium:better-auth:secret-salt:v1",
  "utf8",
);

const RAW_PATH_TRAVERSAL_PATTERN =
  /\\|\u0000|[\u0001-\u001f\u007f]|\/\/|(?:^|\/)\.\.?(?:\/|$)|%2e|%2f|%5c|%00/i;

const MFA_MUTATION_PATHS = new Set<string>([
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/generate-backup-codes",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
]);

const PASSWORD_CONFIRM_MFA_PATHS = new Set<string>([
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/generate-backup-codes",
]);

const WEBAUTHN_VERIFY_PATHS = new Set<string>([
  "/passkey/verify-registration",
  "/passkey/verify-authentication",
]);

export interface AuthOptions {
  readonly baseURL?: string;
  readonly trustedOrigins?: readonly string[];
  readonly rpID?: string;
  readonly rpName?: string;
  readonly secret?: string;
  readonly authPool?: pg.Pool;
  readonly authDatabaseUrl?: string;
  readonly bootstrapDb?: BootstrapDb;
  readonly auditDb?: AuditDb;
  readonly scopePool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly authKey?: Uint8Array;
  readonly freshAgeSeconds?: number;
  readonly secureCookies?: boolean;
  readonly rateLimitEnabled?: boolean;
  readonly reauthMaxFailedAttempts?: number;
  readonly reauthWindowSeconds?: number;
  readonly mailer?: SmtpMailer | null;
  readonly requireEmailVerification?: boolean;
  readonly turnstileSiteKey?: string | null;
  readonly turnstileSecretKey?: string | null;
  readonly turnstileFetch?: typeof fetch;
  readonly termsUrl?: string | null;
  readonly termsVersion?: string | null;
  readonly privacyUrl?: string | null;
  readonly updatesOptInEnabled?: boolean;
  readonly entitlementsMode?: EntitlementsMode;
}

export interface AuthSessionLifecycleHooks {
  onBeforeSignIn?(params: {
    request: FastifyRequest;
    email: string | null;
  }): Promise<void>;
  onBeforeEmailAction?(params: {
    request: FastifyRequest;
    action: "request_password_reset" | "send_verification_email";
    email: string | null;
  }): Promise<void>;
  onBeforeMfaVerify?(params: {
    request: FastifyRequest;
    userId: Id | null;
  }): Promise<void>;
  onSessionCreated?(params: {
    request: FastifyRequest;
    reply: FastifyReply;
    sessionId: string;
    userId: Id;
    ip: string | null;
    userAgent: string | null;
  }): Promise<void>;
  onSessionSignedOut?(params: {
    request: FastifyRequest;
    reply: FastifyReply;
    sessionId: string | null;
    userId: Id | null;
    refreshToken: string | null;
  }): Promise<void>;
  onSessionsRevoked?(params: {
    request: FastifyRequest;
    reply: FastifyReply;
    userId: Id;
    currentSessionId: string | null;
    mode: "all" | "others" | "missing";
    reason: string;
  }): Promise<void>;
}

export interface BetterAuthSessionResult {
  readonly session: {
    readonly id: string;
    readonly token: string;
    readonly userId: string;
    readonly createdAt: Date | string;
    readonly expiresAt: Date | string;
  };
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly name: string;
    readonly twoFactorEnabled?: boolean | null;
  };
}

export interface BetterAuthService {
  handler(request: Request): Promise<Response>;
  readonly api: {
    getSession(input: {
      headers: Headers;
      query?: {
        disableCookieCache?: boolean;
        disableRefresh?: boolean;
      };
    }): Promise<BetterAuthSessionResult | null>;
  };
}

export interface AuthRuntime {
  readonly auth: BetterAuthService;
  readonly authPool: pg.Pool;
  readonly ownsAuthPool: boolean;
  readonly baseURL: string;
  readonly trustedOrigins: ReadonlySet<string>;
  readonly rpID: string;
  readonly freshAgeSeconds: number;
  readonly secureCookies: boolean;
  readonly sessionCookieName: string;
  readonly csrfSecret: Buffer;
  readonly reauthMaxFailedAttempts: number;
  readonly reauthWindowSeconds: number;
  readonly bootstrapDb?: BootstrapDb;
  readonly auditDb?: AuditDb;
  readonly scopePool?: ScopeDb;
  readonly mailer: SmtpMailer | null;
  readonly requireEmailVerification: boolean;
  readonly turnstileSecretKey: string | null;
  readonly turnstileFetch?: typeof fetch;
  readonly expectedTurnstileHostname: string;
  readonly termsUrl: string | null;
  readonly termsVersion: string | null;
  readonly updatesOptInEnabled: boolean;
  readonly entitlementsMode: EntitlementsMode;
  readonly capabilities: PublicAuthCapabilitiesResponseDto;
  signSessionTokenCookieValue(sessionToken: string): string;
  close(): Promise<void>;
}

interface RequestSignupContext {
  readonly signupLocale: string | null;
  readonly termsVersion: string | null;
  readonly termsAcceptedAt: string | null;
  readonly updatesOptIn: boolean;
  readonly inviteTokenHash: string | null;
}

const requestSignupContextStorage = new AsyncLocalStorage<RequestSignupContext>();

function parseEnvBoolean(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

function sha256HexUtf8(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeSignupLocale(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > 16 ||
    !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(trimmed)
  ) {
    return null;
  }
  return trimmed.toLowerCase();
}

function mapRegistrationOutcomeToError(outcome: string): {
  statusCode: number;
  code: string;
  message: string;
} {
  switch (outcome) {
    case "registration_cap_reached":
      return {
        statusCode: 403,
        code: "REGISTRATION_CAP_REACHED",
        message: "Registration capacity has been reached",
      };
    case "registration_closed":
      return {
        statusCode: 403,
        code: "REGISTRATION_CLOSED",
        message: "Registration is currently closed",
      };
    case "invite_expired":
      return {
        statusCode: 403,
        code: "INVITE_EXPIRED",
        message: "Invitation has expired",
      };
    case "invite_revoked":
      return {
        statusCode: 403,
        code: "INVITE_REVOKED",
        message: "Invitation has been revoked",
      };
    case "invite_already_used":
      return {
        statusCode: 403,
        code: "INVITE_ALREADY_USED",
        message: "Invitation has already been used",
      };
    case "invite_email_mismatch":
      return {
        statusCode: 403,
        code: "EMAIL_MISMATCH",
        message: "Invitation recipient email does not match signup email",
      };
    case "target_workspace_suspended":
      return {
        statusCode: 403,
        code: "WORKSPACE_SUSPENDED",
        message: "Target workspace is suspended",
      };
    case "target_workspace_expired":
      return {
        statusCode: 403,
        code: "WORKSPACE_TRIAL_EXPIRED",
        message: "Target workspace trial has expired",
      };
    case "user_not_found":
      return {
        statusCode: 404,
        code: "ACCOUNT_NOT_FOUND",
        message: "Account not found",
      };
    default:
      return {
        statusCode: 403,
        code: "INVALID_INVITE",
        message: "Invalid workspace invitation",
      };
  }
}

export function resolvePublicAuthCapabilities(
  options: AuthOptions | false | undefined,
  env: NodeJS.ProcessEnv = process.env,
): PublicAuthCapabilitiesResponseDto {
  const opts = options && typeof options === "object" ? options : undefined;
  const hasMailer =
    opts?.mailer !== undefined
      ? opts.mailer !== null
      : Boolean(env.TRESORIUM_SMTP_HOST?.trim());
  const requireEmailVerification =
    opts?.requireEmailVerification ??
    parseEnvBoolean(env.TRESORIUM_REQUIRE_EMAIL_VERIFICATION);
  const turnstileSiteKey =
    opts?.turnstileSiteKey !== undefined
      ? opts.turnstileSiteKey?.trim() || null
      : env.TRESORIUM_TURNSTILE_SITE_KEY?.trim() || null;
  const termsUrl =
    opts?.termsUrl !== undefined
      ? opts.termsUrl?.trim() || null
      : env.TRESORIUM_TERMS_URL?.trim() || null;
  const termsVersion =
    opts?.termsVersion !== undefined
      ? opts.termsVersion?.trim() || null
      : env.TRESORIUM_TERMS_VERSION?.trim() || null;
  const privacyUrl =
    opts?.privacyUrl !== undefined
      ? opts.privacyUrl?.trim() || null
      : env.TRESORIUM_PRIVACY_URL?.trim() || null;
  const updatesOptInEnabled =
    opts?.updatesOptInEnabled ??
    parseEnvBoolean(env.TRESORIUM_ENABLE_UPDATES_OPTIN);

  return {
    passwordResetEnabled: hasMailer,
    emailVerificationRequired: requireEmailVerification,
    turnstileSiteKey,
    termsUrl,
    termsVersion,
    privacyUrl,
    updatesOptInEnabled,
  };
}

const authRuntimeByServer = new WeakMap<FastifyInstance, AuthRuntime>();
let defaultAuthRuntime: AuthRuntime | null = null;

export function setDefaultAuthRuntime(runtime: AuthRuntime | null): void {
  defaultAuthRuntime = runtime;
}

export function getAuthRuntime(server?: FastifyInstance): AuthRuntime | null {
  if (server) {
    return authRuntimeByServer.get(server) ?? defaultAuthRuntime;
  }
  return defaultAuthRuntime;
}

export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader("set-cookie");
  if (!existing) {
    reply.header("set-cookie", [cookie]);
  } else if (Array.isArray(existing)) {
    reply.header("set-cookie", [...existing.map(String), cookie]);
  } else {
    reply.header("set-cookie", [String(existing), cookie]);
  }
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

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isTrustedOrigin(
  rawOrigin: string,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  const normalized = normalizeOrigin(rawOrigin);
  return normalized !== null && trustedOrigins.has(normalized);
}

function resolveVaultAuthSecretOptions(
  options: AuthOptions,
): AuthSecretOptions {
  if (options.authKey) {
    return { authKey: options.authKey };
  }
  if (options.keyring) {
    return { keyring: options.keyring };
  }
  if (
    process.env.TRESORIUM_AUTH_KEY?.trim() ||
    process.env.TRESORIUM_AUTH_KEY_FILE !== undefined ||
    process.env.TRESORIUM_KEK_JSON?.trim() ||
    process.env.TRESORIUM_KEK_FILE !== undefined
  ) {
    return {};
  }

  const masterKeyRaw =
    process.env.MASTER_ENCRYPTION_KEY?.trim() ||
    readSecretFile(
      process.env.MASTER_ENCRYPTION_KEY_FILE,
      "MASTER_ENCRYPTION_KEY_FILE",
    );
  if (masterKeyRaw) {
    const derived = crypto
      .createHash("sha256")
      .update("tresorium:master_auth_key:v1:", "utf8")
      .update(masterKeyRaw, "utf8")
      .digest();
    return { authKey: new Uint8Array(derived) };
  }

  throw new Error(
    "Auth vault encryption key not configured: pass keyring/authKey or set TRESORIUM_KEK_JSON, TRESORIUM_AUTH_KEY, or MASTER_ENCRYPTION_KEY_FILE",
  );
}

export interface ResolvedBetterAuthSecretConfig {
  readonly secret?: string;
  readonly secrets?: ReadonlyArray<{ readonly version: number; readonly value: string }>;
}

/**
 * Cryptographically sub-derives a Better Auth secret from the vault auth_bootstrap domain
 * using a distinct HKDF salt and info label so raw AES-256-GCM key bytes are never reused
 * across cryptographic primitives.
 */
export function deriveBetterAuthSubSecret(
  rootKey: Uint8Array,
  version: number,
): string {
  const domainKey = deriveDomainKey(rootKey, "auth_bootstrap", version);
  const info = Buffer.from(`tresorium:better-auth:secret:v1:${version}`, "utf8");
  const subKey = Buffer.from(
    crypto.hkdfSync("sha256", domainKey, BETTER_AUTH_SECRET_HKDF_SALT, info, 32),
  );
  try {
    return subKey.toString("hex");
  } finally {
    domainKey.fill(0);
    subKey.fill(0);
  }
}

function buildVersionedSecretsFromKeyring(
  keyring: KekKeyring,
): Array<{ version: number; value: string }> {
  const sortedVersions = [...keyring.keys.keys()].sort((a, b) => b - a);
  const orderedVersions = [
    keyring.activeVersion,
    ...sortedVersions.filter((v) => v !== keyring.activeVersion),
  ];
  return orderedVersions.map((version) => {
    const rootKey = keyring.authKey ?? keyring.keys.get(version)!;
    return {
      version,
      value: deriveBetterAuthSubSecret(rootKey, version),
    };
  });
}

function resolveBetterAuthSecretConfig(
  options: AuthOptions,
  vaultSecretOpts: AuthSecretOptions,
): ResolvedBetterAuthSecretConfig {
  const explicit =
    options.secret?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    process.env.APP_SESSION_SECRET?.trim() ||
    readSecretFile(
      process.env.APP_SESSION_SECRET_FILE,
      "APP_SESSION_SECRET_FILE",
    );
  if (explicit && explicit.length >= 32) {
    return { secret: explicit };
  }
  if (explicit && explicit.length > 0) {
    return {
      secret: crypto
        .createHash("sha256")
        .update("tresorium:session_secret:v1:", "utf8")
        .update(explicit, "utf8")
        .digest("hex"),
    };
  }

  if (vaultSecretOpts.authKey) {
    return {
      secrets: [
        {
          version: 1,
          value: deriveBetterAuthSubSecret(vaultSecretOpts.authKey, 1),
        },
      ],
    };
  }

  if (vaultSecretOpts.keyring) {
    return {
      secrets: buildVersionedSecretsFromKeyring(vaultSecretOpts.keyring),
    };
  }

  const standaloneEnvAuthKey =
    process.env.TRESORIUM_AUTH_KEY?.trim() ||
    readSecretFile(
      process.env.TRESORIUM_AUTH_KEY_FILE,
      "TRESORIUM_AUTH_KEY_FILE",
    );
  if (
    standaloneEnvAuthKey &&
    !process.env.TRESORIUM_KEK_JSON?.trim() &&
    process.env.TRESORIUM_KEK_FILE === undefined
  ) {
    const keyBytes = crypto
      .createHash("sha256")
      .update("tresorium:standalone_auth_key:v1:", "utf8")
      .update(standaloneEnvAuthKey, "utf8")
      .digest();
    try {
      return {
        secrets: [
          {
            version: 1,
            value: deriveBetterAuthSubSecret(new Uint8Array(keyBytes), 1),
          },
        ],
      };
    } finally {
      keyBytes.fill(0);
    }
  }

  const envKeyring = loadKeyringFromEnv();
  return {
    secrets: buildVersionedSecretsFromKeyring(envKeyring),
  };
}

function serializeAuthEnvelope(secretId: string, envelope: Envelope): string {
  return [
    "trs1",
    secretId,
    envelope.keyId,
    String(envelope.version),
    Buffer.from(envelope.nonce).toString("base64url"),
    Buffer.from(envelope.tag).toString("base64url"),
    Buffer.from(envelope.ciphertext).toString("base64url"),
  ].join(":");
}

function deserializeAuthEnvelope(serialized: string): {
  secretId: string;
  envelope: Envelope;
} {
  // Format: trs1:<secretId>:auth_bootstrap:v<N>:<version>:<nonce>:<tag>:<ciphertext>
  if (!serialized.startsWith(VAULT_ENVELOPE_PREFIX)) {
    throw new Error("Invalid Tresorium auth envelope prefix");
  }
  const parts = serialized.split(":");
  if (parts.length !== 8 || parts[0] !== "trs1") {
    throw new Error("Malformed Tresorium auth envelope");
  }
  const secretId = parts[1]!;
  const keyId = `${parts[2]!}:${parts[3]!}`;
  const version = Number.parseInt(parts[4]!, 10);
  const nonce = new Uint8Array(Buffer.from(parts[5]!, "base64url"));
  const tag = new Uint8Array(Buffer.from(parts[6]!, "base64url"));
  const ciphertext = new Uint8Array(Buffer.from(parts[7]!, "base64url"));
  return {
    secretId,
    envelope: {
      keyId,
      version,
      nonce,
      tag,
      ciphertext,
    },
  };
}

function sealAuthText(
  purpose: string,
  plaintext: string,
  vaultSecretOpts: AuthSecretOptions,
): string {
  const secretId = crypto.randomUUID();
  const env = sealAuthSecret(
    purpose,
    secretId,
    Buffer.from(plaintext, "utf8"),
    vaultSecretOpts,
  );
  return serializeAuthEnvelope(secretId, env);
}

function openAuthText(
  purpose: string,
  stored: string,
  vaultSecretOpts: AuthSecretOptions,
): string {
  const { secretId, envelope } = deserializeAuthEnvelope(stored);
  const decrypted = openAuthSecret(purpose, secretId, envelope, vaultSecretOpts);
  try {
    return Buffer.from(decrypted).toString("utf8");
  } finally {
    decrypted.fill(0);
  }
}

const SEALED_FIELDS_BY_MODEL: Readonly<
  Record<string, ReadonlyArray<{ field: string; purpose: string }>>
> = {
  twoFactor: [{ field: "secret", purpose: "two_factor_totp_secret" }],
  account: [
    { field: "accessToken", purpose: "oauth_access_token" },
    { field: "refreshToken", purpose: "oauth_refresh_token" },
    { field: "idToken", purpose: "oauth_id_token" },
  ],
};

function sealRecordFields(
  model: string,
  record: Record<string, unknown>,
  vaultSecretOpts: AuthSecretOptions,
): Record<string, unknown> {
  const specs = SEALED_FIELDS_BY_MODEL[model];
  if (!specs) return record;

  let copy: Record<string, unknown> | null = null;
  for (const { field, purpose } of specs) {
    const val = record[field];
    if (typeof val === "string" && val.length > 0 && !val.startsWith(VAULT_ENVELOPE_PREFIX)) {
      copy ??= { ...record };
      copy[field] = sealAuthText(purpose, val, vaultSecretOpts);
    }
  }
  return copy ?? record;
}

function openRecordFields<T>(
  model: string,
  value: T,
  vaultSecretOpts: AuthSecretOptions,
): T {
  const specs = SEALED_FIELDS_BY_MODEL[model];
  if (!specs || !value || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    return value.map((item) =>
      openRecordFields(model, item, vaultSecretOpts),
    ) as unknown as T;
  }

  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  for (const { field, purpose } of specs) {
    const val = record[field];
    if (typeof val === "string" && val.length > 0) {
      if (!val.startsWith(VAULT_ENVELOPE_PREFIX)) {
        throw new VaultError(
          `Expected sealed vault envelope for ${model}.${field}`,
          { statusCode: 500, code: "UNSEALED_AUTH_SECRET" },
        );
      }
      copy ??= { ...record };
      copy[field] = openAuthText(purpose, val, vaultSecretOpts);
    }
  }
  return (copy ?? record) as T;
}

function wrapAdapterWithVaultEncryption<T extends Record<string, unknown>>(
  adapter: T,
  vaultSecretOpts: AuthSecretOptions,
): T {
  // biome-ignore lint/suspicious/noExplicitAny: Generic adapter proxy preserving Better Auth adapter contract
  const raw = adapter as any;
  const wrapped: Record<string, unknown> = {
    ...raw,
    async create(args: { model: string; data: Record<string, unknown> }) {
      const sealedData = sealRecordFields(args.model, args.data, vaultSecretOpts);
      const inserted = await raw.create({ ...args, data: sealedData });
      return openRecordFields(args.model, inserted, vaultSecretOpts);
    },
    async update(args: { model: string; update: Record<string, unknown> }) {
      const sealedUpdate = sealRecordFields(
        args.model,
        args.update,
        vaultSecretOpts,
      );
      const updated = await raw.update({ ...args, update: sealedUpdate });
      return openRecordFields(args.model, updated, vaultSecretOpts);
    },
    async updateMany(args: { model: string; update: Record<string, unknown> }) {
      const sealedUpdate = sealRecordFields(
        args.model,
        args.update,
        vaultSecretOpts,
      );
      return await raw.updateMany({ ...args, update: sealedUpdate });
    },
    async findOne(args: { model: string }) {
      const row = await raw.findOne(args);
      return openRecordFields(args.model, row, vaultSecretOpts);
    },
    async findMany(args: { model: string }) {
      const rows = await raw.findMany(args);
      return openRecordFields(args.model, rows, vaultSecretOpts);
    },
  };

  if (typeof raw.incrementOne === "function") {
    wrapped.incrementOne = async (args: {
      model: string;
      set?: Record<string, unknown>;
    }) => {
      const sealedSet = args.set
        ? sealRecordFields(args.model, args.set, vaultSecretOpts)
        : args.set;
      const updated = await raw.incrementOne({ ...args, set: sealedSet });
      return openRecordFields(args.model, updated, vaultSecretOpts);
    };
  }

  if (typeof raw.transaction === "function") {
    wrapped.transaction = async (cb: (trx: unknown) => Promise<unknown>) =>
      await raw.transaction(async (trx: Record<string, unknown>) =>
        cb(wrapAdapterWithVaultEncryption(trx, vaultSecretOpts)),
      );
  }

  return wrapped as T;
}

function tresoriumVaultEncryptionPlugin(
  vaultSecretOpts: AuthSecretOptions,
): BetterAuthPlugin {
  return {
    id: "tresorium-vault-encryption",
    init(ctx) {
      const wrappedAdapter = wrapAdapterWithVaultEncryption(
        ctx.adapter as unknown as Record<string, unknown>,
        vaultSecretOpts,
      );
      return {
        context: {
          adapter: wrappedAdapter as unknown as typeof ctx.adapter,
        },
      };
    },
  };
}

function createAuthScopedPool(basePool: pg.Pool): pg.Pool {
  const initializedClients = new WeakSet<pg.PoolClient>();

  const prepareClient = async (client: pg.PoolClient): Promise<void> => {
    if (initializedClients.has(client)) return;
    await client.query("SET ROLE tresorium_auth");
    await client.query("SET search_path = auth");
    initializedClients.add(client);
  };

  return new Proxy(basePool, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return async (...args: unknown[]) => {
          if (args.length > 0 && typeof args[0] === "function") {
            const cb = args[0] as (
              err: Error | undefined,
              client: pg.PoolClient | undefined,
              done: (release?: unknown) => void,
            ) => void;
            target.connect((err, client, done) => {
              if (err || !client) {
                cb(err, client, done);
                return;
              }
              prepareClient(client)
                .then(() => cb(undefined, client, done))
                .catch((prepErr) => {
                  done(prepErr);
                  cb(
                    prepErr instanceof Error
                      ? prepErr
                      : new Error(String(prepErr)),
                    undefined,
                    done,
                  );
                });
            });
            return undefined;
          }

          const client = await target.connect();
          try {
            await prepareClient(client);
            return client;
          } catch (err) {
            client.release(true);
            throw err;
          }
        };
      }

      if (prop === "query") {
        // biome-ignore lint/suspicious/noExplicitAny: Forwarding pg.Pool.query overloads cleanly
        return async (...args: any[]) => {
          const client = await target.connect();
          let destroy = false;
          try {
            await prepareClient(client);
            return await (client.query as (...a: unknown[]) => Promise<unknown>)(
              ...args,
            );
          } catch (err) {
            destroy = true;
            throw err;
          } finally {
            client.release(destroy);
          }
        };
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createAuthPoolFromEnv(authDatabaseUrl?: string): pg.Pool {
  const connStr =
    authDatabaseUrl?.trim() ||
    process.env.AUTH_DATABASE_URL?.trim() ||
    readSecretFile(process.env.AUTH_DATABASE_URL_FILE, "AUTH_DATABASE_URL_FILE") ||
    process.env.DATABASE_URL?.trim() ||
    readSecretFile(process.env.DATABASE_URL_FILE, "DATABASE_URL_FILE");

  let config: pg.PoolConfig;
  if (connStr) {
    config = {
      connectionString: connStr,
      max: 10,
      connectionTimeoutMillis: 5000,
      application_name: "tresorium_auth",
    };
  } else {
    const host = process.env.PGHOST?.trim();
    if (!host) {
      throw new Error(
        "Database configuration missing for auth: set AUTH_DATABASE_URL, DATABASE_URL, PGHOST, or pass authPool",
      );
    }
    const port = Number.parseInt(process.env.PGPORT ?? "5432", 10);
    const passwordFromFile =
      process.env.POSTGRES_PASSWORD_FILE !== undefined
        ? readSecretFile(
            process.env.POSTGRES_PASSWORD_FILE,
            "POSTGRES_PASSWORD_FILE",
          )
        : readSecretFile(process.env.PGPASSWORD_FILE, "PGPASSWORD_FILE");
    config = {
      host,
      port: Number.isFinite(port) ? port : 5432,
      user: process.env.PGUSER?.trim() || "tresorium",
      database: process.env.PGDATABASE?.trim() || "tresorium",
      password: process.env.PGPASSWORD?.trim() || passwordFromFile,
      max: 10,
      connectionTimeoutMillis: 5000,
      application_name: "tresorium_auth",
    };
  }

  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  return pool;
}

async function revokeRefreshFamiliesForDeletedLiveSession(
  scopedPool: pg.Pool,
  sessionId: string,
  userId: Id,
  reason: string,
): Promise<void> {
  const client = await scopedPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const locked = await client.query<{ id: string }>(
      `SELECT id
       FROM auth.refresh_families
       WHERE user_id = $1::uuid
         AND revoked_at IS NULL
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
    if (familyIds.length > 0) {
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

async function revokeAllRefreshFamiliesForUser(
  scopedPool: pg.Pool,
  userId: Id,
  reason: string,
): Promise<void> {
  const client = await scopedPool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const locked = await client.query<{ id: string }>(
      `SELECT id
       FROM auth.refresh_families
       WHERE user_id = $1::uuid
         AND revoked_at IS NULL
       ORDER BY id ASC
       FOR UPDATE`,
      [userId],
    );
    const familyIds = locked.rows.map((r) => r.id);
    if (familyIds.length > 0) {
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

function createBetterAuthInstance(params: {
  scopedPool: pg.Pool;
  baseURL: string;
  trustedOrigins: string[];
  rpID: string;
  rpName: string;
  secretConfig: ResolvedBetterAuthSecretConfig;
  freshAgeSeconds: number;
  useSecureCookies: boolean;
  rateLimitEnabled: boolean;
  bootstrapDb?: BootstrapDb;
  vaultSecretOpts: AuthSecretOptions;
  mailer: SmtpMailer | null;
  requireEmailVerification: boolean;
  entitlementsMode: EntitlementsMode;
}): BetterAuthService {
  const fallbackGrantDefaults =
    params.entitlementsMode === "local_grants"
      ? {
          trialDays: 90,
          graceDays: 60,
          maxOwnedWorkspaces: 3,
          maxMembers: 5n,
          maxStorageBytes: 524_288_000n,
        }
      : {};

  const instance = betterAuth({
    appName: params.rpName,
    baseURL: params.baseURL,
    basePath: AUTH_BASE_PATH,
    ...(params.secretConfig.secrets
      ? {
          secrets: params.secretConfig.secrets.map((entry) => ({
            version: entry.version,
            value: entry.value,
          })),
        }
      : { secret: params.secretConfig.secret }),
    trustedOrigins: params.trustedOrigins,
    database: params.scopedPool,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      requireEmailVerification: params.requireEmailVerification,
      revokeSessionsOnPasswordReset: true,
      ...(params.mailer
        ? {
            sendResetPassword: async ({ user, url }) => {
              const locale =
                requestSignupContextStorage.getStore()?.signupLocale ?? null;
              await params.mailer!.sendPasswordResetEmail({
                to: user.email,
                url,
                locale,
                name: user.name,
              });
            },
            onPasswordReset: async ({ user }) => {
              if (isUuid(user.id)) {
                await revokeAllRefreshFamiliesForUser(
                  params.scopedPool,
                  user.id,
                  "password_reset",
                );
              }
            },
          }
        : {}),
      password: {
        hash: async (password: string) =>
          await argon2.hash(password, ARGON2_OPTIONS),
        verify: async ({ hash, password }: { hash: string; password: string }) => {
          if (!hash.startsWith("$argon2id$")) {
            return false;
          }
          return await argon2.verify(hash, password);
        },
      },
    },
    ...(params.mailer
      ? {
          emailVerification: {
            sendOnSignUp: params.requireEmailVerification,
            autoSignInAfterVerification: true,
            expiresIn: 60 * 60 * 24, // 24 hours
            sendVerificationEmail: async ({ user, url }) => {
              let locale =
                requestSignupContextStorage.getStore()?.signupLocale ?? null;
              if (!locale && isUuid(user.id)) {
                const pending = await getPendingSignupMetadata(
                  user.id,
                  params.bootstrapDb,
                ).catch(() => null);
                locale = pending?.signupLocale ?? null;
              }
              await params.mailer!.sendVerificationEmail({
                to: user.email,
                url,
                locale,
                name: user.name,
              });
            },
            beforeEmailVerification: async (user) => {
              if (!params.requireEmailVerification) {
                return;
              }
              const claim = await claimRegistrationSlotOnVerification(
                user.id,
                user.email,
                fallbackGrantDefaults,
                params.bootstrapDb,
              );
              if (claim.outcome !== "allowed") {
                const mapped = mapRegistrationOutcomeToError(claim.outcome);
                throw new APIError("FORBIDDEN", {
                  code: mapped.code,
                  message: mapped.message,
                });
              }
            },
            afterEmailVerification: async (user) => {
              if (!params.requireEmailVerification) {
                return;
              }
              await provisionOwnerWorkspaceIfEntitled(
                user.id,
                params.bootstrapDb,
              );
            },
          },
        }
      : {}),
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // 24 hours
      freshAge: params.freshAgeSeconds,
      cookieCache: {
        enabled: false,
      },
    },
    rateLimit: {
      enabled: params.rateLimitEnabled,
    },
    advanced: {
      database: {
        generateId: "uuid",
      },
      useSecureCookies: params.useSecureCookies,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: params.useSecureCookies,
        path: "/",
      },
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            const staged = requestSignupContextStorage.getStore();
            if (params.requireEmailVerification) {
              await savePendingSignupMetadata(
                {
                  userId: user.id,
                  signupLocale: staged?.signupLocale ?? null,
                  termsVersion: staged?.termsVersion ?? null,
                  termsAcceptedAt: staged?.termsAcceptedAt ?? null,
                  updatesOptIn: staged?.updatesOptIn === true,
                  pendingInviteTokenHash: staged?.inviteTokenHash ?? null,
                },
                params.bootstrapDb,
              );
              return;
            }
            if (
              staged &&
              (staged.signupLocale !== null ||
                staged.termsVersion !== null ||
                staged.termsAcceptedAt !== null ||
                staged.updatesOptIn)
            ) {
              await saveAccountConsent(
                {
                  userId: user.id,
                  signupLocale: staged.signupLocale,
                  termsVersion: staged.termsVersion,
                  termsAcceptedAt: staged.termsAcceptedAt,
                  updatesOptIn: staged.updatesOptIn === true,
                  updatesOptInAt: staged.updatesOptIn
                    ? (staged.termsAcceptedAt ?? new Date().toISOString())
                    : null,
                },
                params.bootstrapDb,
              );
            }
            await provision(user.id, { db: params.bootstrapDb });
          },
        },
      },
      session: {
        create: {
          after: async (session) => {
            // C3 durable partial-commit recovery: if a verified owner crashed between
            // emailVerified=true and afterEmailVerification, ensure their personal
            // workspace is provisioned idempotently on sign-in.
            if (isUuid(session.userId)) {
              await provisionOwnerWorkspaceIfEntitled(
                session.userId,
                params.bootstrapDb,
              ).catch(() => undefined);
            }
          },
        },
        delete: {
          after: async (session) => {
            // Natural Day-8 pruning only deletes sessions with expiresAt <= now().
            // Any deletion of a live session (sign-out, revoke-session*, change-password,
            // reset-password) immediately revokes its refresh families.
            const expiresAtMs = new Date(session.expiresAt).getTime();
            if (
              Number.isFinite(expiresAtMs) &&
              expiresAtMs > Date.now() &&
              typeof session.id === "string" &&
              session.id.length > 0 &&
              isUuid(session.userId)
            ) {
              await revokeRefreshFamiliesForDeletedLiveSession(
                params.scopedPool,
                session.id,
                session.userId,
                "session_deleted",
              );
            }
          },
        },
      },
    },
    plugins: [
      tresoriumVaultEncryptionPlugin(params.vaultSecretOpts),
      passkey({
        rpID: params.rpID,
        rpName: params.rpName,
        origin: params.trustedOrigins,
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
      }),
      twoFactor({
        issuer: params.rpName,
        skipVerificationOnEnable: false,
        backupCodeOptions: {
          amount: 10,
          length: 10,
          storeBackupCodes: {
            encrypt: async (data: string) =>
              sealAuthText(
                "two_factor_backup_codes",
                data,
                params.vaultSecretOpts,
              ),
            decrypt: async (stored: string) =>
              openAuthText(
                "two_factor_backup_codes",
                stored,
                params.vaultSecretOpts,
              ),
          },
        },
      }),
    ],
  });
  return instance as unknown as BetterAuthService;
}

export function createAuthRuntime(options: AuthOptions = {}): AuthRuntime {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const resolvedPort = Number.isFinite(port) ? port : 3000;
  const explicitBaseURL =
    options.baseURL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    process.env.TRESORIUM_BASE_URL?.trim() ||
    undefined;
  const rawBaseURL = explicitBaseURL ?? `http://localhost:${resolvedPort}`;
  const parsedBase = new URL(rawBaseURL);
  const baseURL = parsedBase.origin;

  const trustedSet = new Set<string>([baseURL]);
  if (!explicitBaseURL) {
    trustedSet.add(`http://localhost:${resolvedPort}`);
    trustedSet.add(`http://127.0.0.1:${resolvedPort}`);
  }
  const envOrigins = process.env.TRESORIUM_TRUSTED_ORIGINS?.split(",") ?? [];
  for (const candidate of [...(options.trustedOrigins ?? []), ...envOrigins]) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      trustedSet.add(normalized);
    }
  }
  const trustedOriginsList = [...trustedSet];

  const rpID =
    options.rpID?.trim() ||
    process.env.TRESORIUM_RP_ID?.trim() ||
    parsedBase.hostname;
  const rpName = options.rpName?.trim() || "Tresorium";
  const freshAgeSeconds =
    options.freshAgeSeconds ?? DEFAULT_FRESH_AGE_SECONDS;
  const secureCookies =
    options.secureCookies ??
    (baseURL.startsWith("https://") || process.env.NODE_ENV === "production");
  const reauthMaxFailedAttempts =
    options.reauthMaxFailedAttempts ?? DEFAULT_REAUTH_MAX_FAILED_ATTEMPTS;
  const reauthWindowSeconds =
    options.reauthWindowSeconds ?? DEFAULT_REAUTH_WINDOW_SECONDS;
  const rateLimitEnabled =
    options.rateLimitEnabled ?? process.env.NODE_ENV === "production";

  const vaultSecretOpts = resolveVaultAuthSecretOptions(options);
  const secretConfig = resolveBetterAuthSecretConfig(options, vaultSecretOpts);
  const activeSecretSeed =
    secretConfig.secret ?? secretConfig.secrets?.[0]?.value ?? "";
  const csrfSecret = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(activeSecretSeed, "utf8"),
      BETTER_AUTH_SECRET_HKDF_SALT,
      Buffer.from("tresorium:csrf:hmac:v1", "utf8"),
      32,
    ),
  );

  const ownsMailer = options.mailer === undefined;
  const mailer =
    options.mailer !== undefined
      ? options.mailer
      : createSmtpMailerFromEnv(process.env);
  const requireEmailVerification =
    options.requireEmailVerification ??
    parseEnvBoolean(process.env.TRESORIUM_REQUIRE_EMAIL_VERIFICATION);
  if (requireEmailVerification && !mailer) {
    throw new Error(
      "TRESORIUM_REQUIRE_EMAIL_VERIFICATION=true requires SMTP mailer configuration (TRESORIUM_SMTP_HOST or options.mailer)",
    );
  }
  const turnstileSiteKey =
    options.turnstileSiteKey !== undefined
      ? options.turnstileSiteKey?.trim() || null
      : process.env.TRESORIUM_TURNSTILE_SITE_KEY?.trim() || null;
  const turnstileSecretKey =
    options.turnstileSecretKey !== undefined
      ? options.turnstileSecretKey?.trim() || null
      : process.env.TRESORIUM_TURNSTILE_SECRET_KEY?.trim() ||
        readSecretFile(
          process.env.TRESORIUM_TURNSTILE_SECRET_KEY_FILE,
          "TRESORIUM_TURNSTILE_SECRET_KEY_FILE",
        ) ||
        null;
  if (Boolean(turnstileSiteKey) !== Boolean(turnstileSecretKey)) {
    throw new Error(
      "Partial Turnstile configuration is forbidden: both TRESORIUM_TURNSTILE_SITE_KEY and TRESORIUM_TURNSTILE_SECRET_KEY must be configured together",
    );
  }
  const termsUrl =
    options.termsUrl !== undefined
      ? options.termsUrl?.trim() || null
      : process.env.TRESORIUM_TERMS_URL?.trim() || null;
  const termsVersion =
    options.termsVersion !== undefined
      ? options.termsVersion?.trim() || null
      : process.env.TRESORIUM_TERMS_VERSION?.trim() || null;
  const privacyUrl =
    options.privacyUrl !== undefined
      ? options.privacyUrl?.trim() || null
      : process.env.TRESORIUM_PRIVACY_URL?.trim() || null;
  const updatesOptInEnabled =
    options.updatesOptInEnabled ??
    parseEnvBoolean(process.env.TRESORIUM_ENABLE_UPDATES_OPTIN);
  const entitlementsMode =
    options.entitlementsMode ?? parseEntitlementsModeFromEnv(process.env);

  const capabilities: PublicAuthCapabilitiesResponseDto = {
    passwordResetEnabled: mailer !== null,
    emailVerificationRequired: requireEmailVerification,
    turnstileSiteKey,
    termsUrl,
    termsVersion,
    privacyUrl,
    updatesOptInEnabled,
  };

  const ownsAuthPool = options.authPool === undefined;
  const basePool =
    options.authPool ?? createAuthPoolFromEnv(options.authDatabaseUrl);
  const scopedPool = createAuthScopedPool(basePool);

  const auth = createBetterAuthInstance({
    scopedPool,
    baseURL,
    trustedOrigins: trustedOriginsList,
    rpID,
    rpName,
    secretConfig,
    freshAgeSeconds,
    useSecureCookies: secureCookies,
    rateLimitEnabled,
    bootstrapDb: options.bootstrapDb,
    vaultSecretOpts,
    mailer,
    requireEmailVerification,
    entitlementsMode,
  });

  const sessionCookieName = secureCookies
    ? "__Secure-better-auth.session_token"
    : "better-auth.session_token";
  const sessionSigningSecret = Buffer.from(activeSecretSeed, "utf8");

  return {
    auth,
    authPool: scopedPool,
    ownsAuthPool,
    baseURL,
    trustedOrigins: trustedSet,
    rpID,
    freshAgeSeconds,
    secureCookies,
    sessionCookieName,
    csrfSecret,
    reauthMaxFailedAttempts,
    reauthWindowSeconds,
    bootstrapDb: options.bootstrapDb,
    auditDb: options.auditDb,
    scopePool: options.scopePool,
    mailer,
    requireEmailVerification,
    turnstileSecretKey,
    ...(options.turnstileFetch ? { turnstileFetch: options.turnstileFetch } : {}),
    expectedTurnstileHostname: parsedBase.hostname,
    termsUrl,
    termsVersion,
    updatesOptInEnabled,
    entitlementsMode,
    capabilities,
    signSessionTokenCookieValue(sessionToken: string): string {
      const signature = crypto
        .createHmac("sha256", sessionSigningSecret)
        .update(sessionToken, "utf8")
        .digest("base64");
      return encodeURIComponent(`${sessionToken}.${signature}`);
    },
    async close() {
      csrfSecret.fill(0);
      sessionSigningSecret.fill(0);
      if (ownsMailer) {
        mailer?.close();
      }
      if (ownsAuthPool) {
        await basePool.end().catch(() => undefined);
      }
    },
  };
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function extractRequestMeta(request: FastifyRequest): {
  ip: string | null;
  userAgent: string | null;
  at: string;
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
  runtime: AuthRuntime,
  event: {
    actor: Id | null;
    action: string;
    result: AuditResult;
    ip: string | null;
    userAgent: string | null;
    at: string;
    scope?: Scope | null;
  },
  logger?: FastifyRequest["log"],
): Promise<void> {
  try {
    await audit(event, { db: runtime.auditDb });
  } catch (err) {
    // Log metadata only (never bodies/tokens/cookies); never mask explicit 401/403 denials
    logger?.error(
      { err, action: event.action, result: event.result },
      "Failed to write audit event",
    );
  }
}

function resolveCanonicalAuthUrl(
  rawUrl: string,
  baseURL: string,
): { ok: true; url: URL; subPath: string } | { ok: false; reason: string } {
  const rawPathname = rawUrl.split("?")[0] ?? rawUrl;
  if (RAW_PATH_TRAVERSAL_PATTERN.test(rawPathname)) {
    return {
      ok: false,
      reason: "Malformed authentication path (dot-segments or encoded separators forbidden)",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, baseURL);
  } catch {
    return { ok: false, reason: "Invalid authentication request URL" };
  }

  if (parsed.origin !== baseURL) {
    return { ok: false, reason: "Authentication URL origin mismatch" };
  }

  if (!parsed.pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
    return { ok: false, reason: "Invalid authentication path prefix" };
  }

  const rawSubPath = parsed.pathname.slice(AUTH_BASE_PATH.length);
  const subPath =
    rawSubPath.length > 1 ? rawSubPath.replace(/\/+$/, "") : rawSubPath;
  parsed.pathname = `${AUTH_BASE_PATH}${subPath}`;

  return { ok: true, url: parsed, subPath };
}

function extractClientDataOrigin(body: unknown): string | null | undefined {
  if (!body || typeof body !== "object") return undefined;
  const resp = (body as { response?: unknown }).response;
  if (!resp || typeof resp !== "object") return undefined;
  const inner = (resp as { response?: unknown }).response;
  if (!inner || typeof inner !== "object") return undefined;
  const clientDataJSON = (inner as { clientDataJSON?: unknown }).clientDataJSON;
  if (typeof clientDataJSON !== "string" || clientDataJSON.length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(clientDataJSON, "base64url").toString("utf8"),
    ) as { origin?: unknown };
    return typeof parsed.origin === "string" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function mapAuthPathToAuditAction(
  subPath: string,
  responseBody: unknown,
): string | null {
  switch (subPath) {
    case "/sign-up/email":
      return AUDIT_ACTIONS.AUTH_SIGN_UP;
    case "/sign-in/email":
      if (
        responseBody &&
        typeof responseBody === "object" &&
        (responseBody as { twoFactorRedirect?: unknown }).twoFactorRedirect ===
          true
      ) {
        return AUDIT_ACTIONS.AUTH_SIGN_IN_PASSWORD_CHALLENGE;
      }
      return AUDIT_ACTIONS.AUTH_SIGN_IN_PASSWORD;
    case "/sign-out":
      return AUDIT_ACTIONS.AUTH_SIGN_OUT;
    case "/verify-email":
      return AUDIT_ACTIONS.AUTH_EMAIL_VERIFY;
    case "/request-password-reset":
      return AUDIT_ACTIONS.AUTH_PASSWORD_RESET_REQUEST;
    case "/reset-password":
      return AUDIT_ACTIONS.AUTH_PASSWORD_RESET;
    case "/change-password":
      return AUDIT_ACTIONS.AUTH_PASSWORD_CHANGE;
    case "/two-factor/enable":
      return AUDIT_ACTIONS.AUTH_MFA_TOTP_ENABLE;
    case "/two-factor/disable":
      return AUDIT_ACTIONS.AUTH_MFA_TOTP_DISABLE;
    case "/two-factor/get-totp-uri":
      return AUDIT_ACTIONS.AUTH_MFA_TOTP_URI_VIEW;
    case "/two-factor/verify-totp":
      return AUDIT_ACTIONS.AUTH_SIGN_IN_TOTP;
    case "/two-factor/verify-backup-code":
      return AUDIT_ACTIONS.AUTH_SIGN_IN_RECOVERY;
    case "/two-factor/generate-backup-codes":
      return AUDIT_ACTIONS.AUTH_MFA_BACKUP_CODES_REGENERATE;
    case "/passkey/verify-registration":
      return AUDIT_ACTIONS.AUTH_MFA_PASSKEY_REGISTER;
    case "/passkey/verify-authentication":
      return AUDIT_ACTIONS.AUTH_SIGN_IN_PASSKEY;
    case "/passkey/delete-passkey":
      return AUDIT_ACTIONS.AUTH_MFA_PASSKEY_DELETE;
    case "/passkey/update-passkey":
      return AUDIT_ACTIONS.AUTH_MFA_PASSKEY_UPDATE;
    default:
      return null;
  }
}

function extractActorFromBody(body: unknown): Id | null {
  if (!body || typeof body !== "object") return null;
  const record = body as {
    user?: { id?: unknown };
    userId?: unknown;
  };
  if (typeof record.user?.id === "string" && isUuid(record.user.id)) {
    return record.user.id;
  }
  if (typeof record.userId === "string" && isUuid(record.userId)) {
    return record.userId;
  }
  return null;
}

function classifyHttpAuditResult(statusCode: number): AuditResult {
  if (statusCode >= 200 && statusCode < 300) return "success";
  if (statusCode >= 500) return "error";
  return "denied";
}

function validateRequestOrigin(
  request: FastifyRequest,
  runtime: AuthRuntime,
): { ok: true } | { ok: false; reason: string } {
  const originHeader = getHeaderSingle(request.headers.origin);
  if (originHeader !== undefined) {
    if (!isTrustedOrigin(originHeader, runtime.trustedOrigins)) {
      return { ok: false, reason: "Untrusted Origin header" };
    }
    return { ok: true };
  }

  const isMutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  if (isMutating) {
    const refererHeader = getHeaderSingle(request.headers.referer);
    if (refererHeader !== undefined) {
      if (!isTrustedOrigin(refererHeader, runtime.trustedOrigins)) {
        return { ok: false, reason: "Untrusted Referer header" };
      }
      return { ok: true };
    }

    const cookieHeader = getHeaderSingle(request.headers.cookie);
    if (cookieHeader && cookieHeader.trim().length > 0) {
      return {
        ok: false,
        reason: "Missing Origin or Referer header on cookie-authenticated mutating request",
      };
    }
  }

  return { ok: true };
}

function ensureSecureSetCookie(cookie: string, forceSecure: boolean): string {
  if (!forceSecure) return cookie;
  if (/;\s*secure\b/i.test(cookie)) return cookie;
  return `${cookie}; Secure`;
}

function forwardFetchHeadersToReply(
  headers: Headers,
  reply: FastifyReply,
  options: { readonly bodyReplaced?: boolean; readonly forceSecure?: boolean } = {},
): void {
  const forceSecure = options.forceSecure === true;
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers
          .getSetCookie()
          .map((c) => ensureSecureSetCookie(c, forceSecure))
      : [];
  if (setCookies.length > 0) {
    reply.header("set-cookie", setCookies);
  }
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding") {
      return;
    }
    if (options.bodyReplaced && lower === "content-type") {
      return;
    }
    if (lower === "set-cookie") {
      if (setCookies.length === 0) {
        reply.header(key, ensureSecureSetCookie(value, forceSecure));
      }
      return;
    }
    reply.header(key, value);
  });
  if (options.bodyReplaced) {
    reply.header("content-type", "application/json; charset=utf-8");
  }
}

function buildCookieHeaderFromSetCookies(setCookies: readonly string[]): string {
  const pairs: string[] = [];
  for (const raw of setCookies) {
    const pair = raw.split(";")[0]?.trim();
    if (pair && pair.includes("=")) {
      pairs.push(pair);
    }
  }
  return pairs.join("; ");
}

export async function getSessionFromRequest(
  request: FastifyRequest,
  runtimeOverride?: AuthRuntime,
): Promise<BetterAuthSessionResult | null> {
  const runtime =
    runtimeOverride ??
    authRuntimeByServer.get(request.server) ??
    defaultAuthRuntime;
  if (!runtime) {
    return null;
  }

  const headers = fromNodeHeaders(request.headers);
  const session = await runtime.auth.api
    .getSession({
      headers,
      query: { disableCookieCache: true },
    })
    .catch(() => null);

  if (
    !session?.session ||
    !session?.user?.id ||
    !isUuid(session.user.id) ||
    new Date(session.session.expiresAt).getTime() <= Date.now()
  ) {
    return null;
  }

  return session;
}

export function isSessionFresh(
  session: BetterAuthSessionResult,
  freshAgeSeconds: number,
  nowMs: number = Date.now(),
): boolean {
  const createdAtMs = new Date(session.session.createdAt).getTime();
  if (!Number.isFinite(createdAtMs)) return false;
  return nowMs - createdAtMs < freshAgeSeconds * 1000;
}

export interface RequireFreshSessionOptions {
  readonly runtime?: AuthRuntime;
  readonly expectedUserId?: Id;
  readonly auditAction?: string;
}

/**
 * Verifies an interactive browser session (strictly rejecting Personal Access Tokens)
 * and enforces the same recent re-authentication window refreshed by
 * `POST /api/security/reauthenticate`.
 */
export async function requireFreshSession(
  request: FastifyRequest,
  options: RequireFreshSessionOptions = {},
): Promise<BetterAuthSessionResult> {
  const authHeader = getHeaderSingle(request.headers.authorization)?.trim();
  if (authHeader && authHeader.length > 0) {
    throw new ForbiddenError(
      "This operation requires an interactive browser session",
      { code: "SESSION_REQUIRED" },
    );
  }

  const runtime =
    options.runtime ??
    authRuntimeByServer.get(request.server) ??
    defaultAuthRuntime;
  if (!runtime) {
    throw new UnauthorizedError("Authentication is not configured", {
      code: "AUTH_NOT_CONFIGURED",
    });
  }

  const meta = extractRequestMeta(request);
  const session = await getSessionFromRequest(request, runtime);
  if (!session) {
    await safeAudit(
      runtime,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_SESSION_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new UnauthorizedError("Valid authenticated session required", {
      code: "UNAUTHORIZED",
    });
  }

  if (
    options.expectedUserId !== undefined &&
    session.user.id.toLowerCase() !== options.expectedUserId.toLowerCase()
  ) {
    await safeAudit(
      runtime,
      {
        actor: session.user.id,
        action: options.auditAction ?? AUDIT_ACTIONS.AUTH_SESSION_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(
      "Active session does not match workspace context user",
      { code: "SESSION_MISMATCH" },
    );
  }

  if (!isSessionFresh(session, runtime.freshAgeSeconds)) {
    await safeAudit(
      runtime,
      {
        actor: session.user.id,
        action: options.auditAction ?? AUDIT_ACTIONS.AUTH_MFA_REAUTH_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new ForbiddenError(
      "Recent re-authentication required before performing this sensitive operation",
      { code: "REAUTHENTICATION_REQUIRED" },
    );
  }

  return session;
}

export async function authenticate(request: FastifyRequest): Promise<Id> {
  const runtime =
    authRuntimeByServer.get(request.server) ?? defaultAuthRuntime;
  if (!runtime) {
    throw new UnauthorizedError("Authentication is not configured", {
      code: "AUTH_NOT_CONFIGURED",
    });
  }

  const meta = extractRequestMeta(request);
  const originCheck = validateRequestOrigin(request, runtime);
  if (!originCheck.ok) {
    await safeAudit(
      runtime,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new UnauthorizedError(originCheck.reason, {
      code: "INVALID_ORIGIN",
    });
  }

  const session = await getSessionFromRequest(request, runtime);
  if (!session) {
    await safeAudit(
      runtime,
      {
        actor: null,
        action: AUDIT_ACTIONS.AUTH_SESSION_DENIED,
        result: "denied",
        ...meta,
      },
      request.log,
    );
    throw new UnauthorizedError("Valid authenticated session required", {
      code: "UNAUTHORIZED",
    });
  }

  return session.user.id;
}

function parseRequestCookies(
  cookieHeader: string | undefined,
): Map<string, string> {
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

function timingSafeTextEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.byteLength === bufB.byteLength && crypto.timingSafeEqual(bufA, bufB);
}

function verifySessionCsrfToken(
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
  return timingSafeTextEqual(providedSig, expectedSig);
}

function parseBodyObject(body: unknown): Record<string, unknown> | null {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function isUnsupportedAuthContentType(request: FastifyRequest): boolean {
  if (request.method !== "POST") return false;
  const rawCt = getHeaderSingle(request.headers["content-type"]);
  if (rawCt === undefined || rawCt.trim().length === 0) {
    // Allow empty POSTs (e.g. sign-out) with no Content-Type; reject non-empty body without JSON Content-Type
    const hasStringBody =
      typeof request.body === "string" && request.body.trim().length > 0;
    return hasStringBody;
  }
  const mediaType = rawCt.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType !== "application/json";
}

export function registerAuthRoutes(
  app: FastifyInstance,
  runtime: AuthRuntime,
  lifecycleHooks?: AuthSessionLifecycleHooks,
): void {
  authRuntimeByServer.set(app, runtime);

  const getPgReauthRateState = async (
    bucketKey: string,
  ): Promise<{ limited: boolean; retryAfterSec: number }> => {
    const res = await runtime.authPool.query<{
      hit_count: number;
      ttl_sec: string;
    }>(
      `SELECT
         hit_count,
         GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_reset_at - now()))))::bigint AS ttl_sec
       FROM auth.rate_limits
       WHERE bucket_key = $1::text
         AND window_reset_at > now()`,
      [bucketKey],
    );
    const row = res.rows[0];
    if (!row || Number(row.hit_count) < runtime.reauthMaxFailedAttempts) {
      return { limited: false, retryAfterSec: 0 };
    }
    return {
      limited: true,
      retryAfterSec: Math.max(1, Number(row.ttl_sec)),
    };
  };

  const recordPgReauthFailure = async (bucketKey: string): Promise<void> => {
    const windowMs = Math.max(1000, runtime.reauthWindowSeconds * 1000);
    await runtime.authPool.query(
      `INSERT INTO auth.rate_limits (bucket_key, hit_count, window_reset_at, updated_at)
       VALUES ($1::text, 1, now() + ($2::bigint * interval '1 millisecond'), now())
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
         updated_at = now()`,
      [bucketKey, String(windowMs)],
    );
  };

  const clearPgReauthFailures = async (bucketKey: string): Promise<void> => {
    await runtime.authPool.query(
      "DELETE FROM auth.rate_limits WHERE bucket_key = $1::text",
      [bucketKey],
    );
  };

  app.addHook("onClose", async () => {
    await runtime.close();
  });

  // Protected identity check endpoint using authenticate(request), returning 403 on untrusted Origin
  app.get("/api/me", async (request, reply) => {
    const meta = extractRequestMeta(request);
    const originCheck = validateRequestOrigin(request, runtime);
    if (!originCheck.ok) {
      await safeAudit(
        runtime,
        {
          actor: null,
          action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply
        .code(403)
        .send({ error: originCheck.reason, code: "INVALID_ORIGIN" });
    }

    const userId = await authenticate(request);
    return reply.code(200).send({
      userId,
      authenticated: true,
    });
  });

  // Explicit fresh re-authentication endpoint for MFA/PAT management changes
  // Enforces strict Origin (403), session-bound CSRF double-submit (403), and PG-backed failure throttling (429)
  app.post("/api/security/reauthenticate", async (request, reply) => {
    const meta = extractRequestMeta(request);
    const originCheck = validateRequestOrigin(request, runtime);
    if (!originCheck.ok) {
      await safeAudit(
        runtime,
        {
          actor: null,
          action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply
        .code(403)
        .send({ error: originCheck.reason, code: "INVALID_ORIGIN" });
    }

    const session = await getSessionFromRequest(request, runtime);
    if (!session) {
      await safeAudit(
        runtime,
        {
          actor: null,
          action: AUDIT_ACTIONS.AUTH_REAUTHENTICATE,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply
        .code(401)
        .send({ error: "Authentication required", code: "UNAUTHORIZED" });
    }

    const cookies = parseRequestCookies(getHeaderSingle(request.headers.cookie));
    const csrfCookie = cookies.get(CSRF_COOKIE_NAME) ?? "";
    const csrfHeader =
      getHeaderSingle(request.headers["x-csrf-token"])?.trim() ?? "";
    const csrfValid =
      csrfCookie.length > 0 &&
      csrfHeader.length > 0 &&
      timingSafeTextEqual(csrfCookie, csrfHeader) &&
      verifySessionCsrfToken(csrfHeader, session.session.id, runtime.csrfSecret);
    if (!csrfValid) {
      await safeAudit(
        runtime,
        {
          actor: session.user.id,
          action: AUDIT_ACTIONS.AUTH_CSRF_DENIED,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply.code(403).send({
        error: "Invalid or missing CSRF token",
        code: "INVALID_CSRF_TOKEN",
      });
    }

    const rateKey = `reauth:${session.user.id}`;
    const rateState = await getPgReauthRateState(rateKey);
    if (rateState.limited) {
      await safeAudit(
        runtime,
        {
          actor: session.user.id,
          action: AUDIT_ACTIONS.AUTH_REAUTHENTICATE,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      reply.header("retry-after", String(rateState.retryAfterSec));
      return reply.code(429).send({
        error: "Too many failed re-authentication attempts. Please try again later.",
        code: "TOO_MANY_REQUESTS",
      });
    }

    const body = parseBodyObject(request.body);
    const password = typeof body?.password === "string" ? body.password : "";
    if (!password || password.length > MAX_PASSWORD_LENGTH) {
      await recordPgReauthFailure(rateKey);
      await safeAudit(
        runtime,
        {
          actor: session.user.id,
          action: AUDIT_ACTIONS.AUTH_REAUTHENTICATE,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply.code(401).send({
        error:
          password.length > MAX_PASSWORD_LENGTH
            ? "Invalid password"
            : "Password confirmation required",
        code: "INVALID_PASSWORD",
      });
    }

    const accRes = await runtime.authPool.query<{ password: string | null }>(
      'SELECT password FROM auth."account" WHERE "userId" = $1::uuid AND "providerId" = $2 LIMIT 1',
      [session.user.id, "credential"],
    );
    const storedHash = accRes.rows[0]?.password;
    const valid =
      typeof storedHash === "string" &&
      storedHash.startsWith("$argon2id$") &&
      (await argon2.verify(storedHash, password).catch(() => false));

    if (!valid) {
      await recordPgReauthFailure(rateKey);
      await safeAudit(
        runtime,
        {
          actor: session.user.id,
          action: AUDIT_ACTIONS.AUTH_REAUTHENTICATE,
          result: "denied",
          ...meta,
        },
        request.log,
      );
      return reply.code(401).send({
        error: "Invalid password",
        code: "INVALID_PASSWORD",
      });
    }

    await clearPgReauthFailures(rateKey);

    await runtime.authPool.query(
      'UPDATE auth."session" SET "createdAt" = now(), "updatedAt" = now() WHERE token = $1 AND "userId" = $2::uuid',
      [session.session.token, session.user.id],
    );

    await safeAudit(
      runtime,
      {
        actor: session.user.id,
        action: AUDIT_ACTIONS.AUTH_REAUTHENTICATE,
        result: "success",
        ...meta,
      },
      request.log,
    );

    const rawGrant = parseBodyObject(body?.exportGrant);
    if (rawGrant) {
      const purpose = rawGrant.purpose;
      if (!isSensitiveExportPurpose(purpose)) {
        return reply.code(422).send({
          error: "Unsupported sensitive export grant purpose",
          code: "INVALID_EXPORT_PURPOSE",
        });
      }
      if ("requestDigest" in rawGrant && rawGrant.requestDigest !== undefined) {
        return reply.code(422).send({
          error:
            "Client-supplied requestDigest is not permitted; provide explicit exportGrant.params",
          code: "INVALID_EXPORT_GRANT",
        });
      }

      let normalizedParams: unknown;
      let requestedWorkspaceId: string | null;
      try {
        normalizedParams = normalizeSensitiveExportParams(purpose, rawGrant.params);
        requestedWorkspaceId = resolveSensitiveRequestWorkspaceId(
          request,
          rawGrant.workspaceId,
        );
      } catch (err) {
        if (err instanceof DomainError) {
          return reply.code(err.statusCode).send({
            error: err.message,
            code: err.code,
          });
        }
        throw err;
      }

      const resolvedMembership = requestedWorkspaceId
        ? await resolveMembershipWithEpoch(
            session.user.id,
            requestedWorkspaceId,
            runtime.bootstrapDb,
          )
        : await resolveDefaultMembershipWithEpoch(
            session.user.id,
            runtime.bootstrapDb,
          );
      if (
        resolvedMembership.ctx.role !== "owner" &&
        resolvedMembership.ctx.role !== "member"
      ) {
        return reply.code(403).send({
          error: "Sensitive export confirmation requires owner or member role",
          code: "FORBIDDEN",
        });
      }

      const sessionDigest = computeSessionDigest(
        session.session.id,
        session.session.token,
      );
      const requestDigest = computeSensitiveExportRequestDigest(
        purpose,
        resolvedMembership.ctx.workspace_id,
        resolvedMembership.ctx.user_id,
        normalizedParams,
      );

      const scopePool = runtime.scopePool ?? (await getDefaultScopePool());
      const { issued, privateScope } = await withScope(
        resolvedMembership.ctx,
        async (tx) => {
          const scopeRes = await tx.client.query<{ id: string }>(
            `SELECT id
             FROM public.scopes
             WHERE workspace_id = $1::uuid
               AND owner_user_id = $2::uuid
               AND visibility = 'private'
             LIMIT 1`,
            [
              resolvedMembership.ctx.workspace_id,
              resolvedMembership.ctx.user_id,
            ],
          );
          const grant = await issueSensitiveExportGrant(
            tx,
            resolvedMembership.ctx,
            {
              sessionDigest,
              requestDigest,
              ttlSeconds: Math.min(
                runtime.freshAgeSeconds,
                MAX_SENSITIVE_EXPORT_GRANT_TTL_SECONDS,
              ),
            },
          );
          return {
            issued: grant,
            privateScope: scopeRes.rows[0]
              ? {
                  workspace_id: resolvedMembership.ctx.workspace_id,
                  scope_id: scopeRes.rows[0].id,
                  owner_user_id: resolvedMembership.ctx.user_id,
                  visibility: "private" as const,
                }
              : null,
          };
        },
        { pool: scopePool, expectedEpoch: resolvedMembership.epoch },
      );

      await safeAudit(
        runtime,
        {
          actor: session.user.id,
          action: AUDIT_ACTIONS.EMERGENCY_EXPORT_GRANT,
          result: "success",
          scope: privateScope,
          ...meta,
        },
        request.log,
      );

      return reply.code(200).send({
        ok: true,
        freshAgeSeconds: runtime.freshAgeSeconds,
        exportGrant: {
          nonce: issued.nonce,
          requestDigest: issued.requestDigest,
          expiresAt: issued.expiresAt,
        },
      });
    }

    return reply.code(200).send({
      ok: true,
      freshAgeSeconds: runtime.freshAgeSeconds,
    });
  });

  // Mount Better Auth handler with strict canonical path validation, origin validation,
  // fresh MFA re-auth guard, atomic backup-code conflict normalization, and append-only audit logging
  app.route({
    method: ["GET", "POST"],
    url: `${AUTH_BASE_PATH}/*`,
    async handler(request, reply) {
      const meta = extractRequestMeta(request);

      // 0. Parse and canonicalize request URL BEFORE all security guards (prevents dot-segment bypass)
      const rawWireUrl = request.raw.url ?? request.url;
      const canonical = resolveCanonicalAuthUrl(rawWireUrl, runtime.baseURL);
      if (!canonical.ok) {
        await safeAudit(
          runtime,
          {
            actor: null,
            action: AUDIT_ACTIONS.AUTH_PATH_DENIED,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        return reply
          .code(400)
          .send({ error: canonical.reason, code: "INVALID_PATH" });
      }
      const { url: requestUrl, subPath } = canonical;

      // 1. Strict Origin / Referer enforcement -> 401
      const originCheck = validateRequestOrigin(request, runtime);
      if (!originCheck.ok) {
        await safeAudit(
          runtime,
          {
            actor: null,
            action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
            result: "denied",
            ...meta,
          },
          request.log,
        );
        return reply
          .code(401)
          .send({ error: originCheck.reason, code: "INVALID_ORIGIN" });
      }

      // 1b. Reject non-JSON POST payloads (e.g. text/plain) before rate-limit / auth parsing
      if (isUnsupportedAuthContentType(request)) {
        return reply.code(415).send({
          error: "Content-Type must be application/json",
          code: "UNSUPPORTED_MEDIA_TYPE",
        });
      }

      // 2. Strict WebAuthn clientDataJSON.origin check -> 401
      if (WEBAUTHN_VERIFY_PATHS.has(subPath)) {
        const clientDataOrigin = extractClientDataOrigin(
          parseBodyObject(request.body) ?? request.body,
        );
        if (
          clientDataOrigin !== undefined &&
          (clientDataOrigin === null ||
            !isTrustedOrigin(clientDataOrigin, runtime.trustedOrigins))
        ) {
          await safeAudit(
            runtime,
            {
              actor: null,
              action: AUDIT_ACTIONS.AUTH_ORIGIN_DENIED,
              result: "denied",
              ...meta,
            },
            request.log,
          );
          return reply.code(401).send({
            error: "Untrusted WebAuthn clientDataJSON origin",
            code: "INVALID_ORIGIN",
          });
        }
      }

      const fetchHeaders = fromNodeHeaders(request.headers);

      // Read pre-request session for actor attribution, fresh MFA re-auth checks, and revocation hooks
      const preSession =
        MFA_MUTATION_PATHS.has(subPath) ||
        subPath === "/sign-out" ||
        subPath === "/revoke-session" ||
        subPath === "/revoke-sessions" ||
        subPath === "/revoke-other-sessions" ||
        subPath === "/change-password" ||
        subPath === "/two-factor/verify-totp" ||
        subPath === "/two-factor/verify-backup-code"
          ? await runtime.auth.api
              .getSession({
                headers: fetchHeaders,
                query: { disableCookieCache: true },
              })
              .catch(() => null)
          : null;

      // 3. Enforce fresh re-authentication before ALL MFA changes (enable/disable/get-uri TOTP, backup codes, passkeys)
      if (MFA_MUTATION_PATHS.has(subPath)) {
        if (
          !preSession?.session ||
          !preSession?.user?.id ||
          new Date(preSession.session.expiresAt).getTime() <= Date.now()
        ) {
          await safeAudit(
            runtime,
            {
              actor: null,
              action: AUDIT_ACTIONS.AUTH_SESSION_DENIED,
              result: "denied",
              ...meta,
            },
            request.log,
          );
          return reply.code(401).send({
            error: "Authentication required",
            code: "UNAUTHORIZED",
          });
        }

        if (!isSessionFresh(preSession, runtime.freshAgeSeconds)) {
          await safeAudit(
            runtime,
            {
              actor: isUuid(preSession.user.id) ? preSession.user.id : null,
              action: AUDIT_ACTIONS.AUTH_MFA_REAUTH_DENIED,
              result: "denied",
              ...meta,
            },
            request.log,
          );
          return reply.code(403).send({
            error:
              "Recent re-authentication required before modifying MFA settings",
            code: "REAUTHENTICATION_REQUIRED",
          });
        }
      }

      if (subPath === "/sign-in/email" && lifecycleHooks?.onBeforeSignIn) {
        const parsedSignInBody = parseBodyObject(request.body);
        const bodyEmail =
          typeof parsedSignInBody?.email === "string"
            ? parsedSignInBody.email
            : null;
        await lifecycleHooks.onBeforeSignIn({ request, email: bodyEmail });
      }

      if (
        request.method === "POST" &&
        (subPath === "/request-password-reset" ||
          subPath === "/send-verification-email") &&
        lifecycleHooks?.onBeforeEmailAction
      ) {
        const parsedEmailBody = parseBodyObject(request.body);
        const bodyEmail =
          typeof parsedEmailBody?.email === "string"
            ? parsedEmailBody.email
            : null;
        await lifecycleHooks.onBeforeEmailAction({
          request,
          action:
            subPath === "/request-password-reset"
              ? "request_password_reset"
              : "send_verification_email",
          email: bodyEmail,
        });
      }

      if (
        (subPath === "/two-factor/verify-totp" ||
          subPath === "/two-factor/verify-backup-code") &&
        lifecycleHooks?.onBeforeMfaVerify
      ) {
        let mfaUserId: Id | null =
          preSession?.user?.id && isUuid(preSession.user.id)
            ? preSession.user.id
            : null;
        if (!mfaUserId) {
          const cookies = parseRequestCookies(
            getHeaderSingle(request.headers.cookie),
          );
          const rawTwoFactorCookie =
            cookies.get("__Secure-better-auth.two_factor") ??
            cookies.get("better-auth.two_factor");
          if (rawTwoFactorCookie) {
            let decoded = rawTwoFactorCookie;
            try {
              decoded = decodeURIComponent(rawTwoFactorCookie);
            } catch {
              decoded = rawTwoFactorCookie;
            }
            const identifier = decoded.split(".")[0]?.trim();
            if (identifier) {
              const verRes = await runtime.authPool.query<{ value: string }>(
                'SELECT value FROM auth."verification" WHERE identifier = $1::text AND "expiresAt" > now() LIMIT 1',
                [identifier],
              );
              const candidate = verRes.rows[0]?.value;
              if (candidate && isUuid(candidate)) {
                mfaUserId = candidate;
              }
            }
          }
        }
        await lifecycleHooks.onBeforeMfaVerify({ request, userId: mfaUserId });
      }

      // 3b. Pre-signup enforcement (Turnstile, Terms consent, invite/slot-cap fast pre-check)
      let stagedSignupContext: RequestSignupContext | undefined;
      let sanitizedBodyOverride: Record<string, unknown> | undefined;

      if (request.method === "POST" && subPath === "/sign-up/email") {
        const bodyObj = parseBodyObject(request.body);
        const turnstileToken =
          getHeaderSingle(request.headers["x-turnstile-token"])?.trim() ||
          (typeof bodyObj?.turnstileToken === "string"
            ? bodyObj.turnstileToken.trim()
            : "");

        if (runtime.turnstileSecretKey) {
          if (!turnstileToken) {
            return reply.code(400).send({
              error: "Turnstile verification token is required",
              code: "TURNSTILE_REQUIRED",
            });
          }
          const verification = await verifyTurnstileToken(
            turnstileToken,
            request.ip,
            runtime.turnstileSecretKey,
            runtime.expectedTurnstileHostname,
            {
              ...(runtime.turnstileFetch
                ? { fetchFn: runtime.turnstileFetch }
                : {}),
            },
          );
          if (!verification.ok) {
            return reply.code(403).send({
              error: "Turnstile verification failed",
              code: "TURNSTILE_FAILED",
            });
          }
        }

        if (runtime.termsUrl && bodyObj?.termsAccepted !== true) {
          return reply.code(400).send({
            error: "Acceptance of the Terms of Service is required",
            code: "TERMS_ACCEPTANCE_REQUIRED",
          });
        }

        if (
          runtime.termsVersion !== null &&
          bodyObj?.termsVersion !== undefined &&
          bodyObj?.termsVersion !== null
        ) {
          const clientTermsVersion =
            typeof bodyObj.termsVersion === "string"
              ? bodyObj.termsVersion.trim()
              : "";
          if (clientTermsVersion !== runtime.termsVersion) {
            return reply.code(400).send({
              error: "Terms version does not match the current required version",
              code: "TERMS_VERSION_MISMATCH",
            });
          }
        }

        const rawInviteToken =
          typeof bodyObj?.inviteToken === "string"
            ? bodyObj.inviteToken.trim()
            : "";
        const inviteTokenHash =
          rawInviteToken.length > 0 ? sha256HexUtf8(rawInviteToken) : null;
        const rawEmail =
          typeof bodyObj?.email === "string" ? bodyObj.email.trim() : "";

        if (
          runtime.requireEmailVerification ||
          runtime.entitlementsMode === "local_grants" ||
          inviteTokenHash !== null
        ) {
          const eligibility = await checkSignupEligibility(
            rawEmail,
            inviteTokenHash,
            runtime.bootstrapDb,
          );
          if (
            eligibility.outcome !== "allowed" &&
            eligibility.outcome !== "invite_allowed"
          ) {
            const mapped = mapRegistrationOutcomeToError(eligibility.outcome);
            return reply.code(mapped.statusCode).send({
              error: mapped.message,
              code: mapped.code,
            });
          }
        }

        const signupLocale =
          normalizeSignupLocale(bodyObj?.locale) ??
          normalizeSignupLocale(
            getHeaderSingle(request.headers["accept-language"])?.split(",")[0],
          );
        const termsAccepted = bodyObj?.termsAccepted === true;
        const resolvedTermsVersion =
          runtime.termsVersion ?? (runtime.termsUrl ? "v1" : null);

        stagedSignupContext = {
          signupLocale,
          termsVersion: termsAccepted ? resolvedTermsVersion : null,
          termsAcceptedAt: termsAccepted ? new Date().toISOString() : null,
          updatesOptIn:
            runtime.updatesOptInEnabled && bodyObj?.updatesOptIn === true,
          inviteTokenHash,
        };

        if (bodyObj) {
          const {
            turnstileToken: _ts,
            termsAccepted: _ta,
            termsVersion: _tv,
            updatesOptIn: _uo,
            locale: _loc,
            inviteToken: _inv,
            ...betterAuthFields
          } = bodyObj;
          sanitizedBodyOverride = betterAuthFields;
        }
      } else if (
        request.method === "POST" &&
        subPath === "/request-password-reset"
      ) {
        const bodyObj = parseBodyObject(request.body);
        const resetLocale =
          normalizeSignupLocale(bodyObj?.locale) ??
          normalizeSignupLocale(
            getHeaderSingle(request.headers["accept-language"])?.split(",")[0],
          );
        if (resetLocale) {
          stagedSignupContext = {
            signupLocale: resetLocale,
            termsVersion: null,
            termsAcceptedAt: null,
            updatesOptIn: false,
            inviteTokenHash: null,
          };
        }
        if (bodyObj && "locale" in bodyObj) {
          const { locale: _loc, ...rest } = bodyObj;
          sanitizedBodyOverride = rest;
        }
      }

      // 4. Construct Fetch Request for Better Auth handler using canonical requestUrl
      const hasBody =
        (sanitizedBodyOverride !== undefined ||
          (request.body !== undefined && request.body !== null)) &&
        request.method !== "GET" &&
        request.method !== "HEAD";
      const serializedBody = hasBody
        ? sanitizedBodyOverride !== undefined
          ? JSON.stringify(sanitizedBodyOverride)
          : typeof request.body === "string"
            ? request.body
            : JSON.stringify(request.body)
        : undefined;

      if (serializedBody !== undefined && !fetchHeaders.has("content-type")) {
        fetchHeaders.set("content-type", "application/json");
      }
      fetchHeaders.delete("content-length");

      const fetchReq = new Request(requestUrl.toString(), {
        method: request.method,
        headers: fetchHeaders,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      });

      const response = stagedSignupContext
        ? await requestSignupContextStorage.run(stagedSignupContext, () =>
            runtime.auth.handler(fetchReq),
          )
        : await runtime.auth.handler(fetchReq);
      const textBody = response.body ? await response.text() : "";

      let parsedBody: unknown = null;
      if (textBody) {
        try {
          parsedBody = JSON.parse(textBody);
        } catch {
          parsedBody = null;
        }
      }

      let finalStatus = response.status;
      let finalBody = textBody;
      let bodyReplaced = false;

      // Normalize status codes per Tresorium security contracts:
      // - Concurrent atomic backup-code CAS conflict (409) -> 401 (code already consumed)
      // - Invalid password confirmation on MFA changes (400 INVALID_PASSWORD) -> 401
      // - Untrusted origin error from Better Auth middleware (403 INVALID_ORIGIN) -> 401
      const errCode =
        parsedBody && typeof parsedBody === "object"
          ? String((parsedBody as { code?: unknown }).code ?? "")
          : "";

      if (subPath === "/two-factor/verify-backup-code" && finalStatus === 409) {
        finalStatus = 401;
        finalBody = JSON.stringify({
          code: "INVALID_BACKUP_CODE",
          message: "Recovery code has already been used",
        });
        bodyReplaced = true;
      } else if (
        PASSWORD_CONFIRM_MFA_PATHS.has(subPath) &&
        finalStatus === 400 &&
        errCode === "INVALID_PASSWORD"
      ) {
        finalStatus = 401;
      } else if (
        finalStatus === 403 &&
        (errCode === "INVALID_ORIGIN" || errCode === "MISSING_OR_NULL_ORIGIN")
      ) {
        finalStatus = 401;
      }

      const isVerifyEmailRedirectSuccess = (() => {
        if (
          subPath !== "/verify-email" ||
          finalStatus < 300 ||
          finalStatus >= 400
        ) {
          return false;
        }
        const locationHeader = response.headers.get("location");
        if (!locationHeader) return false;
        try {
          const parsedLoc = new URL(locationHeader, runtime.baseURL);
          return !parsedLoc.searchParams.has("error");
        } catch {
          return false;
        }
      })();

      const isSessionIssuingPath =
        subPath === "/sign-up/email" ||
        subPath === "/sign-in/email" ||
        subPath === "/verify-email" ||
        subPath === "/two-factor/verify-totp" ||
        subPath === "/two-factor/verify-backup-code" ||
        subPath === "/passkey/verify-authentication";
      const isTwoFactorRedirect =
        parsedBody &&
        typeof parsedBody === "object" &&
        (parsedBody as { twoFactorRedirect?: unknown })
          .twoFactorRedirect === true;

      let createdSession: BetterAuthSessionResult | null = null;
      if (
        ((finalStatus >= 200 && finalStatus < 300) ||
          isVerifyEmailRedirectSuccess) &&
        isSessionIssuingPath &&
        !isTwoFactorRedirect
      ) {
        const setCookies =
          typeof response.headers.getSetCookie === "function"
            ? response.headers.getSetCookie()
            : [];
        const cookieHeader = buildCookieHeaderFromSetCookies(setCookies);
        if (cookieHeader) {
          createdSession = await runtime.auth.api
            .getSession({
              headers: new Headers({ cookie: cookieHeader }),
              query: { disableCookieCache: true },
            })
            .catch(() => null);
        }
      }

      // 5. Record append-only audit event (zero request body, passwords, tokens, or secrets!)
      const auditAction = mapAuthPathToAuditAction(subPath, parsedBody);
      if (auditAction) {
        const actorFromResp = extractActorFromBody(parsedBody);
        const actorFromSession =
          preSession?.user?.id && isUuid(preSession.user.id)
            ? preSession.user.id
            : null;
        const actorFromCreatedSession =
          createdSession?.user?.id && isUuid(createdSession.user.id)
            ? createdSession.user.id
            : null;
        const auditResult: AuditResult = isVerifyEmailRedirectSuccess
          ? "success"
          : classifyHttpAuditResult(finalStatus);
        await safeAudit(
          runtime,
          {
            actor:
              actorFromResp ?? actorFromCreatedSession ?? actorFromSession,
            action: auditAction,
            result: auditResult,
            ...meta,
          },
          request.log,
        );
      }

      const forceSecure =
        runtime.secureCookies || request.protocol === "https";
      reply.status(finalStatus);
      forwardFetchHeadersToReply(response.headers, reply, {
        bodyReplaced,
        forceSecure,
      });

      // 6. Session lifecycle hooks: bind newly created sessions to refresh token families + CSRF cookie,
      //    and revoke refresh families on sign-out and all Better Auth session-revocation routes
      if (
        (finalStatus >= 200 && finalStatus < 300) ||
        isVerifyEmailRedirectSuccess
      ) {
        if (subPath === "/sign-out" && lifecycleHooks?.onSessionSignedOut) {
          const signOutCookies = parseRequestCookies(
            getHeaderSingle(request.headers.cookie),
          );
          const refreshCookie =
            signOutCookies.get("tresorium.refresh_token") ?? null;
          await lifecycleHooks.onSessionSignedOut({
            request,
            reply,
            sessionId: preSession?.session?.id ?? null,
            userId:
              preSession?.user?.id && isUuid(preSession.user.id)
                ? preSession.user.id
                : null,
            refreshToken: refreshCookie,
          });
        } else if (
          lifecycleHooks?.onSessionsRevoked &&
          preSession?.user?.id &&
          isUuid(preSession.user.id) &&
          (subPath === "/revoke-sessions" ||
            subPath === "/revoke-other-sessions" ||
            subPath === "/revoke-session" ||
            subPath === "/change-password")
        ) {
          if (subPath === "/revoke-sessions") {
            await lifecycleHooks.onSessionsRevoked({
              request,
              reply,
              userId: preSession.user.id,
              currentSessionId: preSession.session?.id ?? null,
              mode: "all",
              reason: "revoke_sessions",
            });
          } else if (subPath === "/revoke-other-sessions") {
            await lifecycleHooks.onSessionsRevoked({
              request,
              reply,
              userId: preSession.user.id,
              currentSessionId: preSession.session?.id ?? null,
              mode: "others",
              reason: "revoke_other_sessions",
            });
          } else if (subPath === "/revoke-session") {
            await lifecycleHooks.onSessionsRevoked({
              request,
              reply,
              userId: preSession.user.id,
              currentSessionId: preSession.session?.id ?? null,
              mode: "missing",
              reason: "revoke_session",
            });
          } else if (subPath === "/change-password") {
            const parsedChangePwBody = parseBodyObject(request.body);
            if (parsedChangePwBody?.revokeOtherSessions === true) {
              await lifecycleHooks.onSessionsRevoked({
                request,
                reply,
                userId: preSession.user.id,
                currentSessionId: preSession.session?.id ?? null,
                mode: "others",
                reason: "password_change_revoke_other",
              });
            }
          }
        } else if (
          lifecycleHooks?.onSessionCreated &&
          createdSession?.session?.id &&
          createdSession?.user?.id &&
          isUuid(createdSession.user.id)
        ) {
          await lifecycleHooks.onSessionCreated({
            request,
            reply,
            sessionId: createdSession.session.id,
            userId: createdSession.user.id,
            ip: meta.ip,
            userAgent: meta.userAgent,
          });
        }
      }

      if (!finalBody) {
        return reply.send();
      }
      return reply.send(finalBody);
    },
  });
}
