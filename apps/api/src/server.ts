import crypto from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastifyHelmet from "@fastify/helmet";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import fastifySwagger from "@fastify/swagger";
import {
  buildOpenApiComponents,
  type LiveFastifyV1RouteMeta,
  normalizeFastifySwaggerDocument,
  normalizeOpenApiPath,
  OPENAPI_BASE_INFO,
  OPENAPI_SERVERS,
  OPENAPI_TAGS,
  PublicAuthCapabilitiesResponseSchema,
  PublicRegistrationStatusResponseSchema,
} from "@tresorium/contracts";
import {
  type BankSyncProvider,
  DomainError,
  type EntitlementProvider,
  type Instant,
  isForbiddenCardSecretKey,
  maskCardSecretsInImportedText,
  maskCryptoSecretsInText,
} from "@tresorium/core";
import {
  getExpectedMigrationVersions,
  migrate,
  type ScopeDb,
} from "@tresorium/db";
import type { FixOptions, WalletBalanceOptions } from "@tresorium/providers";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import pg from "pg";
import type { Dispatcher } from "undici";
import {
  type AccessRateLimitOptions,
  type InboxRateLimitOptions,
  registerAccessRoutes,
  setupAccessControl,
  TooManyRequestsError,
} from "./access.js";
import { closeAuditPool, createAuditPool } from "./audit.js";
import { syncIssueTermsCatalog } from "./bonds.js";
import {
  type AuthOptions,
  type AuthRuntime,
  createAuthRuntime,
  getAuthRuntime,
  registerAuthRoutes,
  resolvePublicAuthCapabilities,
} from "./auth.js";
import {
  type BootstrapDb,
  closeBootstrapPool,
  createBootstrapPool,
  getRegistrationStatus,
  seedOperatorRuntimeSettings,
} from "./bootstrap.js";
import {
  createDbEntitlementProvider,
  type EntitlementsMode,
  loadOperatorJwsKeyring,
  loadOperatorJwsKeyringFromEnv,
  type OperatorJwsKeyring,
  parseEntitlementsModeFromEnv,
  registerEntitlementHookRoute,
  registerOperatorRoutes,
} from "./entitlements.js";
import { ensureAllowanceGrantJobHandlerRegistered } from "./allowances.js";
import { ensureContractRemindJobHandlerRegistered } from "./contractJobs.js";
import { ensureEmergencyVaultReviewJobHandlerRegistered } from "./emergency.js";
import type { AiFetchOptions } from "./documents/aiTransport.js";
import type { LocalAiAdapterProfile } from "./documents/extract.js";
import { MAX_DOCUMENT_BYTES } from "./documents/ingest.js";
import type { DocumentStorageBackend } from "./documents/store.js";
import type { ExportAllOptions } from "./export.js";
import type { RegisterInboxRoutesOptions } from "./inbox.js";
import type { RestoreOptions } from "./restore.js";
import {
  closeJobsPool,
  createJobRuntime,
  getDefaultJobsPool,
  type JobRuntime,
  type JobRuntimeOptions,
} from "./jobs.js";
import {
  formatV1Error,
  getRegisteredV1Routes,
  isV1Path,
  registerV1CustomRouteMetadata,
  registerV1Routes,
} from "./routes.js";
import type { MarketProvidersMap } from "./quotes.js";
import { type KekKeyring, loadKeyringFromEnv } from "./vault.js";

const { Pool } = pg;
const CSP_STYLE_NONCE = Symbol("tresorium.cspStyleNonce");
type NoncedServerResponse = ServerResponse & { [CSP_STYLE_NONCE]?: string };

export interface RegisteredHttpRoute {
  readonly method: string;
  readonly url: string;
}

const registeredHttpRoutesByServer = new WeakMap<
  FastifyInstance,
  RegisteredHttpRoute[]
>();
const jobRuntimeByServer = new WeakMap<FastifyInstance, JobRuntime>();

export function getRegisteredHttpRoutes(
  app: FastifyInstance,
): readonly RegisteredHttpRoute[] {
  return [...(registeredHttpRoutesByServer.get(app) ?? [])];
}

export function getJobRuntime(app: FastifyInstance): JobRuntime | null {
  return jobRuntimeByServer.get(app) ?? null;
}

function isJobRuntimeInstance(candidate: unknown): candidate is JobRuntime {
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    "start" in candidate &&
    typeof (candidate as { start?: unknown }).start === "function" &&
    "stop" in candidate &&
    typeof (candidate as { stop?: unknown }).stop === "function" &&
    "flushOutbox" in candidate &&
    typeof (candidate as { flushOutbox?: unknown }).flushOutbox === "function"
  );
}

export interface QueryablePool {
  query(sql: string): Promise<unknown>;
  end?(): Promise<void>;
}

export interface BuildServerOptions {
  databaseUrl?: string;
  staticDir?: string | false;
  logger?: FastifyServerOptions["logger"];
  pool?: QueryablePool;
  scopePool?: ScopeDb;
  poolFactory?: (config: pg.PoolConfig) => pg.Pool;
  verifyMigrations?: boolean;
  isMigrated?: () => boolean;
  migrationsDir?: string;
  authOptions?: AuthOptions | false;
  keyring?: KekKeyring;
  documentStorage?: DocumentStorageBackend;
  documentBufferDir?: string;
  documentOnBeforeSend?: (documentId: string) => Promise<void> | void;
  emergencyExportOnBeforeRelease?: () => Promise<void> | void;
  emergencyExportOnAfterAudit?: () => Promise<void> | void;
  emergencyExportOnLockedHandoff?: () => Promise<void> | void;
  accountantPackOnAfterAudit?: () => Promise<void> | void;
  accountantPackOnLockedHandoff?: () => Promise<void> | void;
  localAiOrigin?: string;
  localAiProfile?: LocalAiAdapterProfile;
  aiFetchOptions?: Partial<
    Pick<
      AiFetchOptions,
      "dnsLookup" | "tlsCa" | "testDialOverride" | "connectTlsSocket" | "timeoutMs"
    >
  >;
  trustProxy?: boolean | string | string[];
  rateLimit?: AccessRateLimitOptions | false;
  inboxRateLimit?: InboxRateLimitOptions | false;
  inboxOptions?: RegisterInboxRoutesOptions;
  entitlementProvider?: EntitlementProvider;
  entitlementsMode?: EntitlementsMode;
  publicRegistrationStatus?: boolean;
  turnstileSiteKey?: string | null;
  bootstrapDb?: BootstrapDb;
  operatorJwsKeyring?: OperatorJwsKeyring;
  operatorJwsPublicKey?: string;
  operatorJwsPublicKeyNext?: string;
  operatorJwsIssuer?: string;
  operatorJwsAudience?: string;
  operatorAllowedCidrs?: string | readonly string[];
  bankSyncProvider?: BankSyncProvider;
  bankCallbackUrl?: string;
  bankDispatcher?: Dispatcher;
  idempotencyTtlSeconds?: number;
  importBatchTtlSeconds?: number;
  fxOptions?: FixOptions;
  quoteProviders?: MarketProvidersMap;
  marketDispatcher?: Dispatcher;
  walletOptions?: WalletBalanceOptions;
  workerPool?: pg.Pool;
  now?: () => Instant;
  exportOptions?: Pick<ExportAllOptions, "batchSize" | "onBeforeTable">;
  restoreOptions?: Pick<
    RestoreOptions,
    "maxArchiveBytes" | "maxUncompressedBytes" | "maxEntries" | "onBeforeCommit"
  >;
  jobs?: JobRuntimeOptions | JobRuntime | false;
}

