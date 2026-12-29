import {
  ListPortfolioPlansQuerySchema,
  ListPortfolioPlansResponseSchema,
  type PlanTargetDto,
  type PortfolioPlanDto,
  PortfolioPlanIdParamsSchema,
  PortfolioPlanResponseSchema,
  type PutPortfolioPlanBodyDto,
  PutPortfolioPlanBodySchema,
  type RebalanceBodyDto,
  RebalanceBodySchema,
  type RebalanceItemDto,
  type RebalanceResponseDto,
  RebalanceResponseSchema,
} from "@tresorium/contracts";
import {
  computeBuyFee,
  type Ctx,
  NotFoundError,
  REBALANCE_BPS_TOTAL,
  type RebalanceObjective,
  rebalance,
  type Target,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { type AuditDb } from "./audit.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterPortfolioPlanRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface PortfolioPlanDbRow {
  id: string;
  workspace_id: string;
  scope_id: string;
  owner_user_id: string;
  visibility: Visibility;
  name: string;
  currency: string;
  objective: RebalanceObjective;
  axis: "asset_class" | "instrument" | "currency" | "region";
  version: string;
  assumptions: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
  revision: string;
}

interface PlanPortfolioDbRow {
  plan_id: string;
  portfolio_id: string;
}

interface PlanTargetDbRow {
  id: string;
  plan_id: string;
  axis: "asset_class" | "instrument" | "currency" | "region";
  target_key: string;
  label: string;
  portfolio_id: string | null;
  instrument_id: string | null;
  target_bps: string;
  lot_cost_minor: string;
  fee_minor: string;
  fee_bps: string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseBigIntMinor(raw: string, field: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    throw new ValidationError(`Invalid integer amount for ${field}`);
  }
}

function computeShareBps(part: bigint, total: bigint): number {
  if (total <= 0n || part <= 0n) return 0;
  const bps = (part * REBALANCE_BPS_TOTAL + total / 2n) / total;
  if (bps > REBALANCE_BPS_TOTAL) return 10000;
  return Number(bps);
}

