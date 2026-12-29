-- 046_contracts.sql: Notice windows, insurance policies, contracts, payments, reminders & flow_occurrences FK (M3v2-25)
--
-- Tables & Changes:
--   1. public.contracts           - Insurance policies, leases, utilities, telecom, loyalty & other notice-window contracts
--   2. public.contract_payments   - Premium / payment schedules optionally linked to scheduled_flows or subscriptions
--   3. public.contract_reminders  - Revision-aware notice window reminders keyed by (contract, window, day)
--   4. public.flow_occurrences    - Add nullable contract_payment_id same-scope composite FK and extend source CHECK
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes, documents, properties, accounts, subscriptions, scheduled_flows, and contracts (ON DELETE RESTRICT).
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Exact 37-currency whitelist matching @tresorium/core SUPPORTED_CURRENCIES.
-- - Zero PostgreSQL 3VL CHECK holes (every nullable branch explicitly checks IS NULL / IS NOT NULL).
-- - Calendar-month deadline clamping and notice window ordering validated both at DB trigger level and in @tresorium/core.

-- =============================================================================
-- 1. public.contracts
-- =============================================================================

CREATE TABLE public.contracts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT contracts_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT contracts_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  provider text NULL
    CONSTRAINT contracts_provider_check CHECK (
      provider IS NULL OR length(btrim(provider)) BETWEEN 1 AND 160
    ),
  policy_number text NULL
    CONSTRAINT contracts_policy_number_check CHECK (
      policy_number IS NULL OR length(btrim(policy_number)) BETWEEN 1 AND 80
    ),
  kind text NOT NULL
    CONSTRAINT contracts_kind_check CHECK (
      kind IN (
        'life_insurance',
        'home_insurance',
        'auto_insurance',
        'telecom',
        'utilities',
        'lease',
        'loyalty',
        'other'
      )
    ),
  starts_on date NOT NULL,
  ends_on date NULL,
  auto_renew boolean NOT NULL DEFAULT false,
  renewal_minor bigint NULL,
  renewal_currency text NULL
    CONSTRAINT contracts_renewal_currency_check CHECK (
      renewal_currency IS NULL OR renewal_currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  notice_opens date NULL,
  notice_count integer NULL,
  notice_unit text NOT NULL DEFAULT 'manual'
    CONSTRAINT contracts_notice_unit_check CHECK (
      notice_unit IN ('days', 'months', 'manual')
    ),
  notice_override date NULL,
  notice_sent_on date NULL,
  notice_confirmed_on date NULL,
  decision text NOT NULL DEFAULT 'undecided'
    CONSTRAINT contracts_decision_check CHECK (
      decision IN ('undecided', 'keep', 'cancel', 'renewed')
    ),
  verified boolean NOT NULL DEFAULT true,
  suggestion_source text NULL
    CONSTRAINT contracts_suggestion_source_check CHECK (
      suggestion_source IS NULL OR suggestion_source IN ('ocr', 'ai')
    ),
  reminder_open_offsets integer[] NOT NULL DEFAULT ARRAY[45]::integer[],
  reminder_last_offsets integer[] NOT NULL DEFAULT ARRAY[30, 7, 0]::integer[],
  document_id uuid NULL,
  asset_id uuid NULL,
  account_id uuid NULL,
  subscription_id uuid NULL,
  notes text NULL
    CONSTRAINT contracts_notes_check CHECK (
      notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 1000
    ),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT contracts_revision_check CHECK (revision >= 1),

  CONSTRAINT contracts_date_range_check CHECK (
    ends_on IS NULL OR ends_on >= starts_on
  ),
  CONSTRAINT contracts_renewal_money_check CHECK (
    (renewal_minor IS NULL AND renewal_currency IS NULL)
    OR (
      renewal_minor IS NOT NULL
      AND renewal_minor > 0
      AND renewal_currency IS NOT NULL
    )
  ),
  CONSTRAINT contracts_notice_unit_count_check CHECK (
    (notice_unit = 'manual' AND notice_count IS NULL)
    OR (
      notice_unit = 'days'
      AND notice_count IS NOT NULL
      AND notice_count BETWEEN 1 AND 3650
      AND ends_on IS NOT NULL
    )
    OR (
      notice_unit = 'months'
      AND notice_count IS NOT NULL
      AND notice_count BETWEEN 1 AND 120
      AND ends_on IS NOT NULL
    )
  ),
  CONSTRAINT contracts_notice_window_bounds_check CHECK (
    (notice_opens IS NULL OR ends_on IS NULL OR notice_opens <= ends_on)
    AND (notice_override IS NULL OR notice_opens IS NULL OR notice_override >= notice_opens)
    AND (notice_override IS NULL OR ends_on IS NULL OR notice_override <= ends_on)
  ),
  CONSTRAINT contracts_notice_confirmation_check CHECK (
    notice_confirmed_on IS NULL
    OR (notice_sent_on IS NOT NULL AND notice_confirmed_on >= notice_sent_on)
  ),
  CONSTRAINT contracts_reminder_offsets_bounds_check CHECK (
    pg_catalog.cardinality(reminder_open_offsets) <= 12
    AND COALESCE(pg_catalog.array_ndims(reminder_open_offsets), 1) = 1
    AND pg_catalog.cardinality(reminder_last_offsets) <= 12
    AND COALESCE(pg_catalog.array_ndims(reminder_last_offsets), 1) = 1
  ),
  CONSTRAINT contracts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT contracts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT contracts_document_fk
    FOREIGN KEY (workspace_id, scope_id, document_id)
    REFERENCES public.documents(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT contracts_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT contracts_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT contracts_subscription_fk
    FOREIGN KEY (workspace_id, scope_id, subscription_id)
    REFERENCES public.subscriptions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX contracts_scope_fk_idx
  ON public.contracts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX contracts_ws_scope_ends_idx
  ON public.contracts (workspace_id, scope_id, ends_on ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE INDEX contracts_ws_scope_document_idx
  ON public.contracts (workspace_id, scope_id, document_id)
  WHERE document_id IS NOT NULL;

CREATE INDEX contracts_ws_scope_asset_idx
  ON public.contracts (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

CREATE INDEX contracts_ws_scope_account_idx
  ON public.contracts (workspace_id, scope_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE INDEX contracts_ws_scope_subscription_idx
  ON public.contracts (workspace_id, scope_id, subscription_id)
  WHERE subscription_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_contract_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.scope_id IS DISTINCT FROM OLD.scope_id
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Contract identity, scope, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_contract_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_contract_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_last date;
  v_off integer;
BEGIN
  -- 1. Validate reminder offset arrays contain only non-null integers in [0, 365]
  FOREACH v_off IN ARRAY NEW.reminder_open_offsets LOOP
    IF v_off IS NULL OR v_off < 0 OR v_off > 365 THEN
      RAISE EXCEPTION 'Contract reminder_open_offsets elements must be integers between 0 and 365'
        USING ERRCODE = '23514', CONSTRAINT = 'contracts_reminder_offsets_range';
    END IF;
  END LOOP;

  FOREACH v_off IN ARRAY NEW.reminder_last_offsets LOOP
    IF v_off IS NULL OR v_off < 0 OR v_off > 365 THEN
      RAISE EXCEPTION 'Contract reminder_last_offsets elements must be integers between 0 and 365'
        USING ERRCODE = '23514', CONSTRAINT = 'contracts_reminder_offsets_range';
    END IF;
  END LOOP;

  -- 2. Compute exact calendar deadline with end-of-month clamping (override takes precedence)
  IF NEW.notice_override IS NOT NULL THEN
    v_last := NEW.notice_override;
  ELSIF NEW.notice_unit = 'days' THEN
    v_last := NEW.ends_on - NEW.notice_count;
  ELSIF NEW.notice_unit = 'months' THEN
    v_last := (NEW.ends_on - pg_catalog.make_interval(months => NEW.notice_count))::date;
  ELSE
    v_last := NULL;
  END IF;

  -- 3. Enforce exact notice window ordering: notice_opens <= last <= ends_on
  IF NEW.notice_opens IS NOT NULL AND v_last IS NOT NULL AND NEW.notice_opens > v_last THEN
    RAISE EXCEPTION 'Contract notice_opens (%) cannot follow notice deadline (%)',
      NEW.notice_opens, v_last
      USING ERRCODE = '23514', CONSTRAINT = 'contracts_notice_window_order';
  END IF;

  IF NEW.ends_on IS NOT NULL AND v_last IS NOT NULL AND v_last > NEW.ends_on THEN
    RAISE EXCEPTION 'Contract notice deadline (%) cannot follow ends_on (%)',
      v_last, NEW.ends_on
      USING ERRCODE = '23514', CONSTRAINT = 'contracts_notice_window_order';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_contract_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_contracts_immutable_trg
  BEFORE UPDATE ON public.contracts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_contract_immutability();

CREATE TRIGGER b_contracts_invariants_trg
  BEFORE INSERT OR UPDATE ON public.contracts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_contract_invariants();

SELECT app_rls.apply_domain_table_policies('public.contracts'::regclass);
REVOKE ALL ON TABLE public.contracts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.contract_payments
-- =============================================================================

CREATE TABLE public.contract_payments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT contract_payments_visibility_check CHECK (visibility IN ('private', 'shared')),
  contract_id uuid NOT NULL,
  scheduled_flow_id uuid NULL,
  subscription_id uuid NULL,
  inherit_contract_subscription boolean NOT NULL DEFAULT true,
  label text NOT NULL
    CONSTRAINT contract_payments_label_check CHECK (length(btrim(label)) BETWEEN 1 AND 160),
  amount_minor bigint NOT NULL
    CONSTRAINT contract_payments_amount_minor_check CHECK (amount_minor > 0),
  currency text NOT NULL
    CONSTRAINT contract_payments_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  cadence text NOT NULL
    CONSTRAINT contract_payments_cadence_check CHECK (
      cadence IN ('once', 'monthly', 'quarterly', 'semiannual', 'annual')
    ),
  starts_on date NOT NULL,
  ends_on date NULL,
  next_due_on date NOT NULL,
  obligation_ends_on date NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT contract_payments_revision_check CHECK (revision >= 1),

  CONSTRAINT contract_payments_date_range_check CHECK (
    (ends_on IS NULL OR ends_on >= starts_on)
    AND next_due_on >= starts_on
    AND (obligation_ends_on IS NULL OR obligation_ends_on >= starts_on)
  ),
  CONSTRAINT contract_payments_single_external_source_check CHECK (
    NOT (scheduled_flow_id IS NOT NULL AND subscription_id IS NOT NULL)
  ),
  CONSTRAINT contract_payments_inherit_sub_check CHECK (
    scheduled_flow_id IS NULL OR inherit_contract_subscription = false
  ),
  CONSTRAINT contract_payments_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT contract_payments_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT contract_payments_contract_fk
    FOREIGN KEY (workspace_id, scope_id, contract_id)
    REFERENCES public.contracts(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT contract_payments_scheduled_flow_fk
    FOREIGN KEY (workspace_id, scope_id, scheduled_flow_id)
    REFERENCES public.scheduled_flows(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT contract_payments_subscription_fk
    FOREIGN KEY (workspace_id, scope_id, subscription_id)
    REFERENCES public.subscriptions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX contract_payments_scope_fk_idx
  ON public.contract_payments (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX contract_payments_ws_scope_contract_idx
  ON public.contract_payments (workspace_id, scope_id, contract_id, next_due_on ASC, id ASC);

CREATE INDEX contract_payments_ws_scope_scheduled_flow_idx
  ON public.contract_payments (workspace_id, scope_id, scheduled_flow_id)
  WHERE scheduled_flow_id IS NOT NULL;

CREATE INDEX contract_payments_ws_scope_subscription_idx
  ON public.contract_payments (workspace_id, scope_id, subscription_id)
  WHERE subscription_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_contract_payment_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.scope_id IS DISTINCT FROM OLD.scope_id
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility
     OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Contract payment identity, scope, contract_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_contract_payment_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER contract_payments_immutable_trg
  BEFORE UPDATE ON public.contract_payments
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_contract_payment_immutability();

SELECT app_rls.apply_domain_table_policies('public.contract_payments'::regclass);
REVOKE ALL ON TABLE public.contract_payments
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.contract_reminders
-- =============================================================================

CREATE TABLE public.contract_reminders (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT contract_reminders_visibility_check CHECK (visibility IN ('private', 'shared')),
  contract_id uuid NOT NULL,
  contract_revision bigint NOT NULL
    CONSTRAINT contract_reminders_contract_rev_check CHECK (contract_revision >= 1),
  window_key text NOT NULL
    CONSTRAINT contract_reminders_window_key_check CHECK (
      length(btrim(window_key)) BETWEEN 1 AND 120
      AND window_key = btrim(window_key)
    ),
  kind text NOT NULL
    CONSTRAINT contract_reminders_kind_check CHECK (kind IN ('open', 'last')),
  offset_days integer NOT NULL
    CONSTRAINT contract_reminders_offset_days_check CHECK (offset_days BETWEEN 0 AND 365),
  target_day date NOT NULL,
  remind_on date NOT NULL,
  status text NOT NULL DEFAULT 'scheduled'
    CONSTRAINT contract_reminders_status_check CHECK (
      status IN ('scheduled', 'sent', 'cancelled', 'dismissed')
    ),
  sent_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT contract_reminders_revision_check CHECK (revision >= 1),

  CONSTRAINT contract_reminders_day_order_check CHECK (
    remind_on <= target_day
  ),
  CONSTRAINT contract_reminders_status_ts_check CHECK (
    (status = 'scheduled' AND sent_at IS NULL AND cancelled_at IS NULL)
    OR (status = 'sent' AND sent_at IS NOT NULL AND cancelled_at IS NULL)
    OR (status = 'cancelled' AND cancelled_at IS NOT NULL)
    OR (status = 'dismissed' AND sent_at IS NOT NULL AND cancelled_at IS NULL)
  ),
  CONSTRAINT contract_reminders_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT contract_reminders_ws_scope_rev_alert_unique
    UNIQUE (workspace_id, scope_id, contract_id, window_key, remind_on, contract_revision),
  CONSTRAINT contract_reminders_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT contract_reminders_contract_fk
    FOREIGN KEY (workspace_id, scope_id, contract_id)
    REFERENCES public.contracts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX contract_reminders_scope_fk_idx
  ON public.contract_reminders (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX contract_reminders_ws_scope_contract_due_idx
  ON public.contract_reminders (workspace_id, scope_id, contract_id, remind_on ASC, id ASC);

CREATE UNIQUE INDEX contract_reminders_active_alert_uidx
  ON public.contract_reminders (workspace_id, scope_id, contract_id, window_key, remind_on)
  WHERE status <> 'cancelled';

CREATE FUNCTION app_rls.enforce_contract_reminder_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.scope_id IS DISTINCT FROM OLD.scope_id
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility
     OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.contract_revision IS DISTINCT FROM OLD.contract_revision
     OR NEW.window_key IS DISTINCT FROM OLD.window_key
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.offset_days IS DISTINCT FROM OLD.offset_days
     OR NEW.target_day IS DISTINCT FROM OLD.target_day
     OR NEW.remind_on IS DISTINCT FROM OLD.remind_on
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Contract reminder identity, scope, alert key, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_contract_reminder_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER contract_reminders_immutable_trg
  BEFORE UPDATE ON public.contract_reminders
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_contract_reminder_immutability();

SELECT app_rls.apply_domain_table_policies('public.contract_reminders'::regclass);
REVOKE ALL ON TABLE public.contract_reminders
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. Extend public.flow_occurrences with same-scope contract_payment_id FK
-- =============================================================================

ALTER TABLE public.flow_occurrences
  ADD COLUMN contract_payment_id uuid NULL,
  ADD CONSTRAINT flow_occurrences_contract_payment_fk
    FOREIGN KEY (workspace_id, scope_id, contract_payment_id)
    REFERENCES public.contract_payments(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  DROP CONSTRAINT flow_occurrences_source_check,
  ADD CONSTRAINT flow_occurrences_source_check CHECK (
    scheduled_flow_id IS NOT NULL
    OR subscription_id IS NOT NULL
    OR loan_id IS NOT NULL
    OR oki_statement_id IS NOT NULL
    OR oki_tax_year IS NOT NULL
    OR contract_payment_id IS NOT NULL
  );

CREATE INDEX flow_occurrences_ws_scope_contract_payment_idx
  ON public.flow_occurrences (workspace_id, scope_id, contract_payment_id)
  WHERE contract_payment_id IS NOT NULL;
