-- 027_wealth.sql: M3-11 deterministic multi-year daily net-worth valuation runs
-- and generation-versioned daily snapshots with nullable observed crypto wallet
-- history (never backdated), strict RLS isolation, and atomic publish semantics.

-- =============================================================================
-- 1. public.valuation_runs (per-scope generation-versioned backfill runs)
-- =============================================================================

CREATE TABLE public.valuation_runs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT valuation_runs_visibility_check CHECK (visibility IN ('private', 'shared')),
  generation bigint NOT NULL
    CONSTRAINT valuation_runs_generation_check CHECK (generation >= 1),
  state text NOT NULL
    CONSTRAINT valuation_runs_state_check CHECK (
      state IN ('pending', 'running', 'ready', 'published', 'superseded', 'failed', 'aborted')
    ),
  base_currency text NOT NULL
    CONSTRAINT valuation_runs_base_currency_check CHECK (base_currency ~ '^[A-Z]{3}$'),
  from_day date NOT NULL,
  to_day date NOT NULL
    CONSTRAINT valuation_runs_day_range_check CHECK (to_day >= from_day),
  earliest_dirty_day date NULL,
  source_revision text NOT NULL
    CONSTRAINT valuation_runs_source_revision_check CHECK (
      length(btrim(source_revision)) BETWEEN 1 AND 128
    ),
  membership_epoch bigint NOT NULL
    CONSTRAINT valuation_runs_membership_epoch_check CHECK (membership_epoch >= 1),
  missing_count integer NOT NULL DEFAULT 0
    CONSTRAINT valuation_runs_missing_count_check CHECK (missing_count >= 0),
  missing_summary jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT valuation_runs_missing_summary_check CHECK (jsonb_typeof(missing_summary) = 'array'),
  is_active boolean NOT NULL DEFAULT false,
  published_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT valuation_runs_revision_check CHECK (revision >= 1),
  CONSTRAINT valuation_runs_active_state_check CHECK (
    NOT is_active OR (state = 'published' AND published_at IS NOT NULL)
  ),
  CONSTRAINT valuation_runs_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT valuation_runs_ws_scope_ccy_gen_unique
    UNIQUE (workspace_id, scope_id, base_currency, generation),
  CONSTRAINT valuation_runs_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX valuation_runs_scope_fk_idx
  ON public.valuation_runs (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX valuation_runs_ws_scope_ccy_active_uidx
  ON public.valuation_runs (workspace_id, scope_id, base_currency)
  WHERE is_active = true;

CREATE INDEX valuation_runs_ws_scope_ccy_gen_idx
  ON public.valuation_runs (workspace_id, scope_id, base_currency, generation DESC);

CREATE FUNCTION app_rls.enforce_valuation_run_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.generation IS DISTINCT FROM OLD.generation
     OR NEW.base_currency IS DISTINCT FROM OLD.base_currency
     OR NEW.from_day IS DISTINCT FROM OLD.from_day
     OR NEW.to_day IS DISTINCT FROM OLD.to_day
     OR NEW.earliest_dirty_day IS DISTINCT FROM OLD.earliest_dirty_day
     OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
     OR NEW.membership_epoch IS DISTINCT FROM OLD.membership_epoch
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Valuation run identity, bounds, source_revision, and membership_epoch are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.state IN ('superseded', 'failed', 'aborted') AND (NEW.is_active OR NEW.state = 'published') THEN
    RAISE EXCEPTION 'Terminal valuation run cannot be published or activated'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'Valuation run published_at is immutable once set'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_valuation_run_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER valuation_runs_immutable_trg
  BEFORE UPDATE ON public.valuation_runs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_valuation_run_immutability();

SELECT app_rls.apply_domain_table_policies('public.valuation_runs'::regclass);
REVOKE ALL ON TABLE public.valuation_runs
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.valuation_runs
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 2. public.wealth_days (immutable generation-versioned daily net-worth ledger)
-- =============================================================================

CREATE TABLE public.wealth_days (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT wealth_days_visibility_check CHECK (visibility IN ('private', 'shared')),
  run_id uuid NOT NULL,
  generation bigint NOT NULL
    CONSTRAINT wealth_days_generation_check CHECK (generation >= 1),
  day date NOT NULL,
  base_currency text NOT NULL
    CONSTRAINT wealth_days_base_currency_check CHECK (base_currency ~ '^[A-Z]{3}$'),
  cash_minor bigint NOT NULL,
  broker_minor bigint NOT NULL,
  wallet_minor bigint NULL,
  manual_crypto_minor bigint NOT NULL DEFAULT 0,
  metals_minor bigint NOT NULL,
  property_minor bigint NOT NULL,
  bonds_minor bigint NOT NULL DEFAULT 0,
  loans_minor bigint NOT NULL,
  assets_minor bigint NOT NULL,
  liabilities_minor bigint NOT NULL,
  total_minor bigint NOT NULL,
  is_complete boolean NOT NULL,
  missing jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT wealth_days_missing_check CHECK (jsonb_typeof(missing) = 'array'),
  source_revision text NOT NULL
    CONSTRAINT wealth_days_source_revision_check CHECK (
      length(btrim(source_revision)) BETWEEN 1 AND 128
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT wealth_days_revision_check CHECK (revision >= 1),
  CONSTRAINT wealth_days_total_balance_check CHECK (
    total_minor = assets_minor - liabilities_minor
  ),
  CONSTRAINT wealth_days_assets_sum_check CHECK (
    assets_minor = cash_minor + broker_minor + COALESCE(wallet_minor, 0) + manual_crypto_minor + metals_minor + property_minor + bonds_minor
  ),
  CONSTRAINT wealth_days_liabilities_loans_check CHECK (
    liabilities_minor = loans_minor
  ),
  CONSTRAINT wealth_days_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT wealth_days_ws_scope_ccy_gen_day_unique
    UNIQUE (workspace_id, scope_id, base_currency, generation, day),
  CONSTRAINT wealth_days_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT wealth_days_run_fk
    FOREIGN KEY (workspace_id, scope_id, run_id)
    REFERENCES public.valuation_runs(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX wealth_days_scope_fk_idx
  ON public.wealth_days (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX wealth_days_ws_scope_run_day_idx
  ON public.wealth_days (workspace_id, scope_id, run_id, day ASC);

CREATE INDEX wealth_days_ws_scope_ccy_gen_day_idx
  ON public.wealth_days (workspace_id, scope_id, base_currency, generation, day ASC);

CREATE FUNCTION app_rls.enforce_wealth_day_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'wealth_days rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_wealth_day_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER wealth_days_append_only_trg
  BEFORE UPDATE OR DELETE ON public.wealth_days
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_wealth_day_append_only();

SELECT app_rls.apply_domain_table_policies('public.wealth_days'::regclass);
REVOKE ALL ON TABLE public.wealth_days
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.wealth_days
  FROM tresorium_app, tresorium_worker;
