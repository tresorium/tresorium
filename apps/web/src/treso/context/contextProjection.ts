import type { View } from "@tresorium/core";
import type { PeriodPreset } from "../../features/analyticsClient.js";

/**
 * Exact client-side allowlist mirroring `ASSISTANT_ALLOWED_SCREEN_IDS` in
 * `@tresorium/contracts` (kept lightweight without pulling Zod into the web shell).
 */
export const ALLOWED_ASSISTANT_SCREEN_IDS = [
  "dashboard",
  "wealth",
  "valuations",
  "cashflow",
  "budgets",
  "goals",
  "investments",
  "net_worth",
  "crypto",
  "metals",
  "property",
  "retirement",
  "bonds",
  "tax_report",
  "capture",
  "archive",
  "receipt",
  "subscriptions",
  "methods",
  "forecast",
  "household",
  "settlements",
  "transactions",
  "import",
  "banks",
  "connections",
  "accounts",
  "rules",
  "export",
  "onboarding",
  "assistant",
  "suggestions",
  "ai_settings",
  "data_health",
  "inbox",
  "projects",
  "personal_loans",
  "contracts",
  "personal_inflation",
  "emergency_vault",
  "family_allowances",
  "business",
  "accountant_pack",
  "security",
] as const;

export type AllowedAssistantScreenId =
  (typeof ALLOWED_ASSISTANT_SCREEN_IDS)[number];

/**
 * Exact client-side mirror of `ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN` from
 * `@tresorium/contracts`. Only validated `(screenId, subTab)` pairs are projected.
 */
export const ALLOWED_ASSISTANT_SUB_TABS_BY_SCREEN: Readonly<
  Record<AllowedAssistantScreenId, readonly string[]>
> = Object.freeze({
  dashboard: ["day0", "overview", "business"],
  wealth: ["empty", "cash_only", "partial", "complete", "error"],
  valuations: ["all", "equity", "crypto", "metal", "needs_update"],
  cashflow: ["sankey", "bars", "compare", "yearly"],
  budgets: ["active", "archived", "month"],
  goals: ["active", "archived", "envelope", "dedicated_account"],
  investments: [
    "portfolios",
    "holdings",
    "ledger",
    "trades",
    "dividends",
    "import_sync",
    "broker",
    "planning",
    "planning.rebalance",
    "planning.simulator",
    "portfolios.oki",
  ],
  net_worth: ["overview", "daily", "fire", "diagnostics"],
  crypto: ["overview", "manual", "address", "reconciliations", "prices"],
  metals: ["lots", "chart", "prices"],
  property: [
    "overview",
    "assets",
    "loans",
    "actual",
    "forecast",
    "costs",
    "vehicle_tco",
    "energy",
    "rental",
  ],
  retirement: [
    "overview",
    "ike",
    "ikze",
    "ppk",
    "ppe",
    "oipe",
    "employee",
    "self_employed",
  ],
  bonds: ["positions", "catalog", "simulation"],
  tax_report: ["pit38", "oki"],
  capture: ["camera", "file", "image", "pdf", "receipt", "invoice", "bill"],
  archive: [
    "all",
    "receipt",
    "invoice",
    "bill",
    "active",
    "expiring_30",
    "expiring_7",
    "expired",
  ],
  receipt: ["summary", "items", "metadata"],
  subscriptions: ["all", "active", "paused", "cancelled"],
  methods: ["active", "archived"],
  forecast: ["1", "3", "6", "12"],
  household: ["personal", "household", "members", "privacy", "invites"],
  settlements: ["share", "preview", "published"],
  transactions: ["expense", "income", "transfer"],
  import: ["upload", "mapping", "preview", "done"],
  banks: ["config", "directory", "connections", "revoked", "reconnect"],
  connections: [
    "overview",
    "enable_banking",
    "coingecko",
    "twelvedata",
    "metalpriceapi",
    "ai_byok",
  ],
  accounts: ["active", "archived", "create", "edit"],
  rules: ["rules", "categories", "tags"],
  export: ["export", "restore"],
  onboarding: ["1", "2", "3", "4", "step1", "step2", "step3", "step4"],
  assistant: ["chat", "disabled", "opt_in", "local_unavailable", "proposals"],
  suggestions: ["pending", "approved", "rejected", "all"],
  ai_settings: ["disabled", "cloud_byok", "local_operator"],
  data_health: [
    "all",
    "statements",
    "balances",
    "imports",
    "documents",
    "transfers",
    "lots",
    "market",
    "modules",
  ],
  inbox: [
    "pending",
    "review_required",
    "accepted",
    "matched",
    "rejected",
    "expired",
    "all",
  ],
  projects: ["active", "completed", "archived", "planned", "detail"],
  personal_loans: ["expense", "lent", "borrowed", "claims", "parties"],
  contracts: ["active", "archived"],
  personal_inflation: ["basket", "categories", "level1", "level2"],
  emergency_vault: [
    "items",
    "review",
    "inventory",
    "bundle",
    "explicit",
    "all_in_view",
  ],
  family_allowances: ["jars", "history", "guardians", "create", "entry"],
  business: ["boundary", "reserves", "costs", "profile", "accountant"],
  accountant_pack: ["pack", "workspace_required", "period", "recipient"],
  security: [
    "overview",
    "reauth",
    "passkeys",
    "totp",
    "recovery",
    "sessions",
    "pat",
    "inbox_aliases",
  ],
});

