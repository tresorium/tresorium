import {
  AiProposalIdParamsSchema,
  type AiProposalResponseDto,
  AiProposalResponseSchema,
  type ApproveAiProposalResponseDto,
  ApproveAiProposalResponseSchema,
  PostRefreshFreeValuationsBodySchema,
  type PostTresoCommandBodyDto,
  PostTresoCommandBodySchema,
  type PostTresoCommandResponseDto,
  PostTresoCommandResponseSchema,
  type PostTresoProposalBodyDto,
  PostTresoProposalBodySchema,
  type PostTresoReportBodyDto,
  PostTresoReportBodySchema,
  type PostTresoReportResponseDto,
  PostTresoReportResponseSchema,
  TresoReportToolNameParamsSchema,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  assertNoCardSecretsInText,
  assertNoForbiddenCardKeys,
  type BankRow,
  type Ctx,
  type Day,
  ForbiddenError,
  type Id,
  inferCryptoAssetDefaults,
  type Instant,
  isReadonlyAiToolName,
  isRegisteredProposalKind,
  normalizeCurrency,
  NotFoundError,
  parseTresoLocalCommand,
  type ReadonlyAiToolName,
  type SupportedCurrency,
  ValidationError,
  type View,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import { classify, loadActiveScopeRules } from "@tresorium/core/rules";
import type { ScopeDb, Tx } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { TooManyRequestsError } from "../access.js";
import { getTodayInTimeZone } from "../accounts.js";
import { executeReadonlyAiTool } from "../assistant.js";
import {
  type AuditDb,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import type { AiFetchOptions } from "../documents/aiTransport.js";
import type { LocalAiAdapterProfile } from "../documents/extract.js";
import type { DocumentStorageBackend } from "../documents/store.js";
import type { MarketProvidersMap } from "../quotes.js";
import {
  assertReportToolAvailable,
  availableReportTools,
  REPORT_TOOL_ACCEPTS_VIEW,
} from "../reportTools.js";
import { registerV1Route } from "../routes.js";
import type { KekKeyring } from "../vault.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  visibleScopes,
} from "../visibility.js";
import {
  applyThreePhaseRefreshProposal,
  createPendingActionProposal,
} from "./actionRegistry.js";
import { registerReceiptStageRoute } from "./receiptStage.js";

// =============================================================================
// 1. Per-User In-Memory Sliding-Window Rate Limiter (OWASP ASI02)
// =============================================================================

export type TresoRateLimitBucketName = "command" | "receipt_stage";

export interface TresoRateLimitBucketConfig {
  readonly max: number;
  readonly windowMs: number;
}

export interface TresoRateLimitConfig {
  readonly command?: TresoRateLimitBucketConfig | false;
  readonly receiptStage?: TresoRateLimitBucketConfig | false;
}

export const DEFAULT_TRESO_COMMAND_RATE_LIMIT: TresoRateLimitBucketConfig = {
  max: 60,
  windowMs: 60_000,
};

export const DEFAULT_TRESO_RECEIPT_STAGE_RATE_LIMIT: TresoRateLimitBucketConfig = {
  max: 20,
  windowMs: 60_000,
};

const MAX_RATE_LIMIT_BUCKETS = 10_000;
const slidingWindowHits = new Map<string, number[]>();
let testRateLimitOverrides: TresoRateLimitConfig | null = null;

export function resetTresoRateLimitState(): void {
  slidingWindowHits.clear();
}

export function setTresoRateLimitOverridesForTest(
  overrides: TresoRateLimitConfig | null,
): void {
  testRateLimitOverrides = overrides;
}

function resolveBucketConfig(
  bucket: TresoRateLimitBucketName,
  routeConfig?: TresoRateLimitConfig,
): TresoRateLimitBucketConfig | false {
  const overrideVal =
    bucket === "command"
      ? testRateLimitOverrides?.command
      : testRateLimitOverrides?.receiptStage;
  if (overrideVal !== undefined) {
    return overrideVal;
  }
  const routeVal =
    bucket === "command" ? routeConfig?.command : routeConfig?.receiptStage;
  if (routeVal !== undefined) {
    return routeVal;
  }
  return bucket === "command"
    ? DEFAULT_TRESO_COMMAND_RATE_LIMIT
    : DEFAULT_TRESO_RECEIPT_STAGE_RATE_LIMIT;
}

function pruneStaleBuckets(nowMs: number, maxWindowMs: number): void {
  if (slidingWindowHits.size < MAX_RATE_LIMIT_BUCKETS) return;
  const cutoff = nowMs - maxWindowMs;
  for (const [key, timestamps] of slidingWindowHits) {
    if (timestamps.length === 0 || timestamps[timestamps.length - 1]! <= cutoff) {
      slidingWindowHits.delete(key);
    }
  }
}

export function enforceTresoRateLimit(
  ctx: Ctx,
  bucket: TresoRateLimitBucketName,
  routeConfig?: TresoRateLimitConfig,
  nowMs = Date.now(),
): void {
  const config = resolveBucketConfig(bucket, routeConfig);
  if (config === false) return;

  const max = Math.max(1, Math.trunc(config.max));
  const windowMs = Math.max(1_000, Math.trunc(config.windowMs));
  pruneStaleBuckets(nowMs, windowMs);

  const key = `${bucket}:${ctx.workspace_id}:${ctx.user_id}`;
  const cutoff = nowMs - windowMs;
  const existing = slidingWindowHits.get(key) ?? [];
  const active = existing.filter((ts) => ts > cutoff);

  if (active.length >= max) {
    slidingWindowHits.set(key, active);
    const oldest = active[0] ?? nowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000),
    );
    throw new TooManyRequestsError(
      "Treso rate limit exceeded. Please try again later.",
      { retryAfterSeconds },
    );
  }

  active.push(nowMs);
  slidingWindowHits.set(key, active);
}

