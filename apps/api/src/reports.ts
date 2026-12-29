import {
  type AccountBalanceSummaryDto,
  type CashflowReportDto,
  CashflowReportQuerySchema,
  CashflowReportResponseSchema,
  type CategoryGroupReportChildDto,
  type CategoryGroupReportDto,
  ComparePeriodsQuerySchema,
  ComparePeriodsResponseSchema,
  type MetricComparisonDto,
  type PeriodComparisonDto,
  type TrendReportDto,
  TrendReportQuerySchema,
  TrendReportResponseSchema,
} from "@tresorium/contracts";
import {
  type AccountKind,
  type CategoryGroupReport,
  comparePeriods,
  type Id,
  type MetricComparison,
  monthlyTrend,
  type PeriodComparison,
  type Report,
  report,
  type TrendReport,
  ValidationError,
  type View,
  yearlyBreakdown,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { registerV1Route } from "./routes.js";
import {
  parseViewParam,
  readActiveMembershipEpoch,
  ScopedViewCache,
  visibleScopes,
} from "./visibility.js";

function mapCategoryChildDto(
  group: CategoryGroupReport,
): CategoryGroupReportChildDto {
  return {
    key: group.key,
    categoryId: group.categoryId,
    parentCategoryId: group.parentCategoryId,
    name: group.name,
    kind: group.kind,
    amountMinor: group.amountMinor.toString(10),
    directAmountMinor: group.directAmountMinor.toString(10),
    shareBps: group.shareBps,
    isUncategorized: group.isUncategorized,
    isRefundSurplus: group.isRefundSurplus,
    isTransferFees: group.isTransferFees,
    drillDown: group.drillDown ? { ...group.drillDown } : null,
  };
}

function mapCategoryGroupDto(
  group: CategoryGroupReport,
): CategoryGroupReportDto {
  return {
    ...mapCategoryChildDto(group),
    children: group.children.map(mapCategoryChildDto),
  };
}

function mapSankeyNodeDto(node: Report["nodes"][number]) {
  return {
    id: node.id,
    label: node.label,
    kind: node.kind,
    categoryId: node.categoryId,
    parentCategoryId: node.parentCategoryId,
    isUncategorized: node.isUncategorized,
    isDirectLeaf: node.isDirectLeaf,
    depth: node.depth,
    amountMinor: node.amountMinor.toString(10),
    shareBps: node.shareBps,
    drillDown: node.drillDown ? { ...node.drillDown } : null,
  };
}

function mapSankeyFlowDto(flow: Report["flows"][number]) {
  return {
    source: flow.source,
    target: flow.target,
    amountMinor: flow.amountMinor.toString(10),
    normalizedWeight: flow.normalizedWeight,
    kind: flow.kind,
    categoryId: flow.categoryId,
    drillDown: flow.drillDown ? { ...flow.drillDown } : null,
  };
}

export function mapReportDto(rep: Report): CashflowReportDto {
  return {
    view: rep.view,
    from: rep.from,
    to: rep.to,
    baseCurrency: rep.baseCurrency,
    income: rep.income.toString(10),
    expense: rep.expense.toString(10),
    net: rep.net.toString(10),
    economicExpense: rep.economicExpense.toString(10),
    economicNet: rep.economicNet.toString(10),
    writeOffExpense: rep.writeOffExpense.toString(10),
    bankIncome: rep.bankIncome.toString(10),
    bankExpense: rep.bankExpense.toString(10),
    bankNet: rep.bankNet.toString(10),
    bankSavings: rep.bankSavings.toString(10),
    bankDeficit: rep.bankDeficit.toString(10),
    bankGroups: rep.bankGroups.map(mapCategoryGroupDto),
    bankNodes: rep.bankNodes.map(mapSankeyNodeDto),
    bankFlows: rep.bankFlows.map(mapSankeyFlowDto),
    savings: rep.savings.toString(10),
    deficit: rep.deficit.toString(10),
    inflow: rep.inflow.toString(10),
    outflow: rep.outflow.toString(10),
    transferFees: rep.transferFees.toString(10),
    transferVolume: rep.transferVolume.toString(10),
    groups: rep.groups.map(mapCategoryGroupDto),
    nodes: rep.nodes.map(mapSankeyNodeDto),
    flows: rep.flows.map(mapSankeyFlowDto),
    balanceAsOf: rep.balanceAsOf,
    accountBalances: rep.accountBalances.map(
      (bal): AccountBalanceSummaryDto => ({
        accountId: bal.accountId,
        name: bal.name,
        kind: bal.kind as AccountKind,
        visibility: bal.visibility,
        currency: bal.currency,
        balanceMinor: bal.balanceMinor.toString(10),
        baseCurrency: bal.baseCurrency,
        baseBalanceMinor:
          bal.baseBalanceMinor !== null
            ? bal.baseBalanceMinor.toString(10)
            : null,
        fxAsOf: bal.fxAsOf,
      }),
    ),
    balancesByCurrency: rep.balancesByCurrency.map((item) => ({
      currency: item.currency,
      totalMinor: item.totalMinor.toString(10),
      accountCount: item.accountCount,
      baseTotalMinor:
        item.baseTotalMinor !== null ? item.baseTotalMinor.toString(10) : null,
    })),
    ...(rep.unknownBalanceAccountIds !== undefined
      ? { unknownBalanceAccountIds: [...rep.unknownBalanceAccountIds] }
      : {}),
  };
}

function mapMetricComparisonDto(metric: MetricComparison): MetricComparisonDto {
  return {
    referenceMinor: metric.referenceMinor.toString(10),
    currentMinor: metric.currentMinor.toString(10),
    deltaMinor: metric.deltaMinor.toString(10),
    deltaPercentBps: metric.deltaPercentBps,
  };
}

function mapComparisonDto(comp: PeriodComparison): PeriodComparisonDto {
  return {
    view: comp.view,
    baseCurrency: comp.baseCurrency,
    periodA: { from: comp.periodA.from, to: comp.periodA.to },
    periodB: { from: comp.periodB.from, to: comp.periodB.to },
    reportA: mapReportDto(comp.reportA),
    reportB: mapReportDto(comp.reportB),
    totals: {
      income: mapMetricComparisonDto(comp.totals.income),
      expense: mapMetricComparisonDto(comp.totals.expense),
      net: mapMetricComparisonDto(comp.totals.net),
      savings: mapMetricComparisonDto(comp.totals.savings),
      deficit: mapMetricComparisonDto(comp.totals.deficit),
    },
    categories: comp.categories.map((cat) => ({
      key: cat.key,
      categoryId: cat.categoryId,
      name: cat.name,
      kind: cat.kind,
      isUncategorized: cat.isUncategorized,
      isRefundSurplus: cat.isRefundSurplus,
      isTransferFees: cat.isTransferFees,
      referenceMinor: cat.referenceMinor.toString(10),
      currentMinor: cat.currentMinor.toString(10),
      deltaMinor: cat.deltaMinor.toString(10),
      deltaPercentBps: cat.deltaPercentBps,
      referenceShareBps: cat.referenceShareBps,
      currentShareBps: cat.currentShareBps,
    })),
  };
}

export function mapTrendDto(trend: TrendReport): TrendReportDto {
  return {
    view: trend.view,
    from: trend.from,
    to: trend.to,
    baseCurrency: trend.baseCurrency,
    months: trend.months.map((pt) => ({
      month: pt.month,
      from: pt.from,
      to: pt.to,
      income: pt.income.toString(10),
      expense: pt.expense.toString(10),
      net: pt.net.toString(10),
      savings: pt.savings.toString(10),
      deficit: pt.deficit.toString(10),
      transferFees: pt.transferFees.toString(10),
      momIncomeDeltaPercentBps: pt.momIncomeDeltaPercentBps,
      momExpenseDeltaPercentBps: pt.momExpenseDeltaPercentBps,
      categories: pt.categories.map((cat) => ({
        key: cat.key,
        categoryId: cat.categoryId,
        name: cat.name,
        kind: cat.kind,
        isUncategorized: cat.isUncategorized,
        isRefundSurplus: cat.isRefundSurplus,
        isTransferFees: cat.isTransferFees,
        amountMinor: cat.amountMinor.toString(10),
        shareBps: cat.shareBps,
      })),
    })),
    summary: mapReportDto(trend.summary),
  };
}

const reportCacheByServer = new WeakMap<
  FastifyInstance,
  ScopedViewCache<unknown>
>();

const REPORT_CACHE_TTL_MS = 30_000;

export function getReportCache(app: FastifyInstance): ScopedViewCache<unknown> {
  let cache = reportCacheByServer.get(app);
  if (!cache) {
    cache = new ScopedViewCache<unknown>({
      maxEntries: 512,
      evictOnViewChange: true,
      ttlMs: REPORT_CACHE_TTL_MS,
    });
    reportCacheByServer.set(app, cache);
  }
  return cache;
}

export function clearReportCache(app: FastifyInstance): void {
  reportCacheByServer.get(app)?.clear();
}

export interface VisibleReportWatermark {
  readonly sig: string;
  readonly workspaceTimezone: string;
}

export async function computeVisibleReportWatermark(
  tx: Tx,
  scopeIds: readonly Id[],
): Promise<VisibleReportWatermark> {
  const res = await tx.client.query<{
    sig: string;
    workspace_timezone: string;
  }>(
    `SELECT
       COALESCE(
         (SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1),
         'UTC'
       ) AS workspace_timezone,
       concat_ws(
         ':',
         COALESCE((SELECT revision::text || '/' || base_currency || '/' || timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1), ''),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text || '/' || COALESCE(max(revision), 0)::text FROM public.transactions WHERE scope_id = ANY($1::uuid[])), '0/0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.splits WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text || '/' || COALESCE(count(*) FILTER (WHERE opening_state = 'unknown'), 0)::text FROM public.accounts WHERE scope_id = ANY($1::uuid[])), '0/0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.categories WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.transfer_pairs WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.fx_snapshots WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.personal_loans WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.personal_settlements WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.rental_deposits WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.rent_receipts WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(sum(revision), 0)::text FROM public.asset_cost_parts WHERE scope_id = ANY($1::uuid[])), '0/0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(max(quoted_at)::text, '') || '/' || COALESCE(sum(value_n), 0)::text FROM public.market_quotes), '0//0'),
         COALESCE((SELECT count(*)::text || '/' || COALESCE(max(quoted_at)::text, '') || '/' || COALESCE(sum(value_n), 0)::text || '/' || COALESCE(sum(value_d), 0)::text || '/' || COALESCE(sum(quote_revision), 0)::text || '/' || COALESCE(max(fetched_at)::text, '') FROM public.byok_market_quotes WHERE scope_id = ANY($1::uuid[]) AND is_current = true), '0//0/0/0/')
       ) AS sig`,
    [[...scopeIds]],
  );
  return {
    sig: res.rows[0]?.sig ?? "",
    workspaceTimezone: res.rows[0]?.workspace_timezone ?? "UTC",
  };
}

export function registerReportRoutes(app: FastifyInstance): void {
  const cache = getReportCache(app);

  registerV1Route(app, {
    method: "GET",
    path: "/reports/cashflow",
    scope: "read:transactions",
    summary:
      "Compute period cashflow, category structure, Sankey DAG, and separate current account balances",
    tags: ["reports", "analytics"],
    querySchema: CashflowReportQuerySchema,
    responseSchema: CashflowReportResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const dto = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        const epoch = await readActiveMembershipEpoch(tx);
        const watermark = await computeVisibleReportWatermark(tx, scopeIds);
        const effectiveBalanceAsOf =
          query.balanceAsOf ?? getTodayInTimeZone(watermark.workspaceTimezone);
        const suffix = `${query.from}..${query.to}|asOf=${effectiveBalanceAsOf}|wm=${watermark.sig}`;
        return (await cache.getOrCompute(
          ctx,
          epoch,
          view,
          "reports:cashflow",
          async () => {
            const rep = await report(tx, view, query.from, query.to, {
              balanceAsOf: effectiveBalanceAsOf,
              scopeIds,
            });
            return mapReportDto(rep);
          },
          suffix,
        )) as CashflowReportDto;
      });
      return {
        statusCode: 200,
        body: { report: dto },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/reports/compare",
    scope: "read:transactions",
    summary:
      "Compare cashflow and category structure across any two half-open periods",
    tags: ["reports", "analytics"],
    querySchema: ComparePeriodsQuerySchema,
    responseSchema: ComparePeriodsResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const dto = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        const epoch = await readActiveMembershipEpoch(tx);
        const watermark = await computeVisibleReportWatermark(tx, scopeIds);
        const effectiveBalanceAsOf =
          query.balanceAsOf ?? getTodayInTimeZone(watermark.workspaceTimezone);
        const suffix = `${query.fromA}..${query.toA}|${query.fromB}..${query.toB}|asOf=${effectiveBalanceAsOf}|wm=${watermark.sig}`;
        return (await cache.getOrCompute(
          ctx,
          epoch,
          view,
          "reports:compare",
          async () => {
            const comparison = await comparePeriods(
              tx,
              view,
              { from: query.fromA, to: query.toA },
              { from: query.fromB, to: query.toB },
              {
                balanceAsOf: effectiveBalanceAsOf,
                scopeIds,
              },
            );
            return mapComparisonDto(comparison);
          },
          suffix,
        )) as PeriodComparisonDto;
      });
      return {
        statusCode: 200,
        body: { comparison: dto },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/reports/trend",
    scope: "read:transactions",
    summary:
      "Compute monthly cashflow & category structure time-series or full-year breakdown",
    tags: ["reports", "analytics"],
    querySchema: TrendReportQuerySchema,
    responseSchema: TrendReportResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");

      const dto = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        const epoch = await readActiveMembershipEpoch(tx);
        const watermark = await computeVisibleReportWatermark(tx, scopeIds);
        const effectiveBalanceAsOf =
          query.balanceAsOf ?? getTodayInTimeZone(watermark.workspaceTimezone);
        const rangeKey =
          query.year !== undefined
            ? `year=${query.year}`
            : `from=${query.from ?? ""}..to=${query.to ?? ""}`;
        const suffix = `${rangeKey}|asOf=${effectiveBalanceAsOf}|wm=${watermark.sig}`;
        return (await cache.getOrCompute(
          ctx,
          epoch,
          view,
          "reports:trend",
          async () => {
            if (query.year !== undefined) {
              const parsedYear = Number.parseInt(query.year, 10);
              const trend = await yearlyBreakdown(tx, view, parsedYear, {
                balanceAsOf: effectiveBalanceAsOf,
                scopeIds,
              });
              return mapTrendDto(trend);
            }
            if (query.from !== undefined && query.to !== undefined) {
              const trend = await monthlyTrend(tx, view, query.from, query.to, {
                balanceAsOf: effectiveBalanceAsOf,
                scopeIds,
              });
              return mapTrendDto(trend);
            }
            throw new ValidationError(
              "Provide either 'year' (YYYY) or both 'from' and 'to' (YYYY-MM-DD)",
              { code: "INVALID_DATE_RANGE" },
            );
          },
          suffix,
        )) as TrendReportDto;
      });

      return {
        statusCode: 200,
        body: { trend: dto },
      };
    },
  });
}