const ALLOWED_ASSISTANT_SCREEN_ID_SET: ReadonlySet<string> = new Set(
  ALLOWED_ASSISTANT_SCREEN_IDS,
);

const ALLOWED_PERIOD_PRESET_SET: ReadonlySet<string> = new Set([
  "this_month",
  "last_month",
  "ytd",
  "full_year",
  "custom",
]);

export interface AssistantScreenContextProjection {
  readonly screenId: AllowedAssistantScreenId;
  readonly subTab?: string;
  readonly periodPreset?: PeriodPreset;
  readonly view?: View;
}

export interface ProjectAssistantContextInput {
  readonly screenId?: string | null;
  readonly subTab?: string | null;
  readonly periodPreset?: PeriodPreset | string | null;
  readonly view?: View;
  /** Strictly local-only fields — accepted on input type only so callers can pass TresoContext directly, NEVER projected! */
  readonly realSignals?: unknown;
  readonly entityHint?: unknown;
}

export function isAllowedAssistantScreenId(
  value: unknown,
): value is AllowedAssistantScreenId {
  return typeof value === "string" && ALLOWED_ASSISTANT_SCREEN_ID_SET.has(value);
}

export function isAllowedAssistantSubTabForScreen(
  screenId: AllowedAssistantScreenId,
  subTab: unknown,
): subTab is string {
  if (typeof subTab !== "string" || subTab.length === 0) return false;
  const allowed = ALLOWED_ASSISTANT_SUB_TABS_BY_SCREEN[screenId];
  return Array.isArray(allowed) && allowed.includes(subTab);
}

/**
 * Projects full local Treso screen state into the minimal, allowlisted v2
 * `screenContext` payload permitted on `POST /api/v1/assistant/query`.
 *
 * Security invariants:
 * - Strictly strips `realSignals`, `entityHint`, amounts, UUIDs, and PII.
 * - Projects `subTab` ONLY when the exact `(screenId, subTab)` pair is on the
 *   contract allowlist.
 * - Returns `undefined` if `screenId` is not on the backend allowlist.
 */
export function projectAssistantContext(
  input: ProjectAssistantContextInput,
): AssistantScreenContextProjection | undefined {
  if (!isAllowedAssistantScreenId(input.screenId)) {
    return undefined;
  }
  const subTab = isAllowedAssistantSubTabForScreen(input.screenId, input.subTab)
    ? input.subTab
    : undefined;
  const periodPreset =
    typeof input.periodPreset === "string" &&
    ALLOWED_PERIOD_PRESET_SET.has(input.periodPreset)
      ? (input.periodPreset as PeriodPreset)
      : undefined;

  return {
    screenId: input.screenId,
    ...(subTab !== undefined ? { subTab } : {}),
    ...(periodPreset !== undefined ? { periodPreset } : {}),
    ...(input.view !== undefined ? { view: input.view } : {}),
  };
}
