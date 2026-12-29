import {
  type AssetTcoToolResult,
  type BudgetPath,
  type BusinessReservesToolResult,
  breakEven,
  type CalculationReport,
  type CalculationReportSource,
  type ClaimBalance,
  type CompareInvestmentScenariosArgs,
  type CompareInvestmentScenariosToolResult,
  compareScenarios,
  type ContractDeadlinesToolResult,
  type Ctx,
  type DataHealthToolResult,
  type Day,
  type Deadline,
  evaluateDefaultScenario,
  type FireInput,
  ForbiddenError,
  getPersonalSettlements,
  type HealthIssue,
  type HealthIssueParamValue,
  type Id,
  type Inflation,
  isCapabilityEnabled,
  isModuleKey,
  isWorkspaceKind,
  type ModuleKey,
  type Money,
  type MoneyToolDto,
  NotFoundError,
  type OkiResult,
  type OkiResultToolDto,
  type OkiSummary,
  type OkiSummaryToolResult,
  type PersonalInflationToolResult,
  type PersonalSettlementsToolResult,
  type ProjectStatus,
  type ProjectStatusToolResult,
  parseAiToolArgs,
  type Ratio,
  type RatioToolDto,
  READONLY_AI_TOOL_NAMES,
  type ReadonlyAiToolName,
  type ReadonlyAiToolResultByName,
  type RebalanceInput,
  rebalance,
  type RentalPerformanceToolResult,
  type RentalResult,
  type Reserves,
  sanitizeForLlmToolResult,
  type Scenario,
  type SimulateContributionRebalanceToolResult,
  type SimulateFinancialIndependenceToolResult,
  simulateFire,
  type Strategy,
  type SupportedCurrency,
  type Tco,
  type ToolCalculationReportDto,
  type View,
  type WorkspaceKind,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import { getAssetTco } from "./assetCosts.js";
import { getContractDeadlines } from "./contracts.js";
import { getDataHealth } from "./dataHealth.js";
import { getPersonalInflation } from "./inflation.js";
import { getOkiSummary } from "./oki.js";
import { getProjectStatus } from "./projects.js";
import { getRentalPerformance } from "./rental.js";
import { getBusinessReserves } from "./reserves.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "./visibility.js";

// =============================================================================
// 1. Declarative Tool Availability Policy (Modules, Country, Workspace Kind)
// =============================================================================

export const M3V2_REPORT_TOOL_NAMES = [
  "get_asset_tco",
  "get_rental_performance",
  "get_oki_summary",
  "get_project_status",
  "get_personal_settlements",
  "get_contract_deadlines",
  "get_business_reserves",
  "get_data_health",
  "get_personal_inflation",
  "simulate_contribution_rebalance",
  "simulate_financial_independence",
  "compare_investment_scenarios",
] as const;

export type M3v2ReportToolName = (typeof M3V2_REPORT_TOOL_NAMES)[number];

const M3V2_REPORT_TOOL_SET: ReadonlySet<string> = new Set(
  M3V2_REPORT_TOOL_NAMES,
);

export function isM3v2ReportToolName(
  value: unknown,
): value is M3v2ReportToolName {
  return typeof value === "string" && M3V2_REPORT_TOOL_SET.has(value);
}

/**
 * Tools whose strict public argument schema accepts an optional `view` field.
 * Used by the assistant coordinator to avoid injecting `view` into tools whose
 * domain service signature does not accept `view` (which would fail strict Zod).
 */
export const REPORT_TOOL_ACCEPTS_VIEW: ReadonlySet<ReadonlyAiToolName> =
  new Set<ReadonlyAiToolName>([
    "get_spending_breakdown",
    "get_budget_status",
    "get_subscriptions_by_card",
    "run_cashflow_forecast",
    "search_receipts",
    "simulate_debt_payoff",
    "get_retirement_limits",
    "simulate_treasury_bonds",
    "estimate_pit38",
    "get_rental_performance",
    "get_oki_summary",
    "get_personal_settlements",
    "get_contract_deadlines",
    "get_business_reserves",
    "get_data_health",
    "get_personal_inflation",
  ]);

interface ReportToolRequirement {
  readonly modules: readonly ModuleKey[];
  readonly countries?: readonly string[];
  readonly workspaceKinds?: readonly WorkspaceKind[];
  readonly forbiddenViews?: readonly View[];
}

const REPORT_TOOL_REQUIREMENTS: Readonly<
  Record<ReadonlyAiToolName, ReportToolRequirement>
> = Object.freeze({
  get_spending_breakdown: Object.freeze({
    modules: Object.freeze([]),
  }),
  get_budget_status: Object.freeze({
    modules: Object.freeze(["budgets"] as const),
  }),
  get_subscriptions_by_card: Object.freeze({
    modules: Object.freeze(["subscriptions_cards"] as const),
  }),
  run_cashflow_forecast: Object.freeze({
    modules: Object.freeze(["subscriptions_cards"] as const),
  }),
  search_receipts: Object.freeze({
    modules: Object.freeze(["receipts_invoices"] as const),
  }),
  simulate_debt_payoff: Object.freeze({
    modules: Object.freeze(["investments_net_worth"] as const),
  }),
  get_retirement_limits: Object.freeze({
    modules: Object.freeze(["investments_net_worth"] as const),
    countries: Object.freeze(["PL"] as const),
  }),
  simulate_treasury_bonds: Object.freeze({
    modules: Object.freeze(["investments_net_worth"] as const),
    countries: Object.freeze(["PL"] as const),
  }),
  estimate_pit38: Object.freeze({
    modules: Object.freeze(["investments_net_worth"] as const),
    countries: Object.freeze(["PL"] as const),
  }),
  get_asset_tco: Object.freeze({
    modules: Object.freeze(["asset_costs"] as const),
  }),
  get_rental_performance: Object.freeze({
    modules: Object.freeze(["asset_costs"] as const),
  }),
  get_oki_summary: Object.freeze({
    modules: Object.freeze(["investments_net_worth", "country_packs"] as const),
    countries: Object.freeze(["PL"] as const),
    forbiddenViews: Object.freeze(["ours"] as const),
  }),
  get_project_status: Object.freeze({
    modules: Object.freeze(["projects"] as const),
  }),
  get_personal_settlements: Object.freeze({
    modules: Object.freeze(["personal_loans"] as const),
  }),
  get_contract_deadlines: Object.freeze({
    modules: Object.freeze(["contracts"] as const),
  }),
  get_business_reserves: Object.freeze({
    modules: Object.freeze(["business"] as const),
    workspaceKinds: Object.freeze(["business"] as const),
  }),
  get_data_health: Object.freeze({
    modules: Object.freeze(["data_health"] as const),
  }),
  get_personal_inflation: Object.freeze({
    modules: Object.freeze(["personal_inflation"] as const),
  }),
  simulate_contribution_rebalance: Object.freeze({
    modules: Object.freeze(["portfolio_planning"] as const),
  }),
  simulate_financial_independence: Object.freeze({
    modules: Object.freeze(["portfolio_planning"] as const),
  }),
  compare_investment_scenarios: Object.freeze({
    modules: Object.freeze(["portfolio_planning"] as const),
  }),
});

interface WorkspaceToolContext {
  readonly workspaceId: Id;
  readonly workspaceKind: WorkspaceKind;
  readonly country: string;
  readonly enabledModules: readonly ModuleKey[];
}

function normalizeEnabledModules(raw: unknown): ModuleKey[] {
  if (!Array.isArray(raw)) return [];
  const out: ModuleKey[] = [];
  const seen = new Set<ModuleKey>();
  for (const entry of raw) {
    if (isModuleKey(entry) && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

async function loadWorkspaceToolContext(
  tx: Tx,
  ctx: Ctx,
): Promise<WorkspaceToolContext> {
  await readActiveMembershipEpoch(tx);
  const res = await tx.client.query<{
    id: string;
    kind: string;
    country: string;
    enabled_modules: unknown;
  }>(
    `SELECT id, kind, country, enabled_modules
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (
    !row ||
    row.id !== ctx.workspace_id ||
    !isWorkspaceKind(row.kind)
  ) {
    throw new ForbiddenError("Workspace context is not accessible", {
      code: "FORBIDDEN_WORKSPACE",
    });
  }
  return {
    workspaceId: row.id,
    workspaceKind: row.kind,
    country: (row.country ?? "").trim().toUpperCase(),
    enabledModules: normalizeEnabledModules(row.enabled_modules),
  };
}

export interface ReportToolEligibilityOptions {
  readonly view?: View;
}

function evaluateToolEligibility(
  ws: WorkspaceToolContext,
  toolName: ReadonlyAiToolName,
  options: ReportToolEligibilityOptions = {},
):
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code:
        | "MODULE_DISABLED"
        | "TOOL_UNAVAILABLE_IN_WORKSPACE"
        | "TOOL_UNAVAILABLE_FOR_COUNTRY"
        | "TOOL_UNAVAILABLE_IN_VIEW";
      readonly message: string;
    } {
  const req = REPORT_TOOL_REQUIREMENTS[toolName];

  if (
    req.workspaceKinds &&
    !req.workspaceKinds.includes(ws.workspaceKind)
  ) {
    return {
      allowed: false,
      code: "TOOL_UNAVAILABLE_IN_WORKSPACE",
      message: `Tool '${toolName}' is not available in '${ws.workspaceKind}' workspaces`,
    };
  }

  for (const mod of req.modules) {
    if (!isCapabilityEnabled(ws.enabledModules, mod)) {
      return {
        allowed: false,
        code: "MODULE_DISABLED",
        message: `Module '${mod}' is disabled for this workspace`,
      };
    }
  }

  if (req.countries && !req.countries.includes(ws.country)) {
    return {
      allowed: false,
      code: "TOOL_UNAVAILABLE_FOR_COUNTRY",
      message: `Tool '${toolName}' is not available for country '${ws.country}'`,
    };
  }

  if (
    options.view !== undefined &&
    req.forbiddenViews &&
    req.forbiddenViews.includes(options.view)
  ) {
    return {
      allowed: false,
      code: "TOOL_UNAVAILABLE_IN_VIEW",
      message: `Tool '${toolName}' is not available in '${options.view}' view`,
    };
  }

  return { allowed: true };
}

/**
 * M3v2-60 produced contract:
 * Computes the ordered subset of `READONLY_AI_TOOL_NAMES` currently permitted
 * for the caller's active workspace, live membership epoch, enabled modules
 * (including transitive parent requirements), country, workspace kind, and
 * optional pinned visibility view.
 */
export async function availableReportTools(
  tx: Tx,
  ctx: Ctx,
  options: ReportToolEligibilityOptions = {},
): Promise<ReadonlyAiToolName[]> {
  const ws = await loadWorkspaceToolContext(tx, ctx);
  const allowed: ReadonlyAiToolName[] = [];
  for (const toolName of READONLY_AI_TOOL_NAMES) {
    if (evaluateToolEligibility(ws, toolName, options).allowed) {
      allowed.push(toolName);
    }
  }
  return allowed;
}

/**
 * Enforces the exact same module, country, workspace-kind, view, and live-epoch
 * gating policy at tool execution time so direct invocations and MCP calls
 * cannot bypass `availableReportTools`.
 */
export async function assertReportToolAvailable(
  tx: Tx,
  ctx: Ctx,
  toolName: ReadonlyAiToolName,
  options: ReportToolEligibilityOptions = {},
): Promise<void> {
  const ws = await loadWorkspaceToolContext(tx, ctx);
  const verdict = evaluateToolEligibility(ws, toolName, options);
  if (!verdict.allowed) {
    throw new ForbiddenError(verdict.message, { code: verdict.code });
  }
}

/**
 * Resolves all transaction IDs in `scopeIds` that are reconciled with any
 * guardian-only child allowance entry (whole transaction or split), using the
 * narrow SECURITY DEFINER `app_rls.has_reconciled_allowance_links` helper so
 * guardians, non-guardian members, and viewers all achieve strict AI/MCP
 * numerical invariance without altering normal ledger accounting.
 */
export async function loadAllowanceExcludedTransactionIds(
  tx: Tx,
  scopeIds: readonly Id[],
): Promise<Id[]> {
  if (scopeIds.length === 0) return [];
  const res = await tx.client.query<{ tx_ids: string[] | null }>(
    `SELECT CASE
       WHEN pg_catalog.to_regprocedure('app_rls.has_reconciled_allowance_links(uuid, uuid[])') IS NOT NULL
       THEN app_rls.has_reconciled_allowance_links(
         NULL::uuid,
         COALESCE(
           (
             SELECT array_agg(t.id ORDER BY t.id ASC)
             FROM public.transactions AS t
             WHERE t.scope_id = ANY($1::uuid[])
           ),
           ARRAY[]::uuid[]
         )
       )
       ELSE ARRAY[]::uuid[]
     END AS tx_ids`,
    [[...scopeIds]],
  );
  return [...new Set(res.rows[0]?.tx_ids ?? [])];
}

/**
 * Resolves all document IDs in `scopeIds` linked to any child-allowance-reconciled
 * transaction ID so AI/MCP receipt search and Level 2 inflation strictly exclude
 * child-linked receipts at the SQL predicate level.
 */
export async function loadAllowanceExcludedDocumentIds(
  tx: Tx,
  scopeIds: readonly Id[],
  excludedTransactionIds: readonly Id[],
): Promise<Id[]> {
  if (scopeIds.length === 0 || excludedTransactionIds.length === 0) return [];
  const res = await tx.client.query<{ document_id: string }>(
    `SELECT DISTINCT document_id::text AS document_id
     FROM public.document_transaction_links
     WHERE scope_id = ANY($1::uuid[])
       AND transaction_id = ANY($2::uuid[])
     ORDER BY document_id ASC`,
    [[...scopeIds], [...excludedTransactionIds]],
  );
  return res.rows.map((r) => r.document_id);
}

// =============================================================================
// 2. Allowlist Projection Helpers (toToolReport & Per-Element List Projection)
// =============================================================================

const TECHNICAL_LINK_VALUE_RE =
  /^(?:https?:\/\/|s3:\/\/|r2:\/\/|file:\/\/|\/(?:api|import|accounts|transactions|receipts|investments|tax|crypto|metals|net-worth|inbox|portfolios|onboarding)\b)/i;

function sanitizeReportMetadataString(value: string): string {
  const trimmed = value.trim();
  if (TECHNICAL_LINK_VALUE_RE.test(trimmed)) {
    return "[redacted_link]";
  }
  return trimmed;
}

function projectCalculationReportMetadata<T>(
  report: CalculationReport<T>,
): Omit<CalculationReport<never>, "value"> {
  const safeSources: CalculationReportSource[] = report.sources.map((src) => ({
    id: sanitizeReportMetadataString(src.id),
    day: src.day,
    version: sanitizeReportMetadataString(src.version),
  }));
  return {
    period: { from: report.period.from, to: report.period.to },
    currency: report.currency,
    complete: Boolean(report.complete),
    missing: report.missing.map(sanitizeReportMetadataString),
    sources: safeSources,
    asOf: report.asOf,
    version: sanitizeReportMetadataString(report.version),
    assumptions: report.assumptions.map(sanitizeReportMetadataString),
  };
}

function pickFields<T extends object, K extends keyof T>(
  source: T,
  fields: readonly K[],
): Pick<T, K> {
  const projected = {} as Pick<T, K>;
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      projected[field] = source[field];
    }
  }
  return projected;
}

/**
 * M3v2-60 produced contract:
 * Strictly projects a `CalculationReport<T>` onto an explicit field allowlist
 * BEFORE serialization and `sanitizeForLlmToolResult`, while separately
 * constructing the controlled report metadata envelope (stripping any extra
 * non-report fields attached to concrete subclasses).
 */
export function toToolReport<T extends object, K extends keyof T>(
  report: CalculationReport<T>,
  fields: readonly K[],
): CalculationReport<Pick<T, K>> {
  const metadata = projectCalculationReportMetadata(report);
  const projectedValue: Pick<T, K> | null =
    report.value !== null && report.value !== undefined
      ? pickFields(report.value, fields)
      : null;
  return {
    value: projectedValue,
    ...metadata,
  };
}

/**
 * Applies strict per-element field allowlist projection for list-valued
 * `CalculationReport<readonly T[]>` reports while controlling the outer
 * report metadata envelope separately.
 */
export function toToolReportList<T extends object, K extends keyof T>(
  report: CalculationReport<readonly T[]>,
  fields: readonly K[],
): CalculationReport<Array<Pick<T, K>>> {
  const metadata = projectCalculationReportMetadata(report);
  const projectedValue: Array<Pick<T, K>> | null =
    report.value !== null && report.value !== undefined
      ? report.value.map((item) => pickFields(item, fields))
      : null;
  return {
    value: projectedValue,
    ...metadata,
  };
}

// =============================================================================
// 3. Domain Value -> JSON-Safe String Serializers (Zero Floats, Strict Fields)
// =============================================================================

function serializeRatioDto(ratio: Ratio | null): RatioToolDto | null {
  if (ratio === null) return null;
  return {
    n: ratio.n.toString(10),
    d: ratio.d.toString(10),
  };
}

function serializeMoneyDto(money: Money): MoneyToolDto {
  return {
    minor: money.minor.toString(10),
    currency: money.currency,
  };
}

function serializeOkiResultDto(res: OkiResult): OkiResultToolDto {
  return {
    usedSavings: res.usedSavings.toString(10),
    usedInvestment: res.usedInvestment.toString(10),
    base: res.base.toString(10),
    tax: res.tax.toString(10),
  };
}

function serializeReportEnvelope<TIn, TOut>(
  report: CalculationReport<TIn>,
  mapValue: (val: TIn) => TOut,
): ToolCalculationReportDto<TOut> {
  return {
    value:
      report.value !== null && report.value !== undefined
        ? mapValue(report.value)
        : null,
    period: { from: report.period.from, to: report.period.to },
    currency: report.currency,
    complete: report.complete,
    missing: [...report.missing],
    sources: report.sources.map((s) => ({
      id: s.id,
      day: s.day,
      version: s.version,
    })),
    asOf: report.asOf,
    version: report.version,
    assumptions: [...report.assumptions],
  };
}

const SAFE_HEALTH_PARAM_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const DISALLOWED_HEALTH_PARAM_KEY_RE =
  /(?:path|url|link|token|secret|key|password|credential|location|vault|emergency|allowance|child|webhook|raw|payload|note|memo|payee|title)/i;

function sanitizeHealthIssueParams(
  params: Readonly<Record<string, HealthIssueParamValue>>,
): Readonly<Record<string, HealthIssueParamValue>> {
  const safe: Record<string, HealthIssueParamValue> = {};
  for (const [key, val] of Object.entries(params)) {
    if (
      !SAFE_HEALTH_PARAM_KEY_RE.test(key) ||
      DISALLOWED_HEALTH_PARAM_KEY_RE.test(key)
    ) {
      continue;
    }
    if (typeof val === "string") {
      if (TECHNICAL_LINK_VALUE_RE.test(val.trim())) {
        continue;
      }
      safe[key] = val.length > 128 ? val.slice(0, 128) : val;
    } else if (
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      safe[key] = val;
    }
  }
  return safe;
}

async function assertPropertyVisibleInPinnedView(
  tx: Tx,
  assetId: Id,
  pinnedView: View,
): Promise<void> {
  const scopeIds = await visibleScopes(tx, pinnedView);
  if (scopeIds.length === 0) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.properties
     WHERE id = $1::uuid
       AND scope_id = ANY($2::uuid[])
     LIMIT 1`,
    [assetId, scopeIds],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }
}

async function assertProjectVisibleInPinnedView(
  tx: Tx,
  projectId: Id,
  pinnedView: View,
): Promise<void> {
  const scopeIds = await visibleScopes(tx, pinnedView);
  if (scopeIds.length === 0) {
    throw new NotFoundError("Project not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.projects
     WHERE id = $1::uuid
       AND scope_id = ANY($2::uuid[])
     LIMIT 1`,
    [projectId, scopeIds],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Project not found in active scope", {
      code: "NOT_FOUND",
    });
  }
}

async function assertAccountVisibleInView(
  tx: Tx,
  accountId: Id,
  view: View,
): Promise<void> {
  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.accounts
     WHERE id = $1::uuid
       AND scope_id = ANY($2::uuid[])
     LIMIT 1`,
    [accountId, scopeIds],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
}

// =============================================================================
// 4. Execution Dispatcher for the 9 M3v2 Read-Only Report Tools
// =============================================================================

const TCO_ALLOWED_FIELDS = [
  "cash",
  "operating",
  "financing",
  "valueChange",
  "economic",
  "perKm",
] as const satisfies readonly (keyof Tco)[];

const RENTAL_ALLOWED_FIELDS = [
  "noi",
  "cf",
  "roi",
  "cashOnCash",
  "xirr",
  "principal",
  "valueChange",
] as const satisfies readonly (keyof RentalResult)[];

const OKI_ALLOWED_FIELDS = [
  "annual",
  "held",
  "forecast",
  "foreignWithheld",
  "differences",
  "warning",
] as const satisfies readonly (keyof OkiSummary)[];

const PROJECT_STATUS_ALLOWED_FIELDS = [
  "spent",
  "planned",
  "received",
  "expected",
  "remaining",
  "estimate",
  "baseSpent",
] as const satisfies readonly (keyof ProjectStatus)[];

const CLAIM_BALANCE_ALLOWED_FIELDS = [
  "id",
  "open",
  "recoverable",
] as const satisfies readonly (keyof ClaimBalance)[];

const CONTRACT_DEADLINE_ALLOWED_FIELDS = [
  "id",
  "opens",
  "last",
  "renewal",
] as const satisfies readonly (keyof Deadline)[];

const BUSINESS_RESERVES_ALLOWED_FIELDS = [
  "balance",
  "unpaid",
  "known",
  "available",
  "pendingDocuments",
] as const satisfies readonly (keyof Reserves)[];

// Strictly excludes `fixPath` (technical internal URL/path) from AI/MCP output
const HEALTH_ISSUE_ALLOWED_FIELDS = [
  "code",
  "category",
  "severity",
  "resourceId",
  "period",
  "reports",
  "sourceModule",
  "params",
] as const satisfies readonly (keyof HealthIssue)[];

const INFLATION_ALLOWED_FIELDS = [
  "rate",
  "priceDelta",
  "quantityDelta",
  "mixDelta",
  "matched",
  "excluded",
] as const satisfies readonly (keyof Inflation)[];

const SCENARIO_ALLOWED_FIELDS = [
  "kind",
  "paid",
  "net",
  "real",
  "savedInterest",
  "taxes",
  "liquidOn",
  "breakEvenBps",
  "status",
  "gaps",
] as const satisfies readonly (keyof Scenario)[];

export type ComparisonInput = CompareInvestmentScenariosArgs;

function addMonthsToIsoDay(start: Day, months: number): Day {
  const [yStr, mStr, dStr] = start.split("-");
  const year = Number(yStr);
  const month0 = Number(mStr) - 1;
  const day = Number(dStr);
  const totalMonths = year * 12 + month0 + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(
    Date.UTC(targetYear, targetMonth0 + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth0 + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}` as Day;
}

/**
 * Deterministic equal-budget investment/overpayment scenario comparison with
 * server-selected `evaluateDefaultScenario` (never accepts caller code or
 * custom callback functions).
 */
export async function compareInvestmentScenarios(
  tx: Tx,
  ctx: Ctx,
  rawInput: ComparisonInput,
): Promise<CalculationReport<Scenario[]>> {
  await assertReportToolAvailable(tx, ctx, "compare_investment_scenarios");
  const args = parseAiToolArgs("compare_investment_scenarios", rawInput);

  const wsRes = await tx.client.query<{ base_currency: string }>(
    `SELECT base_currency
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const currency = (args.currency ??
    wsRes.rows[0]?.base_currency ??
    "PLN") as SupportedCurrency;

  const budgetPath: BudgetPath = {
    initial: BigInt(args.path.initialMinor),
    monthly: args.path.monthlyMinor.map((m) => BigInt(m)),
    release: args.path.release,
    coupons: args.path.coupons,
    benefits: args.path.benefits,
  };
  const rate: Ratio = { n: BigInt(args.rate.n), d: BigInt(args.rate.d) };
  const inflation: Ratio = {
    n: BigInt(args.inflation.n),
    d: BigInt(args.inflation.d),
  };
  const feeBps = BigInt(args.feeBps);
  const loanPrincipal = args.loanPrincipalMinor
    ? BigInt(args.loanPrincipalMinor)
    : 0n;
  const loanRate: Ratio = args.loanRate
    ? { n: BigInt(args.loanRate.n), d: BigInt(args.loanRate.d) }
    : { n: 0n, d: 10_000n };

  const evalOne = (kind: Strategy, p: BudgetPath, r: Ratio) =>
    evaluateDefaultScenario({
      kind,
      path: p,
      start: args.startDay as Day,
      rate: r,
      inflation,
      feeBps,
      loanPrincipal,
      loanRate,
      ...(args.loanTermMonths !== undefined
        ? { loanTermMonths: args.loanTermMonths }
        : {}),
      releaseOn: (args.releaseOn?.[kind] as Day | undefined) ?? null,
      okiQualified: args.okiQualified ?? null,
      applyTaxes: true,
    });

  const baseScenarios = compareScenarios(budgetPath, evalOne, rate);
  const referenceScenario = baseScenarios.find(
    (s) => s.kind === args.reference,
  )!;

  const allGaps: string[] = [];
  const enriched: Scenario[] = baseScenarios.map((s) => {
    const sGaps = [...(s.gaps ?? [])];
    for (const g of sGaps) {
      if (!allGaps.includes(g)) allGaps.push(g);
    }
    let be: bigint | null = null;
    if (
      s.kind !== args.reference &&
      s.kind !== "shorten" &&
      s.kind !== "reduce"
    ) {
      be = breakEven((bps) => {
        const candidate = evalOne(s.kind, budgetPath, { n: bps, d: 10_000n });
        return candidate.net - referenceScenario.net;
      });
    }
    return {
      kind: s.kind,
      paid: s.paid,
      net: s.net,
      real: s.real,
      savedInterest: s.savedInterest,
      taxes: s.taxes.map((t) => ({
        day: t.day,
        kind: t.kind,
        amount: t.amount,
      })),
      liquidOn: s.liquidOn,
      breakEvenBps: be,
      status: (s.status ?? "complete") as "complete" | "partial",
      gaps: sGaps,
    };
  });

  const endDay = addMonthsToIsoDay(
    args.startDay as Day,
    args.path.monthlyMinor.length,
  );
  return {
    value: enriched,
    period: { from: args.startDay as Day, to: endDay },
    currency,
    complete: allGaps.length === 0,
    missing: allGaps,
    sources: [
      {
        id: "scenario_engine:deterministic.v1",
        day: args.startDay as Day,
        version: "1",
      },
    ],
    asOf: args.startDay as Day,
    version: "scenarios.compare.v1",
    assumptions: [
      "Server-selected deterministic evaluateDefaultScenario rules with equal monthly budget path",
      "All cashflows, taxes, and break-even rates computed in exact integer minor units and rational bigint math",
      "Informational comparison only with no affiliate ranking or execution of orders",
    ],
  };
}

export interface ExecuteM3v2ReportToolOptions {
  readonly pinnedView?: View;
}

export async function executeM3v2ReportTool<TName extends M3v2ReportToolName>(
  tx: Tx,
  ctx: Ctx,
  toolName: TName,
  rawArgs: unknown,
  options: ExecuteM3v2ReportToolOptions = {},
): Promise<ReadonlyAiToolResultByName[TName]> {
  await assertReportToolAvailable(
    tx,
    ctx,
    toolName,
    options.pinnedView !== undefined ? { view: options.pinnedView } : {},
  );

  switch (toolName) {
    case "get_asset_tco": {
      const args = parseAiToolArgs("get_asset_tco", rawArgs);
      const effectiveView: View = options.pinnedView ?? "all";
      if (effectiveView !== "all") {
        await assertPropertyVisibleInPinnedView(
          tx,
          args.assetId,
          effectiveView,
        );
      }
      const scopeIds = await visibleScopes(tx, effectiveView);
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        scopeIds,
      );
      const rawReport = await getAssetTco(
        tx,
        args.assetId,
        args.period,
        excludeTransactionIds.length > 0 ? { excludeTransactionIds } : {},
      );
      const projected = toToolReport(rawReport, TCO_ALLOWED_FIELDS);
      const dto: AssetTcoToolResult = serializeReportEnvelope(
        projected,
        (v) => ({
          cash: v.cash.toString(10),
          operating: v.operating.toString(10),
          financing: v.financing.toString(10),
          valueChange: v.valueChange !== null ? v.valueChange.toString(10) : null,
          economic: v.economic !== null ? v.economic.toString(10) : null,
          perKm: serializeRatioDto(v.perKm),
        }),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_rental_performance": {
      const args = parseAiToolArgs("get_rental_performance", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      if (view !== "all") {
        await assertPropertyVisibleInPinnedView(tx, args.assetId, view);
      }
      // When view !== 'ours', private rental tax may read taxpayer rent_receipts
      // across caller-visible scopes; load exclusions across 'all' so both
      // property cashflows and taxpayer tax remain strictly allowance-free.
      const exclusionScopeIds =
        view === "ours"
          ? await visibleScopes(tx, "ours")
          : await visibleScopes(tx, "all");
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        exclusionScopeIds,
      );
      const rawReport = await getRentalPerformance(
        tx,
        ctx,
        args.assetId,
        args.period,
        {
          view,
          ...(excludeTransactionIds.length > 0 ? { excludeTransactionIds } : {}),
        },
      );
      const projected = toToolReport(rawReport, RENTAL_ALLOWED_FIELDS);
      const dto: RentalPerformanceToolResult = serializeReportEnvelope(
        projected,
        (v) => ({
          noi: v.noi.toString(10),
          cf: v.cf !== null ? v.cf.toString(10) : null,
          roi: serializeRatioDto(v.roi),
          cashOnCash: serializeRatioDto(v.cashOnCash),
          xirr: serializeRatioDto(v.xirr),
          principal: v.principal.toString(10),
          valueChange: v.valueChange !== null ? v.valueChange.toString(10) : null,
        }),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_oki_summary": {
      const args = parseAiToolArgs("get_oki_summary", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      await assertReportToolAvailable(tx, ctx, "get_oki_summary", { view });
      const rawReport = await getOkiSummary(tx, ctx, args.year, {
        ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
        view,
      });
      const projected = toToolReport(rawReport, OKI_ALLOWED_FIELDS);
      const dto: OkiSummaryToolResult = serializeReportEnvelope(
        projected,
        (v) => ({
          annual: serializeOkiResultDto(v.annual),
          held: serializeOkiResultDto(v.held),
          forecast:
            v.forecast !== null ? serializeOkiResultDto(v.forecast) : null,
          foreignWithheld: v.foreignWithheld.toString(10),
          differences: v.differences.map((d) => d.toString(10)),
          warning: Boolean(v.warning),
        }),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_project_status": {
      const args = parseAiToolArgs("get_project_status", rawArgs);
      const effectiveView: View = options.pinnedView ?? "all";
      if (effectiveView !== "all") {
        await assertProjectVisibleInPinnedView(tx, args.id, effectiveView);
      }
      const scopeIds = await visibleScopes(tx, effectiveView);
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        scopeIds,
      );
      const excludeDocumentIds = await loadAllowanceExcludedDocumentIds(
        tx,
        scopeIds,
        excludeTransactionIds,
      );
      const rawReport = await getProjectStatus(tx, args.id, args.asOf, {
        ...(excludeTransactionIds.length > 0 ? { excludeTransactionIds } : {}),
        ...(excludeDocumentIds.length > 0 ? { excludeDocumentIds } : {}),
      });
      const projected = toToolReport(rawReport, PROJECT_STATUS_ALLOWED_FIELDS);
      const dto: ProjectStatusToolResult = serializeReportEnvelope(
        projected,
        (v) => ({
          spent: v.spent.toString(10),
          planned: v.planned.toString(10),
          received: v.received.toString(10),
          expected: v.expected.toString(10),
          remaining: v.remaining.toString(10),
          estimate: v.estimate.toString(10),
          baseSpent: v.baseSpent.toString(10),
        }),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_personal_settlements": {
      const args = parseAiToolArgs("get_personal_settlements", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      const scopeIds = await visibleScopes(tx, view);
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        scopeIds,
      );
      const rawReport = await getPersonalSettlements(
        tx,
        view,
        args.asOf,
        excludeTransactionIds.length > 0 ? { excludeTransactionIds } : {},
      );
      const projected = toToolReportList(
        rawReport,
        CLAIM_BALANCE_ALLOWED_FIELDS,
      );
      const dto: PersonalSettlementsToolResult = serializeReportEnvelope(
        projected,
        (items) =>
          items.map((item) => ({
            id: item.id,
            open: serializeMoneyDto(item.open),
            recoverable: serializeMoneyDto(item.recoverable),
          })),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_contract_deadlines": {
      const args = parseAiToolArgs("get_contract_deadlines", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      const rawReport = await getContractDeadlines(tx, view, args.period);
      const projected = toToolReportList(
        rawReport,
        CONTRACT_DEADLINE_ALLOWED_FIELDS,
      );
      const dto: ContractDeadlinesToolResult = serializeReportEnvelope(
        projected,
        (items) =>
          items.map((item) => ({
            id: item.id,
            opens: item.opens,
            last: item.last,
            renewal:
              item.renewal !== null ? serializeMoneyDto(item.renewal) : null,
          })),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_business_reserves": {
      const args = parseAiToolArgs("get_business_reserves", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      const scopeIds = await visibleScopes(tx, view);
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        scopeIds,
      );
      const excludeDocumentIds = await loadAllowanceExcludedDocumentIds(
        tx,
        scopeIds,
        excludeTransactionIds,
      );
      const rawReport = await getBusinessReserves(tx, args.period, {
        view,
        ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
        ...(excludeTransactionIds.length > 0 ? { excludeTransactionIds } : {}),
        ...(excludeDocumentIds.length > 0 ? { excludeDocumentIds } : {}),
      });
      const projected = toToolReport(
        rawReport,
        BUSINESS_RESERVES_ALLOWED_FIELDS,
      );
      const dto: BusinessReservesToolResult = serializeReportEnvelope(
        projected,
        (v) => ({
          balance: v.balance.toString(10),
          unpaid: {
            zus: v.unpaid.zus.toString(10),
            pit: v.unpaid.pit.toString(10),
            vat: v.unpaid.vat.toString(10),
          },
          known: v.known.toString(10),
          available: v.available.toString(10),
          pendingDocuments: v.pendingDocuments,
        }),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_data_health": {
      const args = parseAiToolArgs("get_data_health", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      if (args.accountId !== undefined) {
        await assertAccountVisibleInView(tx, args.accountId, view);
      }
      const scopeIds = await visibleScopes(tx, view);
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        scopeIds,
      );
      const excludeDocumentIds = await loadAllowanceExcludedDocumentIds(
        tx,
        scopeIds,
        excludeTransactionIds,
      );
      const rawReport = await getDataHealth(tx, view, args.period, {
        ...(args.accountId !== undefined ? { accountId: args.accountId } : {}),
        ...(args.report !== undefined ? { report: args.report } : {}),
        ...(excludeTransactionIds.length > 0 ? { excludeTransactionIds } : {}),
        ...(excludeDocumentIds.length > 0 ? { excludeDocumentIds } : {}),
      });
      // Per-element projection omits `fixPath` and strips DataHealthReport extras
      const projected = toToolReportList(
        rawReport,
        HEALTH_ISSUE_ALLOWED_FIELDS,
      );
      const dto: DataHealthToolResult = serializeReportEnvelope(
        projected,
        (items) =>
          items.map((item) => ({
            code: item.code,
            category: item.category,
            severity: item.severity,
            resourceId: item.resourceId,
            period: { from: item.period.from, to: item.period.to },
            reports: [...item.reports],
            sourceModule: item.sourceModule,
            params: sanitizeHealthIssueParams(item.params),
          })),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "get_personal_inflation": {
      const args = parseAiToolArgs("get_personal_inflation", rawArgs);
      const view: View = parseViewParam(
        options.pinnedView && options.pinnedView !== "all"
          ? options.pinnedView
          : args.view,
        DEFAULT_VIEW,
      );
      const level: 1 | 2 = args.level ?? 1;
      // For Level 2, shared anonymized summaries may read across caller-visible
      // scopes, so resolve allowance exclusions across all caller-visible scopes.
      const exclusionScopeIds =
        level === 2
          ? await visibleScopes(tx, "all")
          : await visibleScopes(tx, view);
      const excludeTransactionIds = await loadAllowanceExcludedTransactionIds(
        tx,
        exclusionScopeIds,
      );
      const excludeDocumentIds =
        level === 2
          ? await loadAllowanceExcludedDocumentIds(
              tx,
              exclusionScopeIds,
              excludeTransactionIds,
            )
          : [];
      const rawReport = await getPersonalInflation(
        tx,
        view,
        args.base,
        args.current,
        level,
        {
          excludeTransactionIds,
          excludeDocumentIds,
        },
      );
      const projected = toToolReport(rawReport, INFLATION_ALLOWED_FIELDS);
      const dto: PersonalInflationToolResult = serializeReportEnvelope(
        projected,
        (v) => ({
          rate: serializeRatioDto(v.rate),
          priceDelta: v.priceDelta.toString(10),
          quantityDelta: v.quantityDelta.toString(10),
          mixDelta: v.mixDelta !== null ? v.mixDelta.toString(10) : null,
          matched: v.matched,
          excluded: v.excluded,
        }),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "simulate_contribution_rebalance": {
      const args = parseAiToolArgs("simulate_contribution_rebalance", rawArgs);
      const rebalanceInput: RebalanceInput = {
        objective: args.objective,
        cash: BigInt(args.cash),
        targets: args.targets.map((t) => ({
          id: t.id,
          current: BigInt(t.current),
          bps: BigInt(t.bps),
          lotCost: BigInt(t.lotCost),
          fee: t.fee !== undefined ? BigInt(t.fee) : 0n,
          feeBps: t.feeBps !== undefined ? BigInt(t.feeBps) : 0n,
        })),
      };
      const alloc = rebalance(rebalanceInput);
      const limitations: string[] = [
        "Buy-only simulation: never sells existing holdings or places broker orders",
      ];
      if (alloc.approximate) {
        limitations.push(
          "Branch-and-bound exploration state limit reached; solution is best bounded discrete approximation",
        );
      }
      if (alloc.extra !== null && alloc.extra > 0n) {
        limitations.push(
          "Full zero-drift alignment without selling requires additional contribution cash",
        );
      }
      const dto: SimulateContributionRebalanceToolResult = {
        buys: alloc.buys.map((b) => b.toString(10)),
        fees: alloc.fees.toString(10),
        unused: alloc.unused.toString(10),
        drift: alloc.drift.map((d) => d.toString(10)),
        extra: alloc.extra !== null ? alloc.extra.toString(10) : null,
        approximate: alloc.approximate,
        statesExplored: alloc.statesExplored,
        extraUnconstrained:
          alloc.extraUnconstrained !== null
            ? alloc.extraUnconstrained.toString(10)
            : null,
        extraExplanation: alloc.extraExplanation,
        noSalesOnly: true,
        assumptions: [
          `Objective: ${args.objective} drift minimization across ${args.targets.length} targets`,
          "Discrete lot costs, fixed fees, and percentage fees evaluated in exact integer minor units",
          "Informational simulation only; zero trades or orders are created",
        ],
        limitations,
        sources: [
          {
            id: "rebalance_engine:deterministic.v1",
            day: "1970-01-01" as Day,
            version: "1",
          },
        ],
      };
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "simulate_financial_independence": {
      const args = parseAiToolArgs("simulate_financial_independence", rawArgs);
      const fireInput: FireInput = {
        preset: args.preset,
        start: args.start as Day,
        annualGap: BigInt(args.annualGap),
        withdrawal: {
          n: BigInt(args.withdrawal.n),
          d: BigInt(args.withdrawal.d),
        },
        accounts: args.accounts.map((acc) => ({
          ...(acc.id !== undefined ? { id: acc.id } : {}),
          kind: acc.kind,
          value: BigInt(acc.value),
          available: acc.available as Day,
        })),
        months: args.months.map((m) => ({
          income: BigInt(m.income),
          expense: BigInt(m.expense),
          debt: BigInt(m.debt),
          contribution: BigInt(m.contribution),
          pension: BigInt(m.pension),
          growth: { n: BigInt(m.growth.n), d: BigInt(m.growth.d) },
          inflation: { n: BigInt(m.inflation.n), d: BigInt(m.inflation.d) },
          tax: BigInt(m.tax),
          fees: BigInt(m.fees),
        })),
        ...(args.stressMonth !== undefined
          ? { stressMonth: args.stressMonth }
          : {}),
        ...(args.stressDrop !== undefined
          ? {
              stressDrop: {
                n: BigInt(args.stressDrop.n),
                d: BigInt(args.stressDrop.d),
              },
            }
          : {}),
        ...(args.presetReturnDelta !== undefined
          ? {
              presetReturnDelta: {
                n: BigInt(args.presetReturnDelta.n),
                d: BigInt(args.presetReturnDelta.d),
              },
            }
          : {}),
      };
      const sim = simulateFire(fireInput);
      const limitations: string[] = [
        "Owner-occupied home equity is strictly excluded from spendable FIRE capital",
        "Deterministic scenario projection based solely on supplied monthly assumptions; not financial advice",
      ];
      if (sim.depletion !== null) {
        limitations.push(
          `Projected liquid/available portfolio depletion occurs on ${sim.depletion}`,
        );
      }
      const dto: SimulateFinancialIndependenceToolResult = {
        target: sim.target.toString(10),
        coverage: serializeRatioDto(sim.coverage),
        goalYear: sim.goalYear,
        extraMonthly:
          sim.extraMonthly !== null ? sim.extraMonthly.toString(10) : null,
        bridge: sim.bridge.toString(10),
        depletion: sim.depletion,
        nominal: sim.nominal.map((v) => v.toString(10)),
        real: sim.real.map((v) => v.toString(10)),
        debtFreeDay: sim.debtFreeDay,
        assumptions: [...sim.assumptions],
        limitations,
        sources: [
          {
            id: "fire_engine:deterministic.v1",
            day: args.start as Day,
            version: "1",
          },
        ],
      };
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }

    case "compare_investment_scenarios": {
      const args = parseAiToolArgs("compare_investment_scenarios", rawArgs);
      const rawReport = await compareInvestmentScenarios(tx, ctx, args);
      const projected = toToolReportList(rawReport, SCENARIO_ALLOWED_FIELDS);
      const dto: CompareInvestmentScenariosToolResult = serializeReportEnvelope(
        projected,
        (items) =>
          items.map((item) => ({
            kind: item.kind,
            paid: item.paid.toString(10),
            net: item.net.toString(10),
            real: item.real.toString(10),
            savedInterest: item.savedInterest.toString(10),
            taxes: item.taxes.map((t) => ({
              day: t.day,
              kind: t.kind,
              amount: t.amount.toString(10),
            })),
            liquidOn: item.liquidOn,
            breakEvenBps:
              item.breakEvenBps !== null
                ? item.breakEvenBps.toString(10)
                : null,
            status: (item.status ?? "complete") as "complete" | "partial",
            gaps: [...(item.gaps ?? [])],
          })),
      );
      return sanitizeForLlmToolResult(dto) as ReadonlyAiToolResultByName[TName];
    }
  }
}
