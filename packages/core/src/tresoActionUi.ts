import {
  getRequiredModules,
  isModuleKey,
  MODULE_KEYS,
  type ModuleKey,
} from "./modules.js";
import { currencyScale, isControlledCurrency } from "./money.js";
import {
  computeSubscriptionSplitShares,
  isSubscriptionSplitMode,
} from "./subscriptionSplits.js";
import type { Visibility } from "./types.js";

// =============================================================================
// 1. Browser-Safe, Zero-Zod Wave 1-3 Action Registry Constants
//    (Aligned 1:1 with Migration 064 — safe for @tresorium/web under strict CSP)
// =============================================================================

export const WAVE1_TRESO_PROPOSAL_KINDS = [
  "propose_rule",
  "propose_budget",
  "propose_goal",
  "propose_transaction",
  "propose_transaction_update",
  "propose_receipt_commit",
  "propose_refresh_free_quotes",
] as const;

export type Wave1ProposalKind = (typeof WAVE1_TRESO_PROPOSAL_KINDS)[number];

export const WAVE2_TRESO_PROPOSAL_KINDS = [
  "propose_account",
  "propose_account_archive",
  "propose_category",
  "propose_tag",
  "propose_subscription",
  "propose_subscription_update",
  "propose_contract",
  "propose_contract_update",
  "propose_project",
  "propose_personal_loan",
  "propose_household_settlement",
  "propose_inbox_book",
] as const;

export type Wave2ProposalKind = (typeof WAVE2_TRESO_PROPOSAL_KINDS)[number];

export const WAVE3_TRESO_PROPOSAL_KINDS = [
  "propose_manual_valuation",
  "propose_crypto_holding",
  "propose_metal_holding",
  "propose_bond_lot",
  "propose_portfolio_trade",
  "propose_property_asset",
  "propose_asset_cost",
  "propose_business_cost",
  "propose_budget_update",
  "propose_goal_update",
  "propose_rule_update",
  "propose_workspace_modules",
] as const;

export type Wave3ProposalKind = (typeof WAVE3_TRESO_PROPOSAL_KINDS)[number];

export const REGISTERED_TRESO_PROPOSAL_KINDS = [
  ...WAVE1_TRESO_PROPOSAL_KINDS,
  ...WAVE2_TRESO_PROPOSAL_KINDS,
  ...WAVE3_TRESO_PROPOSAL_KINDS,
] as const;

export type RegisteredProposalKind =
  (typeof REGISTERED_TRESO_PROPOSAL_KINDS)[number];

export const TRESO_PROPOSAL_KINDS = [
  ...WAVE1_TRESO_PROPOSAL_KINDS,
  ...WAVE2_TRESO_PROPOSAL_KINDS,
  ...WAVE3_TRESO_PROPOSAL_KINDS,
] as const;

export const TRESO_EXCLUDED_SECURITY_MODULES = [
  "ai_assistant",
  "emergency_vault",
  "broker_sync",
  "inbox",
] as const satisfies readonly ModuleKey[];

export type TresoExcludedSecurityModule =
  (typeof TRESO_EXCLUDED_SECURITY_MODULES)[number];

export type TresoProposalKind = (typeof TRESO_PROPOSAL_KINDS)[number];

export const TRESO_PROPOSAL_SOURCE_MODES = [
  "assistant_llm",
  "local_command",
  "local_quick_action",
  "chat_receipt",
  "mcp_external",
] as const;

export type TresoProposalSourceMode =
  (typeof TRESO_PROPOSAL_SOURCE_MODES)[number];

export const TRESO_PROPOSAL_STATUSES = [
  "pending",
  "applying",
  "approved",
  "rejected",
] as const;

export type TresoProposalStatus = (typeof TRESO_PROPOSAL_STATUSES)[number];

export const APPLIED_RESOURCE_KINDS = [
  "rule",
  "budget",
  "goal",
  "transaction",
  "transfer",
  "receipt",
  "account",
  "category",
  "tag",
  "subscription",
  "contract",
  "project",
  "personal_loan",
  "settlement",
  "inbox_item",
  "valuation",
  "holding",
  "property",
  "asset_cost",
  "business_cost",
  "workspace_modules",
  "market_refresh",
] as const;

export type AppliedResourceKind = (typeof APPLIED_RESOURCE_KINDS)[number];

export const TRESO_ACTION_DOMAINS = [
  "ledger",
  "receipts",
  "planning",
  "household",
  "wealth",
  "business",
  "workspace",
] as const;

export type TresoActionDomain = (typeof TRESO_ACTION_DOMAINS)[number];

const WAVE1_PROPOSAL_KIND_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  WAVE1_TRESO_PROPOSAL_KINDS,
);
const WAVE2_PROPOSAL_KIND_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  WAVE2_TRESO_PROPOSAL_KINDS,
);
const WAVE3_PROPOSAL_KIND_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  WAVE3_TRESO_PROPOSAL_KINDS,
);
const REGISTERED_PROPOSAL_KIND_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  REGISTERED_TRESO_PROPOSAL_KINDS,
);
const TRESO_PROPOSAL_KIND_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  TRESO_PROPOSAL_KINDS,
);

export function isWave1ProposalKind(
  value: unknown,
): value is Wave1ProposalKind {
  return typeof value === "string" && WAVE1_PROPOSAL_KIND_SET.has(value);
}

export function isWave2ProposalKind(
  value: unknown,
): value is Wave2ProposalKind {
  return typeof value === "string" && WAVE2_PROPOSAL_KIND_SET.has(value);
}

export function isWave3ProposalKind(
  value: unknown,
): value is Wave3ProposalKind {
  return typeof value === "string" && WAVE3_PROPOSAL_KIND_SET.has(value);
}

export function isRegisteredProposalKind(
  value: unknown,
): value is RegisteredProposalKind {
  return typeof value === "string" && REGISTERED_PROPOSAL_KIND_SET.has(value);
}

export function isTresoProposalKind(
  value: unknown,
): value is TresoProposalKind {
  return typeof value === "string" && TRESO_PROPOSAL_KIND_SET.has(value);
}

// =============================================================================
// 2. Browser-Safe Wave 1 & Wave 2 Action UI Metadata (Zero Zod Dependencies)
// =============================================================================

export interface TresoActionUiMeta<
  K extends TresoProposalKind = TresoProposalKind,
> {
  readonly kind: K;
  readonly domain: TresoActionDomain;
  readonly appliedResourceKind: AppliedResourceKind;
  readonly executionMode: "atomic_tx" | "three_phase_external";
  readonly requiredModules: readonly ModuleKey[];
  readonly requiredRole: "writer" | "owner";
  readonly allowVisibilityOverride: boolean;
  readonly mcpEligible: boolean;
  readonly llmCallable: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly highImpact: boolean;
  readonly reviewPath: string;
  readonly invalidationTokens: readonly string[];
}