function isScopeDb(candidate: unknown): candidate is ScopeDb {
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    "connect" in candidate &&
    typeof (candidate as { connect?: unknown }).connect === "function"
  );
}

export function createPgPool(config: pg.PoolConfig): pg.Pool {
  return new Pool(config);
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

function createPoolFromEnv(
  databaseUrl: string | undefined,
  poolFactory: (config: pg.PoolConfig) => pg.Pool,
): pg.Pool | null {
  if (databaseUrl !== undefined) {
    if (databaseUrl.trim() === "") return null;
    return poolFactory({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3000,
    });
  }

  const envDatabaseUrl =
    process.env.DATABASE_URL?.trim() ||
    readSecretFile(process.env.DATABASE_URL_FILE, "DATABASE_URL_FILE");
  if (envDatabaseUrl) {
    return poolFactory({
      connectionString: envDatabaseUrl,
      connectionTimeoutMillis: 3000,
    });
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
    const user = process.env.PGUSER?.trim() || "tresorium";
    const database = process.env.PGDATABASE?.trim() || "tresorium";
    const password = process.env.PGPASSWORD?.trim() || passwordFromFile;

    return poolFactory({
      host,
      port: Number.isFinite(port) ? port : 5432,
      user,
      database,
      password,
      connectionTimeoutMillis: 3000,
    });
  }

  return null;
}

function hasEnvAuthKeyMaterial(): boolean {
  return Boolean(
    process.env.TRESORIUM_KEK_JSON?.trim() ||
      process.env.TRESORIUM_KEK_FILE !== undefined ||
      process.env.TRESORIUM_AUTH_KEY?.trim() ||
      process.env.TRESORIUM_AUTH_KEY_FILE !== undefined ||
      process.env.MASTER_ENCRYPTION_KEY?.trim() ||
      process.env.MASTER_ENCRYPTION_KEY_FILE !== undefined,
  );
}

function resolveTrustProxy(
  option: BuildServerOptions["trustProxy"],
): boolean | string | string[] {
  if (option !== undefined) return option;
  const raw = process.env.TRUSTED_PROXIES?.trim();
  if (!raw || raw === "false" || raw === "0") {
    return false;
  }
  if (raw === "true") {
    return true;
  }
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return false;
  return entries.length === 1 ? entries[0]! : entries;
}

const SENSITIVE_QUERY_KEYS = new Set([
  "code",
  "state",
  "token",
  "resettoken",
  "invite",
  "ticket",
  "apikey",
  "api_key",
  "byokkey",
  "byok_key",
  "address",
  "csvtext",
  "csv_text",
  "privatekey",
  "private_key",
  "seed",
  "seedphrase",
  "seed_phrase",
  "mnemonic",
  "wif",
  "secretkey",
  "secret_key",
  "keystore",
  "xprv",
  "rawkey",
]);

function safePercentDecodeForLogging(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    // Malformed percent sequences must never throw inside logger serializers
    return raw.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

export function sanitizeUrlForLogging(rawUrl: string | undefined): string {
  if (!rawUrl) return "";
  const qIdx = rawUrl.indexOf("?");
  const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const decodedPathname = maskCryptoSecretsInText(
    maskCardSecretsInImportedText(safePercentDecodeForLogging(rawPathname)),
  );
  const pathname = decodedPathname.replace(
    /^(\/api\/auth\/reset-password\/)[^/?#]+/i,
    "$1[redacted]",
  );
  if (qIdx === -1) return pathname;
  const normalizedPath = pathname.toLowerCase().replace(/\/+$/, "");
  // NEVER log OAuth/PSD2 callback query parameters or encrypted document download tickets
  if (
    normalizedPath === "/api/v1/banks/callback" ||
    normalizedPath === "/banks/callback" ||
    /^\/api\/v1\/documents\/[^/]+\/download$/.test(normalizedPath)
  ) {
    return pathname;
  }
  const search = rawUrl.slice(qIdx + 1);
  const params = new URLSearchParams(search);
  const sanitizedEntries: Array<[string, string]> = [];
  let mutated = false;
  for (const [rawKey, rawValue] of params.entries()) {
    const decodedKey = safePercentDecodeForLogging(rawKey);
    const safeKey = maskCryptoSecretsInText(
      maskCardSecretsInImportedText(decodedKey),
    );
    if (safeKey !== rawKey) {
      mutated = true;
    }
    if (
      SENSITIVE_QUERY_KEYS.has(decodedKey.toLowerCase()) ||
      isForbiddenCardSecretKey(decodedKey)
    ) {
      sanitizedEntries.push([safeKey, "[redacted]"]);
      mutated = true;
    } else {
      const decodedVal = safePercentDecodeForLogging(rawValue);
      const safeVal = maskCryptoSecretsInText(
        maskCardSecretsInImportedText(decodedVal),
      );
      if (safeVal !== rawValue) {
        mutated = true;
      }
      sanitizedEntries.push([safeKey, safeVal]);
    }
  }
  if (!mutated) {
    return `${pathname}?${search}`;
  }
  const outParams = new URLSearchParams();
  for (const [k, v] of sanitizedEntries) {
    outParams.append(k, v);
  }
  return `${pathname}?${outParams.toString()}`;
}

export const LOGGER_REDACT_PATHS: readonly string[] = [
  "req.headers.authorization",
  'req.headers["x-tresorium-operator-jws"]',
  'req.headers["x-turnstile-token"]',
  "req.headers.cookie",
  'req.headers["x-download-ticket"]',
  "req.query.code",
  "req.query.state",
  "req.query.token",
  "req.query.resetToken",
  "req.query.resettoken",
  "req.query.ticket",
  "req.body.password",
  "req.body.newPassword",
  "req.body.turnstileToken",
  "req.body.inviteToken",
  "req.body.pan",
  "req.body.cardNumber",
  "req.body.card_number",
  "req.body.cvv",
  "req.body.cvv2",
  "req.body.cvc",
  "req.body.cvc2",
  "req.body.securityCode",
  "req.body.security_code",
  "req.body.pin",
  "req.body.fullNumber",
  "req.body.track1",
  "req.body.track2",
  "req.body.apiKey",
  "req.body.api_key",
  "req.body.byokKey",
  "req.body.byok_key",
  "req.body.privateKeyPem",
  "req.body.private_key_pem",
  "req.body.address",
  "req.body.csvText",
  "req.body.csv_text",
  "req.body.privateKey",
  "req.body.private_key",
  "req.body.seed",
  "req.body.seedPhrase",
  "req.body.seed_phrase",
  "req.body.mnemonic",
  "req.body.wif",
  "req.body.secretKey",
  "req.body.secret_key",
  "req.body.keystore",
  "req.body.xprv",
  "req.body.otp",
  "req.body.code",
  "req.body.token",
  "req.body.amountMinor",
  "req.body.merchant",
  "req.body.accountAlias",
  "req.body.rawBody",
  "req.body.rawNotification",
  "req.body.notification",
  "req.body.attachment",
  "req.body.passphrase",
  "req.body.recoveryCode",
  "req.body.recoveryCodes",
  "req.body.totpSecret",
  "req.body.publicAddress",
  "req.body.location",
  "req.body.instruction",
  "req.body.contact",
  "apiKey",
  "byokKey",
  "privateKeyPem",
  "*.apiKey",
  "*.byokKey",
  "*.privateKeyPem",
];

function buildFastifyLoggerOption(
  loggerOption: BuildServerOptions["logger"],
): FastifyServerOptions["logger"] {
  if (loggerOption === false) {
    return false;
  }
  const baseLoggerObj =
    loggerOption && typeof loggerOption === "object" ? loggerOption : {};
  const existingSerializers =
    "serializers" in baseLoggerObj &&
    baseLoggerObj.serializers &&
    typeof baseLoggerObj.serializers === "object"
      ? baseLoggerObj.serializers
      : {};

  return {
    ...baseLoggerObj,
    redact: {
      paths: [...LOGGER_REDACT_PATHS],
      censor: "[redacted]",
    },
    serializers: {
      ...existingSerializers,
      req(req: FastifyRequest) {
        return {
          method: req.method,
          url: sanitizeUrlForLogging(req.url),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket ? req.socket.remotePort : undefined,
        };
      },
    },
  };
}

export async function buildServer(
  options: BuildServerOptions = {},
): Promise<FastifyInstance> {
  ensureContractRemindJobHandlerRegistered();
  ensureEmergencyVaultReviewJobHandlerRegistered();
  ensureAllowanceGrantJobHandlerRegistered();
  const app = Fastify({
    logger: buildFastifyLoggerOption(options.logger ?? true),
    trustProxy: resolveTrustProxy(options.trustProxy),
  });

  const liveRoutes: RegisteredHttpRoute[] = [];
  registeredHttpRoutesByServer.set(app, liveRoutes);
  app.addHook("onRoute", (routeOptions) => {
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    for (const method of methods) {
      const upper = String(method).toUpperCase();
      if (upper === "HEAD" || upper === "OPTIONS") continue;
      liveRoutes.push({ method: upper, url: routeOptions.url });
    }
  });

  const isHttpsDeployment =
    (options.authOptions &&
      options.authOptions.baseURL?.startsWith("https://")) ||
    process.env.BETTER_AUTH_URL?.trim().startsWith("https://") ||
    process.env.TRESORIUM_BASE_URL?.trim().startsWith("https://") ||
    false;

  app.addHook("onRequest", async (_request, reply) => {
    (reply.raw as NoncedServerResponse)[CSP_STYLE_NONCE] = crypto
      .randomBytes(16)
      .toString("base64");
  });

  const effectiveTurnstileSiteKey =
    options.turnstileSiteKey !== undefined
      ? options.turnstileSiteKey?.trim() || null
      : options.authOptions &&
          typeof options.authOptions === "object" &&
          options.authOptions.turnstileSiteKey !== undefined
        ? options.authOptions.turnstileSiteKey?.trim() || null
        : process.env.TRESORIUM_TURNSTILE_SITE_KEY?.trim() || null;

  const effectiveTurnstileSecretKey =
    options.authOptions &&
    typeof options.authOptions === "object" &&
    options.authOptions.turnstileSecretKey !== undefined
      ? options.authOptions.turnstileSecretKey?.trim() || null
      : process.env.TRESORIUM_TURNSTILE_SECRET_KEY?.trim() ||
        readSecretFile(
          process.env.TRESORIUM_TURNSTILE_SECRET_KEY_FILE,
          "TRESORIUM_TURNSTILE_SECRET_KEY_FILE",
        ) ||
        null;

  if (
    Boolean(effectiveTurnstileSiteKey) !== Boolean(effectiveTurnstileSecretKey)
  ) {
    throw new Error(
      "Partial Turnstile configuration is forbidden: both TRESORIUM_TURNSTILE_SITE_KEY and TRESORIUM_TURNSTILE_SECRET_KEY must be configured together",
    );
  }

  await app.register(fastifyHelmet, {
    global: true,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
    },
    frameguard: {
      action: "deny",
    },
    noSniff: true,
    referrerPolicy: {
      policy: "strict-origin-when-cross-origin",
    },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: effectiveTurnstileSiteKey
          ? ["'self'", "https://challenges.cloudflare.com"]
          : ["'self'"],
        ...(effectiveTurnstileSiteKey
          ? { frameSrc: ["'self'", "https://challenges.cloudflare.com"] }
          : {}),
        styleSrc: [
          "'self'",
          (_req, res) => {
            const nonce = (res as NoncedServerResponse)[CSP_STYLE_NONCE];
            return nonce ? `'nonce-${nonce}'` : "'self'";
          },
        ],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: isHttpsDeployment ? [] : null,
      },
    },
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const pathname = request.url.split("?")[0] ?? request.url;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (
        pathname === "/api/v1/public/registration-status" &&
        reply.statusCode === 200 &&
        reply.getHeader("cache-control") !== undefined
      ) {
        return payload;
      }
      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");
    }
    return payload;
  });

  app.setErrorHandler((err, request, reply) => {
    if (isV1Path(request.url)) {
      reply.header("x-request-id", request.id);
      const formatted = formatV1Error(err, request.id);
      if (formatted.statusCode >= 500) {
        request.log.error(
          { err, requestId: request.id },
          "Unhandled /api/v1 error",
        );
      }
      if (
        formatted.retryAfterSeconds !== undefined &&
        !reply.getHeader("retry-after")
      ) {
        reply.header("retry-after", String(formatted.retryAfterSeconds));
      }
      return reply.code(formatted.statusCode).send(formatted.payload);
    }

    if (err instanceof TooManyRequestsError) {
      if (!reply.getHeader("retry-after")) {
        reply.header("retry-after", String(err.retryAfterSeconds));
      }
      return reply.code(err.statusCode).send({
        error: err.message,
        code: err.code,
      });
    }
    if (err instanceof DomainError) {
      return reply.code(err.statusCode).send({
        error: err.message,
        code: err.code,
      });
    }
    const statusCode =
      err &&
      typeof err === "object" &&
      "statusCode" in err &&
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message =
      statusCode >= 500
        ? "Internal Server Error"
        : err instanceof Error
          ? err.message
          : "Request failed";
    return reply.code(statusCode).send({ error: message });
  });

  const ownedPool = options.pool
    ? null
    : createPoolFromEnv(
        options.databaseUrl,
        options.poolFactory ?? createPgPool,
      );
  const pool: QueryablePool | null = options.pool ?? ownedPool;

  let ownedPoolHookRegistered = false;
  let ownedBootstrapPool: ReturnType<typeof createBootstrapPool> | undefined;
  let ownedAuditPool: ReturnType<typeof createAuditPool> | undefined;
  let bootstrapAuditHooksRegistered = false;
  let mountedAuthRuntime: AuthRuntime | undefined;
  let authCloseHookRegistered = false;
  let mountedJobRuntime: JobRuntime | undefined;
  let jobCloseHookRegistered = false;

  try {
    if (ownedPool) {
      ownedPool.on("error", (err) => {
        app.log.error({ err }, "Unexpected PostgreSQL pool error");
      });
      app.addHook("onClose", async () => {
        await ownedPool.end();
      });
      ownedPoolHookRegistered = true;
    }

  const verifyMigrations = options.verifyMigrations ?? options.pool === undefined;
  let cachedExpectedVersions: number[] | null = null;

  app.get("/health/ready", async (request, reply) => {
    if (options.isMigrated && !options.isMigrated()) {
      return reply.code(503).send({
        status: "not_ready",
        database: "migrating",
      });
    }

    if (!pool) {
      return reply.code(503).send({
        status: "not_ready",
        database: "not_configured",
      });
    }

    try {
      if (verifyMigrations) {
        if (cachedExpectedVersions === null) {
          cachedExpectedVersions = await getExpectedMigrationVersions(
            options.migrationsDir,
          );
        }

        const result = (await pool.query(
          "SELECT public.applied_migration_versions() AS versions",
        )) as { rows?: Array<{ versions?: number[] | null }> };
        const appliedSet = new Set(
          (result.rows?.[0]?.versions ?? []).map((v) => Number(v)),
        );
        const allApplied =
          cachedExpectedVersions.length > 0 &&
          cachedExpectedVersions.every((version) => appliedSet.has(version));

        if (!allApplied) {
          return reply.code(503).send({
            status: "not_ready",
            database: "migrations_pending",
          });
        }
      } else {
        await pool.query("SELECT 1");
      }

      return reply.code(200).send({
        status: "ready",
        database: "ok",
      });
    } catch (err) {
      const pgCode =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code)
          : undefined;

      if (verifyMigrations && (pgCode === "42883" || pgCode === "42P01")) {
        return reply.code(503).send({
          status: "not_ready",
          database: "migrations_pending",
        });
      }

      request.log.warn("Readiness check failed: database unreachable");
      return reply.code(503).send({
        status: "not_ready",
        database: "unreachable",
      });
    }
  });

  await app.register(fastifyMultipart, {
    throwFileSizeLimit: true,
    limits: {
      fileSize: MAX_DOCUMENT_BYTES,
      files: 1,
      fields: 16,
      fieldNameSize: 64,
      fieldSize: 4096,
      parts: 18,
    },
  });

  await app.register(fastifySwagger, {
    openapi: {
      openapi: "3.0.3",
      info: { ...OPENAPI_BASE_INFO, license: { ...OPENAPI_BASE_INFO.license } },
      servers: OPENAPI_SERVERS.map((s) => ({ ...s })),
      tags: OPENAPI_TAGS.map((t) => ({ ...t })),
      components: buildOpenApiComponents() as never,
    },
    exposeHeadRoutes: false,
    transform({ schema, url, route }) {
      const meta = route.config?.v1OpenApi;
      if (!meta) {
        return {
          url,
          schema: {
            ...(schema ?? {}),
            hide: true,
          },
        };
      }
      return {
        url,
        schema: {
          ...(schema ?? {}),
          hide: false,
          ...(meta.summary ? { summary: meta.summary } : {}),
          ...(meta.tags ? { tags: [...meta.tags] } : {}),
        },
      };
    },
    transformObject(documentObject) {
      const openapiObject =
        "openapiObject" in documentObject
          ? documentObject.openapiObject
          : {};
      const liveMap = new Map<string, LiveFastifyV1RouteMeta>();
      for (const desc of getRegisteredV1Routes(app)) {
        const key = `${desc.method} ${normalizeOpenApiPath(desc.fullPath)}`;
        liveMap.set(key, {
          method: desc.method,
          fullPath: desc.fullPath,
          scope: desc.scope,
          ...(desc.additionalScopes !== undefined
            ? { additionalScopes: desc.additionalScopes }
            : {}),
          ...(desc.authMode !== undefined ? { authMode: desc.authMode } : {}),
          ...(desc.moduleKey !== undefined ? { moduleKey: desc.moduleKey } : {}),
          ...(desc.capability !== undefined
            ? { capability: desc.capability }
            : {}),
          idempotent: desc.idempotent,
          ...(desc.summary !== undefined ? { summary: desc.summary } : {}),
          ...(desc.tags !== undefined ? { tags: [...desc.tags] } : {}),
          ...(desc.paramsSchema !== undefined
            ? { paramsSchema: desc.paramsSchema }
            : {}),
          ...(desc.querySchema !== undefined
            ? { querySchema: desc.querySchema }
            : {}),
          ...(desc.bodySchema !== undefined
            ? { bodySchema: desc.bodySchema }
            : {}),
          ...(desc.responseSchema !== undefined
            ? { responseSchema: desc.responseSchema }
            : {}),
          ...(desc.requestContentType !== undefined
            ? { requestContentType: desc.requestContentType }
            : {}),
          ...(desc.responseContentType !== undefined
            ? { responseContentType: desc.responseContentType }
            : {}),
        });
      }
      return normalizeFastifySwaggerDocument(
        openapiObject as { paths?: Record<string, Record<string, unknown>> },
        liveMap,
      ) as never;
    },
  });

  const resolvedScopePool =
    options.scopePool ?? (isScopeDb(pool) ? pool : undefined);

  const resolvedEntitlementsMode =
    options.entitlementsMode ?? parseEntitlementsModeFromEnv(process.env);

  if (options.authOptions !== false) {
    const shouldMountAuth =
      options.authOptions !== undefined ||
      (ownedPool !== null && hasEnvAuthKeyMaterial());
    if (shouldMountAuth) {
      const trimmedDatabaseUrl = options.databaseUrl?.trim() || undefined;
      ownedBootstrapPool =
        trimmedDatabaseUrl && !options.authOptions?.bootstrapDb
          ? createBootstrapPool(trimmedDatabaseUrl)
          : undefined;
      ownedAuditPool =
        trimmedDatabaseUrl && !options.authOptions?.auditDb
          ? createAuditPool(trimmedDatabaseUrl)
          : undefined;

      const resolvedAuthOptions: AuthOptions = {
        ...(trimmedDatabaseUrl &&
        !options.authOptions?.authPool &&
        !options.authOptions?.authDatabaseUrl
          ? { authDatabaseUrl: trimmedDatabaseUrl }
          : {}),
        ...(ownedBootstrapPool ? { bootstrapDb: ownedBootstrapPool } : {}),
        ...(ownedAuditPool ? { auditDb: ownedAuditPool } : {}),
        ...(resolvedScopePool ? { scopePool: resolvedScopePool } : {}),
        ...(options.turnstileSiteKey !== undefined &&
        options.authOptions?.turnstileSiteKey === undefined
          ? { turnstileSiteKey: options.turnstileSiteKey }
          : {}),
        entitlementsMode: resolvedEntitlementsMode,
        ...options.authOptions,
      };
      const authRuntime = createAuthRuntime(resolvedAuthOptions);
      mountedAuthRuntime = authRuntime;
      const accessRuntime = await setupAccessControl(
        app,
        authRuntime,
        options.rateLimit,
        options.inboxRateLimit,
      );
      registerAccessRoutes(app, accessRuntime);
      registerAuthRoutes(app, authRuntime, accessRuntime.authLifecycleHooks);
      authCloseHookRegistered = true;
      if (ownedBootstrapPool || ownedAuditPool) {
        const bootstrapToClose = ownedBootstrapPool;
        const auditToClose = ownedAuditPool;
        app.addHook("onClose", async () => {
          await Promise.all([
            bootstrapToClose?.end().catch(() => undefined),
            auditToClose?.end().catch(() => undefined),
          ]);
        });
        bootstrapAuditHooksRegistered = true;
      }
    }
  }

  let envKeyring: KekKeyring | undefined;
  if (
    !options.keyring &&
    !(
      options.authOptions &&
      typeof options.authOptions === "object" &&
      options.authOptions.keyring
    )
  ) {
    try {
      envKeyring = loadKeyringFromEnv();
    } catch {
      envKeyring = undefined;
    }
  }

  const resolvedKeyring =
    options.keyring ??
    (options.authOptions && typeof options.authOptions === "object"
      ? options.authOptions.keyring
      : undefined) ??
    envKeyring;

  const resolvedOperatorJwsKeyring =
    options.operatorJwsKeyring ??
    (options.operatorJwsPublicKey
      ? await loadOperatorJwsKeyring(options.operatorJwsPublicKey, {
          ...(options.operatorJwsPublicKeyNext
            ? { secondaryPublicKeyJson: options.operatorJwsPublicKeyNext }
            : {}),
          ...(options.operatorJwsIssuer
            ? { expectedIssuer: options.operatorJwsIssuer }
            : {}),
          ...(options.operatorJwsAudience
            ? { expectedAudience: options.operatorJwsAudience }
            : {}),
          ...(options.now
            ? { now: () => new Date(options.now!()) }
            : {}),
        })
      : await loadOperatorJwsKeyringFromEnv(process.env, {
          ...(options.operatorJwsIssuer
            ? { expectedIssuer: options.operatorJwsIssuer }
            : {}),
          ...(options.operatorJwsAudience
            ? { expectedAudience: options.operatorJwsAudience }
            : {}),
          ...(options.now
            ? { now: () => new Date(options.now!()) }
            : {}),
        }));

  const enablePublicRegistrationStatus =
    options.publicRegistrationStatus ??
    process.env.TRESORIUM_PUBLIC_REGISTRATION_STATUS?.trim().toLowerCase() ===
      "true";

  let resolvedBootstrapDb: BootstrapDb | undefined =
    options.bootstrapDb ?? mountedAuthRuntime?.bootstrapDb ?? ownedBootstrapPool;

  if (
    !resolvedBootstrapDb &&
    (resolvedEntitlementsMode === "local_grants" ||
      resolvedOperatorJwsKeyring !== null ||
      enablePublicRegistrationStatus)
  ) {
    const trimmedDatabaseUrl = options.databaseUrl?.trim() || undefined;
    if (trimmedDatabaseUrl) {
      ownedBootstrapPool = createBootstrapPool(trimmedDatabaseUrl);
      const extraBootstrapToClose = ownedBootstrapPool;
      app.addHook("onClose", async () => {
        await extraBootstrapToClose.end().catch(() => undefined);
      });
      bootstrapAuditHooksRegistered = true;
      resolvedBootstrapDb = ownedBootstrapPool;
    }
  }

  const resolvedEntitlementProvider: EntitlementProvider | undefined =
    options.entitlementProvider ??
    (resolvedEntitlementsMode === "local_grants"
      ? createDbEntitlementProvider(resolvedBootstrapDb, {
          ...(options.now ? { now: options.now } : {}),
        })
      : undefined);

  registerV1Routes(app, {
    ...(resolvedScopePool ? { scopePool: resolvedScopePool } : {}),
    ...(resolvedKeyring ? { keyring: resolvedKeyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.documentBufferDir
      ? { documentBufferDir: options.documentBufferDir }
      : {}),
    ...(options.documentOnBeforeSend
      ? { documentOnBeforeSend: options.documentOnBeforeSend }
      : {}),
    ...(options.localAiOrigin ? { localAiOrigin: options.localAiOrigin } : {}),
    ...(options.localAiProfile
      ? { localAiProfile: options.localAiProfile }
      : {}),
    ...(options.aiFetchOptions
      ? { aiFetchOptions: options.aiFetchOptions }
      : {}),
    ...(mountedAuthRuntime !== undefined
      ? {
          useBootstrapPool: true,
          auditEnabled: true,
          authPool: mountedAuthRuntime.authPool,
          secureCookies: mountedAuthRuntime.secureCookies,
        }
      : {}),
    ...(resolvedBootstrapDb ? { bootstrapDb: resolvedBootstrapDb } : {}),
    ...(mountedAuthRuntime?.auditDb
      ? { auditDb: mountedAuthRuntime.auditDb }
      : {}),
    ...(options.exportOptions ? { exportOptions: options.exportOptions } : {}),
    ...(options.emergencyExportOnBeforeRelease
      ? { emergencyExportOnBeforeRelease: options.emergencyExportOnBeforeRelease }
      : {}),
    ...(options.emergencyExportOnAfterAudit
      ? { emergencyExportOnAfterAudit: options.emergencyExportOnAfterAudit }
      : {}),
    ...(options.emergencyExportOnLockedHandoff
      ? { emergencyExportOnLockedHandoff: options.emergencyExportOnLockedHandoff }
      : {}),
    ...(options.accountantPackOnAfterAudit
      ? { accountantPackOnAfterAudit: options.accountantPackOnAfterAudit }
      : {}),
    ...(options.accountantPackOnLockedHandoff
      ? { accountantPackOnLockedHandoff: options.accountantPackOnLockedHandoff }
      : {}),
    ...(options.restoreOptions ? { restoreOptions: options.restoreOptions } : {}),
    ...(resolvedEntitlementProvider
      ? { entitlementProvider: resolvedEntitlementProvider }
      : {}),
    ...(options.bankSyncProvider
      ? { bankSyncProvider: options.bankSyncProvider }
      : {}),
    ...(options.bankCallbackUrl
      ? { bankCallbackUrl: options.bankCallbackUrl }
      : {}),
    ...(options.bankDispatcher
      ? { bankDispatcher: options.bankDispatcher }
      : {}),
    ...(options.authOptions &&
    typeof options.authOptions === "object" &&
    options.authOptions.baseURL
      ? { baseUrl: options.authOptions.baseURL }
      : {}),
    ...(options.workerPool
      ? { workerPool: options.workerPool }
      : options.jobs &&
          typeof options.jobs === "object" &&
          !isJobRuntimeInstance(options.jobs) &&
          options.jobs.pool
        ? { workerPool: options.jobs.pool }
        : {}),
    ...(options.idempotencyTtlSeconds !== undefined
      ? { idempotencyTtlSeconds: options.idempotencyTtlSeconds }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.importBatchTtlSeconds !== undefined
      ? { importBatchTtlSeconds: options.importBatchTtlSeconds }
      : {}),
    ...(options.inboxOptions
      ? {
          inboxOptions: {
            ...options.inboxOptions,
            ...(options.fxOptions && !options.inboxOptions.fxOptions
              ? { fxOptions: options.fxOptions }
              : {}),
            ...(resolvedKeyring && !options.inboxOptions.keyring
              ? { keyring: resolvedKeyring }
              : {}),
          },
        }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.walletOptions ? { walletOptions: options.walletOptions } : {}),
    getJobRuntime: () => jobRuntimeByServer.get(app) ?? null,
  });

  const publicAuthCapabilities =
    mountedAuthRuntime?.capabilities ??
    resolvePublicAuthCapabilities(
      options.turnstileSiteKey !== undefined &&
        (!options.authOptions ||
          typeof options.authOptions !== "object" ||
          options.authOptions.turnstileSiteKey === undefined)
        ? {
            ...(typeof options.authOptions === "object"
              ? options.authOptions
              : {}),
            turnstileSiteKey: options.turnstileSiteKey,
          }
        : options.authOptions,
      process.env,
    );

  registerV1CustomRouteMetadata(app, {
    method: "GET",
    path: "/public/auth-capabilities",
    fullPath: "/api/v1/public/auth-capabilities",
    scope: "public",
    authMode: "public",
    idempotent: false,
    summary:
      "Read unauthenticated auth capabilities (all false/null in default self-host)",
    tags: ["public"],
    responseSchema: PublicAuthCapabilitiesResponseSchema,
  });

  app.get(
    "/api/v1/public/auth-capabilities",
    {
      config: {
        v1OpenApi: {
          method: "GET",
          fullPath: "/api/v1/public/auth-capabilities",
          scope: "public",
          authMode: "public",
          idempotent: false,
          summary:
            "Read unauthenticated auth capabilities (all false/null in default self-host)",
          tags: ["public"],
          responseSchema: PublicAuthCapabilitiesResponseSchema,
          responseContentType: "application/json",
        },
      },
    },
    async (request, reply) => {
      reply.header("x-request-id", request.id);
      return reply
        .code(200)
        .send(PublicAuthCapabilitiesResponseSchema.parse(publicAuthCapabilities));
    },
  );

  if (enablePublicRegistrationStatus) {
    registerV1CustomRouteMetadata(app, {
      method: "GET",
      path: "/public/registration-status",
      fullPath: "/api/v1/public/registration-status",
      scope: "public",
      authMode: "public",
      idempotent: false,
      summary:
        "Read public early-access registration slot availability (when opted in)",
      tags: ["public"],
      responseSchema: PublicRegistrationStatusResponseSchema,
    });

    app.get(
      "/api/v1/public/registration-status",
      {
        config: {
          v1OpenApi: {
            method: "GET",
            fullPath: "/api/v1/public/registration-status",
            scope: "public",
            authMode: "public",
            idempotent: false,
            summary:
              "Read public early-access registration slot availability (when opted in)",
            tags: ["public"],
            responseSchema: PublicRegistrationStatusResponseSchema,
            responseContentType: "application/json",
          },
        },
      },
      async (request, reply) => {
        reply.header("x-request-id", request.id);
        const status = await getRegistrationStatus(resolvedBootstrapDb);
        const body = PublicRegistrationStatusResponseSchema.parse({
          open: status.open,
          maxAccounts: status.maxAccounts,
          usedAccounts: status.usedAccounts,
          remainingAccounts: status.remainingAccounts,
        });
        reply.header("cache-control", "public, max-age=30");
        return reply.code(200).send(body);
      },
    );
  }

  if (resolvedOperatorJwsKeyring !== null) {
    registerEntitlementHookRoute(app, {
      ...(resolvedBootstrapDb ? { bootstrapDb: resolvedBootstrapDb } : {}),
      keyring: resolvedOperatorJwsKeyring,
      ...(options.operatorAllowedCidrs !== undefined
        ? { allowedCidrs: options.operatorAllowedCidrs }
        : {}),
    });
    registerOperatorRoutes(app, {
      ...(resolvedBootstrapDb ? { bootstrapDb: resolvedBootstrapDb } : {}),
      keyring: resolvedOperatorJwsKeyring,
      ...(options.operatorAllowedCidrs !== undefined
        ? { allowedCidrs: options.operatorAllowedCidrs }
        : {}),
      ...(options.documentStorage
        ? { documentStorage: options.documentStorage }
        : {}),
      ...(mountedAuthRuntime?.auditDb
        ? { auditDb: mountedAuthRuntime.auditDb, auditEnabled: true }
        : {}),
      ...(options.now ? { now: () => new Date(options.now!()) } : {}),
    });
  }

  if (options.jobs !== undefined && options.jobs !== false) {
    const jobRuntime = isJobRuntimeInstance(options.jobs)
      ? options.jobs
      : createJobRuntime({
          ...(options.databaseUrl && !options.jobs.connectionString && !options.jobs.pool
            ? { connectionString: options.databaseUrl }
            : {}),
          ...(resolvedBootstrapDb && !options.jobs.bootstrapDb
            ? { bootstrapDb: resolvedBootstrapDb }
            : {}),
          ...(options.documentStorage && !options.jobs.documentStorage
            ? { documentStorage: options.documentStorage }
            : {}),
          ...(resolvedEntitlementProvider && !options.jobs.entitlementProvider
            ? { entitlementProvider: resolvedEntitlementProvider }
            : {}),
          ...(options.jobs.entitlementsMode === undefined
            ? { entitlementsMode: resolvedEntitlementsMode }
            : {}),
          ...(mountedAuthRuntime?.mailer && options.jobs.mailer === undefined
            ? { mailer: mountedAuthRuntime.mailer }
            : {}),
          ...(mountedAuthRuntime?.baseURL && options.jobs.appUrl === undefined
            ? { appUrl: mountedAuthRuntime.baseURL }
            : {}),
          ...(options.jobs.enableUnverifiedUserCleanup === undefined
            ? {
                enableUnverifiedUserCleanup:
                  mountedAuthRuntime?.requireEmailVerification === true,
              }
            : {}),
          ...(options.now && !options.jobs.now ? { now: options.now } : {}),
          logger: app.log,
          ...options.jobs,
        });
    mountedJobRuntime = jobRuntime;
    jobRuntimeByServer.set(app, jobRuntime);
    app.addHook("onClose", async () => {
      await jobRuntime.stop({ graceful: true });
    });
    jobCloseHookRegistered = true;

    const shouldAutoStart =
      !isJobRuntimeInstance(options.jobs) && options.jobs.autoStart !== false;
    if (shouldAutoStart) {
      await jobRuntime.start();
    }
  }

  let spaIndexHtmlTemplate: string | null = null;
  const renderSpaHtml = (reply: import("fastify").FastifyReply): string => {
    const nonce = (reply.raw as NoncedServerResponse)[CSP_STYLE_NONCE];
    const template = spaIndexHtmlTemplate ?? "";
    if (!nonce) return template;
    const metaTag = `<meta name="csp-nonce" content="${nonce}" />`;
    return template.includes("</head>")
      ? template.replace("</head>", `  ${metaTag}\n  </head>`)
      : `${metaTag}${template}`;
  };

  if (options.staticDir !== false) {
    const defaultStaticDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../web/dist",
    );
    const staticDir =
      options.staticDir ??
      process.env.TRESORIUM_STATIC_DIR ??
      defaultStaticDir;
    const indexHtmlPath = path.join(staticDir, "index.html");

    if (existsSync(indexHtmlPath)) {
      spaIndexHtmlTemplate = readFileSync(indexHtmlPath, "utf8");
      await app.register(fastifyStatic, {
        root: staticDir,
        prefix: "/",
        wildcard: false,
        index: false,
        globIgnore: ["index.html"],
        setHeaders(reply, filePath) {
          const normalized = filePath.replace(/\\/g, "/");
          if (normalized.endsWith("/sw.js")) {
            reply.header("content-type", "application/javascript; charset=utf-8");
            reply.header("cache-control", "no-cache, no-store, must-revalidate");
            reply.header("service-worker-allowed", "/");
          } else if (normalized.endsWith("/manifest.webmanifest")) {
            reply.header(
              "content-type",
              "application/manifest+json; charset=utf-8",
            );
            reply.header("cache-control", "public, max-age=3600");
          } else if (
            normalized.endsWith("/icon-192.png") ||
            normalized.endsWith("/icon-512.png")
          ) {
            reply.header("content-type", "image/png");
            reply.header("cache-control", "public, max-age=86400");
          } else if (normalized.includes("/assets/")) {
            reply.header("cache-control", "public, max-age=31536000, immutable");
          }
        },
      });

      const sendSpaEntry = async (
        _request: import("fastify").FastifyRequest,
        reply: import("fastify").FastifyReply,
      ) => {
        reply.header("cache-control", "no-store");
        reply.type("text/html; charset=utf-8");
        return reply.send(renderSpaHtml(reply));
      };
      app.get("/", sendSpaEntry);
      app.get("/index.html", sendSpaEntry);
    }
  }

  const notFoundHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    if (isV1Path(request.url)) {
      reply.header("x-request-id", request.id);
      return reply.code(404).send({
        code: "NOT_FOUND",
        requestId: request.id,
      });
    }

    if (spaIndexHtmlTemplate !== null) {
      const pathname = request.url.split("?")[0] ?? request.url;
      const isApiOrHealth =
        pathname === "/api" ||
        pathname.startsWith("/api/") ||
        pathname === "/auth" ||
        pathname.startsWith("/auth/") ||
        pathname === "/health" ||
        pathname.startsWith("/health/") ||
        pathname === "/healthz" ||
        pathname === "/readyz" ||
        pathname.startsWith("/export/") ||
        pathname === "/sw.js" ||
        pathname === "/manifest.webmanifest" ||
        pathname === "/icon-192.png" ||
        pathname === "/icon-512.png" ||
        pathname.startsWith("/assets/");

      if (
        (request.method !== "GET" && request.method !== "HEAD") ||
        isApiOrHealth
      ) {
        return reply.code(404).send({ error: "Not Found" });
      }

      reply.header("cache-control", "no-store");
      reply.type("text/html; charset=utf-8");
      return reply.send(renderSpaHtml(reply));
    }

    return reply.code(404).send({ error: "Not Found" });
  };

  if (app.hasDecorator("rateLimit")) {
    app.setNotFoundHandler({ preHandler: app.rateLimit() }, notFoundHandler);
  } else {
    app.setNotFoundHandler(notFoundHandler);
  }

    return app;
  } catch (err) {
    await app.close().catch(() => undefined);
    await Promise.all([
      !authCloseHookRegistered
        ? mountedAuthRuntime?.close().catch(() => undefined)
        : undefined,
      !jobCloseHookRegistered
        ? mountedJobRuntime?.stop({ graceful: false }).catch(() => undefined)
        : undefined,
      !bootstrapAuditHooksRegistered
        ? ownedBootstrapPool?.end().catch(() => undefined)
        : undefined,
      !bootstrapAuditHooksRegistered
        ? ownedAuditPool?.end().catch(() => undefined)
        : undefined,
      !ownedPoolHookRegistered
        ? ownedPool?.end().catch(() => undefined)
        : undefined,
    ]);
    throw err;
  }
}

