import {
  ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS,
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  type AssistantContextReadToolName,
  assertIsoDay,
  assertNoForbiddenCardKeys,
  assertPgBigInt,
  assertSafeAiToolArgsPayload,
  type ContractDecision,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  formatRatioDecimalText,
  getPersonalSettlements,
  getWorkspaceModulesState,
  type Id,
  type InstrumentKind,
  isAssistantContextReadToolName,
  isCapabilityEnabled,
  maskCardSecretsInImportedText,
  MODULE_CATALOG,
  MODULE_KEYS,
  type ModuleKey,
  normalizeCurrency,
  NotFoundError,
  type PropertyAssetKind,
  reducePositiveRatio,
  sanitizeForLlmToolResult,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { loadTransactionTagsMap } from "@tresorium/core/rules";
import { type ScopeDb, type Tx, withScope } from "@tresorium/db";
import { getTodayInTimeZone, listAccounts } from "../accounts.js";
import { listPropertyAssets } from "../assets.js";
import { listContracts } from "../contracts.js";
import { listGoals } from "../goals.js";
import { listInboxEvents } from "../inboxBookings.js";
import { listPaymentMethods } from "../methods.js";
import { listPersonalLoans } from "../personalLoans.js";
import { listPortfoliosApi, searchInstruments } from "../portfolios.js";
import { getWorkspacePreferences } from "../preferences.js";
import { listProjects } from "../projects.js";
import { loadAllowanceExcludedTransactionIds } from "../reportTools.js";
import { listCategoriesApi, listRulesApi, listTagsApi } from "../rules.js";
import { listSubscriptions } from "../subscriptions.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "../visibility.js";

const MAX_ACCOUNTS_LIMIT = 100;
const MAX_CATEGORIES_LIMIT = 200;
const MAX_TAGS_LIMIT = 100;
const DEFAULT_SEARCH_TX_LIMIT = 20;
const MAX_SEARCH_TX_LIMIT = 30;
const MAX_GOALS_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 30;
const MAX_LIST_LIMIT = 50;
const MAX_LOCAL_PARTIES_LIMIT = 100;

/**
 * Explicit module requirements enforced for every session-only context read tool
 * (both during eligibility filtering and again inside `withScope` at execution time).
 */
export const CONTEXT_READ_TOOL_REQUIRED_MODULES: Readonly<
  Record<AssistantContextReadToolName, readonly ModuleKey[]>
> = Object.freeze(
  Object.fromEntries(
    ASSISTANT_CONTEXT_READ_TOOL_NAMES.map((name) => [
      name,
      ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS[name].requiredModules,
    ]),
  ) as Record<AssistantContextReadToolName, readonly ModuleKey[]>,
);

export interface ExecuteContextReadToolOptions {
  readonly pinnedView: View;
  readonly expectedEpoch?: bigint;
  readonly requireAiAssistantModule?: boolean;
}

function maskText(raw: string): string {
  return maskCardSecretsInImportedText(raw);
}

function maskNullable(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  return maskCardSecretsInImportedText(raw);
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function clampLimit(
  raw: number | undefined,
  defaultLimit: number,
  maxLimit: number,
): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return defaultLimit;
  }
  return Math.max(1, Math.min(maxLimit, Math.trunc(raw)));
}

function resolveEffectiveView(pinnedView: View, requestedView?: View): View {
  return parseViewParam(
    pinnedView !== "all" ? pinnedView : requestedView,
    DEFAULT_VIEW,
  );
}