async function resolveWriteScope(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<{ scopeId: string; ownerUserId: string; visibility: Visibility }> {
  const res = await tx.client.query<{
    id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    visibility === "private"
      ? `SELECT id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'private'
           AND owner_user_id = $2::uuid
         LIMIT 1`
      : `SELECT id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'shared'
         LIMIT 1`,
    visibility === "private" ? [ctx.workspace_id, ctx.user_id] : [ctx.workspace_id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError(`No ${visibility} scope found in workspace`);
  }
  return {
    scopeId: row.id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
  };
}

async function hydratePlans(
  tx: Tx,
  planRows: readonly PortfolioPlanDbRow[],
): Promise<PortfolioPlanDto[]> {
  if (planRows.length === 0) return [];
  const planIds = planRows.map((p) => p.id);

  const [ppRes, ptRes] = await Promise.all([
    tx.client.query<PlanPortfolioDbRow>(
      `SELECT plan_id, portfolio_id
       FROM public.plan_portfolios
       WHERE plan_id = ANY($1::uuid[])
       ORDER BY portfolio_id ASC`,
      [planIds],
    ),
    tx.client.query<PlanTargetDbRow>(
      `SELECT id, plan_id, axis, target_key, label, portfolio_id, instrument_id,
              target_bps::text AS target_bps,
              lot_cost_minor::text AS lot_cost_minor,
              fee_minor::text AS fee_minor,
              fee_bps::text AS fee_bps
       FROM public.plan_targets
       WHERE plan_id = ANY($1::uuid[])
       ORDER BY target_key ASC`,
      [planIds],
    ),
  ]);

  const portfoliosByPlan = new Map<string, string[]>();
  for (const row of ppRes.rows) {
    const arr = portfoliosByPlan.get(row.plan_id) ?? [];
    arr.push(row.portfolio_id);
    portfoliosByPlan.set(row.plan_id, arr);
  }

  const targetsByPlan = new Map<string, PlanTargetDto[]>();
  for (const row of ptRes.rows) {
    const arr = targetsByPlan.get(row.plan_id) ?? [];
    arr.push({
      id: row.id,
      targetKey: row.target_key,
      label: row.label,
      axis: row.axis,
      portfolioId: row.portfolio_id,
      instrumentId: row.instrument_id,
      targetBps: Number(row.target_bps),
      lotCostMinor: row.lot_cost_minor,
      feeMinor: row.fee_minor,
      feeBps: Number(row.fee_bps),
    });
    targetsByPlan.set(row.plan_id, arr);
  }

  return planRows.map((row) => ({
    id: row.id,
    visibility: row.visibility,
    ownerUserId: row.owner_user_id,
    name: row.name,
    currency: row.currency as PortfolioPlanDto["currency"],
    objective: row.objective,
    axis: row.axis,
    version: row.version,
    assumptions: row.assumptions ?? {},
    portfolioIds: portfoliosByPlan.get(row.id) ?? [],
    targets: targetsByPlan.get(row.id) ?? [],
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    revision: row.revision,
  }));
}

export async function listPortfolioPlans(
  tx: Tx,
  ctx: Ctx,
  viewParam?: string,
): Promise<PortfolioPlanDto[]> {
  const view = parseViewParam(viewParam);
  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) return [];

  const res = await tx.client.query<PortfolioPlanDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            name, currency, objective, axis, version::text AS version,
            assumptions, created_at, updated_at, revision::text AS revision
     FROM public.portfolio_plans
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
     ORDER BY updated_at DESC, id ASC`,
    [ctx.workspace_id, scopeIds],
  );
  return hydratePlans(tx, res.rows);
}

export async function upsertPortfolioPlan(
  tx: Tx,
  ctx: Ctx,
  planId: string,
  body: PutPortfolioPlanBodyDto,
): Promise<PortfolioPlanDto> {
  // Validate target bps sum === 10000 and unique keys
  const seenKeys = new Set<string>();
  let bpsSum = 0;
  for (const t of body.targets) {
    if (seenKeys.has(t.targetKey)) {
      throw new ValidationError(`Duplicate targetKey '${t.targetKey}'`);
    }
    seenKeys.add(t.targetKey);
    bpsSum += t.targetBps;
  }
  if (bpsSum !== 10000) {
    throw new ValidationError(
      `Target weights must sum to 10000 bp (100.00%), got ${bpsSum}`,
      { code: "INVALID_TARGET_SUM" },
    );
  }

  const desiredVisibility: Visibility = body.visibility ?? "private";
  const targetScope = await resolveWriteScope(tx, ctx, desiredVisibility);

  // Check if plan already exists (in visible scope)
  const existingRes = await tx.client.query<PortfolioPlanDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            name, currency, objective, axis, version::text AS version,
            assumptions, created_at, updated_at, revision::text AS revision
     FROM public.portfolio_plans
     WHERE workspace_id = $1::uuid AND id = $2::uuid`,
    [ctx.workspace_id, planId],
  );
  const existing = existingRes.rows[0];
  const effectiveScope = existing
    ? {
        scopeId: existing.scope_id,
        ownerUserId: existing.owner_user_id,
        visibility: existing.visibility,
      }
    : targetScope;

  if (existing && body.visibility && body.visibility !== existing.visibility) {
    throw new ValidationError("Cannot change visibility of an existing portfolio plan");
  }

  // Verify every referenced portfolio belongs to the EXACT SAME scope (no foreign/cross-scope links)
  const uniquePortfolioIds = [...new Set(body.portfolioIds ?? [])];
  const targetPortfolioIds = body.targets
    .map((t) => t.portfolioId)
    .filter((id): id is string => Boolean(id));
  const allReferencedPortfolioIds = [
    ...new Set([...uniquePortfolioIds, ...targetPortfolioIds]),
  ];

  if (allReferencedPortfolioIds.length > 0) {
    const portRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND owner_user_id = $3::uuid
         AND visibility = $4
         AND id = ANY($5::uuid[])`,
      [
        ctx.workspace_id,
        effectiveScope.scopeId,
        effectiveScope.ownerUserId,
        effectiveScope.visibility,
        allReferencedPortfolioIds,
      ],
    );
    if (portRes.rows.length !== allReferencedPortfolioIds.length) {
      throw new ValidationError(
        "All linked portfolios must be accessible within the exact same scope as the plan",
        { code: "PORTFOLIO_SCOPE_MISMATCH" },
      );
    }
  }

  // Upsert portfolio_plans
  let savedPlan: PortfolioPlanDbRow;
  if (existing) {
    // Delete old targets first if axis changed so composite FK (plan_id, axis) stays valid
    await tx.client.query(
      `DELETE FROM public.plan_targets
       WHERE workspace_id = $1::uuid AND plan_id = $2::uuid`,
      [ctx.workspace_id, planId],
    );
    await tx.client.query(
      `DELETE FROM public.plan_portfolios
       WHERE workspace_id = $1::uuid AND plan_id = $2::uuid`,
      [ctx.workspace_id, planId],
    );
    const updRes = await tx.client.query<PortfolioPlanDbRow>(
      `UPDATE public.portfolio_plans
       SET name = $3,
           currency = $4,
           objective = $5,
           axis = $6,
           version = version + 1,
           assumptions = $7::jsonb,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid AND id = $2::uuid
       RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                 name, currency, objective, axis, version::text AS version,
                 assumptions, created_at, updated_at, revision::text AS revision`,
      [
        ctx.workspace_id,
        planId,
        body.name,
        body.currency,
        body.objective,
        body.axis,
        JSON.stringify(body.assumptions ?? {}),
      ],
    );
    savedPlan = updRes.rows[0]!;
  } else {
    const insRes = await tx.client.query<PortfolioPlanDbRow>(
      `INSERT INTO public.portfolio_plans (
         id, workspace_id, scope_id, owner_user_id, visibility,
         name, currency, objective, axis, version, assumptions
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, 1, $10::jsonb)
       RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                 name, currency, objective, axis, version::text AS version,
                 assumptions, created_at, updated_at, revision::text AS revision`,
      [
        planId,
        ctx.workspace_id,
        effectiveScope.scopeId,
        effectiveScope.ownerUserId,
        effectiveScope.visibility,
        body.name,
        body.currency,
        body.objective,
        body.axis,
        JSON.stringify(body.assumptions ?? {}),
      ],
    );
    savedPlan = insRes.rows[0]!;
  }

  for (const portfolioId of uniquePortfolioIds) {
    await tx.client.query(
      `INSERT INTO public.plan_portfolios (
         workspace_id, scope_id, owner_user_id, visibility, plan_id, portfolio_id
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6::uuid)`,
      [
        ctx.workspace_id,
        effectiveScope.scopeId,
        effectiveScope.ownerUserId,
        effectiveScope.visibility,
        planId,
        portfolioId,
      ],
    );
  }

  for (const t of body.targets) {
    await tx.client.query(
      `INSERT INTO public.plan_targets (
         workspace_id, scope_id, owner_user_id, visibility, plan_id, axis,
         target_key, label, portfolio_id, instrument_id,
         target_bps, lot_cost_minor, fee_minor, fee_bps
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6,
         $7, $8, $9::uuid, $10::uuid,
         $11::bigint, $12::bigint, $13::bigint, $14::bigint
       )`,
      [
        ctx.workspace_id,
        effectiveScope.scopeId,
        effectiveScope.ownerUserId,
        effectiveScope.visibility,
        planId,
        body.axis,
        t.targetKey,
        t.label,
        t.portfolioId ?? null,
        t.instrumentId ?? null,
        t.targetBps,
        t.lotCostMinor ?? "1",
        t.feeMinor ?? "0",
        t.feeBps ?? 0,
      ],
    );
  }

  const [hydrated] = await hydratePlans(tx, [savedPlan]);
  return hydrated!;
}

export async function computeRebalance(
  tx: Tx,
  ctx: Ctx,
  body: RebalanceBodyDto,
): Promise<RebalanceResponseDto> {
  let loadedPlan: PortfolioPlanDto | null = null;
  if (body.planId) {
    const planRes = await tx.client.query<PortfolioPlanDbRow>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
              name, currency, objective, axis, version::text AS version,
              assumptions, created_at, updated_at, revision::text AS revision
       FROM public.portfolio_plans
       WHERE workspace_id = $1::uuid AND id = $2::uuid`,
      [ctx.workspace_id, body.planId],
    );
    const row = planRes.rows[0];
    if (!row) {
      throw new NotFoundError("Portfolio plan not found");
    }
    const [hydrated] = await hydratePlans(tx, [row]);
    loadedPlan = hydrated!;
  }

  const objective: RebalanceObjective =
    body.objective ?? loadedPlan?.objective ?? "squared";
  const currency = body.currency ?? loadedPlan?.currency ?? "PLN";
  const cash = parseBigIntMinor(body.cashMinor, "cashMinor");

  const resolvedTargets: Array<{ target: Target; label: string }> = [];
  if (body.targets && body.targets.length > 0) {
    for (const t of body.targets) {
      resolvedTargets.push({
        label: t.label ?? t.id,
        target: {
          id: t.id,
          current: parseBigIntMinor(t.currentMinor, "currentMinor"),
          bps: BigInt(t.bps),
          lotCost: parseBigIntMinor(t.lotCostMinor ?? "1", "lotCostMinor"),
          fee: parseBigIntMinor(t.feeMinor ?? "0", "feeMinor"),
          feeBps: BigInt(t.feeBps ?? 0),
        },
      });
    }
  } else if (loadedPlan && loadedPlan.targets.length > 0) {
    // I3: Resolve actual accessible holdings for linked portfolios (never blindly default to 0n)
    const holdingsByInstrument = new Map<string, bigint>();
    const holdingsByAssetClass = new Map<string, bigint>();

    if (loadedPlan.portfolioIds.length > 0) {
      const posRes = await tx.client.query<{
        instrument_id: string;
        instrument_kind: string;
        net_gross_minor: string;
      }>(
        `SELECT t.instrument_id,
                i.kind AS instrument_kind,
                COALESCE(SUM(
                  CASE
                    WHEN t.kind IN ('buy', 'transfer_in', 'grant') THEN COALESCE(t.gross_minor, 0)
                    WHEN t.kind IN ('sell', 'transfer_out') THEN -COALESCE(t.gross_minor, 0)
                    ELSE 0
                  END
                ), 0)::text AS net_gross_minor
         FROM public.trades t
         JOIN public.instruments i ON i.id = t.instrument_id
         WHERE t.workspace_id = $1::uuid
           AND t.portfolio_id = ANY($2::uuid[])
           AND t.status = 'active'
           AND t.instrument_id IS NOT NULL
         GROUP BY t.instrument_id, i.kind`,
        [ctx.workspace_id, loadedPlan.portfolioIds],
      );
      for (const row of posRes.rows) {
        const val = BigInt(row.net_gross_minor);
        const clamped = val > 0n ? val : 0n;
        holdingsByInstrument.set(
          row.instrument_id,
          (holdingsByInstrument.get(row.instrument_id) ?? 0n) + clamped,
        );
        holdingsByAssetClass.set(
          row.instrument_kind,
          (holdingsByAssetClass.get(row.instrument_kind) ?? 0n) + clamped,
        );
      }
    }

    for (const t of loadedPlan.targets) {
      let resolvedCurrent = 0n;
      if (t.instrumentId && holdingsByInstrument.has(t.instrumentId)) {
        resolvedCurrent = holdingsByInstrument.get(t.instrumentId)!;
      } else if (holdingsByAssetClass.has(t.targetKey)) {
        resolvedCurrent = holdingsByAssetClass.get(t.targetKey)!;
      }
      resolvedTargets.push({
        label: t.label,
        target: {
          id: t.targetKey,
          current: resolvedCurrent,
          bps: BigInt(t.targetBps),
          lotCost: parseBigIntMinor(t.lotCostMinor, "lotCostMinor"),
          fee: parseBigIntMinor(t.feeMinor, "feeMinor"),
          feeBps: BigInt(t.feeBps),
        },
      });
    }
  } else {
    throw new ValidationError(
      "Either targets or a planId with defined targets must be provided",
    );
  }

  const coreTargets = resolvedTargets.map((r) => r.target);
  const allocation = rebalance({
    targets: coreTargets,
    cash,
    objective,
  });

  let totalBefore = 0n;
  let totalBought = 0n;
  for (let i = 0; i < coreTargets.length; i++) {
    totalBefore += coreTargets[i]!.current;
    totalBought += allocation.buys[i]!;
  }
  const totalAfter = totalBefore + totalBought;

  const items: RebalanceItemDto[] = resolvedTargets.map((entry, idx) => {
    const buy = allocation.buys[idx]!;
    const fee = computeBuyFee(entry.target, buy);
    const after = entry.target.current + buy;
    return {
      id: entry.target.id,
      label: entry.label,
      targetBps: Number(entry.target.bps),
      currentMinor: entry.target.current.toString(),
      buyMinor: buy.toString(),
      feeMinor: fee.toString(),
      afterMinor: after.toString(),
      driftMinor: allocation.drift[idx]!.toString(),
      beforeBps: computeShareBps(entry.target.current, totalBefore),
      afterBps: computeShareBps(after, totalAfter),
    };
  });

  return {
    planId: loadedPlan?.id ?? null,
    objective,
    currency: currency as RebalanceResponseDto["currency"],
    cashMinor: cash.toString(),
    totalBeforeMinor: totalBefore.toString(),
    totalAfterMinor: totalAfter.toString(),
    noSalesOnly: true,
    noSalesNotice:
      "Contribution-only rebalancing proposes no sales and places no broker orders. 'No capital-gains tax' refers strictly to avoiding disposals in this allocation and is not a guarantee against other taxes or fees.",
    allocation: {
      buys: allocation.buys.map((b) => b.toString()),
      feesMinor: allocation.fees.toString(),
      unusedMinor: allocation.unused.toString(),
      drift: allocation.drift.map((d) => d.toString()),
      extraMinor: allocation.extra !== null ? allocation.extra.toString() : null,
      extraUnconstrainedMinor:
        allocation.extraUnconstrained !== null
          ? allocation.extraUnconstrained.toString()
          : null,
      extraExplanation: allocation.extraExplanation,
      approximate: allocation.approximate,
      statesExplored: allocation.statesExplored,
    },
    items,
  };
}