function parseOptionalNonNegIntEnv(
  raw: string | undefined,
  name: string,
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected non-negative integer`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value > 2_147_483_647) {
    throw new Error(`Invalid ${name}: out of 32-bit integer range`);
  }
  return value;
}

function parseOptionalPositiveIntEnv(
  raw: string | undefined,
  name: string,
): number | undefined {
  const value = parseOptionalNonNegIntEnv(raw, name);
  if (value !== undefined && value < 1) {
    throw new Error(`Invalid ${name}: expected integer >= 1`);
  }
  return value;
}

function parseOptionalBigIntEnv(
  raw: string | undefined,
  name: string,
): bigint | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected non-negative integer`);
  }
  const value = BigInt(trimmed);
  if (value > 9_223_372_036_854_775_807n) {
    throw new Error(`Invalid ${name}: out of 64-bit signed integer range`);
  }
  return value;
}

function parseOptionalPositiveBigIntEnv(
  raw: string | undefined,
  name: string,
): bigint | undefined {
  const value = parseOptionalBigIntEnv(raw, name);
  if (value !== undefined && value < 1n) {
    throw new Error(`Invalid ${name}: expected integer >= 1`);
  }
  return value;
}

export function parseOperatorRuntimeSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
) {
  return {
    maxAccounts: parseOptionalNonNegIntEnv(
      env.TRESORIUM_MAX_ACCOUNTS,
      "TRESORIUM_MAX_ACCOUNTS",
    ),
    defaultTrialDays: parseOptionalPositiveIntEnv(
      env.TRESORIUM_DEFAULT_TRIAL_DAYS,
      "TRESORIUM_DEFAULT_TRIAL_DAYS",
    ),
    defaultGraceDays: parseOptionalNonNegIntEnv(
      env.TRESORIUM_DEFAULT_GRACE_DAYS,
      "TRESORIUM_DEFAULT_GRACE_DAYS",
    ),
    defaultMaxOwnedWorkspaces: parseOptionalPositiveIntEnv(
      env.TRESORIUM_DEFAULT_MAX_OWNED_WORKSPACES,
      "TRESORIUM_DEFAULT_MAX_OWNED_WORKSPACES",
    ),
    defaultMaxMembers: parseOptionalPositiveBigIntEnv(
      env.TRESORIUM_DEFAULT_MAX_MEMBERS,
      "TRESORIUM_DEFAULT_MAX_MEMBERS",
    ),
    defaultMaxStorageBytes: parseOptionalBigIntEnv(
      env.TRESORIUM_DEFAULT_MAX_STORAGE_BYTES,
      "TRESORIUM_DEFAULT_MAX_STORAGE_BYTES",
    ),
  };
}

