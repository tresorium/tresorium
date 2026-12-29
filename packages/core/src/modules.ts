import {
  ForbiddenError,
  type Id,
  isWorkspaceKind,
  NotFoundError,
  ValidationError,
  type WorkspaceKind,
} from "./types.js";

export const MODULE_KEYS = [
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "investments_net_worth",
  "household",
  "country_packs",
  "ai_assistant",
  "data_health",
  "inbox",
  "projects",
  "personal_loans",
  "contracts",
  "asset_costs",
  "personal_inflation",
  "portfolio_planning",
  "broker_sync",
  "emergency_vault",
  "family_allowances",
  "business",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

/**
 * Subset of `MODULE_KEYS` currently released to Workspace setup/onboarding UI
 * and accepted by write endpoints. Expanded incrementally as each M3v2 module
 * lands its first working feature.
 */
export const RELEASED_MODULES: ReadonlySet<ModuleKey> = new Set<ModuleKey>([
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "investments_net_worth",
  "household",
  "country_packs",
  "ai_assistant",
  "data_health",
  "inbox",
  "projects",
  "personal_loans",
  "contracts",
  "asset_costs",
  "personal_inflation",
  "portfolio_planning",
  "broker_sync",
  "emergency_vault",
  "family_allowances",
  "business",
]);

export const ALWAYS_AVAILABLE_CAPABILITIES = [
  "export",
  "consent_revocation",
] as const;

export type AlwaysAvailableCapability =
  (typeof ALWAYS_AVAILABLE_CAPABILITIES)[number];

export const MODULE_WAVES = ["M1", "M2", "M3", "M3v2"] as const;
export type ModuleWave = (typeof MODULE_WAVES)[number];

export interface ModuleDefinition {
  readonly key: ModuleKey;
  readonly wave: ModuleWave;
  readonly defaultEnabled: boolean;
  readonly optIn: boolean;
  readonly requires: readonly ModuleKey[];
  readonly requiredWorkspaceKind: WorkspaceKind | null;
  readonly nav: readonly string[];
  readonly widgets: readonly string[];
  readonly formFields: readonly string[];
  readonly workerJobs: readonly string[];
}

export const MODULE_CATALOG: Readonly<Record<ModuleKey, ModuleDefinition>> =
  Object.freeze({
    budgets: Object.freeze({
      key: "budgets",
      wave: "M1",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["budgets"]),
      widgets: Object.freeze(["budget_progress", "budget_alerts"]),
      formFields: Object.freeze(["budget_category_cap", "budget_rollover"]),
      workerJobs: Object.freeze(["budgets.evaluate_alerts"]),
    }),
    goals: Object.freeze({
      key: "goals",
      wave: "M2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["goals"]),
      widgets: Object.freeze(["goals_progress"]),
      formFields: Object.freeze(["goal_allocation_id"]),
      workerJobs: Object.freeze(["goals.recompute_progress"]),
    }),
    subscriptions_cards: Object.freeze({
      key: "subscriptions_cards",
      wave: "M2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      // Forecasting explicitly belongs to subscriptions_cards per spec §4.2
      nav: Object.freeze(["subscriptions", "cards", "forecasting"]),
      widgets: Object.freeze([
        "upcoming_subscriptions",
        "card_utilization",
        "cashflow_forecast",
      ]),
      formFields: Object.freeze([
        "payment_method_id",
        "subscription_id",
        "forecast_recurrence",
      ]),
      workerJobs: Object.freeze([
        "subscriptions.detect_recurring",
        "forecasting.compute_cashflow",
      ]),
    }),
    receipts_invoices: Object.freeze({
      key: "receipts_invoices",
      wave: "M2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["receipts", "invoices"]),
      widgets: Object.freeze(["recent_documents", "warranty_expiries"]),
      formFields: Object.freeze([
        "receipt_attachment",
        "counterparty_tax_id",
        "vat_rate_bps",
      ]),
      workerJobs: Object.freeze([
        "documents.index_search",
        "documents.warranty_reminders",
      ]),
    }),
    investments_net_worth: Object.freeze({
      key: "investments_net_worth",
      wave: "M3",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["investments", "net_worth"]),
      widgets: Object.freeze(["net_worth_overview", "portfolio_allocation"]),
      formFields: Object.freeze(["portfolio_id", "instrument_symbol"]),
      workerJobs: Object.freeze([
        "wealth.daily_valuation",
        "market.refresh_quotes",
      ]),
    }),
    household: Object.freeze({
      key: "household",
      wave: "M2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["household", "settlements"]),
      widgets: Object.freeze(["household_balances"]),
      formFields: Object.freeze(["settlement_split_rule", "shared_visibility"]),
      workerJobs: Object.freeze(["household.recompute_settlements"]),
    }),
    country_packs: Object.freeze({
      key: "country_packs",
      wave: "M1",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["country_packs"]),
      widgets: Object.freeze(["fx_rates_summary"]),
      formFields: Object.freeze(["country_pack_code"]),
      workerJobs: Object.freeze([
        "country_packs.sync_fx",
        "country_packs.sync_macro",
      ]),
    }),
    ai_assistant: Object.freeze({
      key: "ai_assistant",
      wave: "M2",
      defaultEnabled: false,
      optIn: true,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["ai_assistant"]),
      widgets: Object.freeze(["ai_insights"]),
      formFields: Object.freeze(["ai_auto_categorize"]),
      workerJobs: Object.freeze(["ai.generate_proposals"]),
    }),
    data_health: Object.freeze({
      key: "data_health",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["data_health"]),
      widgets: Object.freeze(["data_health_summary"]),
      formFields: Object.freeze([]),
      workerJobs: Object.freeze([]),
    }),
    inbox: Object.freeze({
      key: "inbox",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: true,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["inbox"]),
      widgets: Object.freeze(["inbox_pending"]),
      formFields: Object.freeze(["inbox_source_id"]),
      workerJobs: Object.freeze(["inbox.expire"]),
    }),
    projects: Object.freeze({
      key: "projects",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["projects"]),
      widgets: Object.freeze(["active_projects"]),
      formFields: Object.freeze(["project_id"]),
      workerJobs: Object.freeze([]),
    }),
    personal_loans: Object.freeze({
      key: "personal_loans",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["personal_loans"]),
      widgets: Object.freeze(["personal_loans_balance"]),
      formFields: Object.freeze(["personal_loan_id"]),
      workerJobs: Object.freeze([]),
    }),
    contracts: Object.freeze({
      key: "contracts",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: true,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["contracts"]),
      widgets: Object.freeze(["expiring_contracts"]),
      formFields: Object.freeze(["contract_id"]),
      workerJobs: Object.freeze(["contracts.remind"]),
    }),
    asset_costs: Object.freeze({
      key: "asset_costs",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze(["investments_net_worth"] as const),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["asset_costs"]),
      widgets: Object.freeze(["asset_tco_summary"]),
      formFields: Object.freeze(["asset_cost_asset_id"]),
      workerJobs: Object.freeze([]),
    }),
    personal_inflation: Object.freeze({
      key: "personal_inflation",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["personal_inflation"]),
      widgets: Object.freeze(["personal_inflation_rate"]),
      formFields: Object.freeze([]),
      workerJobs: Object.freeze([]),
    }),
    portfolio_planning: Object.freeze({
      key: "portfolio_planning",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze(["investments_net_worth"] as const),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["portfolio_planning"]),
      widgets: Object.freeze(["portfolio_drift"]),
      formFields: Object.freeze(["target_allocation_id"]),
      workerJobs: Object.freeze([]),
    }),
    broker_sync: Object.freeze({
      key: "broker_sync",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: true,
      requires: Object.freeze(["investments_net_worth"] as const),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["broker_sync"]),
      widgets: Object.freeze(["broker_sync_status"]),
      formFields: Object.freeze(["broker_connection_id"]),
      workerJobs: Object.freeze(["broker_sync.pull"]),
    }),
    emergency_vault: Object.freeze({
      key: "emergency_vault",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: true,
      requires: Object.freeze([]),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["emergency_vault"]),
      widgets: Object.freeze(["emergency_vault_review"]),
      formFields: Object.freeze([]),
      workerJobs: Object.freeze(["emergency_vault.review"]),
    }),
    family_allowances: Object.freeze({
      key: "family_allowances",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze(["household"] as const),
      requiredWorkspaceKind: null,
      nav: Object.freeze(["family_allowances"]),
      widgets: Object.freeze(["family_allowances_summary"]),
      formFields: Object.freeze(["allowance_recipient_id"]),
      workerJobs: Object.freeze(["family_allowances.grant"]),
    }),
    business: Object.freeze({
      key: "business",
      wave: "M3v2",
      defaultEnabled: false,
      optIn: false,
      requires: Object.freeze([]),
      requiredWorkspaceKind: "business",
      nav: Object.freeze(["business"]),
      widgets: Object.freeze(["business_cashflow"]),
      formFields: Object.freeze(["tax_deductible_pct", "cost_center"]),
      workerJobs: Object.freeze([]),
    }),
  });

