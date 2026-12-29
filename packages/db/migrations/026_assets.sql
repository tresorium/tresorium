-- 026_assets.sql: M3-10 real estate & vehicles, periodic appraisals, loans with exact
-- rational amortization settings, and append-only actual historical installments
-- separated strictly from forward payoff forecasts.

-- =============================================================================
-- 1. public.properties (real estate & vehicles with acquisition/disposal dates)
-- =============================================================================

CREATE TABLE public.properties (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT properties_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_kind text NOT NULL
    CONSTRAINT properties_asset_kind_check CHECK (asset_kind IN ('real_estate', 'vehicle')),
  name text NOT NULL
    CONSTRAINT properties_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  currency text NOT NULL
    CONSTRAINT properties_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  acquired_on date NOT NULL,
  acquisition_cost_minor bigint NOT NULL
    CONSTRAINT properties_acquisition_cost_check CHECK (acquisition_cost_minor >= 0),
  disposed_on date NULL,
  disposal_proceeds_minor bigint NULL
    CONSTRAINT properties_disposal_proceeds_check CHECK (
      disposal_proceeds_minor IS NULL OR disposal_proceeds_minor >= 0
    ),
  notes text NULL
    CONSTRAINT properties_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT properties_revision_check CHECK (revision >= 1),
  CONSTRAINT properties_disposal_date_check CHECK (
    disposed_on IS NULL OR disposed_on >= acquired_on
  ),
  CONSTRAINT properties_disposal_consistency_check CHECK (
    disposal_proceeds_minor IS NULL OR disposed_on IS NOT NULL
  ),
  CONSTRAINT properties_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT properties_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT properties_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX properties_scope_fk_idx
  ON public.properties (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX properties_ws_scope_active_idx
  ON public.properties (workspace_id, scope_id, acquired_on DESC, created_at DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE FUNCTION app_rls.enforce_property_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Property id, currency, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_property_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER properties_immutable_trg
  BEFORE UPDATE ON public.properties
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_immutability();

SELECT app_rls.apply_domain_table_policies('public.properties'::regclass);
REVOKE ALL ON TABLE public.properties
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.properties
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 2. public.appraisals (append-only periodic real estate & vehicle valuations)
-- =============================================================================

CREATE TABLE public.appraisals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT appraisals_visibility_check CHECK (visibility IN ('private', 'shared')),
  property_id uuid NOT NULL,
  valued_on date NOT NULL,
  value_minor bigint NOT NULL
    CONSTRAINT appraisals_value_minor_check CHECK (value_minor >= 0),
  currency text NOT NULL
    CONSTRAINT appraisals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  method text NOT NULL DEFAULT 'manual'
    CONSTRAINT appraisals_method_check CHECK (
      method IN ('manual', 'appraisal', 'market_index', 'purchase', 'disposal')
    ),
  notes text NULL
    CONSTRAINT appraisals_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT appraisals_revision_check CHECK (revision >= 1),
  CONSTRAINT appraisals_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT appraisals_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT appraisals_property_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, property_id)
    REFERENCES public.properties(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX appraisals_scope_fk_idx
  ON public.appraisals (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX appraisals_ws_scope_prop_valued_idx
  ON public.appraisals (workspace_id, scope_id, property_id, valued_on DESC, created_at DESC, id DESC);

CREATE FUNCTION app_rls.enforce_appraisal_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'appraisals rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_appraisal_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER appraisals_append_only_trg
  BEFORE UPDATE OR DELETE ON public.appraisals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_appraisal_append_only();

SELECT app_rls.apply_domain_table_policies('public.appraisals'::regclass);
REVOKE ALL ON TABLE public.appraisals
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.appraisals
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 3. public.loans (debts, mortgages, auto/personal loans & payoff settings)
-- =============================================================================

CREATE TABLE public.loans (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT loans_visibility_check CHECK (visibility IN ('private', 'shared')),
  property_id uuid NULL,
  name text NOT NULL
    CONSTRAINT loans_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  lender text NULL
    CONSTRAINT loans_lender_check CHECK (
      lender IS NULL OR length(btrim(lender)) BETWEEN 1 AND 120
    ),
  loan_kind text NOT NULL DEFAULT 'other'
    CONSTRAINT loans_loan_kind_check CHECK (
      loan_kind IN ('mortgage', 'auto', 'personal', 'credit_card', 'student', 'other')
    ),
  currency text NOT NULL
    CONSTRAINT loans_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  principal_minor bigint NOT NULL
    CONSTRAINT loans_principal_minor_check CHECK (principal_minor > 0),
  current_balance_minor bigint NOT NULL
    CONSTRAINT loans_current_balance_check CHECK (current_balance_minor >= 0),
  annual_rate_bps integer NOT NULL
    CONSTRAINT loans_annual_rate_bps_check CHECK (annual_rate_bps BETWEEN 0 AND 100000),
  term_months integer NOT NULL
    CONSTRAINT loans_term_months_check CHECK (term_months BETWEEN 1 AND 1200),
  remaining_months integer NOT NULL
    CONSTRAINT loans_remaining_months_check CHECK (
      remaining_months >= 0 AND remaining_months <= term_months
    ),
  prepayment_mode text NOT NULL DEFAULT 'shorten'
    CONSTRAINT loans_prepayment_mode_check CHECK (prepayment_mode IN ('shorten', 'reduce')),
  scheduled_payment_minor bigint NOT NULL
    CONSTRAINT loans_scheduled_payment_check CHECK (scheduled_payment_minor > 0),
  started_on date NOT NULL,
  notes text NULL
    CONSTRAINT loans_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  closed_at timestamptz NULL,
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT loans_revision_check CHECK (revision >= 1),
  CONSTRAINT loans_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT loans_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT loans_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT loans_property_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, property_id)
    REFERENCES public.properties(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX loans_scope_fk_idx
  ON public.loans (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX loans_ws_scope_active_idx
  ON public.loans (workspace_id, scope_id, created_at ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE INDEX loans_ws_scope_property_idx
  ON public.loans (workspace_id, scope_id, property_id)
  WHERE property_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_loan_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Loan id, currency, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_loan_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER loans_immutable_trg
  BEFORE UPDATE ON public.loans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_loan_immutability();

SELECT app_rls.apply_domain_table_policies('public.loans'::regclass);
REVOKE ALL ON TABLE public.loans
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.loans
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 4. public.installments (append-only actual historical loan repayments)
-- =============================================================================

CREATE TABLE public.installments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT installments_visibility_check CHECK (visibility IN ('private', 'shared')),
  loan_id uuid NOT NULL,
  paid_on date NOT NULL,
  opening_balance_minor bigint NOT NULL
    CONSTRAINT installments_opening_balance_check CHECK (opening_balance_minor >= 0),
  principal_minor bigint NOT NULL
    CONSTRAINT installments_principal_minor_check CHECK (principal_minor >= 0),
  interest_minor bigint NOT NULL
    CONSTRAINT installments_interest_minor_check CHECK (interest_minor >= 0),
  extra_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT installments_extra_minor_check CHECK (extra_minor >= 0),
  total_minor bigint NOT NULL
    CONSTRAINT installments_total_minor_check CHECK (total_minor > 0),
  outstanding_minor bigint NOT NULL
    CONSTRAINT installments_outstanding_minor_check CHECK (outstanding_minor >= 0),
  annual_rate_bps integer NOT NULL
    CONSTRAINT installments_annual_rate_bps_check CHECK (annual_rate_bps BETWEEN 0 AND 100000),
  linked_transaction_id uuid NULL,
  notes text NULL
    CONSTRAINT installments_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT installments_revision_check CHECK (revision >= 1),
  CONSTRAINT installments_total_conservation_check CHECK (
    total_minor = principal_minor + interest_minor + extra_minor
  ),
  CONSTRAINT installments_balance_conservation_check CHECK (
    outstanding_minor = opening_balance_minor - principal_minor - extra_minor
  ),
  CONSTRAINT installments_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT installments_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT installments_loan_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, loan_id)
    REFERENCES public.loans(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT installments_linked_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, linked_transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX installments_scope_fk_idx
  ON public.installments (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX installments_ws_scope_loan_paid_idx
  ON public.installments (workspace_id, scope_id, loan_id, paid_on DESC, created_at DESC, id DESC);

CREATE UNIQUE INDEX installments_ws_scope_linked_tx_uidx
  ON public.installments (workspace_id, scope_id, linked_transaction_id)
  WHERE linked_transaction_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_installment_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'installments rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_installment_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER installments_append_only_trg
  BEFORE UPDATE OR DELETE ON public.installments
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_installment_append_only();

SELECT app_rls.apply_domain_table_policies('public.installments'::regclass);
REVOKE ALL ON TABLE public.installments
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.installments
  FROM tresorium_app, tresorium_worker;
