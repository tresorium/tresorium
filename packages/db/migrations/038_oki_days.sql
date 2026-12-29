-- 038_oki_days.sql: M3v2-13 Polish OKI daily valuation components, daily group
-- rollups inside M3 valuation_runs generations, and confirmed institution cash
-- events (deposits, withdrawals, post-sale receivables, transfers D/D+1) with
-- FORCE RLS, append-only projections, and posted-transaction guards.

-- =============================================================================
-- 1. public.oki_cash_events (confirmed institution cash/receivable/transfer events)
-- =============================================================================

CREATE TABLE public.oki_cash_events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT oki_cash_events_visibility_check CHECK (visibility IN ('private', 'shared')),
  oki_account_id uuid NOT NULL,
  portfolio_id uuid NOT NULL,
  transaction_id uuid NULL,
  event_kind text NOT NULL
    CONSTRAINT oki_cash_events_kind_check CHECK (
      event_kind IN ('deposit', 'withdrawal', 'receivable', 'transfer_in', 'transfer_out')
    ),
  event_day date NOT NULL,
  last_valuation_day date NULL,
  settled_on date NULL,
  cash_kind text NOT NULL DEFAULT 'pln_cash'
    CONSTRAINT oki_cash_events_cash_kind_check CHECK (
      cash_kind IN (
        'pln_cash',
        'foreign_cash',
        'pln_deposit',
        'foreign_deposit',
        'settlement_receivable'
      )
    ),
  currency text NOT NULL
    CONSTRAINT oki_cash_events_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL
    CONSTRAINT oki_cash_events_amount_minor_check CHECK (amount_minor > 0),
  pln_minor bigint NULL
    CONSTRAINT oki_cash_events_pln_minor_check CHECK (pln_minor IS NULL OR pln_minor > 0),
  fx_rate_day date NULL,
  confirmed boolean NOT NULL DEFAULT true,
  source text NOT NULL
    CONSTRAINT oki_cash_events_source_check CHECK (
      length(btrim(source)) BETWEEN 1 AND 200
    ),
  external_ref text NULL
    CONSTRAINT oki_cash_events_external_ref_check CHECK (
      external_ref IS NULL OR length(btrim(external_ref)) BETWEEN 1 AND 200
    ),
  notes text NULL
    CONSTRAINT oki_cash_events_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT oki_cash_events_revision_check CHECK (revision >= 1),

  CONSTRAINT oki_cash_events_settled_on_check CHECK (
    settled_on IS NULL OR settled_on >= event_day
  ),
  CONSTRAINT oki_cash_events_last_val_day_check CHECK (
    last_valuation_day IS NULL OR event_kind IN ('transfer_in', 'transfer_out')
  ),
  CONSTRAINT oki_cash_events_fx_rate_day_check CHECK (
    fx_rate_day IS NULL OR (currency <> 'PLN' AND fx_rate_day < event_day)
  ),
  CONSTRAINT oki_cash_events_pln_consistency_check CHECK (
    currency <> 'PLN' OR pln_minor IS NULL OR pln_minor = amount_minor
  ),
  CONSTRAINT oki_cash_events_receivable_cash_kind_check CHECK (
    (event_kind = 'receivable') = (cash_kind = 'settlement_receivable')
  ),
  CONSTRAINT oki_cash_events_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT oki_cash_events_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT oki_cash_events_oki_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, oki_account_id)
    REFERENCES public.oki_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_cash_events_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_cash_events_tx_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX oki_cash_events_scope_fk_idx
  ON public.oki_cash_events (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX oki_cash_events_oki_account_fk_idx
  ON public.oki_cash_events (workspace_id, scope_id, owner_user_id, visibility, oki_account_id);

CREATE INDEX oki_cash_events_portfolio_fk_idx
  ON public.oki_cash_events (workspace_id, scope_id, owner_user_id, visibility, portfolio_id);

CREATE UNIQUE INDEX oki_cash_events_ws_scope_tx_uidx
  ON public.oki_cash_events (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX oki_cash_events_account_day_idx
  ON public.oki_cash_events (workspace_id, scope_id, oki_account_id, event_day ASC, id ASC);

CREATE INDEX oki_cash_events_portfolio_day_idx
  ON public.oki_cash_events (workspace_id, scope_id, portfolio_id, event_day ASC, id ASC);

CREATE UNIQUE INDEX oki_cash_events_account_ext_ref_uidx
  ON public.oki_cash_events (workspace_id, scope_id, oki_account_id, external_ref)
  WHERE external_ref IS NOT NULL;

-- Verify oki_account_id belongs to portfolio_id in the same workspace and scope
CREATE FUNCTION app_rls.enforce_oki_account_portfolio_match()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_expected_portfolio_id uuid;
BEGIN
  SELECT oa.portfolio_id
    INTO v_expected_portfolio_id
  FROM public.oki_accounts AS oa
  WHERE oa.workspace_id = NEW.workspace_id
    AND oa.scope_id = NEW.scope_id
    AND oa.id = NEW.oki_account_id;

  IF FOUND AND v_expected_portfolio_id IS DISTINCT FROM NEW.portfolio_id THEN
    RAISE EXCEPTION 'OKI account % belongs to portfolio %, not %',
      NEW.oki_account_id, v_expected_portfolio_id, NEW.portfolio_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_account_portfolio_match()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_cash_events_account_portfolio_trg
  BEFORE INSERT OR UPDATE ON public.oki_cash_events
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_account_portfolio_match();

-- Prevent linking an OKI cash event to a voided or non-posted ledger transaction
CREATE TRIGGER enforce_posted_tx_oki_cash_events_trg
  BEFORE INSERT OR UPDATE ON public.oki_cash_events
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE FUNCTION app_rls.enforce_oki_cash_event_immutability()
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
     OR NEW.oki_account_id IS DISTINCT FROM OLD.oki_account_id
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'OKI cash event identity, scope, oki_account_id, portfolio_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_cash_event_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_cash_events_immutable_trg
  BEFORE UPDATE ON public.oki_cash_events
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_cash_event_immutability();

SELECT app_rls.apply_domain_table_policies('public.oki_cash_events'::regclass);
REVOKE ALL ON TABLE public.oki_cash_events
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.oki_cash_events
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_delete ON public.oki_cash_events;

-- =============================================================================
-- 2. public.oki_day_components (append-only per-run art. 24 component valuations)
-- =============================================================================

CREATE TABLE public.oki_day_components (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT oki_day_components_visibility_check CHECK (visibility IN ('private', 'shared')),
  run_id uuid NOT NULL,
  oki_account_id uuid NOT NULL,
  portfolio_id uuid NOT NULL,
  day date NOT NULL,
  component_key text NOT NULL
    CONSTRAINT oki_day_components_key_check CHECK (
      length(btrim(component_key)) BETWEEN 1 AND 160
    ),
  instrument_id uuid NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  bond_position_id uuid NULL,
  account_id uuid NULL,
  cash_event_id uuid NULL,
  quantity_atoms numeric(78,0) NULL,
  quantity_scale smallint NULL,
  minor bigint NULL,
  valuation_basis text NOT NULL
    CONSTRAINT oki_day_components_basis_check CHECK (
      valuation_basis IN (
        'eod_cash',
        'receivable',
        'market_close',
        'issue_price',
        'linear_discount',
        'fund_unit',
        'savings_bond_art24',
        'transfer_carry'
      )
    ),
  source_day date NULL,
  oki_group text NOT NULL
    CONSTRAINT oki_day_components_group_check CHECK (
      oki_group IN ('savings', 'investment', 'non_exempt', 'unclassified')
    ),
  fx_rate_day date NULL,
  missing_codes text[] NOT NULL DEFAULT '{}'::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT oki_day_components_revision_check CHECK (revision >= 1),

  CONSTRAINT oki_day_components_qty_consistency_check CHECK (
    (quantity_atoms IS NULL AND quantity_scale IS NULL)
    OR (quantity_atoms IS NOT NULL AND quantity_scale IS NOT NULL AND quantity_scale BETWEEN 0 AND 18)
  ),
  CONSTRAINT oki_day_components_source_day_check CHECK (
    source_day IS NULL OR source_day <= day
  ),
  CONSTRAINT oki_day_components_fx_rate_day_check CHECK (
    fx_rate_day IS NULL OR fx_rate_day < day
  ),
  CONSTRAINT oki_day_components_outage_check CHECK (
    minor IS NOT NULL OR cardinality(missing_codes) > 0
  ),
  CONSTRAINT oki_day_components_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT oki_day_components_run_portfolio_day_key_unique
    UNIQUE (workspace_id, scope_id, run_id, portfolio_id, day, component_key),
  CONSTRAINT oki_day_components_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT oki_day_components_run_fk
    FOREIGN KEY (workspace_id, scope_id, run_id)
    REFERENCES public.valuation_runs(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_day_components_oki_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, oki_account_id)
    REFERENCES public.oki_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_day_components_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_day_components_bond_position_fk
    FOREIGN KEY (workspace_id, scope_id, bond_position_id)
    REFERENCES public.bond_positions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_day_components_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_day_components_cash_event_fk
    FOREIGN KEY (workspace_id, scope_id, cash_event_id)
    REFERENCES public.oki_cash_events(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX oki_day_components_scope_fk_idx
  ON public.oki_day_components (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX oki_day_components_run_portfolio_day_idx
  ON public.oki_day_components (workspace_id, scope_id, run_id, portfolio_id, day ASC);

CREATE INDEX oki_day_components_oki_account_fk_idx
  ON public.oki_day_components (workspace_id, scope_id, owner_user_id, visibility, oki_account_id);

CREATE INDEX oki_day_components_portfolio_fk_idx
  ON public.oki_day_components (workspace_id, scope_id, owner_user_id, visibility, portfolio_id);

CREATE INDEX oki_day_components_instrument_fk_idx
  ON public.oki_day_components (instrument_id)
  WHERE instrument_id IS NOT NULL;

CREATE INDEX oki_day_components_bond_position_fk_idx
  ON public.oki_day_components (workspace_id, scope_id, bond_position_id)
  WHERE bond_position_id IS NOT NULL;

CREATE INDEX oki_day_components_account_fk_idx
  ON public.oki_day_components (workspace_id, scope_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE INDEX oki_day_components_cash_event_fk_idx
  ON public.oki_day_components (workspace_id, scope_id, cash_event_id)
  WHERE cash_event_id IS NOT NULL;

CREATE TRIGGER oki_day_components_account_portfolio_trg
  BEFORE INSERT ON public.oki_day_components
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_account_portfolio_match();

CREATE FUNCTION app_rls.enforce_oki_day_components_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'oki_day_components rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_day_components_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_day_components_append_only_trg
  BEFORE UPDATE OR DELETE ON public.oki_day_components
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_day_components_append_only();

SELECT app_rls.apply_domain_table_policies('public.oki_day_components'::regclass);
REVOKE ALL ON TABLE public.oki_day_components
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.oki_day_components
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.oki_day_components;
DROP POLICY rls_delete ON public.oki_day_components;

-- =============================================================================
-- 3. public.oki_days (append-only per-run daily OKI totals per portfolio & group)
-- =============================================================================

CREATE TABLE public.oki_days (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT oki_days_visibility_check CHECK (visibility IN ('private', 'shared')),
  run_id uuid NOT NULL,
  portfolio_id uuid NOT NULL,
  day date NOT NULL,
  oki_group text NOT NULL
    CONSTRAINT oki_days_group_check CHECK (
      oki_group IN ('savings', 'investment', 'non_exempt', 'unclassified')
    ),
  minor bigint NULL,
  source_day date NULL,
  missing_codes text[] NOT NULL DEFAULT '{}'::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT oki_days_revision_check CHECK (revision >= 1),

  CONSTRAINT oki_days_source_day_check CHECK (
    source_day IS NULL OR source_day <= day
  ),
  CONSTRAINT oki_days_outage_check CHECK (
    minor IS NOT NULL OR cardinality(missing_codes) > 0
  ),
  CONSTRAINT oki_days_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT oki_days_run_portfolio_day_group_unique
    UNIQUE (workspace_id, scope_id, run_id, portfolio_id, day, oki_group),
  CONSTRAINT oki_days_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT oki_days_run_fk
    FOREIGN KEY (workspace_id, scope_id, run_id)
    REFERENCES public.valuation_runs(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_days_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_days_oki_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, portfolio_id)
    REFERENCES public.oki_accounts(workspace_id, scope_id, portfolio_id)
    ON DELETE RESTRICT
);

CREATE INDEX oki_days_scope_fk_idx
  ON public.oki_days (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX oki_days_run_portfolio_day_idx
  ON public.oki_days (workspace_id, scope_id, run_id, portfolio_id, day ASC);

CREATE INDEX oki_days_portfolio_fk_idx
  ON public.oki_days (workspace_id, scope_id, owner_user_id, visibility, portfolio_id);

CREATE INDEX oki_days_portfolio_day_idx
  ON public.oki_days (workspace_id, scope_id, portfolio_id, day ASC, oki_group);

CREATE FUNCTION app_rls.enforce_oki_days_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'oki_days rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_days_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_days_append_only_trg
  BEFORE UPDATE OR DELETE ON public.oki_days
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_days_append_only();

SELECT app_rls.apply_domain_table_policies('public.oki_days'::regclass);
REVOKE ALL ON TABLE public.oki_days
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.oki_days
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.oki_days;
DROP POLICY rls_delete ON public.oki_days;