const MODULE_KEY_SET: ReadonlySet<string> = new Set(MODULE_KEYS);
const ALWAYS_AVAILABLE_SET: ReadonlySet<string> = new Set(
  ALWAYS_AVAILABLE_CAPABILITIES,
);

const WORKER_JOB_TO_MODULE: ReadonlyMap<string, ModuleKey> = (() => {
  const map = new Map<string, ModuleKey>();
  for (const key of MODULE_KEYS) {
    for (const job of MODULE_CATALOG[key].workerJobs) {
      map.set(job, key);
    }
  }
  return map;
})();

export interface ModuleSurface {
  readonly nav: string[];
  readonly widgets: string[];
  readonly formFields: string[];
  readonly activeWorkers: string[];
  readonly alwaysAvailable: AlwaysAvailableCapability[];
}

export interface SqlQueryClient {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }>;
}

/**
 * Structural transaction handle so `@tresorium/core` stays free of DB driver
 * runtime dependencies while Drizzle `Tx` (with `tx.client.query`) and raw
 * `PoolClient`-like objects are directly assignable without casts.
 */
export type ModuleTx = SqlQueryClient | { readonly client: SqlQueryClient };

export interface WorkspaceModulesState {
  readonly workspaceId: Id;
  readonly workspaceKind: WorkspaceKind;
  readonly enabledModules: ModuleKey[];
  readonly revision: bigint;
}

