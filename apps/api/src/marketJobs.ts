import {
  assertIsoDay,
  type Ctx,
  type Day,
  enabled,
  type Id,
  type Instant,
  normalizeCurrency,
  type PriceProvider,
  type QuoteBasis,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { type ScopeDb, type Tx, withScope } from "@tresorium/db";
import {
  type QuoteEntitlementTier,
  quotes,
  spotQuote,
} from "@tresorium/providers";
import {
  enqueue,
  enqueueJob,
  type JobExecutionContext,
  type JobHandler,
  type JobRuntime,
} from "./jobs.js";

export const MARKET_REFRESH_QUOTES_JOB_KIND = "market.refresh_quotes" as const;

const DEFAULT_LOOKBACK_DAYS = 7;
const EFFECT_WINDOW_RANGE_RE = /^(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/;

export interface AnonymousInstrumentTarget {
  readonly instrument: string;
  readonly mic: string;
  readonly currency: SupportedCurrency;
}

export interface RefreshWorkspaceTarget {
  readonly ctx: Ctx;
  readonly pool?: ScopeDb;
  readonly role?: "tresorium_app" | "tresorium_worker";
  readonly scopeIds?: readonly Id[];
}

export interface EnqueueMarketRefreshParams {
  readonly from: Day;
  readonly to: Day;
  readonly effectWindow?: string;
}

export interface EnqueueMarketRefreshOptions {
  readonly tx?: Tx;
  readonly pool?: ScopeDb;
  readonly scope?: Scope;
  readonly visibility?: Visibility;
  readonly runtime?: JobRuntime | null;
}

export interface EnqueueMarketRefreshResult {
  readonly enqueued: boolean;
  readonly reason: "module_disabled" | null;
  readonly jobId: Id | null;
}

export interface MarketRefreshLogger {
  readonly info?: (obj: Record<string, unknown>, msg: string) => void;
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface MarketRefreshJobHandlerOptions {
  readonly provider?: PriceProvider;
  readonly resolveProvider?: (
    exec: JobExecutionContext,
  ) => Promise<PriceProvider | null> | PriceProvider | null;
  readonly source?: string;
  readonly licenseTier?: string;
  readonly basis?: QuoteBasis;
  readonly from?: Day;
  readonly to?: Day;
  readonly lookbackDays?: number;
  readonly mode?: "eod" | "spot" | "both";
  readonly entitlementTier?: QuoteEntitlementTier;
  readonly now?: () => Instant;
  readonly logger?: MarketRefreshLogger;
}

export interface MarketRefreshPrepared {
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly targetCount: number;
  readonly refreshedCount: number;
}

async function queryScopeInstrumentsInTx(
  tx: Tx,
  scopeIds?: readonly Id[],
): Promise<AnonymousInstrumentTarget[]> {
  const hasScopeFilter = Array.isArray(scopeIds) && scopeIds.length > 0;
  const res = hasScopeFilter
    ? await tx.client.query<{
        symbol: string;
        mic: string;
        currency: string;
      }>(
        `SELECT DISTINCT
           i.symbol,
           COALESCE(i.mic, '') AS mic,
           i.currency
         FROM public.trades AS t
         JOIN public.instruments AS i
           ON i.id = t.instrument_id
         WHERE t.status = 'active'
           AND t.instrument_id IS NOT NULL
           AND t.scope_id = ANY($1::uuid[])
         ORDER BY i.symbol ASC, mic ASC, i.currency ASC`,
        [scopeIds],
      )
    : await tx.client.query<{
        symbol: string;
        mic: string;
        currency: string;
      }>(
        `SELECT DISTINCT
           i.symbol,
           COALESCE(i.mic, '') AS mic,
           i.currency
         FROM public.trades AS t
         JOIN public.instruments AS i
           ON i.id = t.instrument_id
         WHERE t.status = 'active'
           AND t.instrument_id IS NOT NULL
         ORDER BY i.symbol ASC, mic ASC, i.currency ASC`,
      );

  // Strip all workspace/scope/user identifiers immediately so targets remain strictly anonymous.
  return res.rows.map((row) => ({
    instrument: String(row.symbol).trim(),
    mic: String(row.mic ?? "").trim().toUpperCase(),
    currency: normalizeCurrency(String(row.currency)),
  }));
}

function deduplicateAnonymousTargets(
  targets: readonly AnonymousInstrumentTarget[],
): AnonymousInstrumentTarget[] {
  const unique = new Map<string, AnonymousInstrumentTarget>();
  for (const t of targets) {
    const instrument = t.instrument.trim();
    const mic = t.mic.trim().toUpperCase();
    const currency = normalizeCurrency(t.currency);
    if (instrument.length === 0) continue;
    const key = `${instrument}|${mic}|${currency}`;
    if (!unique.has(key)) {
      unique.set(key, { instrument, mic, currency });
    }
  }
  return [...unique.values()].sort(
    (a, b) =>
      a.instrument.localeCompare(b.instrument) ||
      a.mic.localeCompare(b.mic) ||
      a.currency.localeCompare(b.currency),
  );
}

/**
 * Collects unique `(instrument, mic, currency)` refresh targets strictly from
 * workspaces with `investments_net_worth` enabled and discards every tenant/holder
 * identifier before returning.
 */
export async function collectAnonymousRefreshTargets(
  workspaces: readonly RefreshWorkspaceTarget[],
): Promise<AnonymousInstrumentTarget[]> {
  const collected: AnonymousInstrumentTarget[] = [];

  for (const ws of workspaces) {
    const items = await withScope(
      ws.ctx,
      async (tx) => {
        const isInvestmentsEnabled = await enabled(tx, "investments_net_worth");
        if (!isInvestmentsEnabled) {
          return [];
        }
        return await queryScopeInstrumentsInTx(tx, ws.scopeIds);
      },
      {
        ...(ws.pool ? { pool: ws.pool } : {}),
        ...(ws.role ? { role: ws.role } : {}),
      },
    );
    for (const item of items) {
      collected.push(item);
    }
  }

  return deduplicateAnonymousTargets(collected);
}

async function resolveDefaultScopeInTx(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<Scope> {
  const res =
    visibility === "private"
      ? await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'private'
             AND owner_user_id = $2::uuid
           LIMIT 1`,
          [ctx.workspace_id, ctx.user_id],
        )
      : await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'shared'
           LIMIT 1`,
          [ctx.workspace_id],
        );

  const row = res.rows[0];
  if (!row) {
    throw new ValidationError("Unable to resolve scope for market quote refresh", {
      code: "INVALID_SCOPE",
    });
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

/**
 * Enqueues a `market.refresh_quotes` background job strictly when the workspace's
 * `investments_net_worth` module is enabled. When disabled, performs zero enqueues
 * and zero provider calls.
 */
export async function enqueueMarketRefresh(
  ctx: Ctx,
  params: EnqueueMarketRefreshParams,
  options: EnqueueMarketRefreshOptions = {},
): Promise<EnqueueMarketRefreshResult> {
  const from = assertIsoDay(params.from);
  const to = assertIsoDay(params.to);
  if (from > to) {
    throw new ValidationError(
      `Invalid market refresh range: from (${from}) must be <= to (${to})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const effectWindow = (params.effectWindow ?? `${from}:${to}`).trim();

  const runInTx = async (tx: Tx): Promise<EnqueueMarketRefreshResult> => {
    const isEnabled = await enabled(tx, "investments_net_worth");
    if (!isEnabled) {
      return { enqueued: false, reason: "module_disabled", jobId: null };
    }
    const targetScope =
      options.scope ??
      (await resolveDefaultScopeInTx(tx, ctx, options.visibility ?? "shared"));

    const record = await enqueueJob(
      MARKET_REFRESH_QUOTES_JOB_KIND,
      targetScope.scope_id,
      effectWindow,
      {
        tx,
        scope: targetScope,
        moduleKey: "investments_net_worth",
        ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
      },
    );
    return { enqueued: true, reason: null, jobId: record.id };
  };

  if (options.tx) {
    return await runInTx(options.tx);
  }
  return await withScope(
    ctx,
    runInTx,
    options.pool ? { pool: options.pool } : {},
  );
}

/**
 * Convenience fire-and-forget wrapper built directly on M2-04 `enqueue(...)`.
 */
export async function scheduleMarketRefreshWindow(
  tx: Tx,
  scope: Scope,
  from: Day,
  to: Day,
  options: { readonly runtime?: JobRuntime | null } = {},
): Promise<boolean> {
  const isEnabled = await enabled(tx, "investments_net_worth");
  if (!isEnabled) return false;
  const startDay = assertIsoDay(from);
  const endDay = assertIsoDay(to);
  if (startDay > endDay) {
    throw new ValidationError(
      `Invalid market refresh range: from (${startDay}) must be <= to (${endDay})`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  await enqueue(
    MARKET_REFRESH_QUOTES_JOB_KIND,
    scope.scope_id,
    `${startDay}:${endDay}`,
    {
      tx,
      scope,
      moduleKey: "investments_net_worth",
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    },
  );
  return true;
}

function resolveRefreshDateRange(
  exec: JobExecutionContext,
  options: MarketRefreshJobHandlerOptions,
  nowIso: Instant,
): { readonly from: Day; readonly to: Day } {
  if (options.from && options.to) {
    return {
      from: assertIsoDay(options.from),
      to: assertIsoDay(options.to),
    };
  }
  const match = EFFECT_WINDOW_RANGE_RE.exec(exec.effectWindow.trim());
  if (match) {
    return {
      from: assertIsoDay(match[1]!),
      to: assertIsoDay(match[2]!),
    };
  }
  const today = assertIsoDay(nowIso.slice(0, 10));
  const lookback = Math.max(
    1,
    Math.min(365, Math.trunc(options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS)),
  );
  const start = Temporal.PlainDate.from(today)
    .subtract({ days: lookback - 1 })
    .toString();
  return { from: start, to: today };
}

/**
 * Refreshes quotes for anonymous deduplicated targets across active workspaces
 * strictly outside any DB transaction, using shared coalescing leases.
 */
export async function refreshActiveModuleQuotes(
  workspaces: readonly RefreshWorkspaceTarget[],
  provider: PriceProvider,
  options: {
    readonly writerDb: ScopeDb;
    readonly readerDb?: ScopeDb;
    readonly from: Day;
    readonly to: Day;
    readonly source?: string;
    readonly licenseTier?: string;
    readonly basis?: QuoteBasis;
    readonly mode?: "eod" | "spot" | "both";
    readonly entitlementTier?: QuoteEntitlementTier;
    readonly now?: () => Instant;
    readonly logger?: MarketRefreshLogger;
  },
): Promise<{
  readonly targets: readonly AnonymousInstrumentTarget[];
  readonly refreshedCount: number;
}> {
  const from = assertIsoDay(options.from);
  const to = assertIsoDay(options.to);
  const targets = await collectAnonymousRefreshTargets(workspaces);
  if (targets.length === 0) {
    return { targets: [], refreshedCount: 0 };
  }

  const mode = options.mode ?? "eod";
  let refreshedCount = 0;

  for (const target of targets) {
    if (mode === "eod" || mode === "both") {
      await quotes(provider, target.instrument, target.currency, from, to, {
        db: options.readerDb ?? options.writerDb,
        writerDb: options.writerDb,
        mic: target.mic,
        ...(options.source !== undefined ? { source: options.source } : {}),
        ...(options.licenseTier !== undefined
          ? { licenseTier: options.licenseTier }
          : {}),
        ...(options.basis !== undefined ? { basis: options.basis } : {}),
        ...(options.entitlementTier !== undefined
          ? { entitlementTier: options.entitlementTier }
          : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      refreshedCount += 1;
    }

    if (mode === "spot" || mode === "both") {
      await spotQuote(provider, target.instrument, target.currency, {
        db: options.readerDb ?? options.writerDb,
        writerDb: options.writerDb,
        mic: target.mic,
        ...(options.source !== undefined ? { source: options.source } : {}),
        ...(options.licenseTier !== undefined
          ? { licenseTier: options.licenseTier }
          : {}),
        ...(options.basis !== undefined ? { basis: options.basis } : {}),
        ...(options.entitlementTier !== undefined
          ? { entitlementTier: options.entitlementTier }
          : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      if (mode === "spot") {
        refreshedCount += 1;
      }
    }
  }

  // Strictly anonymous summary logging: ZERO workspace_id, user_id, scope_id, or holder identity!
  options.logger?.info?.(
    {
      targetCount: targets.length,
      refreshedCount,
      symbols: targets.map((t) => `${t.instrument}:${t.mic}:${t.currency}`),
    },
    "Completed anonymous market quote refresh",
  );

  return { targets, refreshedCount };
}

/**
 * M2-04 durable background job handler for `market.refresh_quotes`.
 *
 * - Runs external quote fetches strictly inside `prepare()` (outside DB transactions).
 * - Checks `investments_net_worth` module enablement both before and inside `commit()`.
 * - Strips all holder/workspace/user identifiers before calling providers or logging.
 */
export function createMarketRefreshJobHandler(
  options: MarketRefreshJobHandlerOptions = {},
): JobHandler<MarketRefreshPrepared> {
  return {
    moduleKey: "investments_net_worth",
    allowedRoles: ["owner", "member"],
    prepare: async (exec): Promise<MarketRefreshPrepared> => {
      const now = options.now ?? (() => new Date().toISOString());
      const resolvedProvider = options.resolveProvider
        ? await options.resolveProvider(exec)
        : (options.provider ?? null);

      const scopeCheck = await withScope(
        exec.ctx,
        async (tx) => {
          const isInvestmentsEnabled = await enabled(tx, "investments_net_worth");
          if (!isInvestmentsEnabled) {
            return { enabled: false as const, targets: [] as AnonymousInstrumentTarget[] };
          }
          const targets = await queryScopeInstrumentsInTx(tx, [exec.scope.scope_id]);
          return { enabled: true as const, targets: deduplicateAnonymousTargets(targets) };
        },
        {
          pool: exec.pool,
          role: "tresorium_worker",
          expectedEpoch: exec.actorEpoch,
        },
      );

      if (!scopeCheck.enabled) {
        return {
          skipped: true,
          reason: "module_disabled",
          targetCount: 0,
          refreshedCount: 0,
        };
      }

      if (!resolvedProvider) {
        return {
          skipped: true,
          reason: "provider_not_configured",
          targetCount: scopeCheck.targets.length,
          refreshedCount: 0,
        };
      }

      if (scopeCheck.targets.length === 0) {
        return {
          skipped: false,
          reason: null,
          targetCount: 0,
          refreshedCount: 0,
        };
      }

      const { from, to } = resolveRefreshDateRange(exec, options, now());
      const mode = options.mode ?? "eod";
      let refreshedCount = 0;

      for (const target of scopeCheck.targets) {
        if (exec.signal.aborted) {
          break;
        }
        if (mode === "eod" || mode === "both") {
          await quotes(
            resolvedProvider,
            target.instrument,
            target.currency,
            from,
            to,
            {
              db: exec.pool,
              writerDb: exec.pool,
              mic: target.mic,
              ...(options.source !== undefined ? { source: options.source } : {}),
              ...(options.licenseTier !== undefined
                ? { licenseTier: options.licenseTier }
                : {}),
              ...(options.basis !== undefined ? { basis: options.basis } : {}),
              ...(options.entitlementTier !== undefined
                ? { entitlementTier: options.entitlementTier }
                : {}),
              now,
            },
          );
          refreshedCount += 1;
        }
        if (mode === "spot" || mode === "both") {
          await spotQuote(
            resolvedProvider,
            target.instrument,
            target.currency,
            {
              db: exec.pool,
              writerDb: exec.pool,
              mic: target.mic,
              ...(options.source !== undefined ? { source: options.source } : {}),
              ...(options.licenseTier !== undefined
                ? { licenseTier: options.licenseTier }
                : {}),
              ...(options.basis !== undefined ? { basis: options.basis } : {}),
              ...(options.entitlementTier !== undefined
                ? { entitlementTier: options.entitlementTier }
                : {}),
              now,
            },
          );
          if (mode === "spot") {
            refreshedCount += 1;
          }
        }
      }

      // Strictly anonymous log payload (ZERO tenant or holder identifiers)
      options.logger?.info?.(
        {
          targetCount: scopeCheck.targets.length,
          refreshedCount,
          symbols: scopeCheck.targets.map(
            (t) => `${t.instrument}:${t.mic}:${t.currency}`,
          ),
        },
        "Refreshed anonymous market quote targets",
      );

      return {
        skipped: false,
        reason: null,
        targetCount: scopeCheck.targets.length,
        refreshedCount,
      };
    },
    commit: async (_tx, _exec, _prepared) => {
      // Quote persistence already executed with lease fencing outside job_effects lock;
      // job_effects deduplication row + module check commit atomically here.
    },
  };
}
