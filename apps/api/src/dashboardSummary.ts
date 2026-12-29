import {
  type CashflowReportDto,
  type DashboardBudgetTileDto,
  type DashboardGoalTileDto,
  type DashboardNetWorthSummaryDto,
  DashboardSummaryQuerySchema,
  type DashboardSummaryResponseDto,
  DashboardSummaryResponseSchema,
  type DashboardUpcomingItemDto,
  type TrendReportDto,
} from "@tresorium/contracts";
import {
  addDaysIsoDay,
  assertIsoDay,
  evaluateBudgets,
  isModuleKey,
  type ModuleKey,
  normalizeCurrency,
  report,
  type View,
  yearlyBreakdown,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { getContractDeadlines } from "./contracts.js";
import { getDataHealthSummary } from "./dataHealth.js";
import { listGoals } from "./goals.js";
import {
  computeVisibleReportWatermark,
  getReportCache,
  mapReportDto,
  mapTrendDto,
} from "./reports.js";
import { registerV1Route } from "./routes.js";
import {
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "./visibility.js";

async function runOptionalWithSavepoint<T>(
  tx: Tx,
  name: string,
  partialErrors: string[],
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const sp = `dash_${name}`;
  await tx.client.query(`SAVEPOINT ${sp}`);
  try {
    const result = await fn();
    await tx.client.query(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch {
    await tx.client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    await tx.client.query(`RELEASE SAVEPOINT ${sp}`);
    partialErrors.push(name);
    return fallback;
  }
}

function parseEnabledModuleSet(raw: unknown): Set<ModuleKey> {
  const set = new Set<ModuleKey>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && isModuleKey(item)) {
        set.add(item);
      }
    }
  }
  return set;
}

export function registerDashboardSummaryRoutes(app: FastifyInstance): void {
  const cache = getReportCache(app);

  registerV1Route(app, {
    method: "GET",
    path: "/dashboard/summary",
    scope: "read:transactions",
    summary:
      "Consolidate period cashflow, yearly trend, current balances, optional net worth sparkline, upcoming 7-day bills, top budgets/goals, and compact attention counts",
    tags: ["reports", "analytics"],
    querySchema: DashboardSummaryQuerySchema,
    responseSchema: DashboardSummaryResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");

      const body = await runScoped(
        async (tx): Promise<DashboardSummaryResponseDto> => {
          const scopeIds = await visibleScopes(tx, view);
          const epoch = await readActiveMembershipEpoch(tx);
          const watermark = await computeVisibleReportWatermark(tx, scopeIds);

          const wsRes = await tx.client.query<{
            base_currency: string;
            timezone: string;
            enabled_modules: unknown;
          }>(
            `SELECT base_currency, timezone, enabled_modules
             FROM public.workspaces
             WHERE id = app_rls.ctx_workspace_id()
             LIMIT 1`,
          );
          const ws = wsRes.rows[0];
          const timezone = ws?.timezone ?? watermark.workspaceTimezone;
          const baseCurrency = normalizeCurrency(
            query.baseCurrency ?? ws?.base_currency ?? "PLN",
          );
          const enabledModules = parseEnabledModuleSet(ws?.enabled_modules);
          const today = getTodayInTimeZone(timezone);
          const effectiveBalanceAsOf = query.balanceAsOf ?? today;
          const targetYear = Number.parseInt(
            query.year ?? query.from.slice(0, 4),
            10,
          );

          // 1. Core cashflow report (shared cache key with /reports/cashflow)
          const cashflowSuffix = `${query.from}..${query.to}|asOf=${effectiveBalanceAsOf}|wm=${watermark.sig}`;
          const reportDto = (await cache.getOrCompute(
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
            cashflowSuffix,
          )) as CashflowReportDto;

          // 2. Yearly trend (shared cache key with /reports/trend so sub-period switches hit cache)
          const trendSuffix = `year=${targetYear}|asOf=${effectiveBalanceAsOf}|wm=${watermark.sig}`;
          const trendDto = (await cache.getOrCompute(
            ctx,
            epoch,
            view,
            "reports:trend",
            async () => {
              const trend = await yearlyBreakdown(tx, view, targetYear, {
                balanceAsOf: effectiveBalanceAsOf,
                scopeIds,
              });
              return mapTrendDto(trend);
            },
            trendSuffix,
          )) as TrendReportDto;

          const partialErrors: string[] = [];

          // 3. Optional Net Worth sparkline (latest 365d sampled down to <= 30 points)
          let netWorth: DashboardNetWorthSummaryDto | null = null;
          if (enabledModules.has("investments_net_worth") && scopeIds.length > 0) {
            netWorth = await runOptionalWithSavepoint<DashboardNetWorthSummaryDto | null>(
              tx,
              "net_worth",
              partialErrors,
              async () => {
                const fromSparkline = addDaysIsoDay(today, -365);
                const rowsRes = await tx.client.query<{
                  day: string;
                  cash_minor: string;
                  investments_minor: string;
                  assets_minor: string;
                  liabilities_minor: string;
                  total_minor: string;
                  missing_count: string;
                }>(
                  `SELECT
                     d.day::text AS day,
                     SUM(d.cash_minor)::text AS cash_minor,
                     SUM(d.broker_minor + d.wallet_minor + d.manual_crypto_minor + d.metals_minor + d.property_minor + d.bonds_minor + d.receivables_minor)::text AS investments_minor,
                     SUM(d.assets_minor)::text AS assets_minor,
                     SUM(d.liabilities_minor)::text AS liabilities_minor,
                     SUM(d.total_minor)::text AS total_minor,
                     SUM(CASE WHEN d.is_complete THEN 0 ELSE 1 END)::text AS missing_count
                   FROM public.wealth_days d
                   JOIN public.valuation_runs r
                     ON r.workspace_id = d.workspace_id
                    AND r.scope_id = d.scope_id
                    AND r.id = d.run_id
                   WHERE d.workspace_id = app_rls.ctx_workspace_id()
                     AND d.scope_id = ANY($1::uuid[])
                     AND d.base_currency = $2::text
                     AND r.is_active = true
                     AND r.state = 'published'
                     AND d.day >= $3::date
                   GROUP BY d.day
                   ORDER BY d.day ASC`,
                  [scopeIds, baseCurrency, fromSparkline],
                );
                const rows = rowsRes.rows;
                if (rows.length === 0) {
                  return {
                    latestDay: null,
                    latestMinor: null,
                    assetsMinor: null,
                    liabilitiesMinor: null,
                    cashMinor: null,
                    investmentsMinor: null,
                    missingCount: 0,
                    sparkline: [],
                    performance: null,
                  };
                }
                const latest = rows[rows.length - 1]!;
                // Downsample to at most 24 evenly spaced points including first & last
                const maxPoints = 24;
                const sparkline: Array<{ day: string; totalMinor: string }> = [];
                if (rows.length <= maxPoints) {
                  for (const r of rows) {
                    sparkline.push({
                      day: assertIsoDay(r.day.slice(0, 10)),
                      totalMinor: r.total_minor,
                    });
                  }
                } else {
                  const step = (rows.length - 1) / (maxPoints - 1);
                  for (let i = 0; i < maxPoints; i += 1) {
                    const idx = Math.min(
                      rows.length - 1,
                      Math.round(i * step),
                    );
                    const r = rows[idx]!;
                    sparkline.push({
                      day: assertIsoDay(r.day.slice(0, 10)),
                      totalMinor: r.total_minor,
                    });
                  }
                }
                return {
                  latestDay: assertIsoDay(latest.day.slice(0, 10)),
                  latestMinor: latest.total_minor,
                  assetsMinor: latest.assets_minor,
                  liabilitiesMinor: latest.liabilities_minor,
                  cashMinor: latest.cash_minor,
                  investmentsMinor: latest.investments_minor,
                  missingCount: rows.reduce(
                    (acc, r) => acc + Number(r.missing_count),
                    0,
                  ),
                  sparkline,
                  performance: null,
                };
              },
              null,
            );
          }

          // 4. Optional upcoming 7-day items (subscriptions + contracts)
          const upcoming7d: DashboardUpcomingItemDto[] = [];
          const next7d = addDaysIsoDay(today, 7);
          if (enabledModules.has("subscriptions_cards") && scopeIds.length > 0) {
            const subItems = await runOptionalWithSavepoint<
              DashboardUpcomingItemDto[]
            >(
              tx,
              "subscriptions",
              partialErrors,
              async () => {
                const subRes = await tx.client.query<{
                  id: string;
                  label: string;
                  payee: string;
                  next_due_on: string;
                  amount_minor: string;
                  currency: string;
                }>(
                  `SELECT id, label, payee, next_due_on::text AS next_due_on,
                          amount_minor::text AS amount_minor, currency
                   FROM public.subscriptions
                   WHERE scope_id = ANY($1::uuid[])
                     AND status = 'active'
                     AND next_due_on >= $2::date
                     AND next_due_on <= $3::date
                   ORDER BY next_due_on ASC, id ASC
                   LIMIT 8`,
                  [scopeIds, today, next7d],
                );
                return subRes.rows.map((r) => ({
                  id: r.id,
                  kind: "subscription" as const,
                  title: r.label || r.payee,
                  dueOn: assertIsoDay(r.next_due_on.slice(0, 10)),
                  amountMinor: r.amount_minor,
                  currency: r.currency,
                }));
              },
              [],
            );
            upcoming7d.push(...subItems);
          }

          let expiringContractsCount = 0;
          if (enabledModules.has("contracts") && scopeIds.length > 0) {
            const contractSummary = await runOptionalWithSavepoint(
              tx,
              "contracts",
              partialErrors,
              async () => {
                const deadlinePeriodEnd = addDaysIsoDay(today, 30);
                const deadlines = await getContractDeadlines(tx, view, {
                  from: today,
                  to: deadlinePeriodEnd,
                });
                const list = deadlines.value ?? [];
                const near = list.filter((d) => {
                  const dueOn = d.last ?? d.opens;
                  return dueOn >= today && dueOn <= next7d;
                });
                const nameById = new Map<string, string>();
                if (near.length > 0) {
                  const namesRes = await tx.client.query<{
                    id: string;
                    name: string;
                  }>(
                    `SELECT id, name
                     FROM public.contracts
                     WHERE scope_id = ANY($1::uuid[])
                       AND id = ANY($2::uuid[])`,
                    [scopeIds, near.map((d) => d.id)],
                  );
                  for (const row of namesRes.rows) {
                    nameById.set(row.id, row.name);
                  }
                }
                const upcomingContracts: DashboardUpcomingItemDto[] = near
                  .slice(0, 6)
                  .map((d) => ({
                    id: d.id,
                    kind: "contract" as const,
                    title: nameById.get(d.id) ?? "Contract",
                    dueOn: d.last ?? d.opens,
                    amountMinor: d.renewal ? d.renewal.minor.toString(10) : null,
                    currency: d.renewal ? d.renewal.currency : null,
                  }));
                return {
                  count: list.length,
                  upcoming: upcomingContracts,
                };
              },
              { count: 0, upcoming: [] as DashboardUpcomingItemDto[] },
            );
            expiringContractsCount = contractSummary.count;
            upcoming7d.push(...contractSummary.upcoming);
          }

          upcoming7d.sort((a, b) => a.dueOn.localeCompare(b.dueOn));

          // 5. Optional top budgets (up to 4 highest utilization)
          let topBudgets: DashboardBudgetTileDto[] = [];
          if (enabledModules.has("budgets") && scopeIds.length > 0) {
            topBudgets = await runOptionalWithSavepoint<
              DashboardBudgetTileDto[]
            >(
              tx,
              "budgets",
              partialErrors,
              async () => {
                const evalRes = await evaluateBudgets(tx, view, today);
                return evalRes.budgets
                  .filter((b) => b.archivedAt === null && b.activeInPeriod)
                  .map((b) => {
                    const effectiveLimit =
                      b.effectiveLimitMinor > 0n
                        ? b.effectiveLimitMinor
                        : b.limitMinor;
                    const percentUsed = Math.max(
                      0,
                      Math.round(b.usedPercentBps / 100),
                    );
                    return {
                      budgetId: b.id,
                      name: b.name,
                      limitMinor: effectiveLimit.toString(10),
                      spentMinor: b.spentMinor.toString(10),
                      percentUsed,
                      exceeded: b.spentMinor > effectiveLimit,
                      currency: evalRes.baseCurrency,
                    };
                  })
                  .sort((a, b) => b.percentUsed - a.percentUsed)
                  .slice(0, 4);
              },
              [],
            );
          }

          // 6. Optional top goals (up to 4 active goals)
          let topGoals: DashboardGoalTileDto[] = [];
          if (enabledModules.has("goals") && scopeIds.length > 0) {
            topGoals = await runOptionalWithSavepoint<DashboardGoalTileDto[]>(
              tx,
              "goals",
              partialErrors,
              async () => {
                const goalsRes = await listGoals(tx, {
                  view,
                  includeArchived: "false",
                });
                return goalsRes.goals
                  .filter((g) => g.status !== "completed")
                  .map((g) => {
                    const pct =
                      g.progressBps !== null
                        ? Math.max(0, Math.min(100, Math.round(g.progressBps / 100)))
                        : 0;
                    return {
                      goalId: g.id,
                      name: g.name,
                      targetMinor: g.targetBaseMinor,
                      savedMinor: g.savedBaseMinor ?? "0",
                      percentComplete: pct,
                      currency: g.baseCurrency,
                    };
                  })
                  .slice(0, 4);
              },
              [],
            );
          }

          // 7. Compact attention counts (DataHealth summary + Pending Inbox)
          let dataHealthCount = 0;
          if (enabledModules.has("data_health")) {
            dataHealthCount = await runOptionalWithSavepoint<number>(
              tx,
              "data_health",
              partialErrors,
              async () => {
                const dh = await getDataHealthSummary(
                  tx,
                  view,
                  { from: query.from, to: query.to },
                  { skipModuleCheck: true },
                );
                return dh.totalIssues;
              },
              0,
            );
          }

          let pendingInboxCount = 0;
          if (enabledModules.has("inbox") && scopeIds.length > 0) {
            pendingInboxCount = await runOptionalWithSavepoint<number>(
              tx,
              "inbox",
              partialErrors,
              async () => {
                const inbRes = await tx.client.query<{ cnt: string }>(
                  `SELECT count(*)::text AS cnt
                   FROM public.inbox_events
                   WHERE scope_id = ANY($1::uuid[])
                     AND state IN ('pending', 'review_required')
                     AND expires_at > now()`,
                  [scopeIds],
                );
                return Number(inbRes.rows[0]?.cnt ?? "0");
              },
              0,
            );
          }

          return {
            view,
            baseCurrency,
            report: reportDto,
            trend: trendDto,
            netWorth,
            upcoming7d: upcoming7d.slice(0, 8),
            topBudgets,
            topGoals,
            attention: {
              dataHealthCount,
              pendingInboxCount,
              expiringContractsCount,
            },
            partialErrors,
          };
        },
      );

      return {
        statusCode: 200,
        body,
      };
    },
  });
}