export interface SetEnabledModulesOptions {
  readonly releasedModules?: ReadonlySet<ModuleKey>;
}

function getQueryClient(tx: ModuleTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

export function listModuleDefinitions(): ModuleDefinition[] {
  return MODULE_KEYS.map((key) => MODULE_CATALOG[key]);
}

export function isModuleKey(value: unknown): value is ModuleKey {
  return typeof value === "string" && MODULE_KEY_SET.has(value);
}

export function isAlwaysAvailableCapability(
  value: unknown,
): value is AlwaysAvailableCapability {
  return typeof value === "string" && ALWAYS_AVAILABLE_SET.has(value);
}

export function parseModuleKeys(keys: readonly unknown[]): ModuleKey[] {
  const invalidKeys: unknown[] = [];
  const unique: ModuleKey[] = [];
  const seen = new Set<ModuleKey>();

  for (const raw of keys) {
    if (!isModuleKey(raw)) {
      invalidKeys.push(raw);
      continue;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      unique.push(raw);
    }
  }

  if (invalidKeys.length > 0) {
    throw new ValidationError(
      `Unknown module key(s): ${invalidKeys.map(String).join(", ")}`,
      {
        code: "VALIDATION_ERROR",
        details: { invalidKeys },
      },
    );
  }

  return unique;
}

/**
 * Returns all direct and transitive parent module keys required by `key`.
 */
export function getRequiredModules(key: ModuleKey): ModuleKey[] {
  const visited = new Set<ModuleKey>();
  const stack: ModuleKey[] = [...MODULE_CATALOG[key].requires];
  while (stack.length > 0) {
    const dep = stack.pop()!;
    if (visited.has(dep) || dep === key) continue;
    visited.add(dep);
    for (const nextDep of MODULE_CATALOG[dep].requires) {
      if (!visited.has(nextDep)) {
        stack.push(nextDep);
      }
    }
  }
  return MODULE_KEYS.filter((k) => visited.has(k));
}

/**
 * Returns all module keys from `candidates` that directly or transitively depend
 * on `parentKey`. Used by UI disable-confirmation flows and dependency checks.
 */
export function getDependentModules(
  parentKey: ModuleKey,
  candidates: readonly ModuleKey[] = MODULE_KEYS,
): ModuleKey[] {
  const candidateSet = new Set<ModuleKey>(candidates);
  const dependents = new Set<ModuleKey>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of candidateSet) {
      if (candidate === parentKey || dependents.has(candidate)) continue;
      const reqs = MODULE_CATALOG[candidate].requires;
      if (reqs.some((req) => req === parentKey || dependents.has(req))) {
        dependents.add(candidate);
        changed = true;
      }
    }
  }
  return MODULE_KEYS.filter((k) => dependents.has(k));
}

