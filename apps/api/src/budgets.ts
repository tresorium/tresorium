import {
  type BudgetAlertDto,
  BudgetAlertIdParamsSchema,
  BudgetAlertResponseSchema,
  type BudgetDto,
  BudgetIdParamsSchema,
  BudgetResponseSchema,
  BudgetsEvaluationResponseSchema,
  type BudgetsEvaluationResponseDto,
  CreateBudgetBodySchema,
  EvaluateBudgetsBodySchema,
  type EvaluatedBudgetDto,
  ListBudgetAlertsQuerySchema,
  ListBudgetAlertsResponseSchema,
  ListBudgetsQuerySchema,
  NoContentResponseSchema,
  UpdateBudgetBodySchema,
} from "@tresorium/contracts";
import {
  acknowledgeBudgetAlertCore,
  type BudgetAlertRecord,
  type BudgetRecord,
  createBudgetCore,
  deleteBudgetCore,
  type EvaluatedBudget,
  type EvaluateBudgetsResult,
  evaluateBudgets,
  listBudgetAlertsCore,
  reconcileScopeBudgetAlerts,
  type ReconcileScopeBudgetAlertsResult,
  updateBudgetCore,
  type Day,
  type Id,
  type LedgerTx,
  type View,
  type Visibility,
} from "@tresorium/core";
import type { FastifyInstance } from "fastify";
import { resolveTargetScope } from "./accounts.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

function mapBudgetDto(record: BudgetRecord): BudgetDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scopeId: record.scopeId,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    name: record.name,
    periodKind: record.periodKind,
    limitMinor: record.limitMinor.toString(10),
    rollover: record.rollover,
    startsOn: record.startsOn,
    endsOn: record.endsOn,
    alertThresholds: [...record.thresholds],
    categoryIds: [...record.categoryIds],
    categories: record.categories.map((c) => ({
      id: c.id,
      name: c.name,
      parentCategoryId: c.parentCategoryId,
    })),
    archivedAt: record.archivedAt,
    createdAt: record.createdAt,
    revision: record.revision.toString(10),
  };
}

function mapBudgetAlertDto(record: BudgetAlertRecord): BudgetAlertDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scopeId: record.scopeId,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    budgetId: record.budgetId,
    budgetName: record.budgetName,
    periodKey: record.periodKey,
    threshold: record.threshold,
    spentMinor: record.spentMinor.toString(10),
    effectiveLimitMinor: record.effectiveLimitMinor.toString(10),
    triggeredAt: record.triggeredAt,
    acknowledgedAt: record.acknowledgedAt,
    createdAt: record.createdAt,
    revision: record.revision.toString(10),
  };
}

function mapEvaluatedBudgetDto(item: EvaluatedBudget): EvaluatedBudgetDto {
  return {
    ...mapBudgetDto(item),
    periodKey: item.periodKey,
    periodFrom: item.periodFrom,
    periodTo: item.periodTo,
    activeInPeriod: item.activeInPeriod,
    carryMinor: item.carryMinor.toString(10),
    effectiveLimitMinor: item.effectiveLimitMinor.toString(10),
    spentMinor: item.spentMinor.toString(10),
    leftMinor: item.leftMinor.toString(10),
    usedPercentBps: item.usedPercentBps,
    thresholds: [...item.crossedThresholds],
    alerts: item.alerts.map(mapBudgetAlertDto),
  };
}

function mapEvaluationResponseDto(
  result: EvaluateBudgetsResult,
): BudgetsEvaluationResponseDto {
  return {
    view: result.view,
    date: result.date,
    baseCurrency: result.baseCurrency,
    budgets: result.budgets.map(mapEvaluatedBudgetDto),
    alerts: result.alerts.map(mapBudgetAlertDto),
    newAlerts: result.newAlerts.map(mapBudgetAlertDto),
  };
}

export async function updateBudgetApi(
  tx: LedgerTx,
  budgetId: Id,
  input: {
    readonly revision: string | bigint;
    readonly name?: string;
    readonly periodKind?: BudgetRecord["periodKind"];
    readonly limitMinor?: string | bigint;
    readonly rollover?: boolean;
    readonly startsOn?: Day;
    readonly endsOn?: Day | null;
    readonly thresholds?: readonly number[];
    readonly categoryIds?: readonly Id[];
    readonly archived?: boolean;
  },
): Promise<BudgetDto> {
  const updated = await updateBudgetCore(tx, budgetId, {
    expectedRevision:
      typeof input.revision === "bigint"
        ? input.revision
        : BigInt(input.revision),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.periodKind !== undefined ? { periodKind: input.periodKind } : {}),
    ...(input.limitMinor !== undefined
      ? {
          limitMinor:
            typeof input.limitMinor === "bigint"
              ? input.limitMinor
              : BigInt(input.limitMinor),
        }
      : {}),
    ...(input.rollover !== undefined ? { rollover: input.rollover } : {}),
    ...(input.startsOn !== undefined ? { startsOn: input.startsOn } : {}),
    ...(input.endsOn !== undefined ? { endsOn: input.endsOn } : {}),
    ...(input.thresholds !== undefined ? { thresholds: input.thresholds } : {}),
    ...(input.categoryIds !== undefined
      ? { categoryIds: input.categoryIds }
      : {}),
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
  });
  return mapBudgetDto(updated);
}

