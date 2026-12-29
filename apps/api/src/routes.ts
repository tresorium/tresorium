import crypto from "node:crypto";
import {
  API_PREFIX,
  type ApiErrorDto,
  CountryPackDetailResponseSchema,
  CountryPackParamsSchema,
  CountryPacksResponseSchema,
  type CountryPackSummaryDto,
  EntitlementsResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKeyHeaderSchema,
  INBOX_PAT_SCOPE,
  type LiveFastifyV1RouteMeta,
  ModulesStateResponseSchema,
  type OpenApiAuthMode,
  type OpenApiDocumentResponseDto,
  OpenApiDocumentResponseSchema,
  PutModulesBodySchema,
  ResponseValidationError,
  validateInput,
  validateOutput,
  z,
} from "@tresorium/contracts";
import {
  type AlwaysAvailableCapability,
  assertNoForbiddenCardKeys,
  type BankSyncProvider,
  ConflictError,
  type CountryPack,
  type Ctx,
  DomainError,
  type EntitlementProvider,
  enabled,
  ForbiddenError,
  getWorkspaceModulesState,
  type Instant,
  listModuleDefinitions,
  type ModuleKey,
  MoneyOverflowError,
  NotFoundError,
  type Plugin,
  RELEASED_MODULES,
  resolveModuleSurface,
  SelfHostEntitlementProvider,
  setEnabledModules,
  UnconfiguredBankSyncProvider,
  ValidationError,
  type WorkspaceKind,
} from "@tresorium/core";
import { getPack, listPacks } from "@tresorium/country-packs";
import { type ScopeDb, type Tx, withScope } from "@tresorium/db";
import type { FixOptions, WalletBalanceOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { authorize, isValidScope, TooManyRequestsError } from "./access.js";
import { registerAccountRoutes } from "./accounts.js";
import {
  registerAccountDeletionRoutes,
} from "./accountDeletion.js";
import { registerAdjustmentRoutes } from "./adjustments.js";
import { registerAssistantRoutes } from "./assistant.js";
import type { AuditDb } from "./audit.js";
import { registerBankRoutes } from "./banks.js";
import type { BootstrapDb } from "./bootstrap.js";
import { registerBudgetRoutes } from "./budgets.js";
import { registerContractRoutes } from "./contracts.js";
import { registerCryptoRoutes } from "./crypto.js";
import { registerDashboardSummaryRoutes } from "./dashboardSummary.js";
import { registerDataHealthRoutes } from "./dataHealth.js";
import {
  type AiFetchOptions,
  registerAiSettingsRoutes,
} from "./documents/aiTransport.js";
import { registerDocumentRoutes } from "./documents/download.js";
import {
  type LocalAiAdapterProfile,
  registerAiExtractionRoutes,
} from "./documents/extract.js";
import { registerDocumentIngestRoutes } from "./documents/ingest.js";
import { registerDocumentMatchRoutes } from "./documents/match.js";
import { registerDocumentSearchRoutes } from "./documents/search.js";
import type { DocumentStorageBackend } from "./documents/store.js";
import {
  assertAccountWritable,
  isReadOnlyAllowedRoute,
  type LockedAccountStorageBudget,
  withLockedAccountStorageBudget,
} from "./entitlements.js";
import {
  type ExportAllOptions,
  registerExportRoutes,
} from "./export.js";
import { registerForecastRoutes } from "./forecast.js";
import { registerGoalRoutes } from "./goals.js";
import { registerHouseholdRoutes } from "./household.js";
import { registerImportRoutes } from "./imports.js";
import {
  type RegisterInboxRoutesOptions,
  registerInboxRoutes,
} from "./inbox.js";
import { registerPersonalInflationRoutes } from "./inflation.js";
import { brokerProviders } from "@tresorium/providers";
import { registerBrokerConnectionRoutes } from "./brokerConnections.js";
import { registerBrokerEventRoutes } from "./brokerEvents.js";
import { registerBrokerSyncJobRoutes } from "./brokerJobs.js";
import { registerFireRoutes } from "./fire.js";
import { registerPortfolioPlanRoutes } from "./portfolioPlans.js";
import { registerScenarioRoutes } from "./scenarios.js";
import {
  syncContractRemindSchedule,
  syncEmergencyVaultReviewSchedule,
  syncFamilyAllowancesSchedules,
  syncInboxExpireSchedule,
} from "./jobs.js";
import { registerOccurrenceRoutes } from "./occurrences.js";
import { registerRollbackRoutes } from "./rollback.js";
import { type JobRuntime, registerJobRoutes } from "./jobs.js";
import { registerBrokerImportRoutes } from "./brokerImport.js";
import { registerLotRoutes } from "./lots.js";
import { registerDividendRoutes } from "./dividends.js";
import { registerEmergencyRoutes } from "./emergency.js";
import { registerEmergencyExportRoutes } from "./emergencyExport.js";
import { registerAccountantPackRoutes } from "./accountantPack.js";
import { registerAllowanceRoutes } from "./allowances.js";
import { registerBusinessRoutes } from "./business.js";
import { registerBusinessReservesRoutes } from "./reserves.js";
import { registerMcpRoutes } from "./mcp.js";
import { registerAssetCostRoutes } from "./assetCosts.js";
import { registerAssetRoutes } from "./assets.js";
import { registerVehicleEnergyRoutes } from "./energy.js";
import { registerPropertyCostRoutes } from "./propertyCosts.js";
import { registerRentalRoutes } from "./rental.js";
import { registerNetWorthRoutes } from "./backfill.js";
import { registerBondRoutes } from "./bonds.js";
import { registerMetalRoutes } from "./metals.js";
import { registerOkiRoutes } from "./oki.js";
import { registerPaymentMethodRoutes } from "./methods.js";
import { registerPersonalLoanRoutes } from "./personalLoans.js";
import { registerPortfolioRoutes } from "./portfolios.js";
import { registerPreferencesRoutes } from "./preferences.js";
import { registerProjectRoutes } from "./projects.js";
import { registerMarketProviderRoutes } from "./marketProviders.js";
import { registerValuationRoutes } from "./valuations.js";
import { type MarketProvidersMap, registerQuoteRoutes } from "./quotes.js";
import { registerReconcileRoutes } from "./reconcile.js";
import { registerReportRoutes } from "./reports.js";
import {
  registerRestoreRoutes,
  type RestoreOptions,
} from "./restore.js";
import { registerRetirementRoutes } from "./retirement.js";
import { registerRulePackRoutes } from "./rulePacks.js";
import { registerRulesRoutes } from "./rules.js";
import { registerSettlementRoutes } from "./settlements.js";
import { registerSubscriptionRoutes } from "./subscriptions.js";
import { registerSubscriptionSplitRoutes } from "./subscriptionSplits.js";
import { registerBankSyncRoutes } from "./sync.js";
import { registerTaxRoutes } from "./tax.js";
import { registerTransactionRoutes } from "./transactions.js";
import { registerTresoRoutes } from "./treso/localRoutes.js";
import type { KekKeyring } from "./vault.js";
import { rejectForeignScopeOverride } from "./visibility.js";

declare module "fastify" {
  interface FastifyContextConfig {
    v1OpenApi?: LiveFastifyV1RouteMeta;
  }
}

export type V1HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const MUTATING_METHODS = new Set<V1HttpMethod>([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 60 * 60 * 24; // 24 hours

export type ScopedRunner = <T>(
  fn: (tx: Tx) => Promise<T>,
  options?: { readonly isolationLevel?: "read committed" | "repeatable read" },
) => Promise<T>;

export interface V1RoutePrepareArgs<
  TParams = unknown,
  TQuery = unknown,
  TBody = unknown,
> {
  readonly request: FastifyRequest;
  readonly ctx: Ctx;
  readonly params: TParams;
  readonly query: TQuery;
  readonly body: TBody;
  /**
   * Executes a short-lived scoped DB transaction BEFORE the main idempotent
   * write transaction starts so external HTTP calls run strictly outside locks.
   */
  readonly withScope: ScopedRunner;
}

export interface V1RouteHandlerArgs<
  TParams = unknown,
  TQuery = unknown,
  TBody = unknown,
  TPrepared = undefined,
> {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly ctx: Ctx;
  readonly params: TParams;
  readonly query: TQuery;
  readonly body: TBody;
  readonly prepared: TPrepared;
  /**
   * Active scoped transaction when executing inside an idempotent write
   * transaction; undefined for non-idempotent/read routes (use `withScope`).
   */
  readonly tx?: Tx;
  /**
   * Already-locked account storage budget when the route declared
   * `acquireStorageQuotaLock` and the account has a non-null `storageBytes` cap.
   */
  readonly storageQuotaBudget?: LockedAccountStorageBudget | null;
  /**
   * Runs a callback inside the active scoped transaction. Inside idempotent
   * write routes this reuses the active `tx` (via PostgreSQL SAVEPOINT) so
   * nested domain writes stay atomic with `public.idempotency_keys` and never
   * acquire a second pool connection.
   */
  readonly withScope: ScopedRunner;
}

export type V1RouteHandlerResult<TResponse> =
  | {
      readonly statusCode: 204;
      readonly body?: undefined;
    }
  | {
      readonly statusCode: 302;
      readonly redirectTo: string;
      readonly body?: undefined;
    }
  | {
      readonly statusCode?: Exclude<number, 204 | 302>;
      readonly body: TResponse;
    };

export interface V1RouteDefinition<
  TParams = unknown,
  TQuery = unknown,
  TBody = unknown,
  TResponse = unknown,
  TPrepared = undefined,
> {
  readonly method: V1HttpMethod;
  /** Path relative to `/api/v1`, e.g. `"/modules"` or `"/packs/:country"`. */
  readonly path: string;
  readonly scope: string;
  readonly additionalScopes?: readonly string[];
  readonly paramsSchema?: z.ZodType<TParams>;
  readonly querySchema?: z.ZodType<TQuery>;
  readonly bodySchema?: z.ZodType<TBody>;
  readonly responseSchema: z.ZodType<TResponse>;
  /**
   * Optional module gate. Routes declaring an always-available `capability`
   * (`"export"` or `"consent_revocation"`) MUST NOT set `moduleKey`.
   */
  readonly moduleKey?: ModuleKey;
  readonly capability?: AlwaysAvailableCapability;
  /** Defaults to `true` for POST/PUT/PATCH/DELETE and `false` for GET. */
  readonly idempotent?: boolean;
  /**
   * When true, requires an interactive browser session cookie and rejects PATs.
   */
  readonly requireSessionOnly?: boolean;
  /**
   * When true, cookie-authenticated requests whose workspace cookie points to a
   * revoked workspace fall back to the user's default active workspace (only
   * when no explicit `X-Workspace-Id` header was supplied).
   */
  readonly allowFallbackToDefaultOnStaleCookie?: boolean;
  /** Optional per-route Fastify body size limit in bytes. */
  readonly bodyLimit?: number;
  readonly summary?: string;
  readonly tags?: readonly string[];
  /**
   * Optional pre-transaction hook executed AFTER auth & input validation and
   * BEFORE acquiring idempotency/row locks. Use for external HTTP calls (e.g. FX).
   */
  readonly prepare?: (
    args: V1RoutePrepareArgs<TParams, TQuery, TBody>,
  ) => Promise<TPrepared>;
  /**
   * When returning true for a request, wraps the route's write transaction in
   * `withLockedAccountStorageBudget(...)` so per-account document storage
   * quotas are enforced atomically across the entire `withScope(...)` commit.
   */
  readonly acquireStorageQuotaLock?: (args: {
    readonly ctx: Ctx;
    readonly params: TParams;
    readonly query: TQuery;
    readonly body: TBody;
  }) => boolean;
  /**
   * Optional hooks to encrypt/decrypt persisted idempotency replay payloads
   * (used by Emergency Vault routes so plaintext vault items are NEVER stored
   * in `public.idempotency_keys.response_body`).
   */
  readonly storeIdempotencyResponse?: (args: {
    readonly tx: Tx;
    readonly ctx: Ctx;
    readonly idempotencyRowId: string;
    readonly body: TResponse;
  }) => Promise<unknown>;
  readonly restoreIdempotencyResponse?: (args: {
    readonly tx: Tx;
    readonly ctx: Ctx;
    readonly idempotencyRowId: string;
    readonly stored: unknown;
  }) => Promise<TResponse>;
  readonly handler: (
    args: V1RouteHandlerArgs<TParams, TQuery, TBody, TPrepared>,
  ) => Promise<V1RouteHandlerResult<TResponse>>;
}

export interface V1RouteDescriptor {
  readonly method: V1HttpMethod;
  readonly path: string;
  readonly fullPath: string;
  readonly scope: string;
  readonly additionalScopes?: readonly string[];
  readonly authMode?: OpenApiAuthMode;
  readonly moduleKey?: ModuleKey;
  readonly capability?: AlwaysAvailableCapability;
  readonly idempotent: boolean;
  readonly paramsSchema?: z.ZodType<unknown>;
  readonly querySchema?: z.ZodType<unknown>;
  readonly bodySchema?: z.ZodType<unknown>;
  readonly responseSchema: z.ZodType<unknown>;
  readonly requestContentType?: "application/json" | "multipart/form-data";
  readonly responseContentType?:
    | "application/json"
    | "application/zip"
    | "application/octet-stream"
    | "text/html";
  readonly summary?: string;
  readonly tags?: readonly string[];
}

export interface RegisterV1RoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly authPool?: pg.Pool;
  readonly secureCookies?: boolean;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly documentBufferDir?: string;
  readonly documentOnBeforeSend?: (documentId: string) => Promise<void> | void;
  readonly localAiOrigin?: string;
  readonly localAiProfile?: LocalAiAdapterProfile;
  readonly aiFetchOptions?: Partial<
    Pick<
      AiFetchOptions,
      "dnsLookup" | "tlsCa" | "testDialOverride" | "connectTlsSocket" | "timeoutMs"
    >
  >;
  readonly exportOptions?: Pick<ExportAllOptions, "batchSize" | "onBeforeTable">;
  readonly emergencyExportOnBeforeRelease?: () => Promise<void> | void;
  readonly emergencyExportOnAfterAudit?: () => Promise<void> | void;
  readonly emergencyExportOnLockedHandoff?: () => Promise<void> | void;
  readonly accountantPackOnAfterAudit?: () => Promise<void> | void;
  readonly accountantPackOnLockedHandoff?: () => Promise<void> | void;
  readonly restoreOptions?: Pick<
    RestoreOptions,
    "maxArchiveBytes" | "maxUncompressedBytes" | "maxEntries" | "onBeforeCommit"
  >;
  readonly entitlementProvider?: EntitlementProvider;
  readonly bankSyncProvider?: BankSyncProvider;
  readonly bankCallbackUrl?: string;
  readonly bankDispatcher?: Dispatcher;
  readonly baseUrl?: string;
  readonly workerPool?: pg.Pool;
  readonly idempotencyTtlSeconds?: number;
  readonly importBatchTtlSeconds?: number;
  readonly inboxOptions?: RegisterInboxRoutesOptions;
  readonly fxOptions?: FixOptions;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly walletOptions?: WalletBalanceOptions;
  readonly now?: () => Instant;
  readonly getJobRuntime?: () => JobRuntime | null;
}

interface V1RoutesRuntime {
  scopePool?: ScopeDb;
  bootstrapDb?: BootstrapDb;
  auditDb?: AuditDb;
  auditEnabled?: boolean;
  entitlementProvider: EntitlementProvider;
  bankSyncProvider: BankSyncProvider;
  idempotencyTtlSeconds: number;
  now?: () => Instant;
  readonly routes: V1RouteDescriptor[];
}

export interface V1DomainRuntimeContext {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly entitlementProvider?: EntitlementProvider;
  readonly now?: () => Instant;
}

const v1RuntimeByServer = new WeakMap<FastifyInstance, V1RoutesRuntime>();

export function getV1RuntimeContext(
  app: FastifyInstance,
): V1DomainRuntimeContext {
  const runtime = v1RuntimeByServer.get(app);
  if (!runtime) {
    return {};
  }
  return {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(runtime.bootstrapDb ? { bootstrapDb: runtime.bootstrapDb } : {}),
    ...(runtime.auditDb ? { auditDb: runtime.auditDb } : {}),
    ...(runtime.auditEnabled !== undefined
      ? { auditEnabled: runtime.auditEnabled }
      : {}),
    entitlementProvider: runtime.entitlementProvider,
    ...(runtime.now ? { now: runtime.now } : {}),
  };
}

function getOrCreateV1Runtime(
  app: FastifyInstance,
  options?: RegisterV1RoutesOptions,
): V1RoutesRuntime {
  const existing = v1RuntimeByServer.get(app);
  if (existing) {
    if (options?.scopePool !== undefined) {
      existing.scopePool = options.scopePool;
    }
    if (options?.bootstrapDb !== undefined) {
      existing.bootstrapDb = options.bootstrapDb;
    }
    if (options?.auditDb !== undefined) {
      existing.auditDb = options.auditDb;
    }
    if (options?.auditEnabled !== undefined) {
      existing.auditEnabled = options.auditEnabled;
    }
    if (options?.entitlementProvider !== undefined) {
      existing.entitlementProvider = options.entitlementProvider;
    }
    if (options?.bankSyncProvider !== undefined) {
      existing.bankSyncProvider = options.bankSyncProvider;
    }
    if (options?.idempotencyTtlSeconds !== undefined) {
      existing.idempotencyTtlSeconds = Math.max(
        1,
        Math.trunc(options.idempotencyTtlSeconds),
      );
    }
    if (options?.now !== undefined) {
      existing.now = options.now;
    }
    return existing;
  }

  const runtime: V1RoutesRuntime = {
    scopePool: options?.scopePool,
    bootstrapDb: options?.bootstrapDb,
    auditDb: options?.auditDb,
    auditEnabled: options?.auditEnabled,
    entitlementProvider:
      options?.entitlementProvider ?? new SelfHostEntitlementProvider(),
    bankSyncProvider:
      options?.bankSyncProvider ?? new UnconfiguredBankSyncProvider(),
    idempotencyTtlSeconds: Math.max(
      1,
      Math.trunc(
        options?.idempotencyTtlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS,
      ),
    ),
    ...(options?.now ? { now: options.now } : {}),
    routes: [],
  };
  v1RuntimeByServer.set(app, runtime);
  return runtime;
}

export function getRegisteredV1Routes(
  app: FastifyInstance,
): readonly V1RouteDescriptor[] {
  const runtime = v1RuntimeByServer.get(app);
  return runtime ? [...runtime.routes] : [];
}

export function registerV1CustomRouteMetadata(
  app: FastifyInstance,
  descriptor: V1RouteDescriptor,
): V1RouteDescriptor {
  const runtime = getOrCreateV1Runtime(app);
  runtime.routes.push(descriptor);
  return descriptor;
}

export function isV1Path(rawUrl: string): boolean {
  const pathname = rawUrl.split("?")[0] ?? rawUrl;
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

export function formatV1Error(
  err: unknown,
  requestId: string,
): {
  readonly statusCode: number;
  readonly payload: ApiErrorDto;
  readonly retryAfterSeconds?: number;
} {
  const safeRequestId =
    typeof requestId === "string" && requestId.trim().length > 0
      ? requestId.trim().slice(0, 128)
      : "unknown";

  if (err instanceof TooManyRequestsError) {
    return {
      statusCode: err.statusCode,
      retryAfterSeconds: err.retryAfterSeconds,
      payload: {
        code: err.code,
        requestId: safeRequestId,
      },
    };
  }

  if (err instanceof ResponseValidationError) {
    return {
      statusCode: 500,
      payload: {
        code: err.code,
        requestId: safeRequestId,
      },
    };
  }

  if (err instanceof MoneyOverflowError) {
    return {
      statusCode: 422,
      payload: {
        code: err.code,
        requestId: safeRequestId,
      },
    };
  }

  if (err instanceof ValidationError || err instanceof ConflictError) {
    return {
      statusCode: err.statusCode,
      payload: {
        code: err.code,
        requestId: safeRequestId,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
  }

  if (err instanceof DomainError) {
    const maybeRetryAfter =
      "retryAfterSeconds" in err &&
      typeof (err as { retryAfterSeconds?: unknown }).retryAfterSeconds ===
        "number" &&
      Number.isFinite((err as { retryAfterSeconds: number }).retryAfterSeconds) &&
      (err as { retryAfterSeconds: number }).retryAfterSeconds >= 0
        ? Math.ceil((err as { retryAfterSeconds: number }).retryAfterSeconds)
        : undefined;
    return {
      statusCode: err.statusCode,
      ...(maybeRetryAfter !== undefined
        ? { retryAfterSeconds: maybeRetryAfter }
        : {}),
      payload: {
        code: err.code,
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "enforce_posted_transaction_link"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "TRANSACTION_VOIDED",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "transactions_ws_scope_account_source_id_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_SOURCE_ID",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "import_effects_ws_scope_batch_tx_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_IMPORT_EFFECT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "oki_cash_events_account_ext_ref_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_OKI_EXTERNAL_REF",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "oki_cash_events_ws_scope_tx_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_OKI_TRANSACTION_LINK",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "portfolios_oki_settlement_account_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "OKI_SETTLEMENT_ACCOUNT_SHARED",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "oki_statements_ws_scope_inst_acc_year_ver_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_OKI_STATEMENT_VERSION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "oki_statements_supersedes_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "STATEMENT_ALREADY_SUPERSEDED",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "flow_occurrences_ws_scope_oki_year_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_OCCURRENCE",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "inbox_events_ws_scope_source_ext_id_unique"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "INBOX_EXTERNAL_EVENT_CONFLICT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    ((err as { constraint?: unknown }).constraint ===
      "inbox_bookings_ws_scope_tx_unique" ||
      (err as { constraint?: unknown }).constraint ===
        "inbox_bookings_ws_scope_event_uidx" ||
      (err as { constraint?: unknown }).constraint ===
        "inbox_bookings_ws_booking_ref_unique")
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "INBOX_EVENT_ALREADY_BOOKED",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    ((err as { constraint?: unknown }).constraint ===
      "booking_confirmations_ws_scope_resolves_uidx" ||
      (err as { constraint?: unknown }).constraint ===
        "booking_review_dismissals_ws_scope_confirmation_unique")
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "CONFIRMATION_ALREADY_RESOLVED",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "project_parts_over_allocation"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "PROJECT_OVER_ALLOCATION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (((err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "project_parts_linked_tx_void_forbidden") ||
      ((err as { code?: unknown }).code === "23503" &&
        (err as { constraint?: unknown }).constraint ===
          "project_parts_split_fk"))
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_PROJECT_PART",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23503" &&
    (err as { constraint?: unknown }).constraint ===
      "project_documents_document_fk"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_PROJECT_DOCUMENT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "project_limits_ws_scope_project_cat_unique"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_PROJECT_LIMIT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "project_documents_ws_scope_project_doc_unique"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_PROJECT_DOCUMENT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint ===
      "local_parties_ws_scope_alias_uidx"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_LOCAL_PARTY_ALIAS",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_loans_over_allocation"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "PERSONAL_LOAN_OVER_ALLOCATION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_loans_mixed_kind"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "PERSONAL_LOAN_MIXED_KIND",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (((err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "personal_loans_linked_tx_void_forbidden") ||
      ((err as { code?: unknown }).code === "23503" &&
        (err as { constraint?: unknown }).constraint ===
          "personal_loans_split_fk"))
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_PERSONAL_LOAN",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_loans_sign_compatibility"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "PERSONAL_LOAN_SIGN_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "contracts_notice_window_order"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "INVALID_NOTICE_WINDOW",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "asset_cost_parts_over_allocation"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "ASSET_COST_OVER_ALLOCATION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "asset_cost_parts_disjointness"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "ASSET_COST_DISJOINTNESS_CONFLICT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (((err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "asset_cost_parts_whole_tx_single") ||
      ((err as { code?: unknown }).code === "23505" &&
        (err as { constraint?: unknown }).constraint ===
          "asset_cost_parts_ws_scope_tx_whole_uidx"))
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "ASSET_COST_WHOLE_TX_CONFLICT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "asset_cost_parts_sign_compatibility"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "ASSET_COST_SIGN_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (((err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "asset_cost_parts_linked_tx_void_forbidden") ||
      ((err as { code?: unknown }).code === "23503" &&
        (err as { constraint?: unknown }).constraint ===
          "asset_cost_parts_split_fk"))
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_ASSET_COST_PART",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    ((err as { constraint?: unknown }).constraint ===
      "vehicle_energy_balance_adjustment_forbidden" ||
      (err as { constraint?: unknown }).constraint ===
        "asset_cost_parts_balance_adjustment_forbidden")
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "BALANCE_ADJUSTMENT_FORBIDDEN",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint === "vehicle_energy_vehicle_only"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "VEHICLE_ONLY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "property_usage_real_estate_only"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "REAL_ESTATE_ONLY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    ((err as { constraint?: unknown }).constraint ===
      "property_usage_no_overlap" ||
      (err as { constraint?: unknown }).constraint ===
        "property_ownership_no_overlap")
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "PERIOD_OVERLAP",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    ((err as { constraint?: unknown }).constraint ===
      "property_usage_ownership_window" ||
      (err as { constraint?: unknown }).constraint ===
        "property_ownership_ownership_window")
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "OUTSIDE_OWNERSHIP_WINDOW",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    ((err as { constraint?: unknown }).constraint ===
      "property_ownership_share_n_check" ||
      (err as { constraint?: unknown }).constraint ===
        "property_ownership_share_d_check" ||
      (err as { constraint?: unknown }).constraint ===
        "property_ownership_share_range_check")
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "INVALID_OWNERSHIP_SHARE",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "vehicle_energy_ownership_window"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "OUTSIDE_OWNERSHIP_WINDOW",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "vehicle_energy_currency_match"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "CURRENCY_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "vehicle_energy_asset_cost_part_link"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_VEHICLE_ENERGY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (((err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "vehicle_energy_linked_tx_void_forbidden") ||
      ((err as { code?: unknown }).code === "23503" &&
        (err as { constraint?: unknown }).constraint ===
          "vehicle_energy_split_fk"))
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_VEHICLE_ENERGY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23505" &&
    ((err as { constraint?: unknown }).constraint ===
      "vehicle_energy_ws_scope_tx_carrier_whole_uidx" ||
      (err as { constraint?: unknown }).constraint ===
        "vehicle_energy_ws_scope_tx_split_carrier_uidx")
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "DUPLICATE_VEHICLE_ENERGY_ENTRY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "contracts_reminder_offsets_range"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "INVALID_REMINDER_OFFSETS",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23503" &&
    (err as { constraint?: unknown }).constraint ===
      "flow_occurrences_contract_payment_fk"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_FLOW_OCCURRENCE",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23503" &&
    (err as { constraint?: unknown }).constraint ===
      "contract_payments_scheduled_flow_fk"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_CONTRACT_PAYMENT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_loans_currency_match"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "CURRENCY_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_loans_split_tx_match"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "INVALID_SPLIT_TRANSACTION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_over_settlement"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "OVERPAYMENT_REQUIRES_DECISION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_over_allocation"
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "PERSONAL_SETTLEMENT_OVER_ALLOCATION",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (((err as { code?: unknown }).code === "23514" &&
      (err as { constraint?: unknown }).constraint ===
        "personal_settlements_linked_tx_void_forbidden") ||
      ((err as { code?: unknown }).code === "23503" &&
        ((err as { constraint?: unknown }).constraint ===
          "personal_settlements_claim_fk" ||
          (err as { constraint?: unknown }).constraint ===
            "personal_settlements_counter_claim_fk" ||
          (err as { constraint?: unknown }).constraint ===
            "personal_settlements_category_fk" ||
          (err as { constraint?: unknown }).constraint ===
            "claim_valuations_claim_fk")))
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_PERSONAL_SETTLEMENT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    ((err as { code?: unknown }).code === "23503" ||
      (err as { code?: unknown }).code === "23001") &&
    ((err as { constraint?: unknown }).constraint ===
      "subscription_split_accrual_items_personal_loan_fk" ||
      (err as { constraint?: unknown }).constraint ===
        "subscription_split_participants_party_fk" ||
      (err as { constraint?: unknown }).constraint ===
        "subscription_splits_subscription_fk" ||
      (err as { constraint?: unknown }).constraint ===
        "subscription_split_accruals_subscription_fk")
  ) {
    return {
      statusCode: 409,
      payload: {
        code: "LINKED_SUBSCRIPTION_SPLIT",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_sign_compatibility"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "PERSONAL_SETTLEMENT_SIGN_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_offset_direction_mismatch"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "OFFSET_DIRECTION_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_currency_match"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "CURRENCY_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_fx_mismatch"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "FX_MISMATCH",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_write_off_receivable_only"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "WRITE_OFF_RECEIVABLE_ONLY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "personal_settlements_write_off_category_kind"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "INVALID_WRITE_OFF_CATEGORY",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "claim_valuations_exceeds_principal"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "CLAIM_VALUATION_EXCEEDS_PRINCIPAL",
        requestId: safeRequestId,
      },
    };
  }

  if (
    err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "23514" &&
    (err as { constraint?: unknown }).constraint ===
      "claim_valuations_receivable_only"
  ) {
    return {
      statusCode: 422,
      payload: {
        code: "CLAIM_VALUATION_RECEIVABLE_ONLY",
        requestId: safeRequestId,
      },
    };
  }

  // M3v2-31 rental ledger constraints (050_rental_ledger.sql)
  if (err && typeof err === "object") {
    const pgCode = (err as { code?: unknown }).code;
    const pgConstraint = (err as { constraint?: unknown }).constraint;
    if (pgCode === "23503" || pgCode === "23001") {
      if (pgConstraint === "rent_dues_usage_fk") {
        return {
          statusCode: 409,
          payload: {
            code: "RENT_DUES_EXIST_FOR_USAGE",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_receipts_due_fk" ||
        pgConstraint === "rent_receipts_transaction_fk" ||
        pgConstraint === "rent_receipts_split_fk"
      ) {
        return {
          statusCode: 409,
          payload: {
            code: "LINKED_RENT_RECEIPT",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rental_deposits_transaction_fk") {
        return {
          statusCode: 409,
          payload: {
            code: "LINKED_RENTAL_DEPOSIT",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "flow_occurrences_rent_due_fk") {
        return {
          statusCode: 409,
          payload: {
            code: "LINKED_FLOW_OCCURRENCE",
            requestId: safeRequestId,
          },
        };
      }
    }
    if (pgCode === "23514") {
      if (pgConstraint === "rent_dues_usage_window") {
        return {
          statusCode: 409,
          payload: {
            code: "DUE_OUTSIDE_RENT_USAGE",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rent_dues_rent_usage_only") {
        return {
          statusCode: 409,
          payload: {
            code: "RENT_USAGE_REQUIRED",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rent_dues_contract_asset_match") {
        return {
          statusCode: 409,
          payload: {
            code: "CONTRACT_ASSET_MISMATCH",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rental_deposits_insufficient_balance") {
        return {
          statusCode: 409,
          payload: {
            code: "INSUFFICIENT_DEPOSIT_BALANCE",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_receipts_over_allocation" ||
        pgConstraint === "rental_deposits_over_allocation" ||
        pgConstraint === "personal_loans_rental_over_allocation" ||
        pgConstraint === "personal_settlements_rental_over_allocation"
      ) {
        return {
          statusCode: 409,
          payload: {
            code: "OVER_ALLOCATED",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_receipts_confirmed_transfer_forbidden" ||
        pgConstraint === "rental_deposits_confirmed_transfer_forbidden"
      ) {
        return {
          statusCode: 409,
          payload: {
            code: "CONFIRMED_TRANSFER_FORBIDDEN",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rent_receipts_disjointness") {
        return {
          statusCode: 409,
          payload: {
            code: "DISJOINT_ALLOCATION",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rent_receipts_linked_tx_void_forbidden") {
        return {
          statusCode: 409,
          payload: {
            code: "LINKED_RENT_RECEIPT",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rental_deposits_linked_tx_void_forbidden") {
        return {
          statusCode: 409,
          payload: {
            code: "LINKED_RENTAL_DEPOSIT",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_dues_real_estate_only" ||
        pgConstraint === "rental_deposits_real_estate_only"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "REAL_ESTATE_ONLY",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_dues_currency_match" ||
        pgConstraint === "rent_receipts_currency_match" ||
        pgConstraint === "rental_deposits_currency_match"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "CURRENCY_MISMATCH",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_receipts_sign_compatibility" ||
        pgConstraint === "rental_deposits_sign_compatibility"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "INVALID_TRANSACTION_SIGN",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rental_deposits_tx_date_mismatch") {
        return {
          statusCode: 422,
          payload: {
            code: "DATE_MISMATCH",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rent_receipts_balance_adjustment_forbidden" ||
        pgConstraint === "rental_deposits_balance_adjustment_forbidden"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "BALANCE_ADJUSTMENT_FORBIDDEN",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rental_tax_profiles_marital_confirmed_check") {
        return {
          statusCode: 422,
          payload: {
            code: "MARITAL_ELECTION_UNCONFIRMED",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "rental_tax_inputs_day_year_check") {
        return {
          statusCode: 422,
          payload: {
            code: "INVALID_DAY_YEAR",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rental_tax_profiles_visibility_check" ||
        pgConstraint === "rental_tax_inputs_visibility_check" ||
        pgConstraint === "rental_tax_classifications_visibility_check" ||
        pgConstraint === "inflation_baskets_visibility_check" ||
        pgConstraint === "basket_items_visibility_check"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "PRIVATE_SCOPE_REQUIRED",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "basket_items_receipt_scope_forbidden") {
        return {
          statusCode: 403,
          payload: {
            code: "FORBIDDEN_SCOPE",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "basket_items_document_type_check") {
        return {
          statusCode: 422,
          payload: {
            code: "BASKET_DOCUMENT_TYPE_UNSUPPORTED",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "basket_items_document_ready_check") {
        return {
          statusCode: 409,
          payload: {
            code: "RECEIPT_ITEM_IN_INFLATION_BASKET",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "inflation_baskets_shared_summary_requires_consent_check"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "BASKET_CONSENT_REQUIRED_FOR_SHARED_SUMMARY",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint === "rental_tax_profiles_verified_mixed_fingerprint_check" ||
        pgConstraint === "rental_tax_profiles_verified_related_excess_minor_check" ||
        pgConstraint === "rental_tax_profiles_verified_revenue_fingerprint_check"
      ) {
        return {
          statusCode: 422,
          payload: {
            code: "INVALID_MIXED_EXCESS_SPLIT",
            requestId: safeRequestId,
          },
        };
      }
    }
    if (pgCode === "23503" || pgCode === "23001") {
      if (pgConstraint === "basket_items_receipt_item_fk") {
        return {
          statusCode: 409,
          payload: {
            code: "RECEIPT_ITEM_IN_INFLATION_BASKET",
            requestId: safeRequestId,
          },
        };
      }
    }
    if (pgCode === "23505") {
      if (
        pgConstraint === "rental_tax_profiles_ws_scope_owner_year_unique" ||
        pgConstraint === "inflation_baskets_ws_owner_unique"
      ) {
        return {
          statusCode: 409,
          payload: {
            code: "REVISION_CONFLICT",
            requestId: safeRequestId,
          },
        };
      }
      if (pgConstraint === "basket_items_ws_basket_receipt_item_unique") {
        return {
          statusCode: 409,
          payload: {
            code: "DUPLICATE_BASKET_RECEIPT_ITEM",
            requestId: safeRequestId,
          },
        };
      }
      if (
        pgConstraint ===
        "rental_tax_classifications_ws_scope_owner_year_prop_unique"
      ) {
        return {
          statusCode: 409,
          payload: {
            code: "DUPLICATE_RENTAL_TAX_CLASSIFICATION",
            requestId: safeRequestId,
          },
        };
      }
    }
  }

  if (err instanceof z.ZodError) {
    return {
      statusCode: 422,
      payload: {
        code: "VALIDATION_ERROR",
        requestId: safeRequestId,
        details: err.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message:
            issue.code === "unrecognized_keys"
              ? "Unrecognized field(s) in request"
              : issue.message,
        })),
      },
    };
  }

  const rawStatus =
    err &&
    typeof err === "object" &&
    "statusCode" in err &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 500;

  if (rawStatus >= 400 && rawStatus < 500) {
    let code = "BAD_REQUEST";
    if (rawStatus === 400) code = "INVALID_REQUEST";
    else if (rawStatus === 401) code = "UNAUTHORIZED";
    else if (rawStatus === 403) code = "FORBIDDEN";
    else if (rawStatus === 404) code = "NOT_FOUND";
    else if (rawStatus === 409) code = "CONFLICT";
    else if (rawStatus === 413) code = "PAYLOAD_TOO_LARGE";
    else if (rawStatus === 415) code = "UNSUPPORTED_MEDIA_TYPE";
    else if (rawStatus === 422) code = "VALIDATION_ERROR";
    else if (rawStatus === 429) code = "TOO_MANY_REQUESTS";

    return {
      statusCode: rawStatus,
      payload: {
        code,
        requestId: safeRequestId,
      },
    };
  }

  // Map PostgreSQL exclusion/link-protection trigger error 23P01 to sanitized 409 CONFLICT
  // (defense-in-depth so DB-enforced reconciliation protection never falls through to HTTP 500)
  const pgCode =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  if (pgCode === "23P01") {
    return {
      statusCode: 409,
      payload: {
        code: "CONFLICT",
        requestId: safeRequestId,
      },
    };
  }

  return {
    statusCode: 500,
    payload: {
      code: "INTERNAL_SERVER_ERROR",
      requestId: safeRequestId,
    },
  };
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "object") {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      const converted = (maybeToJson as () => unknown).call(value);
      if (converted !== value) {
        return canonicalJsonStringify(converted);
      }
    }
    if (Array.isArray(value)) {
      return `[${value
        .map((item) =>
          item === undefined ? "null" : canonicalJsonStringify(item),
        )
        .join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      const entry = obj[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entry)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function computePayloadHash(payload: {
  readonly params: unknown;
  readonly query: unknown;
  readonly body: unknown;
}): string {
  const canonical = canonicalJsonStringify(payload);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function extractIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers[IDEMPOTENCY_KEY_HEADER];
  if (typeof raw !== "string") {
    throw new ValidationError(
      "A single valid Idempotency-Key header is required for write operations",
      { code: "IDEMPOTENCY_KEY_REQUIRED" },
    );
  }
  const parsed = IdempotencyKeyHeaderSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(
      "Idempotency-Key header must be a non-empty string up to 256 characters",
      { code: "IDEMPOTENCY_KEY_REQUIRED" },
    );
  }
  return parsed.data;
}

function normalizeV1RelativePath(relativePath: string): string {
  const trimmed = relativePath.trim();
  if (!trimmed.startsWith("/")) {
    throw new Error(
      `V1 route path must start with '/': received '${relativePath}'`,
    );
  }
  if (trimmed === API_PREFIX || trimmed.startsWith(`${API_PREFIX}/`)) {
    throw new Error(
      `V1 route path must be relative to '${API_PREFIX}': received '${relativePath}'`,
    );
  }
  return trimmed;
}

export function registerV1Route<
  TParams = unknown,
  TQuery = unknown,
  TBody = unknown,
  TResponse = unknown,
  TPrepared = undefined,
>(
  app: FastifyInstance,
  definition: V1RouteDefinition<TParams, TQuery, TBody, TResponse, TPrepared>,
): V1RouteDescriptor {
  if (definition.capability !== undefined && definition.moduleKey !== undefined) {
    throw new Error(
      `Always-available capability '${definition.capability}' cannot be gated behind optional module '${definition.moduleKey}'`,
    );
  }
  if (!isValidScope(definition.scope)) {
    throw new Error(
      `Invalid V1 route authorization scope: '${definition.scope}'`,
    );
  }
  if (definition.scope === INBOX_PAT_SCOPE) {
    throw new Error(
      `Scope '${INBOX_PAT_SCOPE}' cannot be registered via registerV1Route; use registerV1CustomRouteMetadata + authorizeInbox with authMode 'pat_only'`,
    );
  }

  const relativePath = normalizeV1RelativePath(definition.path);
  const fullPath = `${API_PREFIX}${relativePath}`;
  const operation = `${definition.method} ${fullPath}`;
  if (operation.length > 128) {
    throw new Error(
      `V1 operation identifier exceeds 128-character idempotency key limit: '${operation}'`,
    );
  }

  const runtime = getOrCreateV1Runtime(app);
  const isMutating = MUTATING_METHODS.has(definition.method);
  const isIdempotent = definition.idempotent ?? isMutating;

  const additionalScopes =
    definition.additionalScopes && definition.additionalScopes.length > 0
      ? [...new Set(definition.additionalScopes)]
      : undefined;
  if (additionalScopes !== undefined) {
    for (const extraScope of additionalScopes) {
      if (!isValidScope(extraScope)) {
        throw new Error(
          `Invalid V1 route additional authorization scope: '${extraScope}'`,
        );
      }
      if (extraScope === INBOX_PAT_SCOPE) {
        throw new Error(
          `Scope '${INBOX_PAT_SCOPE}' cannot be combined into registerV1Route additionalScopes`,
        );
      }
    }
  }

  const descriptor: V1RouteDescriptor = {
    method: definition.method,
    path: relativePath,
    fullPath,
    scope: definition.scope,
    ...(additionalScopes !== undefined ? { additionalScopes } : {}),
    ...(definition.requireSessionOnly ? { authMode: "session_only" } : {}),
    ...(definition.moduleKey !== undefined
      ? { moduleKey: definition.moduleKey }
      : {}),
    ...(definition.capability !== undefined
      ? { capability: definition.capability }
      : {}),
    idempotent: isIdempotent,
    ...(definition.paramsSchema !== undefined
      ? { paramsSchema: definition.paramsSchema as z.ZodType<unknown> }
      : {}),
    ...(definition.querySchema !== undefined
      ? { querySchema: definition.querySchema as z.ZodType<unknown> }
      : {}),
    ...(definition.bodySchema !== undefined
      ? { bodySchema: definition.bodySchema as z.ZodType<unknown> }
      : {}),
    responseSchema: definition.responseSchema as z.ZodType<unknown>,
    ...(definition.summary !== undefined ? { summary: definition.summary } : {}),
    ...(definition.tags !== undefined ? { tags: [...definition.tags] } : {}),
  };

  runtime.routes.push(descriptor);

  app.route({
    method: definition.method,
    url: fullPath,
    config: {
      v1OpenApi: {
        method: definition.method,
        fullPath,
        scope: definition.scope,
        ...(additionalScopes !== undefined ? { additionalScopes } : {}),
        ...(definition.requireSessionOnly ? { authMode: "session_only" } : {}),
        ...(definition.moduleKey !== undefined
          ? { moduleKey: definition.moduleKey }
          : {}),
        ...(definition.capability !== undefined
          ? { capability: definition.capability }
          : {}),
        idempotent: isIdempotent,
        ...(definition.summary !== undefined
          ? { summary: definition.summary }
          : {}),
        ...(definition.tags !== undefined ? { tags: [...definition.tags] } : {}),
        ...(definition.paramsSchema !== undefined
          ? { paramsSchema: definition.paramsSchema as z.ZodType<unknown> }
          : {}),
        ...(definition.querySchema !== undefined
          ? { querySchema: definition.querySchema as z.ZodType<unknown> }
          : {}),
        ...(definition.bodySchema !== undefined
          ? { bodySchema: definition.bodySchema as z.ZodType<unknown> }
          : {}),
        responseSchema: definition.responseSchema as z.ZodType<unknown>,
        responseContentType: "application/json",
      },
    },
    ...(definition.bodyLimit !== undefined
      ? { bodyLimit: definition.bodyLimit }
      : {}),
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      const ctx = await authorize(request, definition.scope, {
        ...(additionalScopes !== undefined ? { additionalScopes } : {}),
        ...(definition.requireSessionOnly ? { requireSessionOnly: true } : {}),
        ...(definition.allowFallbackToDefaultOnStaleCookie
          ? { allowFallbackToDefaultOnStaleCookie: true }
          : {}),
      });

      let activeGrant: Awaited<
        ReturnType<typeof runtime.entitlementProvider.get>
      > | null = null;
      if (!isReadOnlyAllowedRoute(definition.method, fullPath)) {
        activeGrant = await runtime.entitlementProvider.get(ctx.workspace_id);
        assertAccountWritable(
          activeGrant,
          runtime.now ? new Date(runtime.now()) : undefined,
        );
      }

      rejectForeignScopeOverride(request.query);
      rejectForeignScopeOverride(request.body);
      assertNoForbiddenCardKeys(request.query);
      assertNoForbiddenCardKeys(request.body);

      const idempotencyKey = isIdempotent
        ? extractIdempotencyKey(request)
        : null;

      const params = definition.paramsSchema
        ? validateInput(definition.paramsSchema, request.params)
        : (request.params as TParams);

      const query = definition.querySchema
        ? validateInput(definition.querySchema, request.query)
        : (request.query as TQuery);

      const body = definition.bodySchema
        ? validateInput(definition.bodySchema, request.body)
        : (request.body as TBody);

      const runScoped: ScopedRunner = (fn, scopeOptions) =>
        withScope(ctx, fn, {
          ...(runtime.scopePool ? { pool: runtime.scopePool } : {}),
          ...(scopeOptions?.isolationLevel
            ? { isolationLevel: scopeOptions.isolationLevel }
            : {}),
        });

      if (isIdempotent && idempotencyKey !== null) {
        const payloadHash = computePayloadHash({
          params: params ?? null,
          query: query ?? null,
          body: body ?? null,
        });

        let prepared: TPrepared = undefined as TPrepared;
        if (definition.prepare) {
          // Fast-path read-only replay/module check before invoking external I/O in prepare()
          const preCheck = await runScoped(async (rtx) => {
            if (definition.moduleKey !== undefined) {
              const moduleIsEnabled = await enabled(rtx, definition.moduleKey);
              if (!moduleIsEnabled) {
                throw new ForbiddenError(
                  `Module '${definition.moduleKey}' is disabled for this workspace`,
                  { code: "MODULE_DISABLED" },
                );
              }
            }
            const existingRes = await rtx.client.query<{
              id: string;
              payload_hash: string;
              status_code: number | null;
              response_body: unknown;
              is_expired: boolean;
            }>(
              `SELECT
                 id,
                 payload_hash,
                 status_code,
                 response_body,
                 (expires_at <= now()) AS is_expired
               FROM public.idempotency_keys
               WHERE workspace_id = $1::uuid
                 AND actor_user_id = $2::uuid
                 AND operation = $3::text
                 AND idempotency_key = $4::text
               LIMIT 1`,
              [ctx.workspace_id, ctx.user_id, operation, idempotencyKey],
            );
            const existing = existingRes.rows[0];
            if (!existing || existing.is_expired) {
              return null;
            }
            if (existing.payload_hash !== payloadHash) {
              throw new ConflictError(
                "Idempotency-Key was already used with a different request payload",
                { code: "IDEMPOTENCY_CONFLICT" },
              );
            }
            if (existing.status_code === null) {
              return null;
            }
            if (existing.status_code === 204) {
              return { statusCode: 204 as const, body: undefined };
            }
            const restoredBody = definition.restoreIdempotencyResponse
              ? await definition.restoreIdempotencyResponse({
                  tx: rtx,
                  ctx,
                  idempotencyRowId: existing.id,
                  stored: existing.response_body,
                })
              : existing.response_body;
            return {
              statusCode: existing.status_code,
              body: validateOutput(
                definition.responseSchema,
                restoredBody,
              ),
            };
          });

          if (preCheck !== null) {
            reply.header("idempotency-replayed", "true");
            if (preCheck.statusCode === 204) {
              return reply.code(204).send();
            }
            return reply.code(preCheck.statusCode).send(preCheck.body);
          }

          // Run prepare strictly outside any DB transaction or advisory/row lock
          prepared = await definition.prepare({
            request,
            ctx,
            params,
            query,
            body,
            withScope: runScoped,
          });
        }

        const lockKey = `tresorium:idemp:${ctx.workspace_id}:${ctx.user_id}:${operation}:${idempotencyKey}`;
        const shouldLockStorage =
          definition.acquireStorageQuotaLock?.({ ctx, params, query, body }) ===
          true;
        let storageLimitBytes: bigint | null = null;
        let storageOwnerUserId: string | undefined;
        if (shouldLockStorage) {
          const grantForStorage =
            activeGrant ??
            (await runtime.entitlementProvider.get(ctx.workspace_id));
          storageLimitBytes = grantForStorage.limits.storageBytes;
          storageOwnerUserId = grantForStorage.ownerUserId;
        }

        const outcome = await withLockedAccountStorageBudget(
          {
            ...(runtime.bootstrapDb ? { bootstrapDb: runtime.bootstrapDb } : {}),
            ...(storageOwnerUserId ? { ownerUserId: storageOwnerUserId } : {}),
            limitBytes: shouldLockStorage ? storageLimitBytes : null,
          },
          (storageQuotaBudget) =>
            runScoped(async (tx) => {
          if (definition.moduleKey !== undefined) {
            const moduleIsEnabled = await enabled(tx, definition.moduleKey);
            if (!moduleIsEnabled) {
              throw new ForbiddenError(
                `Module '${definition.moduleKey}' is disabled for this workspace`,
                { code: "MODULE_DISABLED" },
              );
            }
          }

          await tx.client.query(
            "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))",
            [lockKey],
          );

          const existingRes = await tx.client.query<{
            id: string;
            payload_hash: string;
            status_code: number | null;
            response_body: unknown;
            is_expired: boolean;
          }>(
            `SELECT
               id,
               payload_hash,
               status_code,
               response_body,
               (expires_at <= now()) AS is_expired
             FROM public.idempotency_keys
             WHERE workspace_id = $1::uuid
               AND actor_user_id = $2::uuid
               AND operation = $3::text
               AND idempotency_key = $4::text
             FOR UPDATE`,
            [ctx.workspace_id, ctx.user_id, operation, idempotencyKey],
          );

          const existing = existingRes.rows[0];
          if (existing) {
            if (existing.is_expired) {
              await tx.client.query(
                "DELETE FROM public.idempotency_keys WHERE id = $1::uuid",
                [existing.id],
              );
            } else {
              if (existing.payload_hash !== payloadHash) {
                throw new ConflictError(
                  "Idempotency-Key was already used with a different request payload",
                  { code: "IDEMPOTENCY_CONFLICT" },
                );
              }
              if (existing.status_code === null) {
                throw new ConflictError(
                  "Idempotent request is already in progress",
                  { code: "IDEMPOTENCY_IN_PROGRESS" },
                );
              }
              if (existing.status_code === 204) {
                return {
                  statusCode: 204 as const,
                  body: undefined,
                  replayed: true,
                };
              }
              const restoredBody = definition.restoreIdempotencyResponse
                ? await definition.restoreIdempotencyResponse({
                    tx,
                    ctx,
                    idempotencyRowId: existing.id,
                    stored: existing.response_body,
                  })
                : existing.response_body;
              const validatedReplay = validateOutput(
                definition.responseSchema,
                restoredBody,
              );
              return {
                statusCode: existing.status_code,
                body: validatedReplay,
                replayed: true,
              };
            }
          }

          const inserted = await tx.client.query<{ id: string }>(
            `INSERT INTO public.idempotency_keys (
               workspace_id,
               actor_user_id,
               operation,
               idempotency_key,
               payload_hash,
               expires_at
             )
             VALUES (
               $1::uuid,
               $2::uuid,
               $3::text,
               $4::text,
               $5::text,
               now() + ($6::bigint * interval '1 second')
             )
             RETURNING id`,
            [
              ctx.workspace_id,
              ctx.user_id,
              operation,
              idempotencyKey,
              payloadHash,
              String(runtime.idempotencyTtlSeconds),
            ],
          );
          const idempotencyRowId = inserted.rows[0]!.id;

          let savepointSeq = 0;
          const scopedInTx: ScopedRunner = async (fn) => {
            savepointSeq += 1;
            const savepoint = `v1_nested_${savepointSeq}`;
            await tx.client.query(`SAVEPOINT ${savepoint}`);
            try {
              const value = await fn(tx);
              await tx.client.query(`RELEASE SAVEPOINT ${savepoint}`);
              return value;
            } catch (err) {
              try {
                await tx.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                await tx.client.query(`RELEASE SAVEPOINT ${savepoint}`);
              } catch {
                // Outer transaction rollback cleans up if the connection is already aborted
              }
              throw err;
            }
          };

          const result = await definition.handler({
            request,
            reply,
            ctx,
            params,
            query,
            body,
            prepared,
            tx,
            storageQuotaBudget,
            withScope: scopedInTx,
          });

          if (result.statusCode === 302 && "redirectTo" in result) {
            throw new Error(
              "Idempotent write routes cannot return 302 redirect responses",
            );
          }

          const statusCode =
            result.statusCode ?? (definition.method === "POST" ? 201 : 200);

          if (statusCode === 204) {
            await tx.client.query(
              `UPDATE public.idempotency_keys
               SET status_code = $1::integer,
                   response_body = NULL
               WHERE id = $2::uuid`,
              [204, idempotencyRowId],
            );
            return {
              statusCode: 204 as const,
              body: undefined,
              replayed: false,
            };
          }

          const validatedBody = validateOutput(
            definition.responseSchema,
            result.body,
          );

          const persistedBody = definition.storeIdempotencyResponse
            ? await definition.storeIdempotencyResponse({
                tx,
                ctx,
                idempotencyRowId,
                body: validatedBody,
              })
            : validatedBody;

          await tx.client.query(
            `UPDATE public.idempotency_keys
             SET status_code = $1::integer,
                 response_body = $2::jsonb
             WHERE id = $3::uuid`,
            [statusCode, JSON.stringify(persistedBody), idempotencyRowId],
          );

          return {
            statusCode,
            body: validatedBody,
            replayed: false,
          };
            }),
        );

        if (outcome.replayed) {
          reply.header("idempotency-replayed", "true");
        }
        if (outcome.statusCode === 204) {
          return reply.code(204).send();
        }
        return reply.code(outcome.statusCode).send(outcome.body);
      }

      if (definition.moduleKey !== undefined) {
        const moduleIsEnabled = await runScoped((tx) =>
          enabled(tx, definition.moduleKey!),
        );
        if (!moduleIsEnabled) {
          throw new ForbiddenError(
            `Module '${definition.moduleKey}' is disabled for this workspace`,
            { code: "MODULE_DISABLED" },
          );
        }
      }

      const prepared: TPrepared = definition.prepare
        ? await definition.prepare({
            request,
            ctx,
            params,
            query,
            body,
            withScope: runScoped,
          })
        : (undefined as TPrepared);

      const result = await definition.handler({
        request,
        reply,
        ctx,
        params,
        query,
        body,
        prepared,
        withScope: runScoped,
      });

      if (result.statusCode === 302 && "redirectTo" in result) {
        reply.header("cache-control", "no-store");
        reply.header("referrer-policy", "no-referrer");
        return reply.redirect(result.redirectTo, 302);
      }

      const statusCode = result.statusCode ?? 200;
      if (statusCode === 204) {
        return reply.code(204).send();
      }
      const validatedBody = validateOutput(
        definition.responseSchema,
        result.body,
      );
      return reply.code(statusCode).send(validatedBody);
    },
  });

  return descriptor;
}

function mapPluginSummaries(
  plugins: readonly Plugin[],
): Array<{ id: string; version: string }> {
  return plugins.map((plugin) => ({
    id: plugin.id,
    version: plugin.version,
  }));
}

function mapFxProviderIds(providers: CountryPack["fxProviders"]): string[] {
  return providers.map((provider, idx) => {
    const maybePlugin = provider as unknown as Partial<Plugin>;
    if (
      typeof maybePlugin.id === "string" &&
      maybePlugin.id.trim().length > 0
    ) {
      return maybePlugin.id.trim();
    }
    const ctorName = provider.constructor?.name;
    if (ctorName && ctorName !== "Object") {
      return ctorName;
    }
    return `fx-provider-${idx + 1}`;
  });
}

function summarizeCountryPack(pack: CountryPack): CountryPackSummaryDto {
  const businessExtensions = pack.businessExtensions ?? [];
  const rulePacks = pack.rulePacks ?? [];
  return {
    country: pack.country,
    counts: {
      bankCsvParsers: pack.bankCsvParsers.length,
      brokerParsers: pack.brokerParsers.length,
      taxWrappers: pack.taxWrappers.length,
      bondValuationEngines: pack.bondValuationEngines.length,
      fxProviders: pack.fxProviders.length,
      macroDataProviders: pack.macroDataProviders.length,
      taxEstimators: pack.taxEstimators.length,
      businessExtensions: businessExtensions.length,
      rulePacks: rulePacks.length,
    },
    plugins: {
      bankCsvParsers: mapPluginSummaries(pack.bankCsvParsers),
      brokerParsers: mapPluginSummaries(pack.brokerParsers),
      taxWrappers: mapPluginSummaries(pack.taxWrappers),
      bondValuationEngines: mapPluginSummaries(pack.bondValuationEngines),
      fxProviders: mapFxProviderIds(pack.fxProviders),
      macroDataProviders: mapPluginSummaries(pack.macroDataProviders),
      taxEstimators: mapPluginSummaries(pack.taxEstimators),
      businessExtensions: mapPluginSummaries(businessExtensions),
      rulePacks: mapPluginSummaries(rulePacks),
    },
  };
}

function formatModulesStateResponse(state: {
  readonly workspaceId: string;
  readonly workspaceKind: WorkspaceKind;
  readonly revision: bigint;
  readonly enabledModules: ModuleKey[];
}) {
  return {
    workspaceId: state.workspaceId,
    workspaceKind: state.workspaceKind,
    revision: state.revision.toString(),
    enabledModules: state.enabledModules,
    surface: resolveModuleSurface(state.enabledModules),
    availableModules: listModuleDefinitions().map((def) => ({
      key: def.key,
      wave: def.wave,
      defaultEnabled: def.defaultEnabled,
      optIn: def.optIn,
      released: RELEASED_MODULES.has(def.key),
      requires: [...def.requires],
      requiredWorkspaceKind: def.requiredWorkspaceKind,
      nav: [...def.nav],
      widgets: [...def.widgets],
      formFields: [...def.formFields],
      workerJobs: [...def.workerJobs],
    })),
  };
}

export function registerV1Routes(
  app: FastifyInstance,
  options: RegisterV1RoutesOptions = {},
): void {
  const runtime = getOrCreateV1Runtime(app, options);

  registerV1Route(app, {
    method: "GET",
    path: "/modules",
    scope: "read:workspace",
    summary: "Read enabled modules and resolved UI/worker surface",
    tags: ["workspace", "modules"],
    responseSchema: ModulesStateResponseSchema,
    handler: async ({ withScope: runScoped }) => {
      const state = await runScoped((tx) => getWorkspaceModulesState(tx));
      return {
        statusCode: 200,
        body: formatModulesStateResponse(state),
      };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/modules",
    scope: "admin:workspace",
    summary: "Update enabled workspace modules without erasing domain data",
    tags: ["workspace", "modules"],
    bodySchema: PutModulesBodySchema,
    responseSchema: ModulesStateResponseSchema,
    handler: async ({ body, tx }) => {
      const state = await setEnabledModules(tx!, body.enabledModules);
      await syncInboxExpireSchedule(tx!, {
        enabled: state.enabledModules.includes("inbox"),
      });
      await syncContractRemindSchedule(tx!, {
        enabled: state.enabledModules.includes("contracts"),
      });
      await syncEmergencyVaultReviewSchedule(tx!, {
        enabled: state.enabledModules.includes("emergency_vault"),
      });
      await syncFamilyAllowancesSchedules(tx!, {
        enabled: state.enabledModules.includes("family_allowances"),
      });
      return {
        statusCode: 200,
        body: formatModulesStateResponse(state),
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/entitlements",
    scope: "read:workspace",
    summary: "Read effective workspace entitlements (self-host returns unlimited)",
    tags: ["workspace", "entitlements"],
    responseSchema: EntitlementsResponseSchema,
    handler: async ({ ctx }) => {
      const grant = await runtime.entitlementProvider.get(ctx.workspace_id);
      return {
        statusCode: 200,
        body: {
          workspaceId: ctx.workspace_id,
          revision: grant.revision.toString(),
          expiresAt: grant.expiresAt,
          limits: {
            members:
              grant.limits.members !== null
                ? grant.limits.members.toString()
                : null,
            connections:
              grant.limits.connections !== null
                ? grant.limits.connections.toString()
                : null,
            storageBytes:
              grant.limits.storageBytes !== null
                ? grant.limits.storageBytes.toString()
                : null,
          },
          ...(grant.planCode !== undefined
            ? { planCode: grant.planCode }
            : {}),
          ...(grant.status !== undefined ? { status: grant.status } : {}),
          ...(grant.graceUntil !== undefined
            ? { graceUntil: grant.graceUntil }
            : {}),
          ...(grant.maxOwnedWorkspaces !== undefined
            ? { maxOwnedWorkspaces: grant.maxOwnedWorkspaces }
            : {}),
          ...(grant.storageUsedBytes !== undefined
            ? { storageUsedBytes: grant.storageUsedBytes.toString() }
            : {}),
        },
      };
    },
  });

  registerPreferencesRoutes(app);
  registerHouseholdRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.authPool ? { authPool: options.authPool } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.secureCookies !== undefined
      ? { secureCookies: options.secureCookies }
      : {}),
    entitlementProvider: runtime.entitlementProvider,
  });
  registerSettlementRoutes(app, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage ? { storage: options.documentStorage } : {}),
    ...(options.documentBufferDir
      ? { bufferDir: options.documentBufferDir }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.getJobRuntime ? { getJobRuntime: options.getJobRuntime } : {}),
  });
  registerJobRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.getJobRuntime ? { getRuntime: options.getJobRuntime } : {}),
  });
  registerBankRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    entitlementProvider: runtime.entitlementProvider,
    ...(options.bankSyncProvider !== undefined
      ? { bankSyncProvider: options.bankSyncProvider }
      : {}),
    ...(options.bankCallbackUrl ? { bankCallbackUrl: options.bankCallbackUrl } : {}),
    ...(options.bankDispatcher ? { bankDispatcher: options.bankDispatcher } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.getJobRuntime ? { getJobRuntime: options.getJobRuntime } : {}),
  });
  registerBankSyncRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.bankSyncProvider !== undefined
      ? { bankSyncProvider: options.bankSyncProvider }
      : {}),
    ...(options.bankCallbackUrl ? { bankCallbackUrl: options.bankCallbackUrl } : {}),
    ...(options.bankDispatcher ? { bankDispatcher: options.bankDispatcher } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerAccountRoutes(app);
  registerPaymentMethodRoutes(app);
  registerSubscriptionRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.getJobRuntime ? { getJobRuntime: options.getJobRuntime } : {}),
  });
  registerForecastRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerOccurrenceRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerGoalRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerPortfolioRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerBrokerImportRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerLotRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerDividendRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerMarketProviderRoutes(app, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.marketDispatcher
      ? { dispatcher: options.marketDispatcher }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  registerValuationRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.walletOptions ? { walletOptions: options.walletOptions } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  registerQuoteRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  registerCryptoRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.walletOptions ? { walletOptions: options.walletOptions } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  registerMetalRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  registerAssetRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerNetWorthRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  registerRetirementRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerOkiRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerBondRoutes(app, {
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerTaxRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerTransactionRoutes(app, options.fxOptions);
  registerAdjustmentRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerRulesRoutes(app);
  registerRulePackRoutes(app);
  registerReconcileRoutes(app, options.fxOptions);
  registerReportRoutes(app);
  registerDashboardSummaryRoutes(app);
  registerBudgetRoutes(app);
  registerProjectRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerDocumentIngestRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerDocumentRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage ? { storage: options.documentStorage } : {}),
    ...(options.documentBufferDir
      ? { bufferDir: options.documentBufferDir }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.documentOnBeforeSend
      ? { onBeforeSend: options.documentOnBeforeSend }
      : {}),
  });
  registerDocumentSearchRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.getJobRuntime ? { getJobRuntime: options.getJobRuntime } : {}),
  });
  registerDocumentMatchRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerAiSettingsRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.localAiOrigin ? { localAiOrigin: options.localAiOrigin } : {}),
    ...(options.localAiProfile
      ? { localAiProfile: options.localAiProfile }
      : {}),
  });
  registerAiExtractionRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.documentBufferDir
      ? { documentBufferDir: options.documentBufferDir }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.localAiOrigin ? { localAiOrigin: options.localAiOrigin } : {}),
    ...(options.localAiProfile
      ? { localAiProfile: options.localAiProfile }
      : {}),
    ...(options.aiFetchOptions
      ? { aiFetchOptions: options.aiFetchOptions }
      : {}),
  });
  registerAssistantRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.documentBufferDir
      ? { documentBufferDir: options.documentBufferDir }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.localAiOrigin ? { localAiOrigin: options.localAiOrigin } : {}),
    ...(options.localAiProfile
      ? { localAiProfile: options.localAiProfile }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.aiFetchOptions
      ? { aiFetchOptions: options.aiFetchOptions }
      : {}),
  });
  registerTresoRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.workerPool ? { workerPool: options.workerPool } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.documentBufferDir
      ? { documentBufferDir: options.documentBufferDir }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.quoteProviders ? { quoteProviders: options.quoteProviders } : {}),
    ...(options.marketDispatcher
      ? { marketDispatcher: options.marketDispatcher }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.localAiOrigin ? { localAiOrigin: options.localAiOrigin } : {}),
    ...(options.localAiProfile
      ? { localAiProfile: options.localAiProfile }
      : {}),
    ...(options.aiFetchOptions
      ? { aiFetchOptions: options.aiFetchOptions }
      : {}),
  });
  registerMcpRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
  });
  registerImportRoutes(app, {
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.importBatchTtlSeconds !== undefined
      ? { importBatchTtlSeconds: options.importBatchTtlSeconds }
      : {}),
  });
  registerRollbackRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerDataHealthRoutes(app);
  registerInboxRoutes(app, {
    ...options.inboxOptions,
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage ? { storage: options.documentStorage } : {}),
    ...(options.documentBufferDir
      ? { bufferDir: options.documentBufferDir }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerPersonalLoanRoutes(app, {
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage ? { storage: options.documentStorage } : {}),
    ...(options.documentBufferDir
      ? { bufferDir: options.documentBufferDir }
      : {}),
  });
  registerSubscriptionSplitRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerContractRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerAssetCostRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerVehicleEnergyRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerPropertyCostRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerRentalRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  registerPersonalInflationRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerPortfolioPlanRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerFireRoutes(app, {
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerScenarioRoutes(app, {
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerBrokerConnectionRoutes(app, {
    providers: brokerProviders,
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });
  registerBrokerEventRoutes(app, {
    providers: brokerProviders,
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });
  registerBrokerSyncJobRoutes(app, {
    providers: brokerProviders,
  });

  registerV1Route(app, {
    method: "GET",
    path: "/packs",
    scope: "read:workspace",
    summary: "List compiled country packs registered in this instance",
    tags: ["country-packs"],
    responseSchema: CountryPacksResponseSchema,
    handler: async () => ({
      statusCode: 200,
      body: {
        packs: listPacks().map(summarizeCountryPack),
      },
    }),
  });

  registerV1Route(app, {
    method: "GET",
    path: "/packs/:country",
    scope: "read:workspace",
    summary: "Inspect a specific compiled country pack by ISO-2 code",
    tags: ["country-packs"],
    paramsSchema: CountryPackParamsSchema,
    responseSchema: CountryPackDetailResponseSchema,
    handler: async ({ params }) => {
      const pack = getPack(params.country);
      if (!pack) {
        throw new NotFoundError("Country pack not found", {
          code: "NOT_FOUND",
        });
      }
      return {
        statusCode: 200,
        body: {
          pack: summarizeCountryPack(pack),
        },
      };
    },
  });

  registerEmergencyRoutes(app, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerAllowanceRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerBusinessRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    entitlementProvider: runtime.entitlementProvider,
    ...(options.now ? { now: options.now } : {}),
  });
  registerBusinessReservesRoutes(app, {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
  registerAccountantPackRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.useBootstrapPool !== undefined
      ? { useBootstrapPool: options.useBootstrapPool }
      : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.accountantPackOnAfterAudit
      ? { onAfterAudit: options.accountantPackOnAfterAudit }
      : {}),
    ...(options.accountantPackOnLockedHandoff
      ? { onLockedHandoff: options.accountantPackOnLockedHandoff }
      : {}),
  });
  registerEmergencyExportRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.useBootstrapPool !== undefined
      ? { useBootstrapPool: options.useBootstrapPool }
      : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.emergencyExportOnBeforeRelease
      ? { onBeforeRelease: options.emergencyExportOnBeforeRelease }
      : {}),
    ...(options.emergencyExportOnAfterAudit
      ? { onAfterAudit: options.emergencyExportOnAfterAudit }
      : {}),
    ...(options.emergencyExportOnLockedHandoff
      ? { onLockedHandoff: options.emergencyExportOnLockedHandoff }
      : {}),
  });

  registerExportRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.useBootstrapPool !== undefined
      ? { useBootstrapPool: options.useBootstrapPool }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.documentBufferDir
      ? { documentBufferDir: options.documentBufferDir }
      : {}),
    ...(options.exportOptions ? { exportOptions: options.exportOptions } : {}),
  });

  registerRestoreRoutes(app, {
    ...(runtime.scopePool ? { scopePool: runtime.scopePool } : {}),
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.useBootstrapPool !== undefined
      ? { useBootstrapPool: options.useBootstrapPool }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.restoreOptions ? { restoreOptions: options.restoreOptions } : {}),
  });

  registerAccountDeletionRoutes(app, {
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.documentStorage
      ? { documentStorage: options.documentStorage }
      : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...(options.secureCookies !== undefined
      ? { secureCookies: options.secureCookies }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  registerV1Route(app, {
    method: "GET",
    path: "/openapi.json",
    scope: "read:workspace",
    summary:
      "Retrieve the live OpenAPI 3.0.3 contract document for Tresorium API v1",
    tags: ["openapi", "workspace"],
    responseSchema: OpenApiDocumentResponseSchema,
    handler: async () => {
      const spec = app.swagger() as OpenApiDocumentResponseDto;
      return {
        statusCode: 200,
        body: spec,
      };
    },
  });
}
