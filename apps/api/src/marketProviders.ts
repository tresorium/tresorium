import crypto from "node:crypto";
import {
  type GetMarketProvidersResponseDto,
  GetMarketProvidersResponseSchema,
  MARKET_PROVIDER_IDS,
  type MarketProviderIdDto,
  type MarketProviderParamsDto,
  MarketProviderParamsSchema,
  type MarketProviderStatusDto,
  MarketProviderStatusDtoSchema,
  type MarketProviderTierDto,
  type PutMarketProviderBodyDto,
  PutMarketProviderBodySchema,
  type TestMarketProviderBodyDto,
  TestMarketProviderBodySchema,
  type TestMarketProviderResponseDto,
  TestMarketProviderResponseSchema,
} from "@tresorium/contracts";
import {
  type Ctx,
  DomainError,
  ForbiddenError,
  type Id,
  type Instant,
  type PriceProvider,
  type Scope,
  ValidationError,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import {
  type ByokQuoteContext,
  CoinGeckoProvider,
  type CoinGeckoTier,
  formatRatioDecimal,
  market,
  MarketEntitlementError,
  type MarketKind,
  MarketRateLimitError,
  MarketTimeoutError,
  MetalpriceApiProvider,
  sanitizeMarketErrorText,
  TwelveDataProvider,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Dispatcher } from "undici";
import {
  AUDIT_ACTIONS,
  audit,
  type AuditDb,
  type AuditResult,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import type { MarketProvidersMap } from "./quotes.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import {
  AuthFailedError,
  type Envelope,
  type KekKeyring,
  open,
  seal,
} from "./vault.js";
import { visibleScopes } from "./visibility.js";

export type MarketProviderId = MarketProviderIdDto;
export type MarketProviderTier = MarketProviderTierDto;

const SEALED_MARKET_CREDENTIAL_VERSION = 1 as const;
const MARKET_PROVIDER_TEST_TIMEOUT_MS = 8_000;
const MARKET_PROVIDER_TEST_RATE_WINDOW_MS = 60_000;
const MARKET_PROVIDER_TEST_MAX_PER_WINDOW = 5;
const DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 60;
const MAX_RATE_LIMIT_COOLDOWN_SECONDS = 300;

const ALLOWED_TIERS_BY_PROVIDER: Readonly<
  Record<MarketProviderId, readonly MarketProviderTier[]>
> = Object.freeze({
  coingecko: Object.freeze(["demo", "pro"] as const),
  twelvedata: Object.freeze(["free", "paid", "pro"] as const),
  metalpriceapi: Object.freeze(["free", "paid", "pro"] as const),
});

const DEFAULT_TIER_BY_PROVIDER: Readonly<
  Record<MarketProviderId, MarketProviderTier>
> = Object.freeze({
  coingecko: "demo",
  twelvedata: "free",
  metalpriceapi: "free",
});

interface MarketProviderCredentialDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "shared";
  readonly provider: MarketProviderId;
  readonly provider_tier: MarketProviderTier;
  readonly key_hint: string;
  readonly key_fingerprint: string;
  readonly secret_key_id: string;
  readonly secret_dek_version: number;
  readonly secret_nonce: Buffer;
  readonly secret_tag: Buffer;
  readonly secret_ciphertext: Buffer;
  readonly last_tested_at: Date | string | null;
  readonly last_test_ok: boolean | null;
  readonly revision: string;
}

interface MarketProviderStatusSummaryDbRow {
  readonly provider: MarketProviderId;
  readonly provider_tier: MarketProviderTier;
  readonly key_hint: string;
  readonly last_tested_at: Date | string | null;
  readonly last_test_ok: boolean | null;
}

interface SealedMarketCredentialV1 {
  readonly v: 1;
  readonly provider: MarketProviderId;
  readonly tier: MarketProviderTier;
  readonly apiKey: string;
}

export interface RegisterMarketProviderRoutesOptions {
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly dispatcher?: Dispatcher;
  readonly now?: () => Instant;
}

const inFlightProviderTests = new Map<
  string,
  Promise<TestMarketProviderResponseDto>
>();
const providerTestRateTimestamps = new Map<string, number[]>();
const providerTestCooldownUntilMs = new Map<string, number>();

export function clearMarketProviderTestState(): void {
  inFlightProviderTests.clear();
  providerTestRateTimestamps.clear();
  providerTestCooldownUntilMs.clear();
}

export function isEnvMarketKeyFallbackEnabled(): boolean {
  return (
    process.env.TRESORIUM_ALLOW_ENV_MARKET_KEYS?.trim().toLowerCase() === "true"
  );
}

export function computeMarketByokFingerprint(
  workspaceId: Id,
  provider: MarketProviderId,
  apiKey: string,
): string {
  return crypto
    .createHash("sha256")
    .update("tresorium:market_byok:v1:", "utf8")
    .update(workspaceId.trim().toLowerCase(), "utf8")
    .update(":", "utf8")
    .update(provider, "utf8")
    .update(":", "utf8")
    .update(apiKey.trim(), "utf8")
    .digest("hex");
}