// =============================================================================
// 2. Shared Helpers (Workspace Meta, Entity Lookup, Audit & Card-Secret Guard)
// =============================================================================

export interface RegisterTresoRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly documentBufferDir?: string;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly now?: () => Instant;
  readonly localAiOrigin?: string;
  readonly localAiProfile?: LocalAiAdapterProfile;
  readonly aiFetchOptions?: Partial<
    Pick<
      AiFetchOptions,
      "dnsLookup" | "tlsCa" | "testDialOverride" | "connectTlsSocket" | "timeoutMs"
    >
  >;
  readonly rateLimits?: TresoRateLimitConfig;
}

interface WorkspaceCommandMeta {
  readonly kind: WorkspaceKind;
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}

interface VisibleAccountCandidate {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: string;
  readonly currency: string;
}

interface VisibleCategoryCandidate {
  readonly id: string;
  readonly scope_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: "expense" | "income" | "transfer";
}

function foldLookup(input: string): string {
  return input
    .toLowerCase()
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

function assertNoCardSecretsDeep(
  value: unknown,
  fieldPath = "args",
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    assertNoCardSecretsInText(value, fieldPath);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoCardSecretsDeep(value[i], `${fieldPath}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoCardSecretsDeep(v, `${fieldPath}.${k}`, depth + 1);
    }
  }
}

function assertWriterCtx(ctx: Ctx, actionDescription: string): void {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(`Viewers cannot ${actionDescription}`, {
      code: "FORBIDDEN",
    });
  }
}

async function loadWorkspaceCommandMeta(tx: Tx): Promise<WorkspaceCommandMeta> {
  const res = await tx.client.query<{
    kind: WorkspaceKind;
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT kind, base_currency, timezone, country
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    kind: row.kind,
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone,
    country: row.country,
  };
}

async function loadVisibleActiveAccounts(
  tx: Tx,
  scopeIds: readonly Id[],
  scopeVisibility?: Visibility,
): Promise<VisibleAccountCandidate[]> {
  if (scopeIds.length === 0) return [];
  const res = await tx.client.query<VisibleAccountCandidate>(
    `SELECT id, workspace_id, scope_id, visibility, name, kind, currency
     FROM public.accounts
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND ($2::text IS NULL OR visibility = $2::text)
     ORDER BY
       CASE kind
         WHEN 'checking' THEN 0
         WHEN 'cash' THEN 1
         WHEN 'credit_card' THEN 2
         WHEN 'savings' THEN 3
         ELSE 4
       END ASC,
       created_at ASC,
       id ASC`,
    [[...scopeIds], scopeVisibility ?? null],
  );
  return res.rows;
}

async function loadVisibleActiveCategories(
  tx: Tx,
  scopeIds: readonly Id[],
  kind: "expense" | "income",
  scopeVisibility?: Visibility,
): Promise<VisibleCategoryCandidate[]> {
  if (scopeIds.length === 0) return [];
  const res = await tx.client.query<VisibleCategoryCandidate>(
    `SELECT id, scope_id, visibility, name, kind
     FROM public.categories
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND kind = $2::text
       AND ($3::text IS NULL OR visibility = $3::text)
     ORDER BY name ASC, id ASC`,
    [[...scopeIds], kind, scopeVisibility ?? null],
  );
  return res.rows;
}

function scoreNameMatch(candidateName: string, hint: string): number {
  const normName = foldLookup(candidateName);
  const normHint = foldLookup(hint);
  if (normHint.length === 0) return 0;
  if (normName === normHint) return 3;
  if (normName.startsWith(normHint)) return 2;
  if (normName.includes(normHint)) return 1;
  return 0;
}

type MatchResolution<T> =
  | { readonly status: "matched"; readonly value: T }
  | { readonly status: "ambiguous" }
  | { readonly status: "not_found" };

function buildDefaultTresoReportArgs(
  toolName: ReadonlyAiToolName,
  view: View,
  today: Day,
  rawArgs: Record<string, unknown> = {},
): Record<string, unknown> {
  const args: Record<string, unknown> = { ...rawArgs };
  if (REPORT_TOOL_ACCEPTS_VIEW.has(toolName) && args.view === undefined) {
    args.view = view;
  }
  if (toolName === "run_cashflow_forecast" && args.months === undefined) {
    args.months = 3;
  }
  if (toolName === "get_data_health" && args.period === undefined) {
    args.period = {
      from: addCalendarDays(today, -29),
      to: addCalendarDays(today, 1),
    };
  }
  return args;
}

function pickBestAccount(
  accounts: readonly VisibleAccountCandidate[],
  params: {
    readonly currency: SupportedCurrency;
    readonly accountHint: string | null;
    readonly preferredVisibility?: Visibility;
  },
): MatchResolution<VisibleAccountCandidate> {
  const sameCurrency = accounts.filter(
    (a) => normalizeCurrency(a.currency) === params.currency,
  );
  if (sameCurrency.length === 0) return { status: "not_found" };

  if (params.accountHint !== null) {
    let best: VisibleAccountCandidate | null = null;
    let bestScore = 0;
    let tied = false;
    for (const acc of sameCurrency) {
      const score = scoreNameMatch(acc.name, params.accountHint);
      if (score > bestScore) {
        bestScore = score;
        best = acc;
        tied = false;
      } else if (score > 0 && score === bestScore) {
        tied = true;
      }
    }
    if (best === null) return { status: "not_found" };
    if (tied) return { status: "ambiguous" };
    return { status: "matched", value: best };
  }

  if (params.preferredVisibility) {
    const preferred = sameCurrency.find(
      (a) => a.visibility === params.preferredVisibility,
    );
    if (preferred) return { status: "matched", value: preferred };
  }
  const fallback = sameCurrency[0];
  return fallback
    ? { status: "matched", value: fallback }
    : { status: "not_found" };
}

function pickBestTransferPair(
  accounts: readonly VisibleAccountCandidate[],
  params: {
    readonly currency: SupportedCurrency;
    readonly fromHint: string;
    readonly toHint: string;
  },
): MatchResolution<{
  readonly from: VisibleAccountCandidate;
  readonly to: VisibleAccountCandidate;
}> {
  let bestPair: {
    readonly from: VisibleAccountCandidate;
    readonly to: VisibleAccountCandidate;
  } | null = null;
  let bestTotalScore = 0;
  let tied = false;

  for (const fromAcc of accounts) {
    const fromScore = scoreNameMatch(fromAcc.name, params.fromHint);
    if (fromScore === 0) continue;
    if (normalizeCurrency(fromAcc.currency) !== params.currency) continue;

    for (const toAcc of accounts) {
      if (toAcc.id === fromAcc.id) continue;
      if (toAcc.scope_id !== fromAcc.scope_id) continue;
      const toScore = scoreNameMatch(toAcc.name, params.toHint);
      if (toScore === 0) continue;

      const sameCurrencyBonus =
        normalizeCurrency(toAcc.currency) === params.currency ? 2 : 0;
      const totalScore = fromScore * 4 + toScore * 4 + sameCurrencyBonus;
      if (totalScore > bestTotalScore) {
        bestTotalScore = totalScore;
        bestPair = { from: fromAcc, to: toAcc };
        tied = false;
      } else if (totalScore === bestTotalScore) {
        tied = true;
      }
    }
  }
  if (bestPair === null) return { status: "not_found" };
  if (tied) return { status: "ambiguous" };
  return { status: "matched", value: bestPair };
}

function pickBestCategory(
  categories: readonly VisibleCategoryCandidate[],
  hint: string,
): MatchResolution<VisibleCategoryCandidate> {
  let best: VisibleCategoryCandidate | null = null;
  let bestScore = 0;
  let tied = false;
  for (const cat of categories) {
    const score = scoreNameMatch(cat.name, hint);
    if (score > bestScore) {
      bestScore = score;
      best = cat;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  if (best === null) return { status: "not_found" };
  if (tied) return { status: "ambiguous" };
  return { status: "matched", value: best };
}

// =============================================================================
// 3. Route Registration: Mode A Local Endpoints + Receipt Staging
// =============================================================================

export function registerTresoRoutes(
  app: FastifyInstance,
  options: RegisterTresoRoutesOptions = {},
): void {
  // 1. POST /api/v1/treso/receipt-stage (multipart, session-only, CSRF, writer-only, rate-limited)
  registerReceiptStageRoute(app, {
    ...(options.scopePool ? { scopePool: options.scopePool } : {}),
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
    ...(options.now ? { now: options.now } : {}),
    ...(options.rateLimits ? { rateLimits: options.rateLimits } : {}),
  });

  // 2. POST /api/v1/treso/command (zero-LLM deterministic command & instant report parser)
  registerV1Route<
    unknown,
    unknown,
    PostTresoCommandBodyDto,
    PostTresoCommandResponseDto
  >(app, {
    method: "POST",
    path: "/treso/command",
    scope: "read:finance",
    requireSessionOnly: true,
    idempotent: false,
    summary:
      "Execute a zero-LLM Mode A deterministic local command (returns instant read-only report, pending proposal draft, or 3 closest Quick Actions on ambiguity)",
    tags: ["ai"],
    bodySchema: PostTresoCommandBodySchema,
    responseSchema: PostTresoCommandResponseSchema,
    handler: async ({ request, ctx, body, withScope: runScoped }) => {
      enforceTresoRateLimit(ctx, "command", options.rateLimits);

      const callerView: View = parseViewParam(body.view, DEFAULT_VIEW);
      if (callerView === "mine" && body.scopeVisibility === "shared") {
        throw new ValidationError(
          "View 'mine' restricts scopeVisibility to 'private'",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (callerView === "ours" && body.scopeVisibility === "private") {
        throw new ValidationError(
          "View 'ours' restricts scopeVisibility to 'shared'",
          { code: "SCOPE_MISMATCH" },
        );
      }

      const wsMeta = await runScoped((tx) => loadWorkspaceCommandMeta(tx));
      const nowDate = options.now ? new Date(options.now()) : new Date();
      const today = getTodayInTimeZone(wsMeta.timezone, nowDate);
      const locale = wsMeta.country.trim().toUpperCase() === "PL" ? "pl" : "en";

      const parsed = parseTresoLocalCommand(body.text, {
        today,
        baseCurrency: wsMeta.baseCurrency,
        locale,
      });

      // Instant deterministic report shortcut — readers (including viewer) allowed, 0 proposals, 0 outbound HTTP!
      if (parsed.kind === "instant_report") {
        const toolArgs = buildDefaultTresoReportArgs(
          parsed.toolName,
          callerView,
          today,
        );
        const result = await executeReadonlyAiTool(
          options.scopePool,
          ctx,
          parsed.toolName,
          toolArgs,
          options.fxOptions,
          {
            pinnedView: callerView,
            requireAiAssistantModule: false,
          },
        );
        return {
          statusCode: 200,
          body: {
            kind: "report",
            toolName: parsed.toolName,
            view: callerView,
            result: result as unknown as Record<string, unknown>,
          },
        };
      }

      // Ambiguous input — 0 proposals created, return 3 closest Quick Actions
      if (parsed.kind === "ambiguous") {
        return {
          statusCode: 200,
          body: {
            kind: "ambiguous",
            suggestedQuickActions: [...parsed.suggestedQuickActions],
            messageCode: "AMBIGUOUS_COMMAND",
          },
        };
      }

      // Actionable commands require writer role (viewer -> 403 FORBIDDEN)
      assertWriterCtx(ctx, "create Treso action proposals");

      const meta = getRequestAuditMeta(request);
      const auditOptions = {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        auditIp: meta.auditIp,
        auditUserAgent: meta.auditUserAgent,
        locale,
      };

      const outcome = await runScoped<PostTresoCommandResponseDto>(async (tx) => {
        const scopeIds = await visibleScopes(tx, callerView);
        const preferredVisibility: Visibility | undefined =
          body.scopeVisibility ??
          (callerView === "mine"
            ? "private"
            : callerView === "ours"
              ? "shared"
              : wsMeta.kind === "household"
                ? "shared"
                : "private");

        if (parsed.kind === "expense" || parsed.kind === "income") {
          const accounts = await loadVisibleActiveAccounts(
            tx,
            scopeIds,
            body.scopeVisibility,
          );
          const currency = normalizeCurrency(parsed.currency);
          const accountMatch = pickBestAccount(accounts, {
            currency,
            accountHint: parsed.accountHint,
            preferredVisibility,
          });
          if (accountMatch.status !== "matched") {
            return {
              kind: "ambiguous",
              suggestedQuickActions: [
                parsed.kind === "income" ? "new_income" : "new_expense",
                "attach_receipt",
                "report_spending",
              ],
              messageCode:
                accountMatch.status === "ambiguous"
                  ? "AMBIGUOUS_ACCOUNT"
                  : "ACCOUNT_NOT_FOUND",
            };
          }
          const account = accountMatch.value;

          // Auto-categorize via @tresorium/core/rules classify() in exact account scope!
          const activeRules = await loadActiveScopeRules(
            tx,
            account.workspace_id,
            account.scope_id,
          );
          const signedMinor =
            parsed.kind === "expense"
              ? -BigInt(parsed.amountMinor)
              : BigInt(parsed.amountMinor);
          const syntheticRow: BankRow = {
            booked: parsed.bookedOn,
            occurred: null,
            amount: { minor: signedMinor, currency },
            payee: parsed.payee,
            title: parsed.payee,
            sourceId: null,
          };
          const matchedCategoryId = classify(
            syntheticRow,
            account.id,
            activeRules,
          );

          const proposal = await createPendingActionProposal({
            tx,
            ctx,
            callerView,
            proposalKind: "propose_transaction",
            sourceMode: "local_command",
            rawArgs: {
              title: `${parsed.kind === "income" ? "Income" : "Expense"}: ${parsed.payee}`.slice(
                0,
                200,
              ),
              rationale: `Parsed locally from Mode A command (${parsed.bookedOn}).`,
              kind: parsed.kind,
              accountId: account.id,
              amountMinor: parsed.amountMinor,
              currency,
              bookedOn: parsed.bookedOn,
              payee: parsed.payee,
              transactionTitle: parsed.payee,
              categoryId: matchedCategoryId,
              scopeVisibility: account.visibility,
            },
            options: auditOptions,
          });
          return { kind: "proposal", proposal };
        }

        if (parsed.kind === "transfer") {
          const accounts = await loadVisibleActiveAccounts(
            tx,
            scopeIds,
            body.scopeVisibility,
          );
          const currency = normalizeCurrency(parsed.currency);
          const pairMatch = pickBestTransferPair(accounts, {
            currency,
            fromHint: parsed.fromAccountHint,
            toHint: parsed.toAccountHint,
          });
          if (pairMatch.status !== "matched") {
            return {
              kind: "ambiguous",
              suggestedQuickActions: [
                "new_transfer",
                "new_expense",
                "report_spending",
              ],
              messageCode:
                pairMatch.status === "ambiguous"
                  ? "AMBIGUOUS_TRANSFER_ACCOUNTS"
                  : "TRANSFER_ACCOUNTS_NOT_FOUND",
            };
          }
          const pair = pairMatch.value;
          if (
            normalizeCurrency(pair.from.currency) !==
            normalizeCurrency(pair.to.currency)
          ) {
            return {
              kind: "ambiguous",
              suggestedQuickActions: [
                "new_transfer",
                "new_expense",
                "report_spending",
              ],
              messageCode: "CROSS_CURRENCY_TRANSFER_NEEDS_AMOUNT",
            };
          }

          const proposal = await createPendingActionProposal({
            tx,
            ctx,
            callerView,
            proposalKind: "propose_transaction",
            sourceMode: "local_command",
            rawArgs: {
              title: `Transfer: ${pair.from.name} -> ${pair.to.name}`.slice(
                0,
                200,
              ),
              rationale: `Parsed locally from Mode A transfer command (${parsed.bookedOn}).`,
              kind: "transfer",
              accountId: pair.from.id,
              counterAccountId: pair.to.id,
              amountMinor: parsed.amountMinor,
              currency: normalizeCurrency(pair.from.currency),
              bookedOn: parsed.bookedOn,
              scopeVisibility: pair.from.visibility,
            },
            options: auditOptions,
          });
          return { kind: "proposal", proposal };
        }

        if (parsed.kind === "budget") {
          const categories = await loadVisibleActiveCategories(
            tx,
            scopeIds,
            "expense",
            body.scopeVisibility,
          );
          const catMatch = pickBestCategory(categories, parsed.categoryHint);
          if (catMatch.status !== "matched") {
            return {
              kind: "ambiguous",
              suggestedQuickActions: [
                "new_budget",
                "report_budgets",
                "new_expense",
              ],
              messageCode:
                catMatch.status === "ambiguous"
                  ? "AMBIGUOUS_CATEGORY"
                  : "CATEGORY_NOT_FOUND",
            };
          }
          const cat = catMatch.value;

          const proposal = await createPendingActionProposal({
            tx,
            ctx,
            callerView,
            proposalKind: "propose_budget",
            sourceMode: "local_command",
            rawArgs: {
              title: `Budget: ${cat.name}`.slice(0, 200),
              rationale: "Parsed locally from Mode A budget command.",
              categoryId: cat.id,
              limitMinor: parsed.limitMinor,
              currency: normalizeCurrency(parsed.currency),
              ...(parsed.month ? { month: parsed.month } : {}),
              scopeVisibility: cat.visibility,
            },
            options: auditOptions,
          });
          return { kind: "proposal", proposal };
        }

        if (parsed.kind === "goal") {
          const targetVisibility: Visibility =
            preferredVisibility ??
            (wsMeta.kind === "household" ? "shared" : "private");
          const proposal = await createPendingActionProposal({
            tx,
            ctx,
            callerView,
            proposalKind: "propose_goal",
            sourceMode: "local_command",
            rawArgs: {
              title: `Goal: ${parsed.name}`.slice(0, 200),
              rationale: "Parsed locally from Mode A goal command.",
              name: parsed.name,
              targetMinor: parsed.targetMinor,
              currency: normalizeCurrency(parsed.currency),
              ...(parsed.targetOn ? { targetOn: parsed.targetOn } : {}),
              scopeVisibility: targetVisibility,
            },
            options: auditOptions,
          });
          return { kind: "proposal", proposal };
        }

        if (parsed.kind === "subscription") {
          const accounts = await loadVisibleActiveAccounts(
            tx,
            scopeIds,
            body.scopeVisibility,
          );
          const currency = normalizeCurrency(parsed.currency);
          const accountMatch = pickBestAccount(accounts, {
            currency,
            accountHint: parsed.accountHint,
            preferredVisibility,
          });
          let matchedAccount =
            accountMatch.status === "matched" ? accountMatch.value : null;
          if (!matchedAccount && parsed.accountHint === null) {
            matchedAccount =
              accounts.find((a) => a.visibility === preferredVisibility) ??
              accounts[0] ??
              null;
          }
          if (!matchedAccount) {
            return {
              kind: "ambiguous",
              suggestedQuickActions: [
                "new_expense",
                "report_spending",
                "report_forecast",
              ],
              messageCode:
                accountMatch.status === "ambiguous"
                  ? "AMBIGUOUS_ACCOUNT"
                  : "ACCOUNT_NOT_FOUND",
            };
          }

          const pmRes = await tx.client.query<{ id: string }>(
            `SELECT id
             FROM public.payment_methods
             WHERE account_id = $1::uuid
               AND archived_at IS NULL
             ORDER BY created_at ASC, id ASC
             LIMIT 1`,
            [matchedAccount.id],
          );
          const paymentMethodId = pmRes.rows[0]?.id ?? null;

          const proposal = await createPendingActionProposal({
            tx,
            ctx,
            callerView,
            proposalKind: "propose_subscription",
            sourceMode: "local_command",
            rawArgs: {
              title: `${locale === "pl" ? "Subskrypcja" : "Subscription"}: ${parsed.payee}`.slice(
                0,
                200,
              ),
              rationale: "Parsed locally from Mode A subscription command.",
              ...(paymentMethodId
                ? { paymentMethodId }
                : { accountId: matchedAccount.id }),
              payee: parsed.payee,
              label: parsed.payee.slice(0, 120),
              amountMinor: parsed.amountMinor,
              currency,
              cadence: parsed.cadence,
              nextDueOn: parsed.nextDueOn,
              status: "active",
            },
            options: auditOptions,
          });
          return { kind: "proposal", proposal };
        }

        if (parsed.kind === "manual_valuation") {
          const targetVisibility: Visibility =
            preferredVisibility ??
            (wsMeta.kind === "household" ? "shared" : "private");
          let resolvedInstrument = parsed.instrument;
          if (
            parsed.assetKind === "crypto" &&
            !resolvedInstrument.toLowerCase().startsWith("crypto:")
          ) {
            const cryptoMeta = inferCryptoAssetDefaults(resolvedInstrument);
            resolvedInstrument = `crypto:${cryptoMeta.coingeckoId}`;
          } else if (
            parsed.assetKind === "metal" &&
            !resolvedInstrument.toLowerCase().startsWith("metal:") &&
            !resolvedInstrument.toLowerCase().startsWith("goldpl:")
          ) {
            resolvedInstrument = `metal:${resolvedInstrument.toUpperCase()}`;
          }
          const proposal = await createPendingActionProposal({
            tx,
            ctx,
            callerView,
            proposalKind: "propose_manual_valuation",
            sourceMode: "local_command",
            rawArgs: {
              title: `${locale === "pl" ? "Wycena" : "Valuation"}: ${parsed.instrument}`.slice(
                0,
                200,
              ),
              rationale: "Parsed locally from Mode A manual valuation command.",
              kind: parsed.assetKind,
              instrument: resolvedInstrument,
              currency: normalizeCurrency(parsed.currency),
              priceDecimal: parsed.priceDecimal,
              valuationDay: parsed.valuationDay,
              scopeVisibility: targetVisibility,
            },
            options: auditOptions,
          });
          return { kind: "proposal", proposal };
        }

        // parsed.kind === "refresh_free_quotes"
        const proposal = await createPendingActionProposal({
          tx,
          ctx,
          callerView,
          proposalKind: "propose_refresh_free_quotes",
          sourceMode: "local_command",
          rawArgs: {
            title:
              locale === "pl"
                ? "Odśwież darmowe kursy"
                : "Refresh free market quotes",
            rationale:
              "Refresh free NBP/ECB FX rates, NBP gold price, and local Polish retail bond valuations.",
          },
          options: auditOptions,
        });
        return { kind: "proposal", proposal };
      });

      return { statusCode: 200, body: outcome };
    },
  });

  // 3. POST /api/v1/treso/proposals (Quick Action draft proposal creation, zero-LLM)
  registerV1Route<
    unknown,
    unknown,
    PostTresoProposalBodyDto,
    AiProposalResponseDto
  >(app, {
    method: "POST",
    path: "/treso/proposals",
    scope: "write:accounts",
    requireSessionOnly: true,
    idempotent: true,
    summary:
      "Create a zero-LLM pending Wave 1-3 Treso action proposal (local_quick_action / local_command) requiring explicit human confirmation",
    tags: ["ai"],
    bodySchema: PostTresoProposalBodySchema,
    responseSchema: AiProposalResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      assertWriterCtx(ctx, "create Treso action proposals");
      if (!isRegisteredProposalKind(body.proposalKind)) {
        throw new ValidationError(
          `Unsupported proposal kind '${String(body.proposalKind)}'`,
          { code: "UNSUPPORTED_PROPOSAL_KIND" },
        );
      }

      assertNoForbiddenCardKeys(body.args);
      assertNoCardSecretsDeep(body.args, "args");

      const callerView: View = parseViewParam(body.view, DEFAULT_VIEW);
      const meta = getRequestAuditMeta(request);

      const proposal = await createPendingActionProposal({
        tx: tx!,
        ctx,
        callerView,
        proposalKind: body.proposalKind,
        sourceMode: body.sourceMode ?? "local_quick_action",
        rawArgs: body.args,
        options: {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: meta.auditIp,
          auditUserAgent: meta.auditUserAgent,
        },
      });

      return {
        statusCode: 201,
        body: { proposal },
      };
    },
  });

  // 4. POST /api/v1/treso/proposals/:id/apply-refresh (non-transactional 3-phase external refresh)
  registerV1Route<
    { readonly id: Id },
    unknown,
    Record<string, never>,
    ApproveAiProposalResponseDto
  >(app, {
    method: "POST",
    path: "/treso/proposals/:id/apply-refresh",
    scope: "write:accounts",
    requireSessionOnly: true,
    idempotent: false,
    summary:
      "Approve and execute a propose_refresh_free_quotes proposal via 3-phase external refresh (zero DB write locks held during external HTTP)",
    tags: ["ai", "investments"],
    paramsSchema: AiProposalIdParamsSchema,
    bodySchema: PostRefreshFreeValuationsBodySchema,
    responseSchema: ApproveAiProposalResponseSchema,
    handler: async ({ request, ctx, params, withScope: runScoped }) => {
      assertWriterCtx(ctx, "apply Treso market refresh proposals");
      const meta = getRequestAuditMeta(request);
      const result = await applyThreePhaseRefreshProposal({
        ctx,
        runScoped,
        proposalId: params.id,
        ...(options.scopePool ? { scopePool: options.scopePool } : {}),
        ...(options.workerPool ? { workerPool: options.workerPool } : {}),
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        ...(options.quoteProviders
          ? { quoteProviders: options.quoteProviders }
          : {}),
        ...(options.marketDispatcher
          ? { marketDispatcher: options.marketDispatcher }
          : {}),
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        auditIp: meta.auditIp,
        auditUserAgent: meta.auditUserAgent,
        ...(options.now ? { now: options.now } : {}),
      });
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  // 5. POST /api/v1/treso/report/:toolName (read-only deterministic report tool, 0 LLM calls)
  registerV1Route<
    { readonly toolName: string },
    unknown,
    PostTresoReportBodyDto,
    PostTresoReportResponseDto
  >(app, {
    method: "POST",
    path: "/treso/report/:toolName",
    scope: "read:finance",
    requireSessionOnly: true,
    idempotent: false,
    summary:
      "Run any of the 21 deterministic read-only financial report tools in Mode A with zero LLM calls, respecting workspace modules and RLS views",
    tags: ["ai"],
    paramsSchema: TresoReportToolNameParamsSchema,
    bodySchema: PostTresoReportBodySchema,
    responseSchema: PostTresoReportResponseSchema,
    handler: async ({ ctx, params, body, withScope: runScoped }) => {
      if (!isReadonlyAiToolName(params.toolName)) {
        throw new NotFoundError(
          `Unknown deterministic report tool '${params.toolName}'`,
          { code: "UNKNOWN_REPORT_TOOL" },
        );
      }

      const toolName = params.toolName;
      const rawArgs: Record<string, unknown> = body.args
        ? { ...body.args }
        : {};
      assertNoForbiddenCardKeys(rawArgs);
      assertNoCardSecretsDeep(rawArgs, "args");

      const argsView =
        typeof rawArgs.view === "string"
          ? parseViewParam(rawArgs.view, DEFAULT_VIEW)
          : undefined;
      if (
        body.view !== undefined &&
        argsView !== undefined &&
        body.view !== argsView
      ) {
        throw new ValidationError("Conflicting view parameters in report body", {
          code: "VALIDATION_ERROR",
        });
      }

      const effectiveView: View = parseViewParam(
        body.view ?? argsView,
        DEFAULT_VIEW,
      );

      // Fail fast on workspace/module/country/view eligibility BEFORE executing tool
      // (executeReadonlyAiTool also re-checks inside its REPEATABLE READ snapshot)
      const wsMeta = await runScoped(async (tx) => {
        const eligibleTools = await availableReportTools(tx, ctx, {
          view: effectiveView,
        });
        if (!eligibleTools.includes(toolName)) {
          await assertReportToolAvailable(tx, ctx, toolName, {
            view: effectiveView,
          });
        }
        return loadWorkspaceCommandMeta(tx);
      });

      const nowDate = options.now ? new Date(options.now()) : new Date();
      const today = getTodayInTimeZone(wsMeta.timezone, nowDate);
      const effectiveArgs = buildDefaultTresoReportArgs(
        toolName,
        effectiveView,
        today,
        rawArgs,
      );

      const result = await executeReadonlyAiTool(
        options.scopePool,
        ctx,
        toolName,
        effectiveArgs,
        options.fxOptions,
        {
          pinnedView: effectiveView,
          requireAiAssistantModule: false,
        },
      );

      return {
        statusCode: 200,
        body: {
          toolName,
          view: effectiveView,
          result: result as unknown as Record<string, unknown>,
        },
      };
    },
  });
}
