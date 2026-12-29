-- 029_module_dependencies.sql: Expand job_outbox and job_schedules module_key CHECK constraints
-- to support all 12 M3v2 modules while keeping existing workspace settings untouched.

ALTER TABLE public.job_outbox
  DROP CONSTRAINT job_outbox_module_key_check,
  ADD CONSTRAINT job_outbox_module_key_check CHECK (
    module_key IS NULL OR module_key IN (
      'budgets',
      'goals',
      'subscriptions_cards',
      'receipts_invoices',
      'investments_net_worth',
      'household',
      'country_packs',
      'ai_assistant',
      'data_health',
      'inbox',
      'projects',
      'personal_loans',
      'contracts',
      'asset_costs',
      'personal_inflation',
      'portfolio_planning',
      'broker_sync',
      'emergency_vault',
      'family_allowances',
      'business'
    )
  );

ALTER TABLE public.job_schedules
  DROP CONSTRAINT job_schedules_module_key_check,
  ADD CONSTRAINT job_schedules_module_key_check CHECK (
    module_key IS NULL OR module_key IN (
      'budgets',
      'goals',
      'subscriptions_cards',
      'receipts_invoices',
      'investments_net_worth',
      'household',
      'country_packs',
      'ai_assistant',
      'data_health',
      'inbox',
      'projects',
      'personal_loans',
      'contracts',
      'asset_costs',
      'personal_inflation',
      'portfolio_planning',
      'broker_sync',
      'emergency_vault',
      'family_allowances',
      'business'
    )
  );