export function registerBudgetRoutes(app: FastifyInstance): void {
  registerV1Route(app, {
    method: "GET",
    path: "/budgets",
    scope: "read:budgets",
    moduleKey: "budgets",
    summary:
      "Read-only evaluation of visible budgets for a target period with positive-only rollover and threshold progress",
    tags: ["budgets"],
    querySchema: ListBudgetsQuerySchema,
    responseSchema: BudgetsEvaluationResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const evaluated = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        return evaluateBudgets(tx, view, query.date, {
          includeArchived: query.includeArchived === "true",
          persistAlerts: false,
          scopeIds,
        });
      });
      return {
        statusCode: 200,
        body: mapEvaluationResponseDto(evaluated),
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/budgets",
    scope: "write:budgets",
    moduleKey: "budgets",
    summary:
      "Create a monthly, quarterly, yearly, or custom budget for non-overlapping expense categories",
    tags: ["budgets"],
    bodySchema: CreateBudgetBodySchema,
    responseSchema: BudgetResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const visibility: Visibility = body.visibility ?? "shared";
      const scope = await resolveTargetScope(tx!, ctx, visibility);
      const created = await createBudgetCore(tx!, scope, {
        name: body.name,
        periodKind: body.periodKind,
        limitMinor: BigInt(body.limitMinor),
        ...(body.rollover !== undefined ? { rollover: body.rollover } : {}),
        startsOn: body.startsOn,
        ...(body.endsOn !== undefined ? { endsOn: body.endsOn } : {}),
        ...(body.thresholds !== undefined
          ? { thresholds: body.thresholds }
          : {}),
        categoryIds: body.categoryIds,
      });
      return {
        statusCode: 201,
        body: { budget: mapBudgetDto(created) },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/budgets/evaluate",
    scope: "write:budgets",
    moduleKey: "budgets",
    summary:
      "Idempotently recalculate budget progress and emit unique per-period threshold alerts",
    tags: ["budgets"],
    bodySchema: EvaluateBudgetsBodySchema,
    responseSchema: BudgetsEvaluationResponseSchema,
    handler: async ({ body, tx }) => {
      const view: View = parseViewParam(body.view, "all");
      const scopeIds = await visibleScopes(tx!, view);
      const evaluated = await evaluateBudgets(tx!, view, body.date, {
        includeArchived: body.includeArchived ?? false,
        persistAlerts: true,
        scopeIds,
      });
      return {
        statusCode: 200,
        body: mapEvaluationResponseDto(evaluated),
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/budgets/alerts",
    scope: "read:budgets",
    moduleKey: "budgets",
    summary: "List persisted per-period budget threshold alerts",
    tags: ["budgets"],
    querySchema: ListBudgetAlertsQuerySchema,
    responseSchema: ListBudgetAlertsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const alerts = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        return listBudgetAlertsCore(tx, {
          view,
          scopeIds,
          ...(query.budgetId !== undefined ? { budgetId: query.budgetId } : {}),
          ...(query.periodKey !== undefined
            ? { periodKey: query.periodKey }
            : {}),
          unacknowledgedOnly: query.unacknowledgedOnly === "true",
        });
      });
      return {
        statusCode: 200,
        body: { alerts: alerts.map(mapBudgetAlertDto) },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/budgets/alerts/:id/ack",
    scope: "write:budgets",
    moduleKey: "budgets",
    summary: "Acknowledge a persisted budget threshold alert",
    tags: ["budgets"],
    paramsSchema: BudgetAlertIdParamsSchema,
    responseSchema: BudgetAlertResponseSchema,
    handler: async ({ params, tx }) => {
      const alert = await acknowledgeBudgetAlertCore(tx!, params.id);
      return {
        statusCode: 200,
        body: { alert: mapBudgetAlertDto(alert) },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/budgets/:id",
    scope: "write:budgets",
    moduleKey: "budgets",
    summary:
      "Update a budget's limit, period, rollover, non-overlapping categories, or archive state",
    tags: ["budgets"],
    paramsSchema: BudgetIdParamsSchema,
    bodySchema: UpdateBudgetBodySchema,
    responseSchema: BudgetResponseSchema,
    handler: async ({ params, body, tx }) => {
      const budget = await updateBudgetApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { budget },
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/budgets/:id",
    scope: "write:budgets",
    moduleKey: "budgets",
    summary: "Delete a budget and its associated category mappings and alerts",
    tags: ["budgets"],
    paramsSchema: BudgetIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ params, tx }) => {
      await deleteBudgetCore(tx!, params.id);
      return { statusCode: 204 };
    },
  });
}

export async function refreshScopeBudgetsAfterRollback(
  tx: LedgerTx,
  scopeId: Id,
  affectedDays: readonly Day[],
): Promise<ReconcileScopeBudgetAlertsResult> {
  return reconcileScopeBudgetAlerts(tx, scopeId, affectedDays);
}