export function registerPortfolioPlanRoutes(
  app: FastifyInstance,
  _options: RegisterPortfolioPlanRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/portfolio-plans",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "portfolio_planning",
    summary:
      "List visible contribution-only portfolio rebalancing plans within the active view",
    tags: ["portfolio-planning"],
    querySchema: ListPortfolioPlansQuerySchema,
    responseSchema: ListPortfolioPlansResponseSchema,
    handler: async ({ withScope: runScoped, ctx, query }) => {
      const plans = await runScoped((tx) =>
        listPortfolioPlans(tx, ctx, query.view),
      );
      return { statusCode: 200, body: { plans } };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/portfolio-plans/:id",
    scope: "write:accounts",
    requireSessionOnly: true,
    moduleKey: "portfolio_planning",
    idempotent: true,
    summary:
      "Create or update a single-axis, single-scope portfolio target allocation plan (weights must sum to 10000 bp)",
    tags: ["portfolio-planning"],
    paramsSchema: PortfolioPlanIdParamsSchema,
    bodySchema: PutPortfolioPlanBodySchema,
    responseSchema: PortfolioPlanResponseSchema,
    handler: async ({ withScope: runScoped, ctx, params, body }) => {
      const plan = await runScoped((tx) =>
        upsertPortfolioPlan(tx, ctx, params.id, body),
      );
      return { statusCode: 200, body: { plan } };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/portfolio-plans/rebalance",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "portfolio_planning",
    idempotent: false,
    summary:
      "Compute contribution-only rebalancing allocation (squared or proportional objective) without placing orders or proposing sales",
    tags: ["portfolio-planning"],
    bodySchema: RebalanceBodySchema,
    responseSchema: RebalanceResponseSchema,
    handler: async ({ withScope: runScoped, ctx, body }) => {
      const result = await runScoped((tx) =>
        computeRebalance(tx, ctx, body),
      );
      return { statusCode: 200, body: result };
    },
  });
}