export const WAVE1_ACTION_UI_METADATA: Readonly<
  Record<Wave1ProposalKind, TresoActionUiMeta<Wave1ProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  propose_rule: /*#__PURE__*/ Object.freeze({
    kind: "propose_rule" as const,
    domain: "planning" as const,
    appliedResourceKind: "rule" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/rules",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "rules",
      "transactions",
      "assistantProposals",
    ]),
  }),
  propose_budget: /*#__PURE__*/ Object.freeze({
    kind: "propose_budget" as const,
    domain: "planning" as const,
    appliedResourceKind: "budget" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["budgets"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/budgets",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_goal: /*#__PURE__*/ Object.freeze({
    kind: "propose_goal" as const,
    domain: "planning" as const,
    appliedResourceKind: "goal" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["goals"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/goals",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "goals",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_transaction: /*#__PURE__*/ Object.freeze({
    kind: "propose_transaction" as const,
    domain: "ledger" as const,
    appliedResourceKind: "transaction" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/transactions",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "transactions",
      "accounts",
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_transaction_update: /*#__PURE__*/ Object.freeze({
    kind: "propose_transaction_update" as const,
    domain: "ledger" as const,
    appliedResourceKind: "transaction" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/transactions",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "transactions",
      "accounts",
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_receipt_commit: /*#__PURE__*/ Object.freeze({
    kind: "propose_receipt_commit" as const,
    domain: "receipts" as const,
    appliedResourceKind: "receipt" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["receipts_invoices"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: false,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/archive",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "documents",
      "transactions",
      "accounts",
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_refresh_free_quotes: /*#__PURE__*/ Object.freeze({
    kind: "propose_refresh_free_quotes" as const,
    domain: "wealth" as const,
    appliedResourceKind: "market_refresh" as const,
    executionMode: "three_phase_external" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "valuations",
      "quotes",
      "wealth",
      "netWorth",
      "dashboard",
      "assistantProposals",
    ]),
  }),
});

export const WAVE2_ACTION_UI_METADATA: Readonly<
  Record<Wave2ProposalKind, TresoActionUiMeta<Wave2ProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  propose_account: /*#__PURE__*/ Object.freeze({
    kind: "propose_account" as const,
    domain: "ledger" as const,
    appliedResourceKind: "account" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/accounts",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "accounts",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_account_archive: /*#__PURE__*/ Object.freeze({
    kind: "propose_account_archive" as const,
    domain: "ledger" as const,
    appliedResourceKind: "account" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: true,
    idempotentHint: true,
    highImpact: true,
    reviewPath: "/accounts",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "accounts",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_category: /*#__PURE__*/ Object.freeze({
    kind: "propose_category" as const,
    domain: "ledger" as const,
    appliedResourceKind: "category" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/rules",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "categories",
      "rules",
      "assistantProposals",
    ]),
  }),
  propose_tag: /*#__PURE__*/ Object.freeze({
    kind: "propose_tag" as const,
    domain: "ledger" as const,
    appliedResourceKind: "tag" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/rules",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "tags",
      "rules",
      "assistantProposals",
    ]),
  }),
  propose_subscription: /*#__PURE__*/ Object.freeze({
    kind: "propose_subscription" as const,
    domain: "planning" as const,
    appliedResourceKind: "subscription" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "subscriptions_cards",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/subscriptions",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "subscriptions",
      "paymentMethods",
      "personalLoans",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_subscription_update: /*#__PURE__*/ Object.freeze({
    kind: "propose_subscription_update" as const,
    domain: "planning" as const,
    appliedResourceKind: "subscription" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "subscriptions_cards",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/subscriptions",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "subscriptions",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_contract: /*#__PURE__*/ Object.freeze({
    kind: "propose_contract" as const,
    domain: "planning" as const,
    appliedResourceKind: "contract" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["contracts"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/contracts",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "contracts",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_contract_update: /*#__PURE__*/ Object.freeze({
    kind: "propose_contract_update" as const,
    domain: "planning" as const,
    appliedResourceKind: "contract" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["contracts"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/contracts",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "contracts",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_project: /*#__PURE__*/ Object.freeze({
    kind: "propose_project" as const,
    domain: "planning" as const,
    appliedResourceKind: "project" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["projects"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/projects",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "projects",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_personal_loan: /*#__PURE__*/ Object.freeze({
    kind: "propose_personal_loan" as const,
    domain: "household" as const,
    appliedResourceKind: "personal_loan" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["personal_loans"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/personal-loans",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "personalLoans",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_household_settlement: /*#__PURE__*/ Object.freeze({
    kind: "propose_household_settlement" as const,
    domain: "household" as const,
    appliedResourceKind: "settlement" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["household"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: true,
    reviewPath: "/settlements",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "settlements",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_inbox_book: /*#__PURE__*/ Object.freeze({
    kind: "propose_inbox_book" as const,
    domain: "ledger" as const,
    appliedResourceKind: "inbox_item" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["inbox"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/inbox",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "inbox",
      "transactions",
      "accounts",
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
});

export const WAVE3_ACTION_UI_METADATA: Readonly<
  Record<Wave3ProposalKind, TresoActionUiMeta<Wave3ProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  propose_manual_valuation: /*#__PURE__*/ Object.freeze({
    kind: "propose_manual_valuation" as const,
    domain: "wealth" as const,
    appliedResourceKind: "valuation" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "valuations",
      "quotes",
      "wealth",
      "netWorth",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_crypto_holding: /*#__PURE__*/ Object.freeze({
    kind: "propose_crypto_holding" as const,
    domain: "wealth" as const,
    appliedResourceKind: "holding" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "crypto",
      "valuations",
      "wealth",
      "netWorth",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_metal_holding: /*#__PURE__*/ Object.freeze({
    kind: "propose_metal_holding" as const,
    domain: "wealth" as const,
    appliedResourceKind: "holding" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "metals",
      "valuations",
      "wealth",
      "netWorth",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_bond_lot: /*#__PURE__*/ Object.freeze({
    kind: "propose_bond_lot" as const,
    domain: "wealth" as const,
    appliedResourceKind: "holding" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "bonds",
      "valuations",
      "wealth",
      "netWorth",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_portfolio_trade: /*#__PURE__*/ Object.freeze({
    kind: "propose_portfolio_trade" as const,
    domain: "wealth" as const,
    appliedResourceKind: "holding" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "portfolios",
      "trades",
      "valuations",
      "wealth",
      "netWorth",
      "transactions",
      "accounts",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_property_asset: /*#__PURE__*/ Object.freeze({
    kind: "propose_property_asset" as const,
    domain: "wealth" as const,
    appliedResourceKind: "property" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: true,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: false,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "assets",
      "properties",
      "wealth",
      "netWorth",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_asset_cost: /*#__PURE__*/ Object.freeze({
    kind: "propose_asset_cost" as const,
    domain: "wealth" as const,
    appliedResourceKind: "asset_cost" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([
      "investments_net_worth",
      "asset_costs",
    ] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/wealth",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "assetCosts",
      "assets",
      "transactions",
      "accounts",
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_business_cost: /*#__PURE__*/ Object.freeze({
    kind: "propose_business_cost" as const,
    domain: "business" as const,
    appliedResourceKind: "business_cost" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["business"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/business",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "business",
      "businessReserves",
      "transactions",
      "accounts",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_budget_update: /*#__PURE__*/ Object.freeze({
    kind: "propose_budget_update" as const,
    domain: "planning" as const,
    appliedResourceKind: "budget" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["budgets"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/budgets",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "budgets",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_goal_update: /*#__PURE__*/ Object.freeze({
    kind: "propose_goal_update" as const,
    domain: "planning" as const,
    appliedResourceKind: "goal" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze(["goals"] as const),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/goals",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "goals",
      "dashboard",
      "assistantProposals",
    ]),
  }),
  propose_rule_update: /*#__PURE__*/ Object.freeze({
    kind: "propose_rule_update" as const,
    domain: "planning" as const,
    appliedResourceKind: "rule" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "writer" as const,
    allowVisibilityOverride: false,
    mcpEligible: true,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: false,
    reviewPath: "/rules",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "rules",
      "transactions",
      "assistantProposals",
    ]),
  }),
  propose_workspace_modules: /*#__PURE__*/ Object.freeze({
    kind: "propose_workspace_modules" as const,
    domain: "workspace" as const,
    appliedResourceKind: "workspace_modules" as const,
    executionMode: "atomic_tx" as const,
    requiredModules: /*#__PURE__*/ Object.freeze([]),
    requiredRole: "owner" as const,
    allowVisibilityOverride: false,
    mcpEligible: false,
    llmCallable: true,
    destructiveHint: false,
    idempotentHint: true,
    highImpact: true,
    reviewPath: "/settings",
    invalidationTokens: /*#__PURE__*/ Object.freeze([
      "preferences",
      "modules",
      "workspace",
      "assistantProposals",
    ]),
  }),
});

export const TRESO_ACTION_UI_METADATA: Readonly<
  Record<TresoProposalKind, TresoActionUiMeta<TresoProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  ...WAVE1_ACTION_UI_METADATA,
  ...WAVE2_ACTION_UI_METADATA,
  ...WAVE3_ACTION_UI_METADATA,
});

export const REGISTERED_ACTION_UI_METADATA: Readonly<
  Record<RegisteredProposalKind, TresoActionUiMeta<RegisteredProposalKind>>
> = TRESO_ACTION_UI_METADATA;

// =============================================================================
// 3. OWASP Agentic ASI09 Deterministic Impact Summary (Zero Trust in rationale)
// =============================================================================

export interface ImpactSummaryContext {
  readonly locale: string;
  readonly baseCurrency: string;
  readonly accountNames?: ReadonlyMap<string, string>;
  readonly accountCurrencies?: ReadonlyMap<string, string>;
  readonly accountVisibilities?: ReadonlyMap<string, Visibility>;
  readonly categoryNames?: ReadonlyMap<string, string>;
  readonly tagNames?: ReadonlyMap<string, string>;
  readonly paymentMethodNames?: ReadonlyMap<string, string>;
  readonly partyNames?: ReadonlyMap<string, string>;
  readonly subscriptionNames?: ReadonlyMap<string, string>;
  readonly contractNames?: ReadonlyMap<string, string>;
  readonly inboxEventLabels?: ReadonlyMap<string, string>;
  readonly portfolioNames?: ReadonlyMap<string, string>;
  readonly instrumentNames?: ReadonlyMap<string, string>;
  readonly assetNames?: ReadonlyMap<string, string>;
  readonly budgetNames?: ReadonlyMap<string, string>;
  readonly goalNames?: ReadonlyMap<string, string>;
  readonly ruleNames?: ReadonlyMap<string, string>;
}

export interface ImpactChip {
  readonly text: string;
  readonly sensitive: boolean;
}

export interface ImpactDiffRow {
  readonly field: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly sensitive?: boolean;
}

export interface DeterministicImpactSummary {
  readonly headline: string;
  readonly chips: readonly string[];
  readonly chipItems?: readonly ImpactChip[];
  readonly diffRows?: readonly ImpactDiffRow[];
  readonly cautionLevel: "normal" | "caution";
}

const SIGNED_INT_STRING_RE = /^-?\d{1,30}$/;

function formatExactMinorAmount(
  rawMinor: unknown,
  rawCurrency: unknown,
  fallbackCurrency: string,
  locale: string,
): string {
  const currency =
    typeof rawCurrency === "string" && isControlledCurrency(rawCurrency)
      ? rawCurrency.trim().toUpperCase()
      : isControlledCurrency(fallbackCurrency)
        ? fallbackCurrency.trim().toUpperCase()
        : "PLN";

  if (
    typeof rawMinor !== "string" ||
    !SIGNED_INT_STRING_RE.test(rawMinor.trim())
  ) {
    return currency;
  }

  const trimmed = rawMinor.trim();
  const value = BigInt(trimmed);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = currencyScale(currency);
  const digits = abs.toString(10);

  let intStr: string;
  let fracStr: string;
  if (scale === 0) {
    intStr = digits;
    fracStr = "";
  } else if (digits.length <= scale) {
    intStr = "0";
    fracStr = digits.padStart(scale, "0");
  } else {
    const splitAt = digits.length - scale;
    intStr = digits.slice(0, splitAt);
    fracStr = digits.slice(splitAt);
  }

  const isPl = locale.toLowerCase().startsWith("pl");
  const safeLocale = isPl ? "pl-PL" : locale || "en-US";
  let formattedInt: string;
  let decimalSep = isPl ? "," : ".";
  try {
    formattedInt = new Intl.NumberFormat(safeLocale, {
      useGrouping: "always",
      maximumFractionDigits: 0,
    })
      .format(BigInt(intStr))
      .replace(/[\u00a0\u202f]/g, " ");
    decimalSep =
      new Intl.NumberFormat(safeLocale)
        .formatToParts(1.1)
        .find((p) => p.type === "decimal")?.value ?? decimalSep;
  } catch {
    formattedInt = intStr;
  }

  const sign = negative && abs !== 0n ? "-" : "";
  return scale === 0
    ? `${sign}${formattedInt} ${currency}`
    : `${sign}${formattedInt}${decimalSep}${fracStr} ${currency}`;
}

function resolveName(
  id: unknown,
  map: ReadonlyMap<string, string> | undefined,
  fallback: string,
): string {
  if (typeof id === "string" && id.length > 0) {
    const resolved = map?.get(id);
    if (resolved && resolved.trim().length > 0) {
      return resolved.trim();
    }
  }
  return fallback;
}

function strOrDash(value: unknown): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return "—";
}

function normalizeTagIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
        .map((s) => s.trim()),
    ),
  ].sort();
}

function formatTagDiffLabels(
  prevIds: readonly string[],
  nextIds: readonly string[],
  tagNames: ReadonlyMap<string, string> | undefined,
): { readonly before: string; readonly after: string } {
  const allIds = [...new Set([...prevIds, ...nextIds])];
  const allNamed =
    tagNames !== undefined &&
    allIds.every((id) => {
      const name = tagNames.get(id);
      return typeof name === "string" && name.trim().length > 0;
    });
  if (allNamed) {
    const formatList = (ids: readonly string[]): string =>
      ids.length === 0
        ? "—"
        : ids.map((id) => tagNames!.get(id)!.trim()).join(", ");
    return {
      before: formatList(prevIds),
      after: formatList(nextIds),
    };
  }
  const prevSet = new Set(prevIds);
  const nextSet = new Set(nextIds);
  const removed = prevIds.filter((id) => !nextSet.has(id)).length;
  const added = nextIds.filter((id) => !prevSet.has(id)).length;
  return {
    before:
      removed > 0 ? `${prevIds.length} (−${removed})` : String(prevIds.length),
    after: added > 0 ? `${nextIds.length} (+${added})` : String(nextIds.length),
  };
}

function appendVisibilityChip(
  chipItems: ImpactChip[],
  payload: Record<string, unknown>,
  isPl: boolean,
): void {
  const rawVis =
    payload.targetVisibility === "private" ||
    payload.targetVisibility === "shared"
      ? payload.targetVisibility
      : payload.scopeVisibility === "private" ||
          payload.scopeVisibility === "shared"
        ? payload.scopeVisibility
        : null;
  if (rawVis === "private") {
    chipItems.push({ text: isPl ? "Prywatne" : "Private", sensitive: false });
  } else if (rawVis === "shared") {
    chipItems.push({ text: isPl ? "Wspólne" : "Shared", sensitive: false });
  }
}

function finalizeImpactSummary(
  headline: string,
  chipItems: readonly ImpactChip[],
  cautionLevel: "normal" | "caution",
  diffRows?: readonly ImpactDiffRow[],
): DeterministicImpactSummary {
  return {
    headline,
    chips: chipItems.map((c) => c.text),
    chipItems,
    ...(diffRows !== undefined ? { diffRows } : {}),
    cautionLevel,
  };
}

/**
 * Resolves the effective display total for a batch `propose_personal_loan`
 * proposal so preview & edit forms match `createPersonalLoans` execution 1:1:
 * - Explicit `totalMinor` always wins.
 * - For `splitMode === "exact"` when `totalMinor` is omitted, derives the sum
 *   of `participants[].exactMinor` plus `ownExactMinor` (when `kind === "expense"`
 *   and `includeOwnShare === true`), instead of misleadingly showing `sourceAmountMinor`.
 * - Falls back to `sourceAmountMinor` for `equal`/`percentage`/`weight` or when
 *   exact shares are incomplete.
 */
export function resolvePersonalLoanBatchDisplayTotalMinor(
  payload: Readonly<Record<string, unknown>>,
): unknown {
  if (
    payload.totalMinor !== undefined &&
    payload.totalMinor !== null &&
    String(payload.totalMinor).trim().length > 0
  ) {
    return payload.totalMinor;
  }
  const participants = Array.isArray(payload.participants)
    ? (payload.participants as ReadonlyArray<Record<string, unknown>>)
    : null;
  if (
    payload.splitMode === "exact" &&
    participants !== null &&
    participants.length > 0
  ) {
    const includeOwn =
      payload.kind === "expense" && payload.includeOwnShare === true;
    let sum = 0n;
    if (
      includeOwn &&
      typeof payload.ownExactMinor === "string" &&
      /^\d+$/.test(payload.ownExactMinor.trim())
    ) {
      sum += BigInt(payload.ownExactMinor.trim());
    }
    let hasExact = false;
    let allValid = true;
    for (const p of participants) {
      if (
        p &&
        typeof p.exactMinor === "string" &&
        /^[1-9]\d*$/.test(p.exactMinor.trim())
      ) {
        sum += BigInt(p.exactMinor.trim());
        hasExact = true;
      } else {
        allValid = false;
        break;
      }
    }
    if (allValid && hasExact) {
      return sum.toString(10);
    }
  }
  return payload.sourceAmountMinor;
}

/**
 * Computes a server-authoritative human-readable impact header strictly from
 * structured proposal fields (OWASP ASI09 anti-automation-bias control).
 * NEVER reads `payload.rationale` or `payload.title`.
 */
export function buildDeterministicImpactSummary(
  kind: RegisteredProposalKind,
  payload: Record<string, unknown>,
  context: ImpactSummaryContext,
): DeterministicImpactSummary {
  const meta = REGISTERED_ACTION_UI_METADATA[kind];
  const isPl = context.locale.toLowerCase().startsWith("pl");
  const cautionLevel: "normal" | "caution" =
    meta.destructiveHint || meta.highImpact ? "caution" : "normal";
  const accountFallback = isPl ? "Konto" : "Account";
  const categoryFallback = isPl ? "Kategoria" : "Category";
  const currency =
    typeof payload.currency === "string"
      ? payload.currency
      : context.baseCurrency;

  switch (kind) {
    case "propose_transaction": {
      const txKind = payload.kind;
      const formatted = formatExactMinorAmount(
        payload.amountMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const accountName = resolveName(
        payload.accountId,
        context.accountNames,
        accountFallback,
      );
      const chipItems: ImpactChip[] = [];

      if (txKind === "transfer") {
        const counterAccountName = resolveName(
          payload.counterAccountId,
          context.accountNames,
          accountFallback,
        );
        const normalizedSourceCurrency = isControlledCurrency(currency)
          ? currency.trim().toUpperCase()
          : isControlledCurrency(context.baseCurrency)
            ? context.baseCurrency.trim().toUpperCase()
            : "PLN";
        const rawCounterCurrency =
          typeof payload.counterCurrency === "string"
            ? payload.counterCurrency
            : typeof payload.counterAccountId === "string"
              ? context.accountCurrencies?.get(payload.counterAccountId)
              : undefined;
        const knownCounterCurrency =
          typeof rawCounterCurrency === "string" &&
          isControlledCurrency(rawCounterCurrency)
            ? rawCounterCurrency.trim().toUpperCase()
            : null;
        const counterAmountTrimmed =
          typeof payload.counterAmountMinor === "string" &&
          SIGNED_INT_STRING_RE.test(payload.counterAmountMinor.trim())
            ? payload.counterAmountMinor.trim()
            : null;
        const sourceAmountTrimmed =
          typeof payload.amountMinor === "string"
            ? payload.amountMinor.trim()
            : null;
        const hasDistinctCounterAmount =
          counterAmountTrimmed !== null &&
          ((knownCounterCurrency !== null &&
            knownCounterCurrency !== normalizedSourceCurrency) ||
            counterAmountTrimmed !== sourceAmountTrimmed);
        const formattedCounter = hasDistinctCounterAmount
          ? knownCounterCurrency !== null
            ? formatExactMinorAmount(
                counterAmountTrimmed,
                knownCounterCurrency,
                context.baseCurrency,
                context.locale,
              )
            : formatExactMinorAmount(
                counterAmountTrimmed,
                normalizedSourceCurrency,
                context.baseCurrency,
                context.locale,
              ).replace(/\s+[A-Z]{3}$/, "")
          : null;
        const transferAmountDisplay =
          formattedCounter !== null
            ? `${formatted} → ${formattedCounter}`
            : formatted;

        chipItems.push({
          text: `${accountName} → ${counterAccountName}`,
          sensitive: false,
        });
        if (formattedCounter !== null) {
          chipItems.push({
            text: transferAmountDisplay,
            sensitive: true,
          });
        }
        if (typeof payload.bookedOn === "string") {
          chipItems.push({ text: payload.bookedOn, sensitive: false });
        }
        if (
          typeof payload.feeMinor === "string" &&
          SIGNED_INT_STRING_RE.test(payload.feeMinor) &&
          BigInt(payload.feeMinor) > 0n
        ) {
          const feeFormatted = formatExactMinorAmount(
            payload.feeMinor,
            context.baseCurrency,
            context.baseCurrency,
            context.locale,
          );
          chipItems.push({
            text: isPl ? `Opłata: ${feeFormatted}` : `Fee: ${feeFormatted}`,
            sensitive: true,
          });
        }
        appendVisibilityChip(chipItems, payload, isPl);
        return finalizeImpactSummary(
          isPl
            ? `Przelew ${transferAmountDisplay}: ${accountName} → ${counterAccountName}`
            : `Transfer ${transferAmountDisplay}: ${accountName} → ${counterAccountName}`,
          chipItems,
          cautionLevel,
        );
      }

      chipItems.push({ text: accountName, sensitive: false });
      if (payload.categoryId) {
        chipItems.push({
          text: resolveName(
            payload.categoryId,
            context.categoryNames,
            categoryFallback,
          ),
          sensitive: false,
        });
      }
      if (
        typeof payload.payee === "string" &&
        payload.payee.trim().length > 0
      ) {
        chipItems.push({ text: payload.payee.trim(), sensitive: false });
      }
      if (typeof payload.bookedOn === "string") {
        chipItems.push({ text: payload.bookedOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      const isIncome = txKind === "income";
      return finalizeImpactSummary(
        isPl
          ? `${isIncome ? "Przychód" : "Wydatek"}: ${isIncome ? "+" : "-"}${formatted}`
          : `${isIncome ? "Income" : "Expense"}: ${isIncome ? "+" : "-"}${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_transaction_update": {
      const before =
        payload.before && typeof payload.before === "object"
          ? (payload.before as Record<string, unknown>)
          : {};
      const diffRows: ImpactDiffRow[] = [];

      const pushDiff = (
        field: string,
        label: string,
        prevVal: string,
        nextVal: string,
      ): void => {
        if (prevVal !== nextVal) {
          diffRows.push({ field, label, before: prevVal, after: nextVal });
        }
      };

      if (payload.payee !== undefined) {
        pushDiff(
          "payee",
          isPl ? "Odbiorca" : "Payee",
          strOrDash(before.payee),
          strOrDash(payload.payee),
        );
      }
      if (payload.transactionTitle !== undefined) {
        pushDiff(
          "transactionTitle",
          isPl ? "Tytuł" : "Description",
          strOrDash(before.transactionTitle ?? before.title),
          strOrDash(payload.transactionTitle),
        );
      }
      if (payload.categoryId !== undefined) {
        const prevCat = before.categoryId
          ? resolveName(
              before.categoryId,
              context.categoryNames,
              categoryFallback,
            )
          : "—";
        const nextCat = payload.categoryId
          ? resolveName(
              payload.categoryId,
              context.categoryNames,
              categoryFallback,
            )
          : "—";
        pushDiff(
          "categoryId",
          isPl ? "Kategoria" : "Category",
          prevCat,
          nextCat,
        );
      }
      if (payload.bookedOn !== undefined) {
        pushDiff(
          "bookedOn",
          isPl ? "Data" : "Date",
          strOrDash(before.bookedOn),
          strOrDash(payload.bookedOn),
        );
      }
      if (payload.tagIds !== undefined) {
        const prevTags = normalizeTagIdList(before.tagIds);
        const nextTags = normalizeTagIdList(payload.tagIds);
        const sameTags =
          prevTags.length === nextTags.length &&
          prevTags.every((id, idx) => id === nextTags[idx]);
        if (!sameTags) {
          const labels = formatTagDiffLabels(
            prevTags,
            nextTags,
            context.tagNames,
          );
          diffRows.push({
            field: "tagIds",
            label: isPl ? "Tagi" : "Tags",
            before: labels.before,
            after: labels.after,
          });
        }
      }

      const chipItems: ImpactChip[] = [];
      if (typeof payload.bookedOn === "string") {
        chipItems.push({ text: payload.bookedOn, sensitive: false });
      }
      if (diffRows.length > 0) {
        chipItems.push({
          text: isPl
            ? `Zmian: ${diffRows.length}`
            : `Changes: ${diffRows.length}`,
          sensitive: false,
        });
      }

      return finalizeImpactSummary(
        isPl ? "Aktualizacja transakcji" : "Update transaction",
        chipItems,
        cautionLevel,
        diffRows,
      );
    }

    case "propose_receipt_commit": {
      const mode = payload.commitMode;
      const modeLabel =
        mode === "link_existing"
          ? isPl
            ? "Dopnij do transakcji"
            : "Link to transaction"
          : mode === "archive_only"
            ? isPl
              ? "Tylko Archiwum"
              : "Archive only"
            : isPl
              ? "Wydatek + Archiwum"
              : "Expense + Archive";

      const hasAmount =
        typeof payload.totalMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.totalMinor.trim());
      const formatted = hasAmount
        ? formatExactMinorAmount(
            payload.totalMinor,
            currency,
            context.baseCurrency,
            context.locale,
          )
        : null;

      const chipItems: ImpactChip[] = [];
      if (
        typeof payload.vendor === "string" &&
        payload.vendor.trim().length > 0
      ) {
        chipItems.push({ text: payload.vendor.trim(), sensitive: false });
      }
      if (payload.accountId) {
        chipItems.push({
          text: resolveName(
            payload.accountId,
            context.accountNames,
            accountFallback,
          ),
          sensitive: false,
        });
      }
      if (payload.categoryId) {
        chipItems.push({
          text: resolveName(
            payload.categoryId,
            context.categoryNames,
            categoryFallback,
          ),
          sensitive: false,
        });
      }
      if (typeof payload.bookedOn === "string") {
        chipItems.push({ text: payload.bookedOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);

      return finalizeImpactSummary(
        formatted ? `${modeLabel}: ${formatted}` : modeLabel,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_budget": {
      const categoryName = resolveName(
        payload.categoryId,
        context.categoryNames,
        categoryFallback,
      );
      const formatted = formatExactMinorAmount(
        payload.limitMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [{ text: categoryName, sensitive: false }];
      if (typeof payload.month === "string") {
        chipItems.push({ text: payload.month, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Budżet ${categoryName}: ${formatted}`
          : `Budget ${categoryName}: ${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_goal": {
      const goalName =
        typeof payload.name === "string" && payload.name.trim().length > 0
          ? payload.name.trim()
          : isPl
            ? "Cel"
            : "Goal";
      const formatted = formatExactMinorAmount(
        payload.targetMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [{ text: goalName, sensitive: false }];
      if (typeof payload.targetOn === "string") {
        chipItems.push({ text: payload.targetOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Cel ${goalName}: ${formatted}`
          : `Goal ${goalName}: ${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_rule": {
      const categoryName = resolveName(
        payload.categoryId,
        context.categoryNames,
        categoryFallback,
      );
      const pattern =
        typeof payload.pattern === "string" ? payload.pattern.trim() : "";
      const chipItems: ImpactChip[] = [{ text: categoryName, sensitive: false }];
      if (typeof payload.matchField === "string") {
        const mfLabel =
          payload.matchField === "payee"
            ? isPl
              ? "Odbiorca"
              : "Payee"
            : payload.matchField === "title"
              ? isPl
                ? "Tytuł"
                : "Title"
              : payload.matchField === "both"
                ? isPl
                  ? "Odbiorca i tytuł"
                  : "Payee & title"
                : payload.matchField;
        chipItems.push({ text: mfLabel, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Reguła „${pattern}” → ${categoryName}`
          : `Rule "${pattern}" → ${categoryName}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_refresh_free_quotes":
      return finalizeImpactSummary(
        isPl
          ? "Odśwież darmowe kursy (NBP, złoto, obligacje PL)"
          : "Refresh free quotes (NBP FX, gold, PL bonds)",
        [
          { text: "NBP FX", sensitive: false },
          { text: isPl ? "Złoto" : "Gold", sensitive: false },
          { text: isPl ? "Obligacje PL" : "PL Bonds", sensitive: false },
        ],
        cautionLevel,
      );

    case "propose_account": {
      const name = strOrDash(payload.name);
      const chipItems: ImpactChip[] = [];
      if (typeof payload.kind === "string" && payload.kind.trim().length > 0) {
        chipItems.push({ text: payload.kind.trim(), sensitive: false });
      }
      if (typeof payload.currency === "string") {
        chipItems.push({
          text: payload.currency.trim().toUpperCase(),
          sensitive: false,
        });
      }
      if (
        payload.openingState !== "unknown" &&
        typeof payload.openingBalanceMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.openingBalanceMinor.trim())
      ) {
        const formatted = formatExactMinorAmount(
          payload.openingBalanceMinor,
          currency,
          context.baseCurrency,
          context.locale,
        );
        chipItems.push({
          text: isPl ? `Saldo otwarcia: ${formatted}` : `Opening: ${formatted}`,
          sensitive: true,
        });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl ? `Nowe konto: ${name}` : `New account: ${name}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_account_archive": {
      const archived = payload.archived !== false;
      const accountName = resolveName(
        payload.accountId,
        context.accountNames,
        typeof payload.accountName === "string" &&
          payload.accountName.trim().length > 0
          ? payload.accountName.trim()
          : accountFallback,
      );
      const chipItems: ImpactChip[] = [{ text: accountName, sensitive: false }];
      const accCurrency =
        typeof payload.currency === "string"
          ? payload.currency
          : typeof payload.accountId === "string"
            ? (context.accountCurrencies?.get(payload.accountId) ??
              context.baseCurrency)
            : context.baseCurrency;
      if (
        typeof payload.currentBalanceMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.currentBalanceMinor.trim())
      ) {
        const balFormatted = formatExactMinorAmount(
          payload.currentBalanceMinor,
          accCurrency,
          context.baseCurrency,
          context.locale,
        );
        chipItems.push({
          text: isPl
            ? `Bieżące saldo: ${balFormatted}`
            : `Current balance: ${balFormatted}`,
          sensitive: true,
        });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        archived
          ? isPl
            ? `Archiwizacja konta: ${accountName}`
            : `Archive account: ${accountName}`
          : isPl
            ? `Przywrócenie konta: ${accountName}`
            : `Restore account: ${accountName}`,
        chipItems,
        "caution",
      );
    }

    case "propose_category": {
      const name = strOrDash(payload.name);
      const chipItems: ImpactChip[] = [];
      if (typeof payload.kind === "string") {
        const kindLabel =
          payload.kind === "income"
            ? isPl
              ? "Przychód"
              : "Income"
            : payload.kind === "transfer"
              ? isPl
                ? "Przelew"
                : "Transfer"
              : isPl
                ? "Wydatek"
                : "Expense";
        chipItems.push({ text: kindLabel, sensitive: false });
      }
      if (payload.parentCategoryId) {
        chipItems.push({
          text: resolveName(
            payload.parentCategoryId,
            context.categoryNames,
            categoryFallback,
          ),
          sensitive: false,
        });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl ? `Nowa kategoria: ${name}` : `New category: ${name}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_tag": {
      const name = strOrDash(payload.name);
      const chipItems: ImpactChip[] = [];
      if (
        typeof payload.color === "string" &&
        payload.color.trim().length > 0
      ) {
        chipItems.push({ text: payload.color.trim(), sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl ? `Nowy tag: #${name}` : `New tag: #${name}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_subscription": {
      const subName =
        typeof payload.label === "string" && payload.label.trim().length > 0
          ? payload.label.trim()
          : strOrDash(payload.payee);
      const formatted = formatExactMinorAmount(
        payload.amountMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [];
      if (typeof payload.cadence === "string") {
        chipItems.push({ text: payload.cadence, sensitive: false });
      }
      if (typeof payload.nextDueOn === "string") {
        chipItems.push({ text: payload.nextDueOn, sensitive: false });
      }
      if (payload.paymentMethodId) {
        chipItems.push({
          text: resolveName(
            payload.paymentMethodId,
            context.paymentMethodNames,
            isPl ? "Metoda płatności" : "Payment method",
          ),
          sensitive: false,
        });
      } else if (payload.accountId) {
        const accName = resolveName(
          payload.accountId,
          context.accountNames,
          accountFallback,
        );
        chipItems.push({
          text:
            payload.autoCreateStandingOrder === true
              ? isPl
                ? `Zlecenie stałe (${accName})`
                : `Standing order (${accName})`
              : accName,
          sensitive: false,
        });
      }
      const splitObj =
        payload.split && typeof payload.split === "object"
          ? (payload.split as Record<string, unknown>)
          : null;
      if (splitObj && Array.isArray(splitObj.participants) && splitObj.participants.length > 0) {
        const rawParticipants = splitObj.participants.filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
        );
        const ownerIncluded = splitObj.ownerIncluded !== false;
        const dueOffsetDays =
          typeof splitObj.dueOffsetDays === "number" &&
          Number.isInteger(splitObj.dueOffsetDays)
            ? splitObj.dueOffsetDays
            : 7;
        const splitEnabled = splitObj.enabled !== false;
        const autoAccrue = splitEnabled && splitObj.autoAccrue === true;

        const participantAliases = rawParticipants.map((p, idx) => {
          const fromMap =
            typeof p.partyId === "string"
              ? (context.partyNames?.get(p.partyId) ??
                context.partyNames?.get(p.partyId.trim().toLowerCase()))
              : undefined;
          if (fromMap && fromMap.trim().length > 0) return fromMap.trim();
          if (typeof p.partyAlias === "string" && p.partyAlias.trim().length > 0) {
            return p.partyAlias.trim();
          }
          return isPl ? `Osoba ${idx + 1}` : `Person ${idx + 1}`;
        });

        let computedOwnMinor: string | null =
          typeof splitObj.ownMinor === "string" &&
          SIGNED_INT_STRING_RE.test(splitObj.ownMinor.trim())
            ? splitObj.ownMinor.trim()
            : null;
        let computedShareStrings: Array<string | null> = rawParticipants.map(
          (p) =>
            typeof p.computedShareMinor === "string" &&
            SIGNED_INT_STRING_RE.test(p.computedShareMinor.trim())
              ? p.computedShareMinor.trim()
              : typeof p.exactMinor === "string" &&
                  SIGNED_INT_STRING_RE.test(p.exactMinor.trim())
                ? p.exactMinor.trim()
                : null,
        );

        if (
          isSubscriptionSplitMode(splitObj.splitMode) &&
          typeof payload.amountMinor === "string" &&
          SIGNED_INT_STRING_RE.test(payload.amountMinor.trim())
        ) {
          try {
            const totalMinor = BigInt(payload.amountMinor.trim());
            if (totalMinor > 0n) {
              const liveSplit = computeSubscriptionSplitShares({
                totalMinor,
                splitMode: splitObj.splitMode,
                ownerIncluded,
                ownerShareWeight:
                  typeof splitObj.ownerShareWeight === "number"
                    ? splitObj.ownerShareWeight
                    : null,
                participants: rawParticipants.map((p, idx) => ({
                  partyId:
                    typeof p.partyId === "string" && p.partyId.trim().length > 0
                      ? p.partyId.trim()
                      : `draft-participant-${idx}`,
                  partyAlias: participantAliases[idx]!,
                  exactMinor:
                    typeof p.exactMinor === "string" &&
                    SIGNED_INT_STRING_RE.test(p.exactMinor.trim())
                      ? BigInt(p.exactMinor.trim())
                      : null,
                  shareWeight:
                    typeof p.shareWeight === "number" ? p.shareWeight : null,
                })),
              });
              computedOwnMinor = liveSplit.ownMinor.toString(10);
              computedShareStrings = liveSplit.shares.map((s) =>
                s.amountMinor.toString(10),
              );
            }
          } catch {
            // Fall back to stored preview shares if edited amount invalidates exact mode
          }
        }

        for (let i = 0; i < rawParticipants.length; i += 1) {
          const alias = participantAliases[i]!;
          const shareMinor = computedShareStrings[i];
          if (shareMinor !== null) {
            const shareFmt = formatExactMinorAmount(
              shareMinor,
              currency,
              context.baseCurrency,
              context.locale,
            );
            chipItems.push({
              text: `${alias}: ${shareFmt}`,
              sensitive: true,
            });
          } else {
            chipItems.push({ text: alias, sensitive: false });
          }
        }
        if (ownerIncluded && computedOwnMinor !== null) {
          const ownFmt = formatExactMinorAmount(
            computedOwnMinor,
            currency,
            context.baseCurrency,
            context.locale,
          );
          chipItems.push({
            text: isPl ? `Twój udział: ${ownFmt}` : `Your share: ${ownFmt}`,
            sensitive: true,
          });
        } else if (!ownerIncluded) {
          chipItems.push({
            text: isPl ? "Bez Twojego udziału" : "Owner excluded",
            sensitive: false,
          });
        }
        chipItems.push({
          text: isPl
            ? `Termin +${dueOffsetDays} dni`
            : `Due +${dueOffsetDays}d`,
          sensitive: false,
        });
        chipItems.push({
          text: !splitEnabled
            ? isPl
              ? "Podział wyłączony"
              : "Split disabled"
            : autoAccrue
              ? isPl
                ? "Auto-naliczanie"
                : "Auto-accrue"
              : isPl
                ? "Naliczanie ręczne"
                : "Manual accrual",
          sensitive: false,
        });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Subskrypcja ${subName}: ${formatted}`
          : `Subscription ${subName}: ${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_subscription_update": {
      const before =
        payload.before && typeof payload.before === "object"
          ? (payload.before as Record<string, unknown>)
          : {};
      const subName = resolveName(
        payload.subscriptionId,
        context.subscriptionNames,
        strOrDash(before.label ?? before.payee),
      );
      const diffRows: ImpactDiffRow[] = [];
      const pushDiff = (
        field: string,
        label: string,
        prevVal: string,
        nextVal: string,
        sensitive = false,
      ): void => {
        if (prevVal !== nextVal) {
          diffRows.push({
            field,
            label,
            before: prevVal,
            after: nextVal,
            ...(sensitive ? { sensitive: true } : {}),
          });
        }
      };

      const prevCurrency =
        typeof before.currency === "string"
          ? before.currency
          : context.baseCurrency;
      const nextCurrency =
        typeof payload.currency === "string" ? payload.currency : prevCurrency;
      if (payload.amountMinor !== undefined || payload.currency !== undefined) {
        const prevAmt = formatExactMinorAmount(
          before.amountMinor,
          prevCurrency,
          context.baseCurrency,
          context.locale,
        );
        const nextAmt = formatExactMinorAmount(
          payload.amountMinor ?? before.amountMinor,
          nextCurrency,
          context.baseCurrency,
          context.locale,
        );
        pushDiff(
          "amountMinor",
          isPl ? "Kwota" : "Amount",
          prevAmt,
          nextAmt,
          true,
        );
      }
      if (payload.status !== undefined) {
        pushDiff(
          "status",
          isPl ? "Status" : "Status",
          strOrDash(before.status),
          strOrDash(payload.status),
        );
      }
      if (payload.cadence !== undefined) {
        pushDiff(
          "cadence",
          isPl ? "Okres" : "Cadence",
          strOrDash(before.cadence),
          strOrDash(payload.cadence),
        );
      }
      if (payload.nextDueOn !== undefined) {
        pushDiff(
          "nextDueOn",
          isPl ? "Następna płatność" : "Next due",
          strOrDash(before.nextDueOn),
          strOrDash(payload.nextDueOn),
        );
      }
      if (payload.payee !== undefined) {
        pushDiff(
          "payee",
          isPl ? "Odbiorca" : "Payee",
          strOrDash(before.payee),
          strOrDash(payload.payee),
        );
      }
      if (payload.label !== undefined) {
        pushDiff(
          "label",
          isPl ? "Nazwa" : "Label",
          strOrDash(before.label),
          strOrDash(payload.label),
        );
      }
      if (payload.paymentMethodId !== undefined) {
        const pmFallback = isPl ? "Metoda płatności" : "Payment method";
        pushDiff(
          "paymentMethodId",
          pmFallback,
          resolveName(before.paymentMethodId, context.paymentMethodNames, pmFallback),
          resolveName(payload.paymentMethodId, context.paymentMethodNames, pmFallback),
        );
      }

      const chipItems: ImpactChip[] = [{ text: subName, sensitive: false }];
      if (diffRows.length > 0) {
        chipItems.push({
          text: isPl
            ? `Zmian: ${diffRows.length}`
            : `Changes: ${diffRows.length}`,
          sensitive: false,
        });
      }
      const nextCaution: "normal" | "caution" =
        payload.status === "cancelled" ? "caution" : cautionLevel;
      return finalizeImpactSummary(
        isPl
          ? `Aktualizacja subskrypcji: ${subName}`
          : `Update subscription: ${subName}`,
        chipItems,
        nextCaution,
        diffRows,
      );
    }

    case "propose_contract": {
      const name = strOrDash(payload.name);
      const chipItems: ImpactChip[] = [];
      if (typeof payload.provider === "string" && payload.provider.trim().length > 0) {
        chipItems.push({ text: payload.provider.trim(), sensitive: false });
      }
      if (typeof payload.kind === "string") {
        chipItems.push({ text: payload.kind, sensitive: false });
      }
      if (
        typeof payload.renewalMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.renewalMinor.trim())
      ) {
        const renewalFmt = formatExactMinorAmount(
          payload.renewalMinor,
          payload.renewalCurrency ?? context.baseCurrency,
          context.baseCurrency,
          context.locale,
        );
        chipItems.push({ text: renewalFmt, sensitive: true });
      }
      if (typeof payload.endsOn === "string") {
        chipItems.push({ text: payload.endsOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl ? `Nowa umowa: ${name}` : `New contract: ${name}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_contract_update": {
      const before =
        payload.before && typeof payload.before === "object"
          ? (payload.before as Record<string, unknown>)
          : {};
      const contractName = resolveName(
        payload.contractId,
        context.contractNames,
        strOrDash(before.name),
      );
      const diffRows: ImpactDiffRow[] = [];
      const pushDiff = (
        field: string,
        label: string,
        prevVal: string,
        nextVal: string,
        sensitive = false,
      ): void => {
        if (prevVal !== nextVal) {
          diffRows.push({
            field,
            label,
            before: prevVal,
            after: nextVal,
            ...(sensitive ? { sensitive: true } : {}),
          });
        }
      };

      if (payload.name !== undefined) {
        pushDiff(
          "name",
          isPl ? "Nazwa" : "Name",
          strOrDash(before.name),
          strOrDash(payload.name),
        );
      }
      if (payload.provider !== undefined) {
        pushDiff(
          "provider",
          isPl ? "Dostawca" : "Provider",
          strOrDash(before.provider),
          strOrDash(payload.provider),
        );
      }
      if (payload.decision !== undefined) {
        pushDiff(
          "decision",
          isPl ? "Decyzja" : "Decision",
          strOrDash(before.decision),
          strOrDash(payload.decision),
        );
      }
      if (payload.endsOn !== undefined) {
        pushDiff(
          "endsOn",
          isPl ? "Data zakończenia" : "End date",
          strOrDash(before.endsOn),
          strOrDash(payload.endsOn),
        );
      }
      if (payload.autoRenew !== undefined) {
        pushDiff(
          "autoRenew",
          isPl ? "Auto-przedłużenie" : "Auto-renew",
          before.autoRenew === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
          payload.autoRenew === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
        );
      }
      if (
        payload.renewalMinor !== undefined ||
        payload.renewalCurrency !== undefined
      ) {
        const prevFmt = before.renewalMinor
          ? formatExactMinorAmount(
              before.renewalMinor,
              before.renewalCurrency ?? context.baseCurrency,
              context.baseCurrency,
              context.locale,
            )
          : "—";
        const nextMinor =
          payload.renewalMinor !== undefined
            ? payload.renewalMinor
            : before.renewalMinor;
        const nextFmt = nextMinor
          ? formatExactMinorAmount(
              nextMinor,
              payload.renewalCurrency ??
                before.renewalCurrency ??
                context.baseCurrency,
              context.baseCurrency,
              context.locale,
            )
          : "—";
        pushDiff(
          "renewalMinor",
          isPl ? "Kwota odnowienia" : "Renewal amount",
          prevFmt,
          nextFmt,
          true,
        );
      }
      if (payload.archived !== undefined) {
        pushDiff(
          "archived",
          isPl ? "Archiwum" : "Archived",
          before.archived === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
          payload.archived === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
        );
      }

      const chipItems: ImpactChip[] = [{ text: contractName, sensitive: false }];
      if (diffRows.length > 0) {
        chipItems.push({
          text: isPl
            ? `Zmian: ${diffRows.length}`
            : `Changes: ${diffRows.length}`,
          sensitive: false,
        });
      }
      const nextCaution: "normal" | "caution" =
        payload.decision === "cancel" || payload.archived === true
          ? "caution"
          : cautionLevel;
      return finalizeImpactSummary(
        isPl
          ? `Aktualizacja umowy: ${contractName}`
          : `Update contract: ${contractName}`,
        chipItems,
        nextCaution,
        diffRows,
      );
    }

    case "propose_project": {
      const name = strOrDash(payload.name);
      const formatted = formatExactMinorAmount(
        payload.budgetMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [{ text: name, sensitive: false }];
      if (typeof payload.status === "string") {
        chipItems.push({ text: payload.status, sensitive: false });
      }
      if (typeof payload.startsOn === "string") {
        chipItems.push({ text: payload.startsOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Projekt ${name}: ${formatted}`
          : `Project ${name}: ${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_personal_loan": {
      const loanKind = payload.kind;
      const participants = Array.isArray(payload.participants)
        ? (payload.participants as Array<Record<string, unknown>>)
        : null;
      const rawAmount =
        participants !== null
          ? resolvePersonalLoanBatchDisplayTotalMinor(payload)
          : payload.principalMinor;
      const formatted = formatExactMinorAmount(
        rawAmount,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [];
      if (participants !== null) {
        const names = participants.slice(0, 3).map((p) => {
          const fromId =
            typeof p.partyId === "string"
              ? (context.partyNames?.get(p.partyId) ??
                context.partyNames?.get(p.partyId.trim().toLowerCase()))
              : undefined;
          if (fromId && fromId.trim().length > 0) return fromId.trim();
          if (
            typeof p.partyAlias === "string" &&
            p.partyAlias.trim().length > 0
          ) {
            return p.partyAlias.trim();
          }
          return resolveName(
            p.partyId,
            context.partyNames,
            isPl ? "Osoba" : "Person",
          );
        });
        if (names.length > 0) {
          chipItems.push({
            text:
              participants.length > 3
                ? `${names.join(", ")} +${participants.length - 3}`
                : names.join(", "),
            sensitive: false,
          });
        }
        if (typeof payload.splitMode === "string") {
          chipItems.push({ text: payload.splitMode, sensitive: false });
        }
      } else {
        const fromId =
          typeof payload.partyId === "string"
            ? (context.partyNames?.get(payload.partyId) ??
              context.partyNames?.get(payload.partyId.trim().toLowerCase()))
            : undefined;
        const partyLabel =
          fromId && fromId.trim().length > 0
            ? fromId.trim()
            : typeof payload.partyAlias === "string" &&
                payload.partyAlias.trim().length > 0
              ? payload.partyAlias.trim()
              : resolveName(
                  payload.partyId,
                  context.partyNames,
                  isPl ? "Osoba" : "Person",
                );
        chipItems.push({ text: partyLabel, sensitive: false });
      }
      if (typeof payload.dueOn === "string") {
        chipItems.push({ text: payload.dueOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      const kindTitle =
        loanKind === "borrowed"
          ? isPl
            ? "Pożyczka zaciągnięta"
            : "Borrowed loan"
          : loanKind === "expense"
            ? isPl
              ? "Podział wydatku"
              : "Shared expense split"
            : isPl
              ? "Pożyczka udzielona"
              : "Personal loan (lent)";
      return finalizeImpactSummary(
        `${kindTitle}: ${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_household_settlement": {
      const label =
        typeof payload.label === "string" && payload.label.trim().length > 0
          ? payload.label.trim()
          : typeof payload.sourcePayee === "string" &&
              payload.sourcePayee.trim().length > 0
            ? payload.sourcePayee.trim()
            : isPl
              ? "Rozliczenie domowe"
              : "Household settlement";
      const rawMinor = payload.amountMinor ?? payload.sourceAmountMinor;
      const formatted = formatExactMinorAmount(
        rawMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [
        { text: label, sensitive: false },
        { text: isPl ? "Do wspólnych" : "To shared", sensitive: false },
      ];
      if (payload.includeReceipt === true) {
        chipItems.push({
          text: isPl ? "Z paragonem" : "With receipt",
          sensitive: false,
        });
      }
      return finalizeImpactSummary(
        isPl
          ? `Udostępnij wydatek domowy: ${formatted}`
          : `Share household expense: ${formatted}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_inbox_book": {
      const action = payload.action === "dismiss" ? "dismiss" : "book";
      const merchant =
        typeof payload.merchant === "string" &&
        payload.merchant.trim().length > 0
          ? payload.merchant.trim()
          : resolveName(
              payload.eventId,
              context.inboxEventLabels,
              isPl ? "Zdarzenie ze skrzynki" : "Inbox item",
            );
      const formatted = formatExactMinorAmount(
        payload.amountMinor ?? payload.eventAmountMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [{ text: merchant, sensitive: false }];
      let destAccountVis: Visibility | null = null;
      const shareToHousehold = payload.shareToHousehold === true;
      const forcePostNew =
        payload.forcePostNew === true || payload.forcePost === true;
      const linkedTxId =
        typeof payload.linkExistingTransactionId === "string" &&
        payload.linkExistingTransactionId.trim().length > 0
          ? payload.linkExistingTransactionId.trim()
          : typeof payload.matchTransactionId === "string" &&
              payload.matchTransactionId.trim().length > 0
            ? payload.matchTransactionId.trim()
            : null;

      if (action === "book") {
        if (payload.accountId) {
          chipItems.push({
            text: resolveName(
              payload.accountId,
              context.accountNames,
              accountFallback,
            ),
            sensitive: false,
          });
          const liveVis =
            typeof payload.accountId === "string"
              ? context.accountVisibilities?.get(payload.accountId)
              : undefined;
          destAccountVis =
            liveVis ??
            (payload.accountVisibility === "private" ||
            payload.accountVisibility === "shared"
              ? payload.accountVisibility
              : null);
        }
        if (destAccountVis === "shared") {
          chipItems.push({
            text: isPl ? "Konto: Wspólne" : "Account: Shared",
            sensitive: false,
          });
        } else if (destAccountVis === "private") {
          chipItems.push({
            text: isPl ? "Konto: Prywatne" : "Account: Private",
            sensitive: false,
          });
        }
        if (payload.categoryId) {
          chipItems.push({
            text: resolveName(
              payload.categoryId,
              context.categoryNames,
              categoryFallback,
            ),
            sensitive: false,
          });
        }
        if (typeof payload.bookedOn === "string") {
          chipItems.push({ text: payload.bookedOn, sensitive: false });
        }
        if (shareToHousehold) {
          const shareLabel =
            typeof payload.shareLabel === "string" &&
            payload.shareLabel.trim().length > 0
              ? payload.shareLabel.trim()
              : null;
          chipItems.push({
            text: shareLabel
              ? isPl
                ? `Udostępni do wspólnych (${shareLabel})`
                : `Publishes to household (${shareLabel})`
              : isPl
                ? "Udostępni do wspólnych"
                : "Publishes to household",
            sensitive: false,
          });
        }
        if (forcePostNew) {
          chipItems.push({
            text: isPl ? "Wymuś nowy wpis" : "Force post new",
            sensitive: false,
          });
        }
        if (linkedTxId) {
          chipItems.push({
            text: isPl
              ? "Powiąże z istniejącą transakcją"
              : "Links existing transaction",
            sensitive: false,
          });
        }
      } else {
        chipItems.push({
          text: isPl ? "Bez księgowania" : "No ledger posting",
          sensitive: false,
        });
      }
      const nextCaution: "normal" | "caution" =
        action === "book" && (shareToHousehold || destAccountVis === "shared")
          ? "caution"
          : cautionLevel;
      const headline =
        action === "dismiss"
          ? isPl
            ? `Odrzuć ze skrzynki: ${merchant}`
            : `Dismiss inbox item: ${merchant}`
          : shareToHousehold
            ? isPl
              ? `Zaksięguj i udostępnij do wspólnych: ${formatted}`
              : `Book & publish to household: ${formatted}`
            : isPl
              ? `Zaksięguj ze skrzynki: ${formatted}`
              : `Book inbox item: ${formatted}`;
      return finalizeImpactSummary(headline, chipItems, nextCaution);
    }

    case "propose_manual_valuation": {
      const instrument = strOrDash(payload.instrument);
      const priceDecimal = strOrDash(payload.priceDecimal);
      const valCurrency =
        typeof payload.currency === "string" && payload.currency.trim().length > 0
          ? payload.currency.trim().toUpperCase()
          : context.baseCurrency;
      const chipItems: ImpactChip[] = [
        { text: instrument, sensitive: false },
        { text: `${priceDecimal} ${valCurrency}`, sensitive: true },
      ];
      if (typeof payload.valuationDay === "string") {
        chipItems.push({ text: payload.valuationDay, sensitive: false });
      }
      if (typeof payload.kind === "string") {
        chipItems.push({ text: payload.kind, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Wycena ręczna: ${instrument} = ${priceDecimal} ${valCurrency}`
          : `Manual valuation: ${instrument} = ${priceDecimal} ${valCurrency}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_crypto_holding": {
      const symbol = strOrDash(payload.symbol);
      const chain = strOrDash(payload.chain);
      const tradeKind = strOrDash(payload.tradeKind ?? "buy");
      const chipItems: ImpactChip[] = [
        { text: symbol, sensitive: false },
        { text: chain, sensitive: false },
        { text: tradeKind, sensitive: false },
      ];
      if (
        typeof payload.costBasisMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.costBasisMinor.trim())
      ) {
        chipItems.push({
          text: formatExactMinorAmount(
            payload.costBasisMinor,
            payload.costBasisCurrency ?? context.baseCurrency,
            context.baseCurrency,
            context.locale,
          ),
          sensitive: true,
        });
      }
      if (typeof payload.taxDay === "string") {
        chipItems.push({ text: payload.taxDay, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Pozycja krypto: ${symbol} (${chain})`
          : `Crypto holding: ${symbol} (${chain})`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_metal_holding": {
      const name = strOrDash(payload.name);
      const metalCode = strOrDash(payload.metalCode);
      const units =
        typeof payload.units === "number" && Number.isInteger(payload.units)
          ? payload.units
          : 1;
      const costFmt = formatExactMinorAmount(
        payload.costMinor,
        payload.costCurrency ?? context.baseCurrency,
        context.baseCurrency,
        context.locale,
      );
      const chipItems: ImpactChip[] = [
        { text: `${metalCode} ×${units}`, sensitive: false },
        { text: costFmt, sensitive: true },
      ];
      if (
        typeof payload.grossWeight === "string" &&
        typeof payload.grossUnit === "string"
      ) {
        chipItems.push({
          text: `${payload.grossWeight} ${payload.grossUnit}`,
          sensitive: false,
        });
      }
      if (typeof payload.acquiredOn === "string") {
        chipItems.push({ text: payload.acquiredOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Metal szlachetny: ${name} (${costFmt})`
          : `Precious metal: ${name} (${costFmt})`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_bond_lot": {
      const series = strOrDash(payload.series);
      const units =
        typeof payload.units === "number" && Number.isInteger(payload.units)
          ? payload.units
          : 1;
      const chipItems: ImpactChip[] = [
        { text: series, sensitive: false },
        {
          text: isPl ? `${units} szt.` : `${units} units`,
          sensitive: true,
        },
      ];
      if (typeof payload.boughtOn === "string") {
        chipItems.push({ text: payload.boughtOn, sensitive: false });
      }
      if (payload.portfolioId) {
        chipItems.push({
          text: resolveName(
            payload.portfolioId,
            context.portfolioNames,
            isPl ? "Portfel" : "Portfolio",
          ),
          sensitive: false,
        });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl
          ? `Obligacje skarbowe: ${series} (${units} szt.)`
          : `Treasury bonds: ${series} (${units} units)`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_portfolio_trade": {
      const portfolioName = resolveName(
        payload.portfolioId,
        context.portfolioNames,
        strOrDash(payload.portfolioName ?? (isPl ? "Portfel" : "Portfolio")),
      );
      const instName =
        typeof payload.instrumentSymbol === "string" &&
        payload.instrumentSymbol.trim().length > 0
          ? payload.instrumentSymbol.trim()
          : resolveName(
              payload.instrumentId,
              context.instrumentNames,
              strOrDash(payload.kind),
            );
      const tradeKind = strOrDash(payload.kind);
      const chipItems: ImpactChip[] = [
        { text: portfolioName, sensitive: false },
        { text: tradeKind, sensitive: false },
      ];
      if (
        typeof payload.grossMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.grossMinor.trim())
      ) {
        chipItems.push({
          text: formatExactMinorAmount(
            payload.grossMinor,
            payload.grossCurrency ?? context.baseCurrency,
            context.baseCurrency,
            context.locale,
          ),
          sensitive: true,
        });
      }
      if (typeof payload.taxDay === "string") {
        chipItems.push({ text: payload.taxDay, sensitive: false });
      }
      if (payload.postCashMovement === true) {
        chipItems.push({
          text: isPl ? "Z rozliczeniem gotówki" : "Posts settlement cash",
          sensitive: false,
        });
      }
      return finalizeImpactSummary(
        isPl
          ? `Transakcja portfelowa (${tradeKind}): ${instName}`
          : `Portfolio trade (${tradeKind}): ${instName}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_property_asset": {
      const name = strOrDash(payload.name);
      const costFmt = formatExactMinorAmount(
        payload.acquisitionCostMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const kindLabel =
        payload.assetKind === "vehicle"
          ? isPl
            ? "Pojazd"
            : "Vehicle"
          : isPl
            ? "Nieruchomość"
            : "Real estate";
      const chipItems: ImpactChip[] = [
        { text: kindLabel, sensitive: false },
        { text: costFmt, sensitive: true },
      ];
      if (typeof payload.acquiredOn === "string") {
        chipItems.push({ text: payload.acquiredOn, sensitive: false });
      }
      appendVisibilityChip(chipItems, payload, isPl);
      return finalizeImpactSummary(
        isPl ? `${kindLabel}: ${name}` : `${kindLabel}: ${name}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_asset_cost": {
      const assetName = resolveName(
        payload.assetId,
        context.assetNames,
        strOrDash(payload.assetName ?? (isPl ? "Majątek" : "Asset")),
      );
      const costFmt = formatExactMinorAmount(
        payload.amountMinor,
        currency,
        context.baseCurrency,
        context.locale,
      );
      const modeChip = payload.transactionId
        ? isPl
          ? "Powiąż istniejącą transakcję"
          : "Link existing transaction"
        : isPl
          ? "Nowy wydatek + przypisanie"
          : "New outflow + link";
      const chipItems: ImpactChip[] = [
        { text: assetName, sensitive: false },
        { text: strOrDash(payload.kind), sensitive: false },
        { text: modeChip, sensitive: false },
      ];
      if (payload.accountId) {
        chipItems.push({
          text: resolveName(
            payload.accountId,
            context.accountNames,
            accountFallback,
          ),
          sensitive: false,
        });
      }
      return finalizeImpactSummary(
        isPl
          ? `Koszt majątku (${assetName}): ${costFmt}`
          : `Asset cost (${assetName}): ${costFmt}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_business_cost": {
      const netMinor =
        typeof payload.netMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.netMinor.trim())
          ? BigInt(payload.netMinor.trim())
          : 0n;
      const vatMinor =
        typeof payload.vatMinor === "string" &&
        SIGNED_INT_STRING_RE.test(payload.vatMinor.trim())
          ? BigInt(payload.vatMinor.trim())
          : 0n;
      const grossFmt = formatExactMinorAmount(
        (netMinor + vatMinor).toString(10),
        currency,
        context.baseCurrency,
        context.locale,
      );
      const modeChip = payload.transactionId
        ? isPl
          ? "Powiąż istniejący wydatek"
          : "Link existing outflow"
        : isPl
          ? "Nowy wydatek + KUP/VAT"
          : "New outflow + allocation";
      const chipItems: ImpactChip[] = [
        { text: strOrDash(payload.profileMode), sensitive: false },
        { text: modeChip, sensitive: false },
      ];
      if (
        typeof payload.costCenter === "string" &&
        payload.costCenter.trim().length > 0
      ) {
        chipItems.push({ text: payload.costCenter.trim(), sensitive: false });
      }
      if (payload.accountId) {
        chipItems.push({
          text: resolveName(
            payload.accountId,
            context.accountNames,
            accountFallback,
          ),
          sensitive: false,
        });
      }
      return finalizeImpactSummary(
        isPl
          ? `Koszt firmowy: ${grossFmt}`
          : `Business cost: ${grossFmt}`,
        chipItems,
        cautionLevel,
      );
    }

    case "propose_budget_update": {
      const before =
        payload.before && typeof payload.before === "object"
          ? (payload.before as Record<string, unknown>)
          : {};
      const budgetName = resolveName(
        payload.budgetId,
        context.budgetNames,
        strOrDash(before.name),
      );
      const diffRows: ImpactDiffRow[] = [];
      const pushDiff = (
        field: string,
        label: string,
        prevVal: string,
        nextVal: string,
        sensitive = false,
      ): void => {
        if (prevVal !== nextVal) {
          diffRows.push({
            field,
            label,
            before: prevVal,
            after: nextVal,
            ...(sensitive ? { sensitive: true } : {}),
          });
        }
      };

      if (payload.name !== undefined) {
        pushDiff(
          "name",
          isPl ? "Nazwa" : "Name",
          strOrDash(before.name),
          strOrDash(payload.name),
        );
      }
      if (payload.limitMinor !== undefined) {
        pushDiff(
          "limitMinor",
          isPl ? "Limit" : "Limit",
          formatExactMinorAmount(
            before.limitMinor,
            context.baseCurrency,
            context.baseCurrency,
            context.locale,
          ),
          formatExactMinorAmount(
            payload.limitMinor,
            context.baseCurrency,
            context.baseCurrency,
            context.locale,
          ),
          true,
        );
      }
      if (payload.periodKind !== undefined) {
        pushDiff(
          "periodKind",
          isPl ? "Okres" : "Period",
          strOrDash(before.periodKind),
          strOrDash(payload.periodKind),
        );
      }
      if (payload.rollover !== undefined) {
        pushDiff(
          "rollover",
          isPl ? "Przenoszenie nadwyżki" : "Rollover",
          before.rollover === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
          payload.rollover === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
        );
      }
      if (payload.startsOn !== undefined) {
        pushDiff(
          "startsOn",
          isPl ? "Data początkowa" : "Start date",
          strOrDash(before.startsOn),
          strOrDash(payload.startsOn),
        );
      }
      if (payload.endsOn !== undefined) {
        pushDiff(
          "endsOn",
          isPl ? "Data końcowa" : "End date",
          strOrDash(before.endsOn),
          strOrDash(payload.endsOn),
        );
      }
      if (Array.isArray(payload.thresholds)) {
        const fmtThresholds = (raw: unknown): string =>
          Array.isArray(raw) && raw.length > 0
            ? raw.map((t) => `${String(t)}%`).join(", ")
            : "—";
        pushDiff(
          "thresholds",
          isPl ? "Progi alertów" : "Alert thresholds",
          fmtThresholds(before.thresholds),
          fmtThresholds(payload.thresholds),
        );
      }
      if (Array.isArray(payload.categoryIds)) {
        const formatCats = (raw: unknown): string => {
          if (!Array.isArray(raw) || raw.length === 0) return "—";
          return raw
            .map((id) =>
              resolveName(id, context.categoryNames, categoryFallback),
            )
            .join(", ");
        };
        pushDiff(
          "categoryIds",
          isPl ? "Kategorie" : "Categories",
          formatCats(before.categoryIds),
          formatCats(payload.categoryIds),
        );
      }
      if (payload.archived !== undefined) {
        pushDiff(
          "archived",
          isPl ? "Archiwum" : "Archived",
          before.archived === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
          payload.archived === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
        );
      }

      const chipItems: ImpactChip[] = [{ text: budgetName, sensitive: false }];
      if (diffRows.length > 0) {
        chipItems.push({
          text: isPl
            ? `Zmian: ${diffRows.length}`
            : `Changes: ${diffRows.length}`,
          sensitive: false,
        });
      }
      const nextCaution: "normal" | "caution" =
        payload.archived === true ? "caution" : cautionLevel;
      return finalizeImpactSummary(
        isPl
          ? `Aktualizacja budżetu: ${budgetName}`
          : `Update budget: ${budgetName}`,
        chipItems,
        nextCaution,
        diffRows,
      );
    }

    case "propose_goal_update": {
      const before =
        payload.before && typeof payload.before === "object"
          ? (payload.before as Record<string, unknown>)
          : {};
      const goalName = resolveName(
        payload.goalId,
        context.goalNames,
        strOrDash(before.name),
      );
      const diffRows: ImpactDiffRow[] = [];
      const pushDiff = (
        field: string,
        label: string,
        prevVal: string,
        nextVal: string,
        sensitive = false,
      ): void => {
        if (prevVal !== nextVal) {
          diffRows.push({
            field,
            label,
            before: prevVal,
            after: nextVal,
            ...(sensitive ? { sensitive: true } : {}),
          });
        }
      };

      if (payload.name !== undefined) {
        pushDiff(
          "name",
          isPl ? "Nazwa" : "Name",
          strOrDash(before.name),
          strOrDash(payload.name),
        );
      }
      if (payload.targetMinor !== undefined || payload.currency !== undefined) {
        pushDiff(
          "targetMinor",
          isPl ? "Kwota docelowa" : "Target",
          formatExactMinorAmount(
            before.targetMinor,
            before.currency ?? context.baseCurrency,
            context.baseCurrency,
            context.locale,
          ),
          formatExactMinorAmount(
            payload.targetMinor ?? before.targetMinor,
            payload.currency ?? before.currency ?? context.baseCurrency,
            context.baseCurrency,
            context.locale,
          ),
          true,
        );
      }
      if (payload.targetOn !== undefined) {
        pushDiff(
          "targetOn",
          isPl ? "Termin" : "Target date",
          strOrDash(before.targetOn),
          strOrDash(payload.targetOn),
        );
      }
      if (payload.fundingMode !== undefined) {
        pushDiff(
          "fundingMode",
          isPl ? "Tryb finansowania" : "Funding mode",
          strOrDash(before.fundingMode),
          strOrDash(payload.fundingMode),
        );
      }
      if (payload.dedicatedAccountId !== undefined) {
        pushDiff(
          "dedicatedAccountId",
          isPl ? "Konto dedykowane" : "Dedicated account",
          before.dedicatedAccountId
            ? resolveName(
                before.dedicatedAccountId,
                context.accountNames,
                accountFallback,
              )
            : "—",
          payload.dedicatedAccountId
            ? resolveName(
                payload.dedicatedAccountId,
                context.accountNames,
                accountFallback,
              )
            : "—",
        );
      }
      if (payload.notes !== undefined) {
        pushDiff(
          "notes",
          isPl ? "Notatka" : "Notes",
          strOrDash(before.notes),
          strOrDash(payload.notes),
        );
      }
      if (payload.archived !== undefined) {
        pushDiff(
          "archived",
          isPl ? "Archiwum" : "Archived",
          before.archived === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
          payload.archived === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
        );
      }

      const chipItems: ImpactChip[] = [{ text: goalName, sensitive: false }];
      if (diffRows.length > 0) {
        chipItems.push({
          text: isPl
            ? `Zmian: ${diffRows.length}`
            : `Changes: ${diffRows.length}`,
          sensitive: false,
        });
      }
      const nextCaution: "normal" | "caution" =
        payload.archived === true ? "caution" : cautionLevel;
      return finalizeImpactSummary(
        isPl ? `Aktualizacja celu: ${goalName}` : `Update goal: ${goalName}`,
        chipItems,
        nextCaution,
        diffRows,
      );
    }

    case "propose_rule_update": {
      const before =
        payload.before && typeof payload.before === "object"
          ? (payload.before as Record<string, unknown>)
          : {};
      const ruleName = resolveName(
        payload.ruleId,
        context.ruleNames,
        strOrDash(before.name),
      );
      const diffRows: ImpactDiffRow[] = [];
      const pushDiff = (
        field: string,
        label: string,
        prevVal: string,
        nextVal: string,
      ): void => {
        if (prevVal !== nextVal) {
          diffRows.push({ field, label, before: prevVal, after: nextVal });
        }
      };

      if (payload.name !== undefined) {
        pushDiff(
          "name",
          isPl ? "Nazwa" : "Name",
          strOrDash(before.name),
          strOrDash(payload.name),
        );
      }
      if (payload.categoryId !== undefined) {
        pushDiff(
          "categoryId",
          categoryFallback,
          resolveName(before.categoryId, context.categoryNames, categoryFallback),
          resolveName(payload.categoryId, context.categoryNames, categoryFallback),
        );
      }
      if (payload.priority !== undefined) {
        pushDiff(
          "priority",
          isPl ? "Priorytet" : "Priority",
          String(before.priority ?? "—"),
          String(payload.priority),
        );
      }
      if (payload.enabled !== undefined) {
        pushDiff(
          "enabled",
          isPl ? "Aktywna" : "Enabled",
          before.enabled === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
          payload.enabled === true ? (isPl ? "Tak" : "Yes") : isPl ? "Nie" : "No",
        );
      }
      if (payload.pattern !== undefined) {
        pushDiff(
          "pattern",
          isPl ? "Wzorzec" : "Pattern",
          strOrDash(before.pattern),
          strOrDash(payload.pattern),
        );
      }
      if (payload.matchField !== undefined) {
        pushDiff(
          "matchField",
          isPl ? "Pole dopasowania" : "Match field",
          strOrDash(before.matchField),
          strOrDash(payload.matchField),
        );
      }
      if (
        before.isRegex === true &&
        (payload.pattern !== undefined || payload.matchField !== undefined)
      ) {
        pushDiff(
          "filterMode",
          isPl ? "Tryb dopasowania" : "Match mode",
          isPl ? "Wyrażenie regularne (regex)" : "Regex pattern",
          isPl ? "Dopasowanie tekstowe (literalne)" : "Literal text match",
        );
      }

      const chipItems: ImpactChip[] = [{ text: ruleName, sensitive: false }];
      if (diffRows.length > 0) {
        chipItems.push({
          text: isPl
            ? `Zmian: ${diffRows.length}`
            : `Changes: ${diffRows.length}`,
          sensitive: false,
        });
      }
      const nextCaution: "normal" | "caution" =
        payload.enabled === false ? "caution" : cautionLevel;
      return finalizeImpactSummary(
        isPl
          ? `Aktualizacja reguły: ${ruleName}`
          : `Update rule: ${ruleName}`,
        chipItems,
        nextCaution,
        diffRows,
      );
    }

    case "propose_workspace_modules": {
      const enableModules = Array.isArray(payload.enableModules)
        ? payload.enableModules.filter((m): m is string => typeof m === "string")
        : [];
      const disableModules = Array.isArray(payload.disableModules)
        ? payload.disableModules.filter((m): m is string => typeof m === "string")
        : [];
      let autoAddedParents: string[];
      if (Array.isArray(payload.beforeEnabledModules)) {
        const currentSet = new Set(
          payload.beforeEnabledModules.filter(
            (m): m is ModuleKey => typeof m === "string" && isModuleKey(m),
          ),
        );
        const enableSet = new Set(
          enableModules.filter((m): m is ModuleKey => isModuleKey(m)),
        );
        const disableSet = new Set(
          disableModules.filter((m): m is ModuleKey => isModuleKey(m)),
        );
        const autoSet = new Set<ModuleKey>();
        for (const mod of enableSet) {
          for (const parent of getRequiredModules(mod)) {
            if (
              !currentSet.has(parent) &&
              !enableSet.has(parent) &&
              !disableSet.has(parent)
            ) {
              autoSet.add(parent);
            }
          }
        }
        autoAddedParents = MODULE_KEYS.filter((k) => autoSet.has(k));
      } else {
        autoAddedParents = Array.isArray(payload.autoAddedParentModules)
          ? payload.autoAddedParentModules.filter(
              (m): m is string => typeof m === "string",
            )
          : [];
      }

      const chipItems: ImpactChip[] = [];
      for (const mod of enableModules.slice(0, 4)) {
        chipItems.push({ text: `+ ${mod}`, sensitive: false });
      }
      for (const parent of autoAddedParents.slice(0, 3)) {
        chipItems.push({
          text: isPl
            ? `+ ${parent} (wymagany)`
            : `+ ${parent} (required)`,
          sensitive: false,
        });
      }
      for (const mod of disableModules.slice(0, 4)) {
        chipItems.push({ text: `− ${mod}`, sensitive: false });
      }

      const diffRows: ImpactDiffRow[] = [];
      if (enableModules.length > 0 || autoAddedParents.length > 0) {
        diffRows.push({
          field: "enableModules",
          label: isPl ? "Włączane moduły" : "Modules enabled",
          before: isPl ? "Wyłączone" : "Disabled",
          after: [...enableModules, ...autoAddedParents].join(", "),
        });
      }
      if (disableModules.length > 0) {
        diffRows.push({
          field: "disableModules",
          label: isPl ? "Wyłączane moduły" : "Modules disabled",
          before: isPl ? "Włączone" : "Enabled",
          after: disableModules.join(", "),
        });
      }

      return finalizeImpactSummary(
        isPl
          ? "Zmiana modułów przestrzeni roboczej"
          : "Update workspace modules",
        chipItems,
        "caution",
        diffRows,
      );
    }
  }
}