function parseContextReadArgs<T>(
  toolName: AssistantContextReadToolName,
  rawArgs: unknown,
): T {
  const candidate = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  assertNoForbiddenCardKeys(candidate);
  assertSafeAiToolArgsPayload(candidate);

  const def = ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS[toolName];
  const parsed = def.schema.safeParse(candidate);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid arguments for context read tool '${toolName}'`,
      {
        code: "AI_TOOL_ARGS_INVALID",
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      },
    );
  }
  return parsed.data as T;
}

async function getWorkspaceMeta(tx: Tx): Promise<{
  readonly baseCurrency: string;
  readonly timezone: string;
  readonly country: string;
}> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT base_currency, timezone, country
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
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone,
    country: (row.country ?? "").trim().toUpperCase(),
  };
}

function inferValuationAssetType(instrument: string, mic: string): string {
  const instLower = instrument.trim().toLowerCase();
  const micUpper = mic.trim().toUpperCase();
  if (micUpper === "CRYPTO" || instLower.startsWith("crypto:")) {
    return "crypto";
  }
  if (instLower.startsWith("metal:") || instLower.startsWith("goldpl:")) {
    return "metal";
  }
  if (instLower.includes("/")) {
    return "fx";
  }
  return "equity";
}

function matchesValuationAssetType(
  actualType: string,
  requestedType: string | undefined,
): boolean {
  if (!requestedType) return true;
  const req = requestedType.trim().toLowerCase();
  const actual = actualType.trim().toLowerCase();
  if (req === actual) return true;
  if (req === "property" && actual === "real_estate") return true;
  if (req === "real_estate" && actual === "property") return true;
  return false;
}

/**
 * Returns the ordered subset of the 15 session-only context read tools enabled
 * for the caller's active workspace inside an already-scoped transaction.
 * Strictly NEVER exposed on external `/api/v1/mcp`.
 */
export async function availableContextReadTools(
  tx: Tx,
  _ctx: Ctx,
): Promise<AssistantContextReadToolName[]> {
  await readActiveMembershipEpoch(tx);
  const ws = await getWorkspaceModulesState(tx);
  const allowed: AssistantContextReadToolName[] = [];
  for (const toolName of ASSISTANT_CONTEXT_READ_TOOL_NAMES) {
    const reqMods = CONTEXT_READ_TOOL_REQUIRED_MODULES[toolName];
    if (reqMods.every((mod) => isCapabilityEnabled(ws.enabledModules, mod))) {
      allowed.push(toolName);
    }
  }
  return allowed;
}

/**
 * Executes one of Tresorium's 15 session-only assistant context read tools
 * strictly inside PostgreSQL `FORCE RLS` (`withScope(ctx)`), pinning `view`,
 * enforcing active membership epoch and module gates, bounding row counts,
 * masking card secrets, and strictly omitting sensitive columns (`iban`,
 * `account_number`, policy numbers, crypto addresses, credentials, storage keys).
 */
export async function executeContextReadTool(
  pool: ScopeDb | undefined,
  ctx: Ctx,
  toolName: AssistantContextReadToolName,
  rawArgs: unknown,
  options: ExecuteContextReadToolOptions,
): Promise<unknown> {
  if (!isAssistantContextReadToolName(toolName)) {
    throw new ForbiddenError(
      `Tool '${String(toolName)}' is not a permitted session context read tool`,
      { code: "AI_TOOL_FORBIDDEN" },
    );
  }

  const runScoped = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withScope(
      ctx,
      async (tx) => {
        const liveEpoch = await readActiveMembershipEpoch(tx);
        if (
          options.expectedEpoch !== undefined &&
          liveEpoch !== options.expectedEpoch
        ) {
          throw new ForbiddenError("Workspace membership epoch has changed", {
            code: "MEMBERSHIP_EPOCH_CHANGED",
          });
        }
        if (
          options.requireAiAssistantModule &&
          !(await enabled(tx, "ai_assistant"))
        ) {
          throw new ForbiddenError(
            "Module 'ai_assistant' is disabled for this workspace",
            { code: "MODULE_DISABLED" },
          );
        }
        for (const mod of CONTEXT_READ_TOOL_REQUIRED_MODULES[toolName]) {
          if (!(await enabled(tx, mod))) {
            throw new ForbiddenError(
              `Module '${mod}' is disabled for this workspace`,
              { code: "MODULE_DISABLED" },
            );
          }
        }
        return fn(tx);
      },
      {
        ...(pool ? { pool } : {}),
        isolationLevel: "repeatable read",
        ...(options.expectedEpoch !== undefined
          ? { expectedEpoch: options.expectedEpoch }
          : {}),
      },
    );

  switch (toolName) {
    case "list_accounts": {
      const args = parseContextReadArgs<{
        view?: View;
        includeArchived?: boolean;
      }>("list_accounts", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const result = await runScoped(async (tx) => {
        const listed = await listAccounts(tx, {
          view,
          includeArchived: args.includeArchived ?? false,
        });
        const truncated = listed.accounts.length > MAX_ACCOUNTS_LIMIT;
        const rows = listed.accounts.slice(0, MAX_ACCOUNTS_LIMIT);
        return {
          view,
          day: listed.day,
          truncated,
          accounts: rows.map((acc) => ({
            id: acc.id,
            name: maskText(acc.name),
            kind: acc.kind,
            currency: acc.currency,
            visibility: acc.visibility,
            openingState: acc.openingState,
            balanceMinor: acc.balanceMinor,
            archivedAt: acc.archivedAt,
            revision: acc.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_categories": {
      const args = parseContextReadArgs<{
        view?: View;
        kind?: "expense" | "income" | "transfer";
        includeTags?: boolean;
      }>("list_categories", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const includeTags = args.includeTags !== false;
      const result = await runScoped(async (tx) => {
        const catRes = await listCategoriesApi(tx, {
          view,
          includeArchived: "false",
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
        });
        const categoriesTruncated =
          catRes.categories.length > MAX_CATEGORIES_LIMIT;
        const categories = catRes.categories
          .slice(0, MAX_CATEGORIES_LIMIT)
          .map((cat) => ({
            id: cat.id,
            name: maskText(cat.name),
            kind: cat.kind,
            parentCategoryId: cat.parentCategoryId,
            visibility: cat.visibility,
            revision: cat.revision,
          }));

        let tags: Array<{
          id: string;
          name: string;
          color: string | null;
          visibility: Visibility;
          revision: string;
        }> = [];
        let tagsTruncated = false;
        if (includeTags) {
          const tagRes = await listTagsApi(tx, { view });
          tagsTruncated = tagRes.tags.length > MAX_TAGS_LIMIT;
          tags = tagRes.tags.slice(0, MAX_TAGS_LIMIT).map((tag) => ({
            id: tag.id,
            name: maskText(tag.name),
            color: tag.color,
            visibility: tag.visibility,
            revision: tag.revision,
          }));
        }

        return {
          view,
          categoriesTruncated,
          categories,
          tagsTruncated,
          tags,
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "search_transactions": {
      const args = parseContextReadArgs<{
        view?: View;
        query?: string;
        from?: Day;
        to?: Day;
        accountId?: Id;
        categoryId?: Id;
        minMinor?: string;
        maxMinor?: string;
        uncategorizedOnly?: boolean;
        limit?: number;
      }>("search_transactions", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(
        args.limit,
        DEFAULT_SEARCH_TX_LIMIT,
        MAX_SEARCH_TX_LIMIT,
      );
      const minMinor =
        args.minMinor !== undefined
          ? assertPgBigInt(BigInt(args.minMinor), "minMinor")
          : null;
      const maxMinor =
        args.maxMinor !== undefined
          ? assertPgBigInt(BigInt(args.maxMinor), "maxMinor")
          : null;
      if (minMinor !== null && maxMinor !== null && minMinor > maxMinor) {
        throw new ValidationError("maxMinor must be on or after minMinor", {
          code: "AI_TOOL_ARGS_INVALID",
        });
      }
      const searchPattern =
        args.query !== undefined && args.query.trim().length > 0
          ? `%${escapeLikePattern(args.query.trim())}%`
          : null;

      const result = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) {
          return {
            view,
            limit,
            truncated: false,
            transactions: [],
          };
        }

        const excludedTxIds = await loadAllowanceExcludedTransactionIds(
          tx,
          scopeIds,
        );

        const res = await tx.client.query<{
          id: string;
          account_id: string;
          account_name: string | null;
          booked_on: string;
          amount_minor: string;
          currency: string;
          base_amount_minor: string | null;
          base_currency: string | null;
          payee: string;
          title: string;
          category_id: string | null;
          category_name: string | null;
          visibility: Visibility;
          posting_kind: string;
          revision: string;
        }>(
          `SELECT
             t.id,
             t.account_id,
             a.name AS account_name,
             t.booked_on::text AS booked_on,
             t.amount_minor::text AS amount_minor,
             t.currency,
             t.base_amount_minor::text AS base_amount_minor,
             t.base_currency,
             t.payee,
             t.title,
             t.category_id,
             c.name AS category_name,
             t.visibility,
             t.posting_kind,
             t.revision::text AS revision
           FROM public.transactions AS t
           LEFT JOIN public.accounts AS a
             ON a.workspace_id = t.workspace_id
            AND a.scope_id = t.scope_id
            AND a.id = t.account_id
           LEFT JOIN public.categories AS c
             ON c.workspace_id = t.workspace_id
            AND c.scope_id = t.scope_id
            AND c.id = t.category_id
           WHERE t.scope_id = ANY($1::uuid[])
             AND t.status = 'posted'
             AND t.voided_at IS NULL
             AND NOT (t.id = ANY($2::uuid[]))
             AND ($3::uuid IS NULL OR t.account_id = $3::uuid)
             AND ($4::date IS NULL OR t.booked_on >= $4::date)
             AND ($5::date IS NULL OR t.booked_on <= $5::date)
             AND ($6::numeric IS NULL OR ABS(t.amount_minor::numeric) >= $6::numeric)
             AND ($7::numeric IS NULL OR ABS(t.amount_minor::numeric) <= $7::numeric)
             AND (
               $8::text IS NULL
               OR t.payee ILIKE $8::text ESCAPE '\\'
               OR t.title ILIKE $8::text ESCAPE '\\'
               OR EXISTS (
                 SELECT 1
                 FROM public.splits AS sq
                 WHERE sq.workspace_id = t.workspace_id
                   AND sq.scope_id = t.scope_id
                   AND sq.transaction_id = t.id
                   AND sq.note ILIKE $8::text ESCAPE '\\'
               )
             )
             AND (
               $9::uuid IS NULL
               OR t.category_id = $9::uuid
               OR EXISTS (
                 SELECT 1
                 FROM public.categories AS pc
                 WHERE pc.workspace_id = t.workspace_id
                   AND pc.scope_id = t.scope_id
                   AND pc.id = t.category_id
                   AND pc.parent_category_id = $9::uuid
               )
               OR EXISTS (
                 SELECT 1
                 FROM public.splits AS sp
                 LEFT JOIN public.categories AS sc
                   ON sc.workspace_id = sp.workspace_id
                  AND sc.scope_id = sp.scope_id
                  AND sc.id = sp.category_id
                 WHERE sp.workspace_id = t.workspace_id
                   AND sp.scope_id = t.scope_id
                   AND sp.transaction_id = t.id
                   AND (sp.category_id = $9::uuid OR sc.parent_category_id = $9::uuid)
               )
             )
             AND (
               NOT $10::boolean
               OR (
                 t.posting_kind = 'ordinary'
                 AND t.owner_transfer = false
                 AND t.category_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1
                   FROM public.splits AS us
                   WHERE us.workspace_id = t.workspace_id
                     AND us.scope_id = t.scope_id
                     AND us.transaction_id = t.id
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM public.transfer_pairs AS tp
                   JOIN public.transactions AS lt
                     ON lt.workspace_id = tp.workspace_id
                    AND lt.scope_id = tp.scope_id
                    AND lt.id = tp.left_transaction_id
                    AND lt.status = 'posted'
                    AND lt.voided_at IS NULL
                   JOIN public.transactions AS rt
                     ON rt.workspace_id = tp.workspace_id
                    AND rt.scope_id = tp.scope_id
                    AND rt.id = tp.right_transaction_id
                    AND rt.status = 'posted'
                    AND rt.voided_at IS NULL
                   WHERE tp.workspace_id = t.workspace_id
                     AND tp.scope_id = t.scope_id
                     AND tp.status = 'confirmed'
                     AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
                 )
               )
             )
           ORDER BY t.booked_on DESC, t.id DESC
           LIMIT $11::integer`,
          [
            scopeIds,
            excludedTxIds,
            args.accountId ?? null,
            args.from ?? null,
            args.to ?? null,
            minMinor !== null ? minMinor.toString(10) : null,
            maxMinor !== null ? maxMinor.toString(10) : null,
            searchPattern,
            args.categoryId ?? null,
            args.uncategorizedOnly ?? false,
            limit + 1,
          ],
        );

        const truncated = res.rows.length > limit;
        const rows = res.rows.slice(0, limit);
        const tagsByTx = await loadTransactionTagsMap(
          tx,
          rows.map((r) => r.id),
        );

        return {
          view,
          limit,
          truncated,
          transactions: rows.map((row) => ({
            id: row.id,
            accountId: row.account_id,
            accountName: maskNullable(row.account_name),
            bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
            amountMinor: row.amount_minor,
            currency: row.currency,
            baseAmountMinor: row.base_amount_minor,
            baseCurrency: row.base_currency,
            payee: maskText(row.payee),
            title: maskText(row.title),
            categoryId: row.category_id,
            categoryName: maskNullable(row.category_name),
            tagIds: (tagsByTx.get(row.id) ?? []).map((t) => t.id),
            visibility: row.visibility,
            postingKind: row.posting_kind,
            revision: row.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_goals": {
      const args = parseContextReadArgs<{
        view?: View;
        includeArchived?: boolean;
      }>("list_goals", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const result = await runScoped(async (tx) => {
        const listed = await listGoals(tx, {
          view,
          includeArchived: args.includeArchived ? "true" : "false",
        });
        const truncated = listed.goals.length > MAX_GOALS_LIMIT;
        const rows = listed.goals.slice(0, MAX_GOALS_LIMIT);
        return {
          view,
          asOf: listed.asOf,
          baseCurrency: listed.baseCurrency,
          truncated,
          goals: rows.map((g) => ({
            id: g.id,
            name: maskText(g.name),
            targetMinor: g.targetMinor,
            currency: g.currency,
            targetBaseMinor: g.targetBaseMinor,
            savedBaseMinor: g.savedBaseMinor,
            remainingBaseMinor: g.remainingBaseMinor,
            progressBps: g.progressBps,
            status: g.status,
            targetOn: g.targetOn,
            fundingMode: g.fundingMode,
            dedicatedAccountId: g.dedicatedAccountId,
            dedicatedAccountName: maskNullable(g.dedicatedAccountName),
            notes: maskNullable(g.notes),
            visibility: g.visibility,
            archivedAt: g.archivedAt,
            revision: g.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_valuations": {
      const args = parseContextReadArgs<{
        view?: View;
        assetType?: string;
        limit?: number;
      }>("list_valuations", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const meta = await getWorkspaceMeta(tx);
        const today = getTodayInTimeZone(meta.timezone);
        const scopeIds = await visibleScopes(tx, view);

        if (scopeIds.length === 0) {
          return {
            view,
            today,
            baseCurrency: meta.baseCurrency,
            scopedQuotes: [],
            assetAppraisals: [],
            freeSourcesFreshness: {
              fxLatestDay: null,
              goldPlLatestDay: null,
              goldPlPriceDecimal: null,
              activeBondCount: 0,
              activeWatchOnlyWalletCount: 0,
            },
          };
        }

        // 1. Scoped manual / BYOK quotes (strictly omitting byok_key_fingerprint)
        const quotesRes = await tx.client.query<{
          visibility: Visibility;
          instrument: string;
          mic: string;
          currency: string;
          basis: string;
          source: string;
          effective_day: string;
          value_n: string;
          value_d: string;
        }>(
          `SELECT DISTINCT ON (scope_id, instrument, mic, currency, basis)
                  visibility, instrument, mic, currency, basis, source,
                  effective_day::text AS effective_day,
                  value_n::text AS value_n,
                  value_d::text AS value_d
           FROM public.byok_market_quotes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND is_current = true
             AND effective_day <= $2::date
           ORDER BY scope_id, instrument, mic, currency, basis,
                    effective_day DESC, quote_revision DESC, quoted_at DESC, fetched_at DESC
           LIMIT 200`,
          [scopeIds, today],
        );

        const scopedQuotes = quotesRes.rows
          .map((row) => {
            const ratio = reducePositiveRatio(
              BigInt(row.value_n),
              BigInt(row.value_d),
            );
            const assetType = inferValuationAssetType(row.instrument, row.mic);
            return {
              visibility: row.visibility,
              assetType,
              instrument: maskText(row.instrument),
              mic: row.mic,
              currency: row.currency,
              basis: row.basis,
              source: row.source,
              effectiveDay: assertIsoDay(String(row.effective_day).slice(0, 10)),
              priceDecimal: formatRatioDecimalText(ratio, 8),
            };
          })
          .filter((item) =>
            matchesValuationAssetType(item.assetType, args.assetType),
          )
          .slice(0, limit);

        // 2. Latest property & vehicle appraisals in visible scopes (omitting notes/location)
        const appraisalsRes = await tx.client.query<{
          property_id: string;
          name: string;
          asset_kind: string;
          visibility: Visibility;
          valued_on: string;
          value_minor: string;
          currency: string;
          method: string;
        }>(
          `SELECT DISTINCT ON (a.property_id)
                  a.property_id,
                  p.name,
                  p.asset_kind,
                  a.visibility,
                  a.valued_on::text AS valued_on,
                  a.value_minor::text AS value_minor,
                  a.currency,
                  a.method
           FROM public.appraisals AS a
           JOIN public.properties AS p
             ON p.workspace_id = a.workspace_id
            AND p.scope_id = a.scope_id
            AND p.id = a.property_id
           WHERE a.scope_id = ANY($1::uuid[])
             AND p.archived_at IS NULL
             AND p.disposed_on IS NULL
           ORDER BY a.property_id, a.valued_on DESC, a.created_at DESC, a.id DESC
           LIMIT 200`,
          [scopeIds],
        );

        const assetAppraisals = appraisalsRes.rows
          .map((row) => ({
            propertyId: row.property_id,
            name: maskText(row.name),
            assetType: row.asset_kind,
            visibility: row.visibility,
            valuedOn: assertIsoDay(String(row.valued_on).slice(0, 10)),
            valueMinor: row.value_minor,
            currency: row.currency,
            method: row.method,
          }))
          .filter((item) =>
            matchesValuationAssetType(item.assetType, args.assetType),
          )
          .slice(0, limit);

        // 3. Free quote freshness (FX + NBP Gold + counts ONLY — zero wallet addresses!)
        const fxMaxRes = await tx.client.query<{ max_day: string | null }>(
          `SELECT MAX(effective_day)::text AS max_day
           FROM public.market_quotes
           WHERE interval = '1day'
             AND is_current = true
             AND effective_day <= $1::date
             AND source IN ('nbp:a', 'nbp:table_a', 'ecb:exr', 'ecb:fallback')`,
          [today],
        );
        const fxLatestDayRaw = fxMaxRes.rows[0]?.max_day ?? null;

        const goldRes = await tx.client.query<{
          effective_day: string;
          value_n: string;
          value_d: string;
        }>(
          `SELECT effective_day::text AS effective_day,
                  value_n::text AS value_n,
                  value_d::text AS value_d
           FROM public.market_quotes
           WHERE is_current = true
             AND instrument = 'goldPL:XAU'
             AND currency = 'PLN'
             AND basis = 'fixing'
             AND effective_day <= $1::date
           ORDER BY effective_day DESC, revision DESC, quoted_at DESC
           LIMIT 1`,
          [today],
        );
        const goldRow = goldRes.rows[0] ?? null;

        const bondCountRes = await tx.client.query<{ cnt: number }>(
          `SELECT COUNT(*)::integer AS cnt
           FROM public.bond_positions
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND redeemed_on IS NULL
             AND archived_at IS NULL`,
          [scopeIds],
        );

        const walletCountRes = await tx.client.query<{ cnt: number }>(
          `SELECT COUNT(*)::integer AS cnt
           FROM public.crypto_addresses
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND scope_id = ANY($1::uuid[])
             AND archived_at IS NULL`,
          [scopeIds],
        );

        return {
          view,
          today,
          baseCurrency: meta.baseCurrency,
          scopedQuotes,
          assetAppraisals,
          freeSourcesFreshness: {
            fxLatestDay: fxLatestDayRaw
              ? assertIsoDay(fxLatestDayRaw.slice(0, 10))
              : null,
            goldPlLatestDay: goldRow
              ? assertIsoDay(String(goldRow.effective_day).slice(0, 10))
              : null,
            goldPlPriceDecimal: goldRow
              ? formatRatioDecimalText(
                  reducePositiveRatio(
                    BigInt(goldRow.value_n),
                    BigInt(goldRow.value_d),
                  ),
                  4,
                )
              : null,
            activeBondCount: Number(bondCountRes.rows[0]?.cnt ?? 0),
            activeWatchOnlyWalletCount: Number(walletCountRes.rows[0]?.cnt ?? 0),
          },
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_subscriptions": {
      const args = parseContextReadArgs<{
        view?: View;
        status?: "active" | "paused" | "cancelled";
        limit?: number;
      }>("list_subscriptions", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listSubscriptions(tx, {
          view,
          ...(args.status !== undefined ? { status: args.status } : {}),
        });
        const truncated = listed.subscriptions.length > limit;
        const rows = listed.subscriptions.slice(0, limit);
        return {
          view,
          day: listed.day,
          baseCurrency: listed.baseCurrency,
          truncated,
          subscriptions: rows.map((sub) => ({
            id: sub.id,
            payee: maskText(sub.payee),
            label: maskText(sub.label),
            amountMinor: sub.amountMinor,
            currency: sub.currency,
            monthlyMinor: sub.monthlyMinor,
            annualMinor: sub.annualMinor,
            cadence: sub.cadence,
            nextDueOn: sub.nextDueOn,
            status: sub.status,
            paymentMethodId: sub.paymentMethodId,
            paymentMethodLabel: maskText(sub.paymentMethodLabel),
            paymentMethodLast4: sub.paymentMethodLast4,
            notes: maskNullable(sub.notes),
            visibility: sub.visibility,
            revision: sub.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_contracts": {
      const args = parseContextReadArgs<{
        view?: View;
        decision?: ContractDecision;
        limit?: number;
      }>("list_contracts", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listContracts(tx, {
          view,
          includeArchived: "false",
        });
        const filtered = args.decision
          ? listed.contracts.filter((c) => c.decision === args.decision)
          : listed.contracts;
        const truncated = filtered.length > limit;
        const rows = filtered.slice(0, limit);
        return {
          view,
          baseCurrency: listed.baseCurrency,
          truncated,
          contracts: rows.map((c) => ({
            id: c.id,
            name: maskText(c.name),
            provider: maskNullable(c.provider),
            kind: c.kind,
            startsOn: c.startsOn,
            endsOn: c.endsOn,
            autoRenew: c.autoRenew,
            renewalMinor: c.renewalMinor,
            renewalCurrency: c.renewalCurrency,
            noticeOpens: c.noticeOpens,
            noticeDeadline: c.noticeDeadline,
            noticeCount: c.noticeCount,
            noticeUnit: c.noticeUnit,
            decision: c.decision,
            notes: maskNullable(c.notes),
            visibility: c.visibility,
            revision: c.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_projects": {
      const args = parseContextReadArgs<{
        view?: View;
        status?: "planned" | "active" | "completed" | "archived";
        limit?: number;
      }>("list_projects", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listProjects(tx, {
          view,
          ...(args.status !== undefined ? { status: args.status } : {}),
          includeArchived: args.status === "archived" ? "true" : "false",
        });
        const truncated = listed.projects.length > limit;
        const rows = listed.projects.slice(0, limit);
        return {
          view,
          baseCurrency: listed.baseCurrency,
          truncated,
          projects: rows.map((p) => ({
            id: p.id,
            name: maskText(p.name),
            status: p.status,
            currency: p.currency,
            budgetMinor: p.budgetMinor,
            startsOn: p.startsOn,
            endsOn: p.endsOn,
            assetId: p.assetId,
            visibility: p.visibility,
            revision: p.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_personal_loans": {
      const args = parseContextReadArgs<{
        view?: View;
        includeSettled?: boolean;
        limit?: number;
      }>("list_personal_loans", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      const includeSettled = args.includeSettled === true;

      const result = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        const excludedTxIds = await loadAllowanceExcludedTransactionIds(
          tx,
          scopeIds,
        );
        const excludedTxIdSet = new Set<string>(excludedTxIds);

        const listed = await listPersonalLoans(tx, { view });
        const openByClaimId = new Map<string, string>();
        if (excludedTxIds.length > 0) {
          const filteredReport = await getPersonalSettlements(
            tx,
            view,
            listed.asOf,
            { scopeIds, excludeTransactionIds: excludedTxIds },
          );
          for (const bal of filteredReport.value ?? []) {
            openByClaimId.set(bal.id, bal.open.minor.toString(10));
          }
        } else {
          for (const bal of listed.report.value ?? []) {
            openByClaimId.set(bal.id, bal.open.minor);
          }
        }

        const visibleClaims =
          excludedTxIdSet.size > 0
            ? listed.claims.filter(
                (claim) =>
                  claim.transactionId === null ||
                  !excludedTxIdSet.has(claim.transactionId),
              )
            : listed.claims;

        const mappedAll = visibleClaims.map((claim) => {
          const openMinor = openByClaimId.get(claim.id) ?? claim.principalMinor;
          return {
            id: claim.id,
            partyId: claim.partyId,
            partyAlias: maskText(claim.partyAlias),
            kind: claim.kind,
            principalMinor: claim.principalMinor,
            openMinor,
            currency: claim.currency,
            occurredOn: claim.occurredOn,
            dueOn: claim.dueOn,
            note: maskNullable(claim.note),
            visibility: claim.visibility,
            revision: claim.revision,
          };
        });

        const filtered = includeSettled
          ? mappedAll
          : mappedAll.filter((c) => BigInt(c.openMinor) > 0n);
        const truncated = filtered.length > limit;
        const loans = filtered.slice(0, limit);

        const parties = listed.parties
          .slice(0, MAX_LOCAL_PARTIES_LIMIT)
          .map((party) => ({
            id: party.id,
            alias: maskText(party.alias),
            visibility: party.visibility,
          }));

        return {
          view,
          asOf: listed.asOf,
          baseCurrency: listed.baseCurrency,
          truncated,
          loans,
          parties,
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_workspace_modules": {
      parseContextReadArgs<Record<string, never>>(
        "list_workspace_modules",
        rawArgs,
      );
      const result = await runScoped(async (tx) => {
        const prefs = await getWorkspacePreferences(tx);
        const enabledSet = new Set<ModuleKey>(prefs.enabledModules);
        const availableModules = MODULE_KEYS.filter((key) => {
          const def = MODULE_CATALOG[key];
          return (
            def.requiredWorkspaceKind === null ||
            def.requiredWorkspaceKind === prefs.workspaceKind
          );
        }).map((key) => {
          const def = MODULE_CATALOG[key];
          return {
            key,
            enabled: enabledSet.has(key),
            optIn: def.optIn,
            requires: [...def.requires],
          };
        });

        return {
          workspaceKind: prefs.workspaceKind,
          country: prefs.country,
          baseCurrency: prefs.baseCurrency,
          enabledModules: [...prefs.enabledModules],
          availableModules,
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_payment_methods": {
      const args = parseContextReadArgs<{
        view?: View;
        accountId?: Id;
        includeArchived?: boolean;
        limit?: number;
      }>("list_payment_methods", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listPaymentMethods(tx, {
          view,
          includeArchived: args.includeArchived ? "true" : "false",
          ...(args.accountId !== undefined
            ? { accountId: args.accountId }
            : {}),
        });
        const truncated = listed.paymentMethods.length > limit;
        const rows = listed.paymentMethods.slice(0, limit);
        return {
          view,
          day: listed.day,
          truncated,
          paymentMethods: rows.map((pm) => ({
            id: pm.id,
            accountId: pm.accountId,
            accountName: maskText(pm.accountName),
            accountCurrency: pm.accountCurrency,
            label: maskText(pm.label),
            kind: pm.kind,
            last4: pm.last4,
            expiryMonth: pm.expiryMonth,
            isExpired: pm.isExpired,
            linkedSubscriptionCount: pm.linkedSubscriptionCount,
            visibility: pm.visibility,
            archivedAt: pm.archivedAt,
            revision: pm.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_inbox_events": {
      const args = parseContextReadArgs<{
        state?:
          | "pending"
          | "review_required"
          | "accepted"
          | "matched"
          | "rejected"
          | "expired"
          | "all";
        limit?: number;
      }>("list_inbox_events", rawArgs);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      const stateFilter = args.state ?? "pending";

      const result = await runScoped(async (tx) => {
        if (options.pinnedView === "ours") {
          return {
            state: stateFilter,
            pendingCount: 0,
            reviewRequiredCount: 0,
            truncated: false,
            events: [],
          };
        }
        const listed = await listInboxEvents(tx, {
          state: stateFilter,
          limit: String(limit + 1),
        });
        const truncated = listed.events.length > limit;
        const rows = listed.events.slice(0, limit);
        return {
          state: stateFilter,
          pendingCount: listed.pendingCount,
          reviewRequiredCount: listed.reviewRequiredCount,
          truncated,
          events: rows.map((evt) => ({
            id: evt.id,
            accountAlias: maskText(evt.accountAlias),
            defaultAccountId: evt.defaultAccountId,
            defaultAccountName: maskText(evt.defaultAccountName),
            defaultAccountCurrency: evt.defaultAccountCurrency,
            source: evt.source,
            amountMinor: evt.amountMinor,
            currency: evt.currency,
            occurredAt: evt.occurredAt,
            bookedOn: evt.bookedOn,
            merchant: maskText(evt.merchant),
            state: evt.state,
            suggestedCategoryId: evt.suggestedCategoryId,
            suggestedCategoryName: maskNullable(evt.suggestedCategoryName),
            expiresAt: evt.expiresAt,
            revision: evt.revision,
          })),
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_portfolios": {
      const args = parseContextReadArgs<{
        view?: View;
        includeArchived?: boolean;
        instrumentQuery?: string;
        instrumentKind?: InstrumentKind;
        limit?: number;
      }>("list_portfolios", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listPortfoliosApi(tx, {
          view,
          includeArchived: args.includeArchived === true,
        });
        const truncated = listed.portfolios.length > limit;
        const portfolios = listed.portfolios.slice(0, limit).map((pf) => ({
          id: pf.id,
          name: maskText(pf.name),
          taxWrapper: pf.taxWrapper,
          assetClass: pf.assetClass,
          currency: pf.currency,
          brokerName: maskNullable(pf.brokerName),
          settlementAccountId: pf.settlementAccountId,
          settlementAccountName: maskNullable(pf.settlementAccountName),
          visibility: pf.visibility,
          tradeCount: pf.tradeCount,
          archivedAt: pf.archivedAt,
          revision: pf.revision,
          positions: pf.positions.slice(0, 50).map((pos) => ({
            instrumentId: pos.instrument.id,
            symbol: maskText(pos.instrument.symbol),
            isin: pos.instrument.isin,
            mic: pos.instrument.mic,
            name: maskText(pos.instrument.name),
            kind: pos.instrument.kind,
            currency: pos.instrument.currency,
            quantityAtoms: pos.quantity.atoms,
            quantityScale: pos.quantity.scale,
          })),
        }));

        let instruments: Array<{
          id: string;
          symbol: string;
          isin: string | null;
          mic: string | null;
          name: string;
          kind: string;
          currency: string;
          scale: number;
        }> = [];
        if (
          args.instrumentQuery !== undefined ||
          args.instrumentKind !== undefined
        ) {
          const found = await searchInstruments(tx, {
            ...(args.instrumentQuery !== undefined
              ? { q: args.instrumentQuery }
              : {}),
            ...(args.instrumentKind !== undefined
              ? { kind: args.instrumentKind }
              : {}),
            limit,
          });
          instruments = found.slice(0, limit).map((inst) => ({
            id: inst.id,
            symbol: maskText(inst.symbol),
            isin: inst.isin,
            mic: inst.mic,
            name: maskText(inst.name),
            kind: inst.kind,
            currency: inst.currency,
            scale: inst.scale,
          }));
        }

        return {
          view,
          truncated,
          portfolios,
          instruments,
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_assets": {
      const args = parseContextReadArgs<{
        view?: View;
        assetKind?: PropertyAssetKind;
        includeArchived?: boolean;
        limit?: number;
      }>("list_assets", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listPropertyAssets(tx, {
          view,
          ...(args.assetKind !== undefined
            ? { assetKind: args.assetKind }
            : {}),
          includeArchived: args.includeArchived === true,
        });
        const truncated = listed.length > limit;
        const assets = listed.slice(0, limit).map((asset) => ({
          id: asset.id,
          name: maskText(asset.name),
          assetKind: asset.assetKind,
          currency: asset.currency,
          acquiredOn: asset.acquiredOn,
          acquisitionCostMinor: asset.acquisitionCostMinor,
          disposedOn: asset.disposedOn,
          disposalProceedsMinor: asset.disposalProceedsMinor,
          latestAppraisalValueMinor: asset.latestAppraisalValueMinor,
          latestAppraisalOn: asset.latestAppraisalOn,
          visibility: asset.visibility,
          archivedAt: asset.archivedAt,
          revision: asset.revision,
        }));
        return {
          view,
          truncated,
          assets,
        };
      });
      return sanitizeForLlmToolResult(result);
    }

    case "list_rules": {
      const args = parseContextReadArgs<{
        view?: View;
        enabled?: boolean;
        categoryId?: Id;
        limit?: number;
      }>("list_rules", rawArgs);
      const view = resolveEffectiveView(options.pinnedView, args.view);
      const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);

      const result = await runScoped(async (tx) => {
        const listed = await listRulesApi(tx, {
          view,
          ...(args.enabled !== undefined
            ? { enabled: args.enabled ? "true" : "false" }
            : {}),
          ...(args.categoryId !== undefined
            ? { categoryId: args.categoryId }
            : {}),
        });
        const truncated = listed.rules.length > limit;
        const rules = listed.rules.slice(0, limit).map((rule) => ({
          id: rule.id,
          name: maskText(rule.name),
          priority: rule.priority,
          categoryId: rule.categoryId,
          enabled: rule.enabled,
          filters: {
            ...(rule.filters.payee !== undefined
              ? { payee: maskText(rule.filters.payee) }
              : {}),
            ...(rule.filters.title !== undefined
              ? { title: maskText(rule.filters.title) }
              : {}),
            ...(rule.filters.accountId !== undefined
              ? { accountId: rule.filters.accountId }
              : {}),
            ...(rule.filters.minAmountMinor !== undefined
              ? { minAmountMinor: rule.filters.minAmountMinor }
              : {}),
            ...(rule.filters.maxAmountMinor !== undefined
              ? { maxAmountMinor: rule.filters.maxAmountMinor }
              : {}),
            ...(rule.filters.regex !== undefined
              ? { regex: maskText(rule.filters.regex) }
              : {}),
            ...(rule.filters.regexField !== undefined
              ? { regexField: rule.filters.regexField }
              : {}),
          },
          visibility: rule.visibility,
          revision: rule.revision,
        }));
        return {
          view,
          truncated,
          rules,
        };
      });
      return sanitizeForLlmToolResult(result);
    }
  }
}
