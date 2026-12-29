/**
 * Canonical typed registry of all local contextual guide signals across Tresorium.
 *
 * Security invariants:
 * - Signals are strictly closed-enum string tokens (ZERO amounts, ZERO IDs, ZERO PII).
 * - Signals are evaluated strictly client-side from active-screen data and NEVER projected
 *   to AI / LLM requests (`projectAssistantContext` strips them unconditionally).
 */
export const TRESO_SIGNAL_IDS = [
  // Core / Day-0 / Security / Export
  "day0_no_accounts",
  "day0_no_transactions",
  "opening_balance_unknown",
  "onboarding_incomplete",
  "security_no_passkey",
  "security_no_totp",
  "security_2fa_disabled",
  "security_recovery_unverified",
  "security_weak_posture",
  "export_backup_stale",
  "export_scope_warning",

  // Daily Ledger / Cashflow / Import / Rules / Inbox / Data Health
  "transactions_uncategorized",
  "import_conflicts_pending",
  "import_no_mapping",
  "import_invalid_rows",
  "banks_connection_expired",
  "bank_consent_expiring",
  "banks_sync_error",
  "rules_no_active_rules",
  "inbox_unprocessed_items",
  "inbox_no_aliases",
  "inbox_review_required",
  "data_health_critical_issues",
  "data_health_warnings",

  // Planning / Budgets / Goals / Subscriptions / Forecast / Contracts / Projects
  "budgets_over_limit",
  "budgets_none_configured",
  "goals_behind_schedule",
  "goals_none_configured",
  "goal_shortfall",
  "goal_balance_unknown",
  "subscriptions_upcoming_renewal",
  "subscriptions_none_configured",
  "methods_missing_card",
  "expired_payment_method",
  "forecast_negative_closing",
  "forecast_insufficient_history",
  "contracts_expiring_soon",
  "projects_over_budget",
  "project_incomplete",
  "personal_inflation_high",
  "inflation_consent_missing",

  // Wealth / Valuations / Connections / Portfolio / Crypto / Metals / Property / Bonds / Retirement / Tax
  "wealth_cash_only",
  "missing_valuations",
  "stale_valuations",
  "valuation_missing_mic",
  "connections_no_byok_provider",
  "connections_provider_error",
  "connection_test_failed",
  "portfolio_no_positions",
  "portfolio_fx_missing",
  "broker_sync_file_only",
  "net_worth_incomplete_history",
  "crypto_unreconciled_balance",
  "crypto_no_wallets",
  "metals_no_lots",
  "metals_missing_gold_quote",
  "property_missing_valuation",
  "bonds_no_positions",
  "bonds_maturing_soon",
  "missing_payroll",
  "retirement_near_limit",
  "retirement_excess_warning",
  "tax_rules_mismatch",
  "tax_report_incomplete",
  "oki_simulation",
  "oki_incomplete",
  "oki_provisional_denominator",
  "oki_estimated",
  "oki_final",
  "oki_valuation_gap",
  "oki_reconciliation_difference",

  // Receipts / Documents
  "capture_pdf_selected",
  "receipts_pending_ocr",
  "archive_warranty_expiring",
  "receipt_unlinked_transaction",
  "receipt_items_mismatch",

  // Household / Family / Loans / Emergency Vault
  "household_solo_workspace",
  "settlements_unsettled_balance",
  "settlement_outdated",
  "personal_loans_open",
  "personal_loans_overdue",
  "emergency_vault_not_configured",
  "emergency_review_due",
  "family_allowances_pending",
  "allowances_no_programs",

  // Business / JDG
  "jdg_workspace_required",
  "jdg_unpaid_reserves",
  "jdg_unconfirmed_invoices",
  "jdg_missing_profile",
  "jdg_negative_available",

  // AI / Suggestions
  "ai_disabled_mode_a",
  "ai_consent_missing",
  "ai_local_unavailable",
  "ai_pending_proposals",
  "ai_pending_drafts",
  "suggestions_pending_review",
] as const;

export type TresoSignalId = (typeof TRESO_SIGNAL_IDS)[number];

const TRESO_SIGNAL_SET: ReadonlySet<string> = new Set(TRESO_SIGNAL_IDS);

export function isTresoSignalId(value: unknown): value is TresoSignalId {
  return typeof value === "string" && TRESO_SIGNAL_SET.has(value);
}

/**
 * Signals that could indirectly imply financial distress or sensitive balances
 * when Privacy Mode (`in-shell`) is active. Suppressed from automatic guide
 * selection while Privacy Mode is enabled.
 */
export const SENSITIVE_PRIVACY_SIGNALS: ReadonlySet<TresoSignalId> = new Set([
  "budgets_over_limit",
  "forecast_negative_closing",
  "goal_shortfall",
  "jdg_negative_available",
  "jdg_unpaid_reserves",
  "personal_loans_overdue",
  "projects_over_budget",
  "retirement_excess_warning",
  "settlements_unsettled_balance",
]);
