-- 008_fx.sql: Tenant-scoped immutable FX snapshots, composite FK from transactions, and shared public market quote cache & backfill gap queue.

-- 1. public.fx_snapshots (tenant-scoped, immutable frozen FX records)
CREATE TABLE public.fx_snapshots (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT fx_snapshots_visibility_check CHECK (visibility IN ('private', 'shared')),
  source text NOT NULL
    CONSTRAINT fx_snapshots_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  table_number text NULL
    CONSTRAINT fx_snapshots_table_number_check CHECK (
      table_number IS NULL OR length(btrim(table_number)) BETWEEN 1 AND 64
    ),
  effective_day date NOT NULL,
  requested_day date NOT NULL,
  mode text NOT NULL
    CONSTRAINT fx_snapshots_mode_check CHECK (mode IN ('ledger', 'tax', 'live')),
  basis text NOT NULL
    CONSTRAINT fx_snapshots_basis_check CHECK (basis IN ('raw', 'adjusted', 'fixing')),
  from_currency text NOT NULL
    CONSTRAINT fx_snapshots_from_currency_check CHECK (from_currency ~ '^[A-Z]{3}$'),
  to_currency text NOT NULL
    CONSTRAINT fx_snapshots_to_currency_check CHECK (to_currency ~ '^[A-Z]{3}$'),
  rate_n numeric(78,0) NOT NULL
    CONSTRAINT fx_snapshots_rate_n_check CHECK (rate_n > 0),
  rate_d numeric(78,0) NOT NULL
    CONSTRAINT fx_snapshots_rate_d_check CHECK (rate_d > 0),
  source_minor bigint NOT NULL,
  base_minor bigint NOT NULL,
  quoted_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT fx_snapshots_revision_check CHECK (revision >= 1),
  CONSTRAINT fx_snapshots_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT fx_snapshots_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX fx_snapshots_scope_fk_idx
  ON public.fx_snapshots (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX fx_snapshots_ws_scope_requested_idx
  ON public.fx_snapshots (workspace_id, scope_id, requested_day DESC, id);

-- Enforce immutability of frozen FX snapshot fields
CREATE FUNCTION app_rls.enforce_fx_snapshot_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.table_number IS DISTINCT FROM OLD.table_number
     OR NEW.effective_day IS DISTINCT FROM OLD.effective_day
     OR NEW.requested_day IS DISTINCT FROM OLD.requested_day
     OR NEW.mode IS DISTINCT FROM OLD.mode
     OR NEW.basis IS DISTINCT FROM OLD.basis
     OR NEW.from_currency IS DISTINCT FROM OLD.from_currency
     OR NEW.to_currency IS DISTINCT FROM OLD.to_currency
     OR NEW.rate_n IS DISTINCT FROM OLD.rate_n
     OR NEW.rate_d IS DISTINCT FROM OLD.rate_d
     OR NEW.source_minor IS DISTINCT FROM OLD.source_minor
     OR NEW.base_minor IS DISTINCT FROM OLD.base_minor
     OR NEW.quoted_at IS DISTINCT FROM OLD.quoted_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Frozen FX snapshot fields are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_fx_snapshot_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER fx_snapshots_immutable_fields_trg
  BEFORE UPDATE ON public.fx_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_fx_snapshot_immutability();

SELECT app_rls.apply_domain_table_policies('public.fx_snapshots'::regclass);
REVOKE ALL ON TABLE public.fx_snapshots FROM tresorium_auth, tresorium_audit;

-- Wire composite FK from public.transactions to public.fx_snapshots (same workspace & scope)
ALTER TABLE public.transactions
  ADD CONSTRAINT transactions_fx_snapshot_fk
    FOREIGN KEY (workspace_id, scope_id, fx_snapshot_id)
    REFERENCES public.fx_snapshots(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX transactions_ws_scope_fx_snapshot_idx
  ON public.transactions (workspace_id, scope_id, fx_snapshot_id)
  WHERE fx_snapshot_id IS NOT NULL;

-- 2. public.market_quotes (shared public market cache, zero user/workspace IDs)
CREATE TABLE public.market_quotes (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  source text NOT NULL
    CONSTRAINT market_quotes_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  table_number text NULL
    CONSTRAINT market_quotes_table_number_check CHECK (
      table_number IS NULL OR length(btrim(table_number)) BETWEEN 1 AND 64
    ),
  instrument text NOT NULL
    CONSTRAINT market_quotes_instrument_check CHECK (length(btrim(instrument)) BETWEEN 1 AND 64),
  currency text NOT NULL
    CONSTRAINT market_quotes_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  effective_day date NOT NULL,
  quoted_at timestamptz NOT NULL,
  basis text NOT NULL
    CONSTRAINT market_quotes_basis_check CHECK (basis IN ('raw', 'adjusted', 'fixing')),
  value_n numeric(78,0) NOT NULL
    CONSTRAINT market_quotes_value_n_check CHECK (value_n > 0),
  value_d numeric(78,0) NOT NULL
    CONSTRAINT market_quotes_value_d_check CHECK (value_d > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT market_quotes_source_inst_ccy_day_basis_unique
    UNIQUE (source, instrument, currency, effective_day, basis)
);

CREATE INDEX market_quotes_inst_ccy_day_desc_idx
  ON public.market_quotes (instrument, currency, effective_day DESC);

ALTER TABLE public.market_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_quotes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.market_quotes
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT ON TABLE public.market_quotes TO tresorium_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.market_quotes TO tresorium_worker;

CREATE POLICY market_quotes_select_policy ON public.market_quotes
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY market_quotes_insert_policy ON public.market_quotes
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_worker
  WITH CHECK (true);

CREATE POLICY market_quotes_update_policy ON public.market_quotes
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (true)
  WITH CHECK (true);

-- 3. public.market_gaps (shared public missing-data backfill queue, zero user/workspace IDs)
CREATE TABLE public.market_gaps (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  source text NOT NULL
    CONSTRAINT market_gaps_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  from_currency text NOT NULL
    CONSTRAINT market_gaps_from_currency_check CHECK (from_currency ~ '^[A-Z]{3}$'),
  to_currency text NOT NULL
    CONSTRAINT market_gaps_to_currency_check CHECK (to_currency ~ '^[A-Z]{3}$'),
  requested_day date NOT NULL,
  mode text NOT NULL
    CONSTRAINT market_gaps_mode_check CHECK (mode IN ('ledger', 'tax', 'live')),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT market_gaps_status_check CHECK (status IN ('pending', 'resolved')),
  attempts integer NOT NULL DEFAULT 1
    CONSTRAINT market_gaps_attempts_check CHECK (attempts >= 1),
  last_error text NULL
    CONSTRAINT market_gaps_last_error_check CHECK (
      last_error IS NULL OR length(last_error) <= 512
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT market_gaps_distinct_currencies_check
    CHECK (from_currency <> to_currency),
  CONSTRAINT market_gaps_source_pair_day_mode_unique
    UNIQUE (source, from_currency, to_currency, requested_day, mode)
);

CREATE INDEX market_gaps_pending_lookup_idx
  ON public.market_gaps (status, requested_day DESC)
  WHERE status = 'pending';

ALTER TABLE public.market_gaps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_gaps FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.market_gaps
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT, INSERT, UPDATE ON TABLE public.market_gaps TO tresorium_app, tresorium_worker;

CREATE POLICY market_gaps_select_policy ON public.market_gaps
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY market_gaps_insert_policy ON public.market_gaps
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (true);

CREATE POLICY market_gaps_update_policy ON public.market_gaps
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (true)
  WITH CHECK (true);