/**
 * Validates parent module dependencies and workspace kind restrictions across
 * all 20 `MODULE_KEYS`, throwing a structured `ValidationError` (HTTP 422) on
 * missing parents or disallowed workspace kinds (e.g. `business` in `personal`).
 */
export function validateModules(
  keys: readonly ModuleKey[],
  kind: WorkspaceKind,
): ModuleKey[] {
  if (!isWorkspaceKind(kind)) {
    throw new ValidationError(`Invalid workspace kind: ${String(kind)}`, {
      code: "VALIDATION_ERROR",
      details: { workspaceKind: kind },
    });
  }

  const normalized = parseModuleKeys(keys);
  const enabledSet = new Set<ModuleKey>(normalized);

  const missingDependencies: Array<{
    readonly module: ModuleKey;
    readonly missing: ModuleKey[];
  }> = [];

  for (const key of normalized) {
    const requiredParents = getRequiredModules(key);
    const missing = requiredParents.filter((parent) => !enabledSet.has(parent));
    if (missing.length > 0) {
      missingDependencies.push({ module: key, missing });
    }
  }

  if (missingDependencies.length > 0) {
    const summary = missingDependencies
      .map((entry) => `${entry.module} requires ${entry.missing.join(", ")}`)
      .join("; ");
    throw new ValidationError(`Missing required parent module(s): ${summary}`, {
      code: "MODULE_DEPENDENCY_MISSING",
      details: { missingDependencies },
    });
  }

  const disallowedModules: Array<{
    readonly module: ModuleKey;
    readonly workspaceKind: WorkspaceKind;
    readonly requiredWorkspaceKind: WorkspaceKind;
  }> = [];

  for (const key of normalized) {
    const requiredKind = MODULE_CATALOG[key].requiredWorkspaceKind;
    if (requiredKind !== null && requiredKind !== kind) {
      disallowedModules.push({
        module: key,
        workspaceKind: kind,
        requiredWorkspaceKind: requiredKind,
      });
    }
  }

  if (disallowedModules.length > 0) {
    const summary = disallowedModules
      .map(
        (entry) =>
          `${entry.module} requires '${entry.requiredWorkspaceKind}' workspace (got '${entry.workspaceKind}')`,
      )
      .join("; ");
    throw new ValidationError(`Module(s) not allowed in workspace: ${summary}`, {
      code: "MODULE_WORKSPACE_KIND_FORBIDDEN",
      details: { workspaceKind: kind, disallowedModules },
    });
  }

  return normalized;
}

/**
 * Rejects any module keys not present in `released` (defaults to `RELEASED_MODULES`)
 * with HTTP 422 `MODULE_UNRELEASED`.
 */
export function assertReleasedModules(
  keys: readonly ModuleKey[],
  released: ReadonlySet<ModuleKey> = RELEASED_MODULES,
): ModuleKey[] {
  const unreleasedModules = keys.filter((key) => !released.has(key));
  if (unreleasedModules.length > 0) {
    throw new ValidationError(
      `Module(s) are not released yet: ${unreleasedModules.join(", ")}`,
      {
        code: "MODULE_UNRELEASED",
        details: { unreleasedModules },
      },
    );
  }
  return [...keys];
}

export function resolveModuleSurface(
  enabledModules: readonly ModuleKey[],
): ModuleSurface {
  const validated = parseModuleKeys(enabledModules);
  const nav: string[] = [];
  const widgets: string[] = [];
  const formFields: string[] = [];
  const activeWorkers: string[] = [];

  for (const key of validated) {
    const def = MODULE_CATALOG[key];
    for (const item of def.nav) {
      if (!nav.includes(item)) nav.push(item);
    }
    for (const item of def.widgets) {
      if (!widgets.includes(item)) widgets.push(item);
    }
    for (const item of def.formFields) {
      if (!formFields.includes(item)) formFields.push(item);
    }
    for (const item of def.workerJobs) {
      if (!activeWorkers.includes(item)) activeWorkers.push(item);
    }
  }

  return {
    nav,
    widgets,
    formFields,
    activeWorkers,
    alwaysAvailable: [...ALWAYS_AVAILABLE_CAPABILITIES],
  };
}