export function maskMarketApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 4) {
    return "••••";
  }
  if (trimmed.length <= 8) {
    return `••••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

export function resolveProviderTierOrThrow(
  provider: MarketProviderId,
  tier?: MarketProviderTier,
): MarketProviderTier {
  const resolved = tier ?? DEFAULT_TIER_BY_PROVIDER[provider];
  const allowed = ALLOWED_TIERS_BY_PROVIDER[provider];
  if (!allowed.includes(resolved)) {
    throw new ValidationError(
      `Tier "${resolved}" is not valid for provider "${provider}"; allowed tiers: ${allowed.join(", ")}`,
      { code: "INVALID_PROVIDER_TIER" },
    );
  }
  return resolved;
}

function readEnvMarketCredential(
  provider: MarketProviderId,
): { readonly apiKey: string; readonly tier: MarketProviderTier } | null {
  if (!isEnvMarketKeyFallbackEnabled()) {
    return null;
  }

  let rawKey: string | undefined;
  let rawTier: string | undefined;
  switch (provider) {
    case "twelvedata":
      rawKey = process.env.TWELVEDATA_API_KEY?.trim();
      rawTier = process.env.TWELVEDATA_TIER?.trim().toLowerCase();
      break;
    case "coingecko":
      rawKey = process.env.COINGECKO_API_KEY?.trim();
      rawTier = process.env.COINGECKO_TIER?.trim().toLowerCase();
      break;
    case "metalpriceapi":
      rawKey =
        process.env.METALPRICEAPI_API_KEY?.trim() ||
        process.env.METALPRICE_API_KEY?.trim();
      rawTier = process.env.METALPRICEAPI_TIER?.trim().toLowerCase();
      break;
  }

  if (!rawKey) {
    return null;
  }
  const allowed = ALLOWED_TIERS_BY_PROVIDER[provider];
  const tier =
    rawTier && (allowed as readonly string[]).includes(rawTier)
      ? (rawTier as MarketProviderTier)
      : DEFAULT_TIER_BY_PROVIDER[provider];

  return { apiKey: rawKey, tier };
}

function marketKindToProviderId(kind: MarketKind): MarketProviderId | null {
  switch (kind) {
    case "equity":
      return "twelvedata";
    case "crypto":
      return "coingecko";
    case "metal":
      return "metalpriceapi";
    case "goldPL":
      return null;
  }
}

function toOptionalIsoInstant(value: Date | string | null): string | null {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

function encodeSealedMarketCredential(
  payload: SealedMarketCredentialV1,
): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
}

function decodeAndVerifySealedMarketCredential(
  bytes: Uint8Array,
  row: MarketProviderCredentialDbRow,
): SealedMarketCredentialV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (err) {
    throw new DomainError(
      "MARKET_CREDENTIAL_INTEGRITY_FAILED: Corrupted market provider credential payload",
      { statusCode: 500, code: "CREDENTIAL_INTEGRITY_ERROR", cause: err },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DomainError(
      "MARKET_CREDENTIAL_INTEGRITY_FAILED: Malformed market provider credential payload",
      { statusCode: 500, code: "CREDENTIAL_INTEGRITY_ERROR" },
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== SEALED_MARKET_CREDENTIAL_VERSION ||
    typeof obj.provider !== "string" ||
    obj.provider !== row.provider ||
    typeof obj.tier !== "string" ||
    obj.tier !== row.provider_tier ||
    typeof obj.apiKey !== "string" ||
    obj.apiKey.trim().length === 0
  ) {
    throw new DomainError(
      "MARKET_CREDENTIAL_INTEGRITY_FAILED: Decrypted market provider metadata does not match stored row",
      { statusCode: 500, code: "CREDENTIAL_INTEGRITY_ERROR" },
    );
  }

  const expectedFingerprint = computeMarketByokFingerprint(
    row.workspace_id,
    row.provider,
    obj.apiKey,
  );
  if (expectedFingerprint !== row.key_fingerprint) {
    throw new DomainError(
      "MARKET_CREDENTIAL_INTEGRITY_FAILED: Decrypted market provider key fingerprint mismatch",
      { statusCode: 500, code: "CREDENTIAL_INTEGRITY_ERROR" },
    );
  }

  return {
    v: 1,
    provider: row.provider,
    tier: row.provider_tier,
    apiKey: obj.apiKey.trim(),
  };
}

async function acquireMarketProviderAdvisoryLock(
  tx: Tx,
  workspaceId: Id,
  provider: MarketProviderId,
): Promise<void> {
  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:market_provider:' || $1::uuid::text || ':' || $2::text, 0)
     )`,
    [workspaceId, provider],
  );
}