export async function start(): Promise<void> {
  let migrationsReady = false;
  let productionJobRuntime: JobRuntime | null = null;
  const workerPool = await getDefaultJobsPool();
  let app: FastifyInstance;
  try {
    app = await buildServer({
      isMigrated: () => migrationsReady,
      verifyMigrations: true,
      jobs: false,
      workerPool,
    });
  } catch (err) {
    await closeJobsPool().catch(() => undefined);
    throw err;
  }

  app.addHook("onClose", async () => {
    if (productionJobRuntime) {
      await productionJobRuntime.stop({ graceful: true });
      productionJobRuntime = null;
    }
    await closeJobsPool();
    await closeBootstrapPool();
    await closeAuditPool();
  });

  const host = process.env.HOST ?? "0.0.0.0";
  const parsedPort = Number.parseInt(process.env.PORT ?? "3000", 10);
  const port = Number.isFinite(parsedPort) ? parsedPort : 3000;

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, "Shutting down Tresorium server");
    try {
      await app.close();
      process.exitCode = 0;
    } catch (err) {
      app.log.error({ err }, "Error during graceful shutdown");
      process.exitCode = 1;
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  try {
    await app.listen({ host, port });
  } catch (err) {
    await app.close().catch(() => undefined);
    throw err;
  }

  try {
    const { appliedVersions } = await migrate();
    app.log.info(
      { appliedVersions },
      "Database migrations verified",
    );
    try {
      await syncIssueTermsCatalog(workerPool);
      app.log.info("Bond issue terms catalog synchronized");
    } catch (syncErr) {
      app.log.warn(
        { err: syncErr },
        "Failed to synchronize bond issue terms catalog during startup",
      );
    }
    const operatorSettingsDefaults =
      parseOperatorRuntimeSettingsFromEnv(process.env);
    await seedOperatorRuntimeSettings(operatorSettingsDefaults);
  } catch (err) {
    app.log.error({ err }, "Database migrations or operator settings seeding failed during startup");
    await app.close().catch(() => undefined);
    throw err;
  }

  const jobsDisabled =
    process.env.TRESORIUM_JOBS_ENABLED?.trim().toLowerCase() === "false";
  if (closing) {
    return;
  }
  if (!jobsDisabled) {
    try {
      const authRuntime = getAuthRuntime(app);
      const runtime = createJobRuntime({
        logger: app.log,
        ...(authRuntime?.mailer ? { mailer: authRuntime.mailer } : {}),
        ...(authRuntime?.baseURL ? { appUrl: authRuntime.baseURL } : {}),
        enableUnverifiedUserCleanup:
          authRuntime?.requireEmailVerification === true,
      });
      productionJobRuntime = runtime;
      jobRuntimeByServer.set(app, runtime);
      await runtime.start();
      if (closing) {
        await runtime.stop({ graceful: true });
        return;
      }
      migrationsReady = true;
      app.log.info(
        { schema: runtime.schema, queue: runtime.queueName },
        "Durable PostgreSQL job worker runtime started and server is ready",
      );
    } catch (err) {
      app.log.error({ err }, "Failed to start durable PostgreSQL job runtime");
      await app.close().catch(() => undefined);
      throw err;
    }
  } else {
    migrationsReady = true;
    app.log.info(
      "Database migrations verified and server is ready (background jobs disabled)",
    );
  }
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const entryPath = realpathSync(path.resolve(entry));
    const currentPath = realpathSync(fileURLToPath(import.meta.url));
    return entryPath === currentPath;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  start().catch((err) => {
    console.error("Failed to start Tresorium server:", err);
    process.exitCode = 1;
  });
}