export function getModuleForWorkerJob(jobKey: string): ModuleKey | null {
  return WORKER_JOB_TO_MODULE.get(jobKey) ?? null;
}

export function isWorkerJobEnabled(
  enabledModules: readonly ModuleKey[],
  jobKey: string,
): boolean {
  const ownerModule = WORKER_JOB_TO_MODULE.get(jobKey);
  if (!ownerModule) {
    return false;
  }
  if (!enabledModules.includes(ownerModule)) {
    return false;
  }
  return getRequiredModules(ownerModule).every((dep) =>
    enabledModules.includes(dep),
  );
}

export function isCapabilityEnabled(
  enabledModules: readonly ModuleKey[],
  target: ModuleKey | AlwaysAvailableCapability,
): boolean {
  if (isAlwaysAvailableCapability(target)) {
    return true;
  }
  if (!isModuleKey(target)) {
    return false;
  }
  return (
    enabledModules.includes(target) &&
    getRequiredModules(target).every((dep) => enabledModules.includes(dep))
  );
}

function normalizeStoredModules(raw: unknown): ModuleKey[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: ModuleKey[] = [];
  const seen = new Set<ModuleKey>();
  for (const item of raw) {
    if (isModuleKey(item) && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export async function getWorkspaceModulesState(
  tx: ModuleTx,
): Promise<WorkspaceModulesState> {
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT id, kind, enabled_modules, revision::text AS revision
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row || typeof row.id !== "string" || !isWorkspaceKind(row.kind)) {
    throw new NotFoundError("Workspace not found in active scope");
  }
  return {
    workspaceId: row.id,
    workspaceKind: row.kind,
    enabledModules: normalizeStoredModules(row.enabled_modules),
    revision: BigInt(String(row.revision ?? "1")),
  };
}

export async function getEnabledModules(tx: ModuleTx): Promise<ModuleKey[]> {
  const state = await getWorkspaceModulesState(tx);
  return state.enabledModules;
}

export async function enabled(tx: ModuleTx, key: ModuleKey): Promise<boolean> {
  if (!isModuleKey(key)) {
    throw new ValidationError(`Unknown module key: ${String(key)}`, {
      code: "VALIDATION_ERROR",
      details: { invalidKeys: [key] },
    });
  }
  const state = await getWorkspaceModulesState(tx);
  const def = MODULE_CATALOG[key];
  if (
    def.requiredWorkspaceKind !== null &&
    def.requiredWorkspaceKind !== state.workspaceKind
  ) {
    return false;
  }
  if (!state.enabledModules.includes(key)) {
    return false;
  }
  return getRequiredModules(key).every((dep) =>
    state.enabledModules.includes(dep),
  );
}

/**
 * Persists enabled module preferences for the active workspace without erasing
 * any domain records, enforcing parent dependencies, workspace kind rules, and
 * `RELEASED_MODULES` allowlist.
 */
export async function setEnabledModules(
  tx: ModuleTx,
  keys: readonly string[],
  options: SetEnabledModulesOptions = {},
): Promise<WorkspaceModulesState> {
  const parsed = parseModuleKeys(keys);
  const client = getQueryClient(tx);

  const lockRes = await client.query(
    `SELECT id, kind
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     FOR UPDATE`,
  );
  const current = lockRes.rows[0];
  if (
    !current ||
    typeof current.id !== "string" ||
    !isWorkspaceKind(current.kind)
  ) {
    throw new ForbiddenError(
      "Unable to update module preferences in current workspace scope",
      { code: "FORBIDDEN" },
    );
  }

  const validated = validateModules(parsed, current.kind);
  assertReleasedModules(validated, options.releasedModules ?? RELEASED_MODULES);

  const res = await client.query(
    `UPDATE public.workspaces
     SET enabled_modules = $1::jsonb,
         revision = revision + 1
     WHERE id = app_rls.ctx_workspace_id()
     RETURNING id, kind, enabled_modules, revision::text AS revision`,
    [JSON.stringify(validated)],
  );
  const row = res.rows[0];
  if (!row || typeof row.id !== "string" || !isWorkspaceKind(row.kind)) {
    throw new ForbiddenError(
      "Unable to update module preferences in current workspace scope",
      { code: "FORBIDDEN" },
    );
  }
  return {
    workspaceId: row.id,
    workspaceKind: row.kind,
    enabledModules: normalizeStoredModules(row.enabled_modules),
    revision: BigInt(String(row.revision ?? "1")),
  };
}