async function resolveSharedScopeInTx(tx: Tx): Promise<Scope> {
  const scopeIds = await visibleScopes(tx, "ours");
  if (scopeIds.length === 0) {
    throw new ForbiddenError(
      "Workspace shared scope is not accessible in active context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  const res = await tx.client.query<{
    id: string;
    workspace_id: string;
    owner_user_id: string;
    visibility: "shared";
  }>(
    `SELECT id, workspace_id, owner_user_id, visibility
     FROM public.scopes
     WHERE id = ANY($1::uuid[])
       AND visibility = 'shared'
     ORDER BY id ASC
     LIMIT 1`,
    [scopeIds],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError(
      "Workspace shared scope is not accessible in active context",
      { code: "FORBIDDEN_SCOPE" },
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: "shared",
  };
}

async function loadAndOpenVaultCredentialInTx(
  tx: Tx,
  provider: MarketProviderId,
  keyring?: KekKeyring,
): Promise<{
  readonly row: MarketProviderCredentialDbRow;
  readonly credential: SealedMarketCredentialV1;
} | null> {
  const res = await tx.client.query<MarketProviderCredentialDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            provider, provider_tier, key_hint, key_fingerprint,
            secret_key_id, secret_dek_version,
            secret_nonce, secret_tag, secret_ciphertext,
            last_tested_at, last_test_ok, revision::text AS revision
     FROM public.market_provider_credentials
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND provider = $1::text
       AND visibility = 'shared'
     LIMIT 1`,
    [provider],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }

  const sharedScope: Scope = {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: "shared",
  };
  const envelope: Envelope = {
    keyId: row.secret_key_id,
    version: Number(row.secret_dek_version),
    nonce: new Uint8Array(row.secret_nonce),
    tag: new Uint8Array(row.secret_tag),
    ciphertext: new Uint8Array(row.secret_ciphertext),
  };

  let plaintext: Uint8Array;
  try {
    plaintext = await open(tx, sharedScope, row.id, envelope, {
      ...(keyring ? { keyring } : {}),
    });
  } catch (err) {
    if (err instanceof AuthFailedError) {
      throw new DomainError(
        "MARKET_CREDENTIAL_INTEGRITY_FAILED: Stored market provider envelope failed authentication",
        { statusCode: 500, code: "CREDENTIAL_INTEGRITY_ERROR", cause: err },
      );
    }
    throw err;
  }

  const credential = decodeAndVerifySealedMarketCredential(plaintext, row);
  return { row, credential };
}

function buildMarketProviderInstance(params: {
  readonly providerId: MarketProviderId;
  readonly apiKey?: string;
  readonly tier?: MarketProviderTier;
  readonly licenseTier?: string;
  readonly dispatcher?: Dispatcher;
  readonly timeoutMs?: number;
  readonly now?: () => Instant;
}): PriceProvider {
  const common = {
    ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
    ...(params.licenseTier !== undefined
      ? { licenseTier: params.licenseTier }
      : {}),
    ...(params.dispatcher ? { dispatcher: params.dispatcher } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.now ? { now: params.now } : {}),
    requireApiKey: true,
  };

  switch (params.providerId) {
    case "twelvedata":
      return new TwelveDataProvider({
        ...common,
        delayedSeconds: params.tier === "paid" || params.tier === "pro" ? 0 : 900,
      });
    case "coingecko": {
      const cgTier: CoinGeckoTier = params.tier === "pro" ? "pro" : "demo";
      return new CoinGeckoProvider({
        ...common,
        tier: cgTier,
      });
    }
    case "metalpriceapi": {
      const paid = params.tier === "paid" || params.tier === "pro";
      return new MetalpriceApiProvider({
        ...common,
        delayedSeconds: paid ? 60 : 3600,
        commercialUseAllowed: paid,
      });
    }
  }
}

export async function getConfiguredMarketProvidersInTx(
  tx: Tx,
): Promise<MarketProviderId[]> {
  const configured = new Set<MarketProviderId>();
  for (const providerId of MARKET_PROVIDER_IDS) {
    if (readEnvMarketCredential(providerId) !== null) {
      configured.add(providerId);
    }
  }
  const res = await tx.client.query<MarketProviderStatusSummaryDbRow>(
    "SELECT provider, provider_tier, key_hint, last_tested_at, last_test_ok FROM app_rls.get_market_provider_status_summary()",
  );
  for (const row of res.rows) {
    configured.add(row.provider);
  }
  return MARKET_PROVIDER_IDS.filter((id) => configured.has(id));
}

export async function hasWorkspaceMarketCredentialsInTx(
  tx: Tx,
): Promise<boolean> {
  const providers = await getConfiguredMarketProvidersInTx(tx);
  return providers.length > 0;
}

export async function resolveWorkspaceMarketProvider(params: {
  readonly kind: MarketKind;
  readonly runScoped: ScopedRunner;
  readonly ctx: Ctx;
  readonly quoteScope: Scope;
  readonly keyring?: KekKeyring;
  readonly injectedProviders?: MarketProvidersMap;
  readonly dispatcher?: Dispatcher;
  readonly timeoutMs?: number;
  readonly now?: () => Instant;
}): Promise<{
  readonly provider: PriceProvider;
  readonly byok?: ByokQuoteContext;
  readonly source: "injected" | "vault" | "env" | "default";
}> {
  const injected = params.injectedProviders?.[params.kind];
  if (injected) {
    return {
      provider: injected,
      source: "injected",
    };
  }

  const providerId = marketKindToProviderId(params.kind);
  if (providerId === null) {
    return {
      provider: market("goldPL", {
        ...(params.dispatcher ? { dispatcher: params.dispatcher } : {}),
        ...(params.timeoutMs !== undefined
          ? { timeoutMs: params.timeoutMs }
          : {}),
        ...(params.now ? { now: params.now } : {}),
      }),
      source: "default",
    };
  }

  // Viewers NEVER access credential rows or trigger live BYOK fetches
  if (params.ctx.role === "viewer") {
    return {
      provider: buildMarketProviderInstance({
        providerId,
        dispatcher: params.dispatcher,
        ...(params.timeoutMs !== undefined
          ? { timeoutMs: params.timeoutMs }
          : {}),
        now: params.now,
      }),
      source: "default",
    };
  }

  // Open credential strictly inside workspace shared scope; commit & release DB tx BEFORE returning!
  const vaultOpened = await params.runScoped(
    async (tx) =>
      await loadAndOpenVaultCredentialInTx(tx, providerId, params.keyring),
  );

  if (vaultOpened) {
    const provider = buildMarketProviderInstance({
      providerId,
      apiKey: vaultOpened.credential.apiKey,
      tier: vaultOpened.credential.tier,
      licenseTier: "byok",
      dispatcher: params.dispatcher,
      ...(params.timeoutMs !== undefined
        ? { timeoutMs: params.timeoutMs }
        : {}),
      now: params.now,
    });
    return {
      provider,
      byok: {
        scope: params.quoteScope,
        runScoped: params.runScoped,
        keyFingerprint: vaultOpened.row.key_fingerprint,
        licenseTier: "byok",
      },
      source: "vault",
    };
  }

  const envCred = readEnvMarketCredential(providerId);
  if (envCred) {
    const keyFingerprint = computeMarketByokFingerprint(
      params.ctx.workspace_id,
      providerId,
      envCred.apiKey,
    );
    const provider = buildMarketProviderInstance({
      providerId,
      apiKey: envCred.apiKey,
      tier: envCred.tier,
      licenseTier: "byok",
      dispatcher: params.dispatcher,
      ...(params.timeoutMs !== undefined
        ? { timeoutMs: params.timeoutMs }
        : {}),
      now: params.now,
    });
    return {
      provider,
      byok: {
        scope: params.quoteScope,
        runScoped: params.runScoped,
        keyFingerprint,
        licenseTier: "byok",
      },
      source: "env",
    };
  }

  return {
    provider: buildMarketProviderInstance({
      providerId,
      dispatcher: params.dispatcher,
      ...(params.timeoutMs !== undefined
        ? { timeoutMs: params.timeoutMs }
        : {}),
      now: params.now,
    }),
    source: "default",
  };
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function getAuditMeta(request: FastifyRequest): {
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

function scheduleMarketProviderAudit(
  tx: Tx,
  target: { readonly auditDb?: AuditDb; readonly auditEnabled: boolean },
  event: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope: Scope;
    readonly ip: string | null;
    readonly userAgent: string | null;
    readonly at: Instant;
  },
): void {
  if (!target.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    await audit(
      {
        actor: event.actor,
        action: event.action,
        result: event.result,
        ip: event.ip,
        userAgent: event.userAgent,
        at: event.at,
        scope: event.scope,
      },
      target.auditDb ? { db: target.auditDb } : {},
    );
  });
}

async function emitMarketProviderAudit(
  target: { readonly auditDb?: AuditDb; readonly auditEnabled: boolean },
  event: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope: Scope | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
    readonly at: Instant;
  },
): Promise<void> {
  if (!target.auditEnabled) return;
  await audit(
    {
      actor: event.actor,
      action: event.action,
      result: event.result,
      ip: event.ip,
      userAgent: event.userAgent,
      at: event.at,
      ...(event.scope ? { scope: event.scope } : {}),
    },
    target.auditDb ? { db: target.auditDb } : {},
  );
}

function buildStatusForProvider(params: {
  readonly provider: MarketProviderId;
  readonly summaryRow?: MarketProviderStatusSummaryDbRow;
  readonly canConfigure: boolean;
}): MarketProviderStatusDto {
  if (params.summaryRow) {
    return {
      provider: params.provider,
      configured: true,
      source: "vault",
      tier: params.summaryRow.provider_tier,
      keyHint: params.summaryRow.key_hint,
      lastTestedAt: toOptionalIsoInstant(params.summaryRow.last_tested_at),
      lastTestOk: params.summaryRow.last_test_ok,
      canConfigure: params.canConfigure,
    };
  }

  const envCred = readEnvMarketCredential(params.provider);
  if (envCred) {
    return {
      provider: params.provider,
      configured: true,
      source: "env",
      tier: envCred.tier,
      keyHint: maskMarketApiKey(envCred.apiKey),
      lastTestedAt: null,
      lastTestOk: null,
      canConfigure: params.canConfigure,
    };
  }

  return {
    provider: params.provider,
    configured: false,
    source: "none",
    tier: null,
    keyHint: null,
    lastTestedAt: null,
    lastTestOk: null,
    canConfigure: params.canConfigure,
  };
}

function probeTargetForProvider(provider: MarketProviderId): {
  readonly instrument: string;
  readonly currency: "USD";
} {
  switch (provider) {
    case "coingecko":
      return { instrument: "crypto:bitcoin", currency: "USD" };
    case "twelvedata":
      return { instrument: "equity:XNAS:AAPL", currency: "USD" };
    case "metalpriceapi":
      return { instrument: "metal:XAU", currency: "USD" };
  }
}

export function registerMarketProviderRoutes(
  app: FastifyInstance,
  options: RegisterMarketProviderRoutesOptions = {},
): void {
  const auditTarget = {
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled ?? Boolean(options.auditDb),
  };
  const now = options.now ?? (() => new Date().toISOString());

  // 1. GET /api/v1/market-providers (non-secret status summary safe for owner, member, and viewer)
  registerV1Route<unknown, unknown, unknown, GetMarketProvidersResponseDto>(
    app,
    {
      method: "GET",
      path: "/market-providers",
      scope: "read:accounts",
      summary:
        "List workspace BYOK market data provider configuration status without exposing secret keys",
      tags: ["investments"],
      responseSchema: GetMarketProvidersResponseSchema,
      handler: async ({ ctx, withScope: runScoped }) => {
        const canConfigure = ctx.role === "owner";
        const summaryRows = await runScoped(async (tx) => {
          const res = await tx.client.query<MarketProviderStatusSummaryDbRow>(
            `SELECT provider, provider_tier, key_hint, last_tested_at, last_test_ok
             FROM app_rls.get_market_provider_status_summary()`,
          );
          return res.rows;
        });

        const byProvider = new Map<
          MarketProviderId,
          MarketProviderStatusSummaryDbRow
        >();
        for (const row of summaryRows) {
          byProvider.set(row.provider, row);
        }

        const providers: MarketProviderStatusDto[] = MARKET_PROVIDER_IDS.map(
          (provider) =>
            buildStatusForProvider({
              provider,
              summaryRow: byProvider.get(provider),
              canConfigure,
            }),
        );

        return {
          statusCode: 200,
          body: {
            providers,
            canConfigure,
          },
        };
      },
    },
  );

  // 2. PUT /api/v1/market-providers/:provider (owner-only, preserves recordId, re-seals with current shared DEK)
  registerV1Route<
    MarketProviderParamsDto,
    unknown,
    PutMarketProviderBodyDto,
    MarketProviderStatusDto
  >(app, {
    method: "PUT",
    path: "/market-providers/:provider",
    scope: "admin:workspace",
    summary:
      "Store or rotate a workspace BYOK market data provider API key sealed under the shared DEK (owner-only)",
    tags: ["investments"],
    paramsSchema: MarketProviderParamsSchema,
    bodySchema: PutMarketProviderBodySchema,
    responseSchema: MarketProviderStatusDtoSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const provider = params.provider;
      const tier = resolveProviderTierOrThrow(provider, body.tier);
      const apiKey = body.apiKey.trim();
      const keyHint = maskMarketApiKey(apiKey);
      const keyFingerprint = computeMarketByokFingerprint(
        ctx.workspace_id,
        provider,
        apiKey,
      );

      const sharedScope = await resolveSharedScopeInTx(tx!);
      await acquireMarketProviderAdvisoryLock(
        tx!,
        sharedScope.workspace_id,
        provider,
      );
      const existingRes = await tx!.client.query<{ id: string }>(
        `SELECT id
         FROM public.market_provider_credentials
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND provider = $1::text
           AND visibility = 'shared'
         FOR UPDATE`,
        [provider],
      );
      const existing = existingRes.rows[0] ?? null;
      const recordId = existing?.id ?? crypto.randomUUID();

      const envelope = await seal(
        tx!,
        sharedScope,
        recordId,
        encodeSealedMarketCredential({
          v: SEALED_MARKET_CREDENTIAL_VERSION,
          provider,
          tier,
          apiKey,
        }),
        options.keyring ? { keyring: options.keyring } : {},
      );

      if (existing) {
        await tx!.client.query(
          `UPDATE public.market_provider_credentials
           SET provider_tier = $2::text,
               key_hint = $3::text,
               key_fingerprint = $4::text,
               secret_key_id = $5::uuid,
               secret_dek_version = $6::integer,
               secret_nonce = $7::bytea,
               secret_tag = $8::bytea,
               secret_ciphertext = $9::bytea,
               configured_by_user_id = $10::uuid,
               last_tested_at = NULL,
               last_test_ok = NULL,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid`,
          [
            recordId,
            tier,
            keyHint,
            keyFingerprint,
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
          `INSERT INTO public.market_provider_credentials (
             id, workspace_id, scope_id, owner_user_id, visibility,
             provider, provider_tier, key_hint, key_fingerprint,
             secret_key_id, secret_dek_version,
             secret_nonce, secret_tag, secret_ciphertext,
             configured_by_user_id
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
             $5::text, $6::text, $7::text, $8::text,
             $9::uuid, $10::integer,
             $11::bytea, $12::bytea, $13::bytea,
             $14::uuid
           )`,
          [
            recordId,
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            provider,
            tier,
            keyHint,
            keyFingerprint,
            envelope.keyId,
            envelope.version,
            Buffer.from(envelope.nonce),
            Buffer.from(envelope.tag),
            Buffer.from(envelope.ciphertext),
            ctx.user_id,
          ],
        );
      }

      const cooldownKey = `${ctx.workspace_id}:${provider}`;
      registerAfterCommit(tx!, () => {
        providerTestCooldownUntilMs.delete(cooldownKey);
      });

      const meta = getAuditMeta(request);
      scheduleMarketProviderAudit(tx!, auditTarget, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.MARKET_PROVIDER_CONFIGURE,
        result: "success",
        scope: sharedScope,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
        at: now(),
      });

      return {
        statusCode: 200,
        body: {
          provider,
          configured: true,
          source: "vault",
          tier,
          keyHint,
          lastTestedAt: null,
          lastTestOk: null,
          canConfigure: true,
        },
      };
    },
  });

  // 3. DELETE /api/v1/market-providers/:provider (owner-only, preserves cached byok_market_quotes)
  registerV1Route<
    MarketProviderParamsDto,
    unknown,
    unknown,
    MarketProviderStatusDto
  >(app, {
    method: "DELETE",
    path: "/market-providers/:provider",
    scope: "admin:workspace",
    summary:
      "Remove a workspace BYOK market data provider API key while preserving cached BYOK quotes (owner-only)",
    tags: ["investments"],
    paramsSchema: MarketProviderParamsSchema,
    responseSchema: MarketProviderStatusDtoSchema,
    handler: async ({ request, ctx, params, tx }) => {
      const provider = params.provider;
      const sharedScope = await resolveSharedScopeInTx(tx!);
      await acquireMarketProviderAdvisoryLock(
        tx!,
        sharedScope.workspace_id,
        provider,
      );

      await tx!.client.query(
        `DELETE FROM public.market_provider_credentials
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND provider = $1::text
           AND visibility = 'shared'`,
        [provider],
      );

      const cooldownKey = `${ctx.workspace_id}:${provider}`;
      registerAfterCommit(tx!, () => {
        providerTestCooldownUntilMs.delete(cooldownKey);
      });

      const meta = getAuditMeta(request);
      scheduleMarketProviderAudit(tx!, auditTarget, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.MARKET_PROVIDER_DELETE,
        result: "success",
        scope: sharedScope,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
        at: now(),
      });

      return {
        statusCode: 200,
        body: buildStatusForProvider({
          provider,
          canConfigure: true,
        }),
      };
    },
  });

  // 4. POST /api/v1/market-providers/:provider/test (owner-only, non-transactional probe, coalesced, rate-limited, 429 cooldown)
  registerV1Route<
    MarketProviderParamsDto,
    unknown,
    TestMarketProviderBodyDto,
    TestMarketProviderResponseDto
  >(app, {
    method: "POST",
    path: "/market-providers/:provider/test",
    scope: "admin:workspace",
    idempotent: false,
    summary:
      "Run a rate-limited non-transactional connectivity probe for a saved or candidate BYOK market provider API key (owner-only)",
    tags: ["investments"],
    paramsSchema: MarketProviderParamsSchema,
    bodySchema: TestMarketProviderBodySchema,
    responseSchema: TestMarketProviderResponseSchema,
    handler: async ({ request, ctx, params, body, withScope: runScoped }) => {
      const provider = params.provider;
      const meta = getAuditMeta(request);

      // Phase 1: short-lived scoped DB read to load/verify stored credential (commits & releases BEFORE any HTTP!)
      const preRead = await runScoped(async (tx) => {
        const sharedScope = await resolveSharedScopeInTx(tx);
        if (body.apiKey !== undefined) {
          const tier = resolveProviderTierOrThrow(provider, body.tier);
          const apiKey = body.apiKey.trim();
          return {
            sharedScope,
            configured: true as const,
            apiKey,
            tier,
            keyFingerprint: computeMarketByokFingerprint(
              ctx.workspace_id,
              provider,
              apiKey,
            ),
            usedVaultCredential: false,
            recordId: null as Id | null,
            recordRevision: null as string | null,
          };
        }

        const opened = await loadAndOpenVaultCredentialInTx(
          tx,
          provider,
          options.keyring,
        );
        if (opened) {
          const tier = resolveProviderTierOrThrow(
            provider,
            body.tier ?? opened.credential.tier,
          );
          const matchesStoredTier =
            body.tier === undefined || body.tier === opened.credential.tier;
          return {
            sharedScope,
            configured: true as const,
            apiKey: opened.credential.apiKey,
            tier,
            keyFingerprint: opened.row.key_fingerprint,
            usedVaultCredential: matchesStoredTier,
            recordId: matchesStoredTier ? (opened.row.id as Id) : null,
            recordRevision: matchesStoredTier ? opened.row.revision : null,
          };
        }

        const envCred = readEnvMarketCredential(provider);
        if (envCred) {
          const tier = resolveProviderTierOrThrow(
            provider,
            body.tier ?? envCred.tier,
          );
          return {
            sharedScope,
            configured: true as const,
            apiKey: envCred.apiKey,
            tier,
            keyFingerprint: computeMarketByokFingerprint(
              ctx.workspace_id,
              provider,
              envCred.apiKey,
            ),
            usedVaultCredential: false,
            recordId: null as Id | null,
            recordRevision: null as string | null,
          };
        }

        return {
          sharedScope,
          configured: false as const,
          tier: body.tier ? resolveProviderTierOrThrow(provider, body.tier) : null,
        };
      });

      if (!preRead.configured) {
        const testedAt = now();
        await emitMarketProviderAudit(auditTarget, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.MARKET_PROVIDER_TEST,
          result: "error",
          scope: preRead.sharedScope,
          ip: meta.auditIp,
          userAgent: meta.auditUserAgent,
          at: testedAt,
        });
        return {
          statusCode: 200,
          body: {
            provider,
            tier: preRead.tier,
            ok: false,
            testedAt,
            latencyMs: 0,
            errorCode: "NOT_CONFIGURED",
            errorMessage: "No API key configured for this market data provider",
            retryAfterSeconds: null,
            sampleInstrument: null,
            sampleCurrency: null,
            samplePriceDecimal: null,
          },
        };
      }

      const rateKey = `${ctx.workspace_id}:${provider}`;
      const coalesceKey = `${ctx.workspace_id}:${provider}:${preRead.tier}:${preRead.keyFingerprint}`;

      // Join identical in-flight probe BEFORE consuming another rate-limit token!
      const existingInFlight = inFlightProviderTests.get(coalesceKey);
      if (existingInFlight) {
        const result = await existingInFlight;
        return {
          statusCode: 200,
          body: result,
        };
      }

      const wallNowMs = Date.now();
      const cooldownUntil = providerTestCooldownUntilMs.get(rateKey) ?? 0;
      if (cooldownUntil > wallNowMs) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((cooldownUntil - wallNowMs) / 1000),
        );
        const testedAt = now();
        await emitMarketProviderAudit(auditTarget, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.MARKET_PROVIDER_TEST,
          result: "denied",
          scope: preRead.sharedScope,
          ip: meta.auditIp,
          userAgent: meta.auditUserAgent,
          at: testedAt,
        });
        return {
          statusCode: 200,
          body: {
            provider,
            tier: preRead.tier,
            ok: false,
            testedAt,
            latencyMs: 0,
            errorCode: "RATE_LIMITED",
            errorMessage: "Provider test cooldown is active after rate limit",
            retryAfterSeconds,
            sampleInstrument: null,
            sampleCurrency: null,
            samplePriceDecimal: null,
          },
        };
      }

      const windowStart = wallNowMs - MARKET_PROVIDER_TEST_RATE_WINDOW_MS;
      const recentCalls = (providerTestRateTimestamps.get(rateKey) ?? []).filter(
        (ts) => ts > windowStart,
      );
      if (recentCalls.length >= MARKET_PROVIDER_TEST_MAX_PER_WINDOW) {
        const oldestMs = recentCalls[0] ?? wallNowMs;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil(
            (oldestMs + MARKET_PROVIDER_TEST_RATE_WINDOW_MS - wallNowMs) / 1000,
          ),
        );
        const testedAt = now();
        providerTestRateTimestamps.set(rateKey, recentCalls);
        await emitMarketProviderAudit(auditTarget, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.MARKET_PROVIDER_TEST,
          result: "denied",
          scope: preRead.sharedScope,
          ip: meta.auditIp,
          userAgent: meta.auditUserAgent,
          at: testedAt,
        });
        return {
          statusCode: 200,
          body: {
            provider,
            tier: preRead.tier,
            ok: false,
            testedAt,
            latencyMs: 0,
            errorCode: "RATE_LIMITED",
            errorMessage:
              "Too many provider connection tests in the last minute; retry shortly",
            retryAfterSeconds,
            sampleInstrument: null,
            sampleCurrency: null,
            samplePriceDecimal: null,
          },
        };
      }
      recentCalls.push(wallNowMs);
      providerTestRateTimestamps.set(rateKey, recentCalls);

      // Phase 2: Outbound HTTP probe strictly outside any DB transaction!
      const probePromise = (async (): Promise<TestMarketProviderResponseDto> => {
        const startMs = Date.now();
        const testedAt = now();
        const target = probeTargetForProvider(provider);
        const adapter = buildMarketProviderInstance({
          providerId: provider,
          apiKey: preRead.apiKey,
          tier: preRead.tier,
          licenseTier: "byok",
          dispatcher: options.dispatcher,
          timeoutMs: MARKET_PROVIDER_TEST_TIMEOUT_MS,
          now,
        });

        let resultDto: TestMarketProviderResponseDto;
        try {
          const quote = await adapter.spot(target.instrument, target.currency);
          const latencyMs = Math.max(0, Date.now() - startMs);
          resultDto = {
            provider,
            tier: preRead.tier,
            ok: true,
            testedAt,
            latencyMs,
            errorCode: null,
            errorMessage: null,
            retryAfterSeconds: null,
            sampleInstrument: quote.instrument,
            sampleCurrency: quote.currency,
            samplePriceDecimal: formatRatioDecimal(quote.value),
          };
        } catch (err) {
          const latencyMs = Math.max(0, Date.now() - startMs);
          const safeMsg = sanitizeMarketErrorText(err, 256, [preRead.apiKey]);
          if (err instanceof MarketRateLimitError) {
            const retryAfterSeconds = Math.max(
              1,
              Math.min(
                MAX_RATE_LIMIT_COOLDOWN_SECONDS,
                err.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
              ),
            );
            providerTestCooldownUntilMs.set(
              rateKey,
              Date.now() + retryAfterSeconds * 1000,
            );
            resultDto = {
              provider,
              tier: preRead.tier,
              ok: false,
              testedAt,
              latencyMs,
              errorCode: "RATE_LIMITED",
              errorMessage: safeMsg,
              retryAfterSeconds,
              sampleInstrument: null,
              sampleCurrency: null,
              samplePriceDecimal: null,
            };
          } else if (err instanceof MarketEntitlementError) {
            resultDto = {
              provider,
              tier: preRead.tier,
              ok: false,
              testedAt,
              latencyMs,
              errorCode:
                err.httpStatus === 401 ? "INVALID_API_KEY" : "ENTITLEMENT_DENIED",
              errorMessage: safeMsg,
              retryAfterSeconds: null,
              sampleInstrument: null,
              sampleCurrency: null,
              samplePriceDecimal: null,
            };
          } else if (err instanceof MarketTimeoutError) {
            resultDto = {
              provider,
              tier: preRead.tier,
              ok: false,
              testedAt,
              latencyMs,
              errorCode: "TIMEOUT",
              errorMessage: safeMsg,
              retryAfterSeconds: null,
              sampleInstrument: null,
              sampleCurrency: null,
              samplePriceDecimal: null,
            };
          } else {
            resultDto = {
              provider,
              tier: preRead.tier,
              ok: false,
              testedAt,
              latencyMs,
              errorCode: "PROVIDER_ERROR",
              errorMessage: safeMsg,
              retryAfterSeconds: null,
              sampleInstrument: null,
              sampleCurrency: null,
              samplePriceDecimal: null,
            };
          }
        }

        // Phase 3: Post-HTTP short scoped update of last_tested_at / last_test_ok for vault credentials
        if (
          preRead.usedVaultCredential &&
          preRead.recordId &&
          preRead.recordRevision !== null
        ) {
          await runScoped(async (tx) => {
            await tx.client.query(
              `UPDATE public.market_provider_credentials
               SET last_tested_at = $2::timestamptz,
                   last_test_ok = $3::boolean,
                   configured_by_user_id = $7::uuid,
                   updated_at = now(),
                   revision = revision + 1
               WHERE id = $1::uuid
                 AND key_fingerprint = $4::text
                 AND provider_tier = $5::text
                 AND revision = $6::bigint`,
              [
                preRead.recordId,
                resultDto.testedAt,
                resultDto.ok,
                preRead.keyFingerprint,
                preRead.tier,
                preRead.recordRevision,
                ctx.user_id,
              ],
            );
          }).catch(() => undefined);
        }

        await emitMarketProviderAudit(auditTarget, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.MARKET_PROVIDER_TEST,
          result: resultDto.ok ? "success" : "error",
          scope: preRead.sharedScope,
          ip: meta.auditIp,
          userAgent: meta.auditUserAgent,
          at: resultDto.testedAt,
        });

        return resultDto;
      })();

      inFlightProviderTests.set(coalesceKey, probePromise);
      try {
        const result = await probePromise;
        return {
          statusCode: 200,
          body: result,
        };
      } finally {
        if (inFlightProviderTests.get(coalesceKey) === probePromise) {
          inFlightProviderTests.delete(coalesceKey);
        }
      }
    },
  });
}
