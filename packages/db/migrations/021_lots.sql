-- 021_lots.sql: M3-03 deterministic FIFO recalculation runs, tax lots, and immutable historical lot match audit ledger.

-- =============================================================================
-- 1. public.lot_runs (per-portfolio recalculation generations & concurrency state)
-- =============================================================================

CREATE TABLE public.lot_runs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT lot_runs_visibility_check CHECK (visibility IN ('private', 'shared')),
  portfolio_id uuid NOT NULL,
  generation integer NOT NULL
    CONSTRAINT lot_runs_generation_check CHECK (generation >= 1),
  is_current boolean NOT NULL DEFAULT true,
  reason text NOT NULL DEFAULT 'initial'
    CONSTRAINT lot_runs_reason_check CHECK (
      reason IN (
        'initial',
        'trade_inserted',
        'backdated_trade',
        'supersede',
        'void',
        'fx_revision',
        'manual'
      )
    ),
  trigger_trade_id uuid NULL,
  calc_version text NOT NULL DEFAULT 'fifo.v1'
    CONSTRAINT lot_runs_calc_version_check CHECK (length(btrim(calc_version)) BETWEEN 1 AND 64),
  fx_pending_count integer NOT NULL DEFAULT 0
    CONSTRAINT lot_runs_fx_pending_count_check CHECK (fx_pending_count >= 0),
  event_count integer NOT NULL DEFAULT 0
    CONSTRAINT lot_runs_event_count_check CHECK (event_count >= 0),
  lot_count integer NOT NULL DEFAULT 0
    CONSTRAINT lot_runs_lot_count_check CHECK (lot_count >= 0),
  match_count integer NOT NULL DEFAULT 0
    CONSTRAINT lot_runs_match_count_check CHECK (match_count >= 0),
  superseded_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT lot_runs_revision_check CHECK (revision >= 1),
  CONSTRAINT lot_runs_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT lot_runs_ws_scope_port_id_unique
    UNIQUE (workspace_id, scope_id, portfolio_id, id),
  CONSTRAINT lot_runs_ws_scope_port_gen_unique
    UNIQUE (workspace_id, scope_id, portfolio_id, generation),
  CONSTRAINT lot_runs_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT lot_runs_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT lot_runs_trigger_trade_fk
    FOREIGN KEY (workspace_id, scope_id, trigger_trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX lot_runs_scope_fk_idx
  ON public.lot_runs (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX lot_runs_ws_scope_port_current_uidx
  ON public.lot_runs (workspace_id, scope_id, portfolio_id)
  WHERE is_current = true;

CREATE INDEX lot_runs_ws_scope_port_gen_idx
  ON public.lot_runs (workspace_id, scope_id, portfolio_id, generation DESC);

CREATE INDEX lot_runs_ws_scope_trigger_trade_idx
  ON public.lot_runs (workspace_id, scope_id, trigger_trade_id)
  WHERE trigger_trade_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_lot_run_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.generation IS DISTINCT FROM OLD.generation
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.trigger_trade_id IS DISTINCT FROM OLD.trigger_trade_id
     OR NEW.calc_version IS DISTINCT FROM OLD.calc_version
     OR NEW.fx_pending_count IS DISTINCT FROM OLD.fx_pending_count
     OR NEW.event_count IS DISTINCT FROM OLD.event_count
     OR NEW.lot_count IS DISTINCT FROM OLD.lot_count
     OR NEW.match_count IS DISTINCT FROM OLD.match_count
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Lot run historical metadata is immutable'
      USING ERRCODE = '22023';
  END IF;

  IF NOT OLD.is_current AND NEW.is_current THEN
    RAISE EXCEPTION 'Superseded lot run cannot be reactivated'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
    RAISE EXCEPTION 'Lot run superseded_at is immutable once set'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_lot_run_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER lot_runs_immutable_trg
  BEFORE UPDATE ON public.lot_runs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_lot_run_immutability();

SELECT app_rls.apply_domain_table_policies('public.lot_runs'::regclass);
REVOKE ALL ON TABLE public.lot_runs
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.lot_runs
  FROM tresorium_app, tresorium_worker;
GRANT UPDATE (is_current, superseded_at, revision)
  ON TABLE public.lot_runs
  TO tresorium_app, tresorium_worker;

-- =============================================================================
-- 2. public.lots (FIFO tax lots per portfolio, instrument, and recalculation run)
-- =============================================================================

CREATE TABLE public.lots (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT lots_visibility_check CHECK (visibility IN ('private', 'shared')),
  run_id uuid NOT NULL,
  recalc_generation integer NOT NULL
    CONSTRAINT lots_recalc_generation_check CHECK (recalc_generation >= 1),
  is_current boolean NOT NULL DEFAULT true,
  portfolio_id uuid NOT NULL,
  instrument_id uuid NOT NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  buy_trade_id uuid NOT NULL,
  lot_index integer NOT NULL DEFAULT 0
    CONSTRAINT lots_lot_index_check CHECK (lot_index >= 0),
  acquired_at timestamptz NOT NULL,
  acquired_sequence integer NOT NULL DEFAULT 0
    CONSTRAINT lots_acquired_sequence_check CHECK (acquired_sequence >= 0),
  tax_day date NOT NULL,
  original_qty_atoms numeric(78,0) NOT NULL
    CONSTRAINT lots_original_qty_atoms_check CHECK (original_qty_atoms > 0),
  basis_qty_atoms numeric(78,0) NOT NULL
    CONSTRAINT lots_basis_qty_atoms_check CHECK (basis_qty_atoms > 0),
  remaining_qty_atoms numeric(78,0) NOT NULL
    CONSTRAINT lots_remaining_qty_atoms_check CHECK (remaining_qty_atoms >= 0),
  qty_scale smallint NOT NULL
    CONSTRAINT lots_qty_scale_check CHECK (qty_scale BETWEEN 0 AND 18),
  buy_gross_pln bigint NOT NULL
    CONSTRAINT lots_buy_gross_pln_check CHECK (buy_gross_pln >= 0),
  buy_fee_pln bigint NOT NULL DEFAULT 0
    CONSTRAINT lots_buy_fee_pln_check CHECK (buy_fee_pln >= 0),
  cost_basis_pln bigint NOT NULL
    CONSTRAINT lots_cost_basis_pln_check CHECK (
      cost_basis_pln >= 0 AND cost_basis_pln = buy_gross_pln + buy_fee_pln
    ),
  basis_cost_pln bigint NOT NULL
    CONSTRAINT lots_basis_cost_pln_check CHECK (basis_cost_pln >= 0),
  remaining_cost_basis_pln bigint NOT NULL
    CONSTRAINT lots_remaining_cost_basis_pln_check CHECK (remaining_cost_basis_pln >= 0),
  gross_fx_table_number text NULL
    CONSTRAINT lots_gross_fx_table_check CHECK (
      gross_fx_table_number IS NULL OR length(btrim(gross_fx_table_number)) BETWEEN 1 AND 64
    ),
  gross_fx_effective_day date NULL,
  gross_fx_rate_n numeric(78,0) NULL,
  gross_fx_rate_d numeric(78,0) NULL,
  fee_fx_table_number text NULL
    CONSTRAINT lots_fee_fx_table_check CHECK (
      fee_fx_table_number IS NULL OR length(btrim(fee_fx_table_number)) BETWEEN 1 AND 64
    ),
  fee_fx_effective_day date NULL,
  fee_fx_rate_n numeric(78,0) NULL,
  fee_fx_rate_d numeric(78,0) NULL,
  calc_version text NOT NULL DEFAULT 'fifo.v1'
    CONSTRAINT lots_calc_version_check CHECK (length(btrim(calc_version)) BETWEEN 1 AND 64),
  fx_pending boolean NOT NULL DEFAULT false,
  superseded_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT lots_revision_check CHECK (revision >= 1),
  CONSTRAINT lots_gross_fx_rate_check CHECK (
    (gross_fx_rate_n IS NULL AND gross_fx_rate_d IS NULL)
    OR (gross_fx_rate_n IS NOT NULL AND gross_fx_rate_d IS NOT NULL AND gross_fx_rate_n > 0 AND gross_fx_rate_d > 0)
  ),
  CONSTRAINT lots_fee_fx_rate_check CHECK (
    (fee_fx_rate_n IS NULL AND fee_fx_rate_d IS NULL)
    OR (fee_fx_rate_n IS NOT NULL AND fee_fx_rate_d IS NOT NULL AND fee_fx_rate_n > 0 AND fee_fx_rate_d > 0)
  ),
  CONSTRAINT lots_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT lots_ws_scope_port_run_id_unique
    UNIQUE (workspace_id, scope_id, portfolio_id, run_id, id),
  CONSTRAINT lots_ws_scope_run_buy_idx_unique
    UNIQUE (workspace_id, scope_id, run_id, buy_trade_id, lot_index),
  CONSTRAINT lots_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT lots_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT lots_run_fk
    FOREIGN KEY (workspace_id, scope_id, portfolio_id, run_id)
    REFERENCES public.lot_runs(workspace_id, scope_id, portfolio_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT lots_buy_trade_fk
    FOREIGN KEY (workspace_id, scope_id, buy_trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX lots_scope_fk_idx
  ON public.lots (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX lots_ws_scope_run_idx
  ON public.lots (workspace_id, scope_id, run_id);

CREATE INDEX lots_ws_scope_port_inst_current_idx
  ON public.lots (workspace_id, scope_id, portfolio_id, instrument_id, acquired_at ASC, acquired_sequence ASC, buy_trade_id ASC)
  WHERE is_current = true;

CREATE UNIQUE INDEX lots_ws_scope_port_buy_current_uidx
  ON public.lots (workspace_id, scope_id, portfolio_id, buy_trade_id, lot_index)
  WHERE is_current = true;

CREATE INDEX lots_ws_scope_buy_trade_idx
  ON public.lots (workspace_id, scope_id, buy_trade_id);

CREATE INDEX lots_instrument_idx
  ON public.lots (instrument_id);

CREATE FUNCTION app_rls.enforce_lot_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.recalc_generation IS DISTINCT FROM OLD.recalc_generation
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.instrument_id IS DISTINCT FROM OLD.instrument_id
     OR NEW.buy_trade_id IS DISTINCT FROM OLD.buy_trade_id
     OR NEW.lot_index IS DISTINCT FROM OLD.lot_index
     OR NEW.acquired_at IS DISTINCT FROM OLD.acquired_at
     OR NEW.acquired_sequence IS DISTINCT FROM OLD.acquired_sequence
     OR NEW.tax_day IS DISTINCT FROM OLD.tax_day
     OR NEW.original_qty_atoms IS DISTINCT FROM OLD.original_qty_atoms
     OR NEW.basis_qty_atoms IS DISTINCT FROM OLD.basis_qty_atoms
     OR NEW.remaining_qty_atoms IS DISTINCT FROM OLD.remaining_qty_atoms
     OR NEW.qty_scale IS DISTINCT FROM OLD.qty_scale
     OR NEW.buy_gross_pln IS DISTINCT FROM OLD.buy_gross_pln
     OR NEW.buy_fee_pln IS DISTINCT FROM OLD.buy_fee_pln
     OR NEW.cost_basis_pln IS DISTINCT FROM OLD.cost_basis_pln
     OR NEW.basis_cost_pln IS DISTINCT FROM OLD.basis_cost_pln
     OR NEW.remaining_cost_basis_pln IS DISTINCT FROM OLD.remaining_cost_basis_pln
     OR NEW.gross_fx_table_number IS DISTINCT FROM OLD.gross_fx_table_number
     OR NEW.gross_fx_effective_day IS DISTINCT FROM OLD.gross_fx_effective_day
     OR NEW.gross_fx_rate_n IS DISTINCT FROM OLD.gross_fx_rate_n
     OR NEW.gross_fx_rate_d IS DISTINCT FROM OLD.gross_fx_rate_d
     OR NEW.fee_fx_table_number IS DISTINCT FROM OLD.fee_fx_table_number
     OR NEW.fee_fx_effective_day IS DISTINCT FROM OLD.fee_fx_effective_day
     OR NEW.fee_fx_rate_n IS DISTINCT FROM OLD.fee_fx_rate_n
     OR NEW.fee_fx_rate_d IS DISTINCT FROM OLD.fee_fx_rate_d
     OR NEW.calc_version IS DISTINCT FROM OLD.calc_version
     OR NEW.fx_pending IS DISTINCT FROM OLD.fx_pending
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Recorded lot cost basis and acquisition fields are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF NOT OLD.is_current AND NEW.is_current THEN
    RAISE EXCEPTION 'Superseded lot cannot be reactivated'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
    RAISE EXCEPTION 'Lot superseded_at is immutable once set'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_lot_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER lots_immutable_trg
  BEFORE UPDATE ON public.lots
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_lot_immutability();

SELECT app_rls.apply_domain_table_policies('public.lots'::regclass);
REVOKE ALL ON TABLE public.lots
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.lots
  FROM tresorium_app, tresorium_worker;
GRANT UPDATE (is_current, superseded_at, revision)
  ON TABLE public.lots
  TO tresorium_app, tresorium_worker;

-- =============================================================================
-- 3. public.lot_matches (FIFO consumption & cash-in-lieu match history)
-- =============================================================================

CREATE TABLE public.lot_matches (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT lot_matches_visibility_check CHECK (visibility IN ('private', 'shared')),
  run_id uuid NOT NULL,
  recalc_generation integer NOT NULL
    CONSTRAINT lot_matches_recalc_generation_check CHECK (recalc_generation >= 1),
  is_current boolean NOT NULL DEFAULT true,
  portfolio_id uuid NOT NULL,
  instrument_id uuid NOT NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  lot_id uuid NOT NULL,
  buy_trade_id uuid NOT NULL,
  sell_trade_id uuid NOT NULL,
  match_kind text NOT NULL DEFAULT 'sell'
    CONSTRAINT lot_matches_kind_check CHECK (match_kind IN ('sell', 'cash_in_lieu')),
  match_index integer NOT NULL
    CONSTRAINT lot_matches_match_index_check CHECK (match_index >= 0),
  acquired_at timestamptz NOT NULL,
  acquired_tax_day date NOT NULL,
  disposed_at timestamptz NOT NULL,
  disposed_tax_day date NOT NULL,
  matched_qty_atoms numeric(78,0) NOT NULL
    CONSTRAINT lot_matches_matched_qty_atoms_check CHECK (matched_qty_atoms >= 0),
  qty_scale smallint NOT NULL
    CONSTRAINT lot_matches_qty_scale_check CHECK (qty_scale BETWEEN 0 AND 18),
  fractional_num numeric(78,0) NULL,
  fractional_den numeric(78,0) NULL,
  cost_basis_pln bigint NOT NULL
    CONSTRAINT lot_matches_cost_basis_pln_check CHECK (cost_basis_pln >= 0),
  gross_proceeds_pln bigint NOT NULL
    CONSTRAINT lot_matches_gross_proceeds_pln_check CHECK (gross_proceeds_pln >= 0),
  sell_fee_pln bigint NOT NULL DEFAULT 0
    CONSTRAINT lot_matches_sell_fee_pln_check CHECK (sell_fee_pln >= 0),
  net_proceeds_pln bigint NOT NULL,
  realized_gain_pln bigint NOT NULL,
  gross_fx_table_number text NULL
    CONSTRAINT lot_matches_gross_fx_table_check CHECK (
      gross_fx_table_number IS NULL OR length(btrim(gross_fx_table_number)) BETWEEN 1 AND 64
    ),
  gross_fx_effective_day date NULL,
  gross_fx_rate_n numeric(78,0) NULL,
  gross_fx_rate_d numeric(78,0) NULL,
  fee_fx_table_number text NULL
    CONSTRAINT lot_matches_fee_fx_table_check CHECK (
      fee_fx_table_number IS NULL OR length(btrim(fee_fx_table_number)) BETWEEN 1 AND 64
    ),
  fee_fx_effective_day date NULL,
  fee_fx_rate_n numeric(78,0) NULL,
  fee_fx_rate_d numeric(78,0) NULL,
  calc_version text NOT NULL DEFAULT 'fifo.v1'
    CONSTRAINT lot_matches_calc_version_check CHECK (length(btrim(calc_version)) BETWEEN 1 AND 64),
  fx_pending boolean NOT NULL DEFAULT false,
  superseded_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT lot_matches_revision_check CHECK (revision >= 1),
  CONSTRAINT lot_matches_net_consistency_check CHECK (
    net_proceeds_pln = gross_proceeds_pln - sell_fee_pln
  ),
  CONSTRAINT lot_matches_gain_consistency_check CHECK (
    realized_gain_pln = net_proceeds_pln - cost_basis_pln
  ),
  CONSTRAINT lot_matches_kind_qty_check CHECK (
    (
      match_kind = 'sell'
      AND matched_qty_atoms > 0
      AND fractional_num IS NULL
      AND fractional_den IS NULL
    )
    OR (
      match_kind = 'cash_in_lieu'
      AND matched_qty_atoms = 0
      AND fractional_num IS NOT NULL
      AND fractional_den IS NOT NULL
      AND fractional_num > 0
      AND fractional_den > 0
    )
  ),
  CONSTRAINT lot_matches_gross_fx_rate_check CHECK (
    (gross_fx_rate_n IS NULL AND gross_fx_rate_d IS NULL)
    OR (gross_fx_rate_n IS NOT NULL AND gross_fx_rate_d IS NOT NULL AND gross_fx_rate_n > 0 AND gross_fx_rate_d > 0)
  ),
  CONSTRAINT lot_matches_fee_fx_rate_check CHECK (
    (fee_fx_rate_n IS NULL AND fee_fx_rate_d IS NULL)
    OR (fee_fx_rate_n IS NOT NULL AND fee_fx_rate_d IS NOT NULL AND fee_fx_rate_n > 0 AND fee_fx_rate_d > 0)
  ),
  CONSTRAINT lot_matches_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT lot_matches_ws_scope_run_match_idx_unique
    UNIQUE (workspace_id, scope_id, run_id, match_index),
  CONSTRAINT lot_matches_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT lot_matches_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT lot_matches_run_fk
    FOREIGN KEY (workspace_id, scope_id, portfolio_id, run_id)
    REFERENCES public.lot_runs(workspace_id, scope_id, portfolio_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT lot_matches_lot_fk
    FOREIGN KEY (workspace_id, scope_id, portfolio_id, run_id, lot_id)
    REFERENCES public.lots(workspace_id, scope_id, portfolio_id, run_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT lot_matches_buy_trade_fk
    FOREIGN KEY (workspace_id, scope_id, buy_trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT lot_matches_sell_trade_fk
    FOREIGN KEY (workspace_id, scope_id, sell_trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX lot_matches_scope_fk_idx
  ON public.lot_matches (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX lot_matches_ws_scope_run_idx
  ON public.lot_matches (workspace_id, scope_id, run_id, match_index ASC);

CREATE INDEX lot_matches_ws_scope_port_current_idx
  ON public.lot_matches (workspace_id, scope_id, portfolio_id, disposed_tax_day ASC, match_index ASC)
  WHERE is_current = true;

CREATE INDEX lot_matches_ws_scope_port_history_idx
  ON public.lot_matches (workspace_id, scope_id, portfolio_id, recalc_generation ASC, match_index ASC);

CREATE INDEX lot_matches_ws_scope_lot_idx
  ON public.lot_matches (workspace_id, scope_id, lot_id);

CREATE INDEX lot_matches_ws_scope_buy_trade_idx
  ON public.lot_matches (workspace_id, scope_id, buy_trade_id);

CREATE INDEX lot_matches_ws_scope_sell_trade_idx
  ON public.lot_matches (workspace_id, scope_id, sell_trade_id);

CREATE INDEX lot_matches_instrument_idx
  ON public.lot_matches (instrument_id);

CREATE FUNCTION app_rls.enforce_lot_match_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.recalc_generation IS DISTINCT FROM OLD.recalc_generation
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.instrument_id IS DISTINCT FROM OLD.instrument_id
     OR NEW.lot_id IS DISTINCT FROM OLD.lot_id
     OR NEW.buy_trade_id IS DISTINCT FROM OLD.buy_trade_id
     OR NEW.sell_trade_id IS DISTINCT FROM OLD.sell_trade_id
     OR NEW.match_kind IS DISTINCT FROM OLD.match_kind
     OR NEW.match_index IS DISTINCT FROM OLD.match_index
     OR NEW.acquired_at IS DISTINCT FROM OLD.acquired_at
     OR NEW.acquired_tax_day IS DISTINCT FROM OLD.acquired_tax_day
     OR NEW.disposed_at IS DISTINCT FROM OLD.disposed_at
     OR NEW.disposed_tax_day IS DISTINCT FROM OLD.disposed_tax_day
     OR NEW.matched_qty_atoms IS DISTINCT FROM OLD.matched_qty_atoms
     OR NEW.qty_scale IS DISTINCT FROM OLD.qty_scale
     OR NEW.fractional_num IS DISTINCT FROM OLD.fractional_num
     OR NEW.fractional_den IS DISTINCT FROM OLD.fractional_den
     OR NEW.cost_basis_pln IS DISTINCT FROM OLD.cost_basis_pln
     OR NEW.gross_proceeds_pln IS DISTINCT FROM OLD.gross_proceeds_pln
     OR NEW.sell_fee_pln IS DISTINCT FROM OLD.sell_fee_pln
     OR NEW.net_proceeds_pln IS DISTINCT FROM OLD.net_proceeds_pln
     OR NEW.realized_gain_pln IS DISTINCT FROM OLD.realized_gain_pln
     OR NEW.gross_fx_table_number IS DISTINCT FROM OLD.gross_fx_table_number
     OR NEW.gross_fx_effective_day IS DISTINCT FROM OLD.gross_fx_effective_day
     OR NEW.gross_fx_rate_n IS DISTINCT FROM OLD.gross_fx_rate_n
     OR NEW.gross_fx_rate_d IS DISTINCT FROM OLD.gross_fx_rate_d
     OR NEW.fee_fx_table_number IS DISTINCT FROM OLD.fee_fx_table_number
     OR NEW.fee_fx_effective_day IS DISTINCT FROM OLD.fee_fx_effective_day
     OR NEW.fee_fx_rate_n IS DISTINCT FROM OLD.fee_fx_rate_n
     OR NEW.fee_fx_rate_d IS DISTINCT FROM OLD.fee_fx_rate_d
     OR NEW.calc_version IS DISTINCT FROM OLD.calc_version
     OR NEW.fx_pending IS DISTINCT FROM OLD.fx_pending
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Recorded lot match values are immutable; create a new recalculation generation instead'
      USING ERRCODE = '22023';
  END IF;

  IF NOT OLD.is_current AND NEW.is_current THEN
    RAISE EXCEPTION 'Superseded lot match cannot be reactivated'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
    RAISE EXCEPTION 'Lot match superseded_at is immutable once set'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_lot_match_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER lot_matches_immutable_trg
  BEFORE UPDATE ON public.lot_matches
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_lot_match_immutability();

SELECT app_rls.apply_domain_table_policies('public.lot_matches'::regclass);
REVOKE ALL ON TABLE public.lot_matches
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.lot_matches
  FROM tresorium_app, tresorium_worker;
GRANT UPDATE (is_current, superseded_at, revision)
  ON TABLE public.lot_matches
  TO tresorium_app, tresorium_worker;
