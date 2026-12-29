/**
 * Browser-safe, zero-Zod canonical read-only AI/MCP tool name list.
 *
 * Kept separate from `aiTools.ts` (which defines Zod v4 schemas) so browser
 * bundles like `Assistant.tsx` can reference `READONLY_AI_TOOL_NAMES` without
 * pulling Zod v4 into the client bundle or triggering Zod's `new Function()`
 * JIT probe under strict `script-src 'self'` CSP.
 *
 * Published read-only MCP/AI surface: MUST remain at exact length 21
 * (enforced by tests/m3v2/publish_readonly_finance_skills.test.ts).
 */
export const READONLY_AI_TOOL_NAMES = [
  "get_spending_breakdown",
  "get_budget_status",
  "get_subscriptions_by_card",
  "run_cashflow_forecast",
  "search_receipts",
  "simulate_debt_payoff",
  "get_retirement_limits",
  "simulate_treasury_bonds",
  "estimate_pit38",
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

export type ReadonlyAiToolName = (typeof READONLY_AI_TOOL_NAMES)[number];

/**
 * Browser-safe, zero-Zod canonical session-only assistant context read tools
 * (15 tools). Strictly separate from `READONLY_AI_TOOL_NAMES` (21 tools on
 * external `/api/v1/mcp`).
 */
export const ASSISTANT_CONTEXT_READ_TOOL_NAMES = [
  "list_accounts",
  "list_categories",
  "search_transactions",
  "list_goals",
  "list_valuations",
  "list_subscriptions",
  "list_contracts",
  "list_projects",
  "list_personal_loans",
  "list_workspace_modules",
  "list_payment_methods",
  "list_inbox_events",
  "list_portfolios",
  "list_assets",
  "list_rules",
] as const;

export type AssistantContextReadToolName =
  (typeof ASSISTANT_CONTEXT_READ_TOOL_NAMES)[number];
