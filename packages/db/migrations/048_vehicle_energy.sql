-- 048_vehicle_energy.sql: Vehicle refueling & purchased EV energy log (M3v2-28)
--
-- Changes:
--   1. public.vehicle_energy          - Ledger-linked fuel & EV charging entries with odometer readings
--   2. Partial unique indexes         - Unique per (workspace, scope, transaction, [split], carrier)
--   3. Deferred constraint triggers   - Enforce vehicle-only property, ownership window [acquired_on, disposed_on],
--                                       currency match with linked transaction, and matching asset_cost_parts link
--                                       (also guarding updates/deletes on asset_cost_parts, properties, transactions)
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes, properties, transactions, and splits (ON DELETE RESTRICT).
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Exact 37-currency whitelist matching @tresorium/core SUPPORTED_CURRENCIES.
-- - Deterministic lock ordering: transactions FOR SHARE -> properties FOR SHARE.

-- =============================================================================
-- 1. public.vehicle_energy
-- =============================================================================

CREATE TABLE public.vehicle_energy (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT vehicle_energy_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  day date NOT NULL,
  odometer_km bigint NOT NULL
    CONSTRAINT vehicle_energy_odometer_km_check CHECK (odometer_km >= 0),
  carrier text NOT NULL
    CONSTRAINT vehicle_energy_carrier_check CHECK (carrier IN ('fuel', 'electric')),
  quantity_atoms numeric(78, 0) NOT NULL
    CONSTRAINT vehicle_energy_quantity_atoms_check CHECK (quantity_atoms > 0 AND scale(quantity_atoms) = 0),
  quantity_scale integer NOT NULL
    CONSTRAINT vehicle_energy_quantity_scale_check CHECK (quantity_scale BETWEEN 0 AND 9),
  full_fill boolean NOT NULL DEFAULT false,
  meter_reset boolean NOT NULL DEFAULT false,
  transaction_id uuid NOT NULL,
  split_id uuid NULL,
  cost_minor bigint NOT NULL
    CONSTRAINT vehicle_energy_cost_minor_check CHECK (cost_minor > 0),
  currency text NOT NULL
    CONSTRAINT vehicle_energy_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT vehicle_energy_revision_check CHECK (revision >= 1),

  CONSTRAINT vehicle_energy_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT vehicle_energy_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT vehicle_energy_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT vehicle_energy_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT vehicle_energy_split_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, transaction_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX vehicle_energy_scope_fk_idx
  ON public.vehicle_energy (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX vehicle_energy_ws_scope_asset_carrier_day_idx
  ON public.vehicle_energy (workspace_id, scope_id, asset_id, carrier, day ASC, created_at ASC, id ASC);

CREATE INDEX vehicle_energy_ws_scope_tx_idx
  ON public.vehicle_energy (workspace_id, scope_id, transaction_id, split_id);

CREATE INDEX vehicle_energy_ws_scope_split_idx
  ON public.vehicle_energy (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

CREATE UNIQUE INDEX vehicle_energy_ws_scope_tx_carrier_whole_uidx
  ON public.vehicle_energy (workspace_id, scope_id, transaction_id, carrier)
  WHERE split_id IS NULL;

CREATE UNIQUE INDEX vehicle_energy_ws_scope_tx_split_carrier_uidx
  ON public.vehicle_energy (workspace_id, scope_id, transaction_id, split_id, carrier)
  WHERE split_id IS NOT NULL;

-- =============================================================================
-- 2. Immutability, lock ordering, and deferred cross-table invariant triggers
-- =============================================================================

CREATE FUNCTION app_rls.enforce_vehicle_energy_immutability()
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
     OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Vehicle energy identity, scope, asset_id, transaction_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_vehicle_energy_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.lock_vehicle_energy_parents()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_transaction_id uuid;
  v_asset_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_workspace_id := OLD.workspace_id;
    v_scope_id := OLD.scope_id;
    v_transaction_id := OLD.transaction_id;
    v_asset_id := OLD.asset_id;
  ELSE
    v_workspace_id := NEW.workspace_id;
    v_scope_id := NEW.scope_id;
    v_transaction_id := NEW.transaction_id;
    v_asset_id := NEW.asset_id;
  END IF;

  -- Canonical lock order: transactions -> properties (matches linkAssetParts)
  PERFORM 1
  FROM public.transactions AS t
  WHERE t.workspace_id = v_workspace_id
    AND t.scope_id = v_scope_id
    AND t.id = v_transaction_id
  FOR SHARE;

  PERFORM 1
  FROM public.properties AS p
  WHERE p.workspace_id = v_workspace_id
    AND p.scope_id = v_scope_id
    AND p.id = v_asset_id
  FOR SHARE;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_vehicle_energy_parents()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_vehicle_energy_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ve record;
  v_prop_kind text;
  v_prop_acquired_on date;
  v_prop_disposed_on date;
  v_tx_status text;
  v_tx_voided_at timestamptz;
  v_tx_posting_kind text;
  v_tx_currency text;
  v_expected_kind text;
  v_part_count bigint;
  v_part_sum numeric(78, 0);
  v_workspace_id uuid;
  v_scope_id uuid;
  v_transaction_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'vehicle_energy' THEN
    SELECT
      ve.workspace_id,
      ve.scope_id,
      ve.asset_id,
      ve.day,
      ve.carrier,
      ve.transaction_id,
      ve.split_id,
      ve.cost_minor,
      ve.currency
      INTO v_ve
    FROM public.vehicle_energy AS ve
    WHERE ve.workspace_id = NEW.workspace_id
      AND ve.scope_id = NEW.scope_id
      AND ve.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT p.asset_kind, p.acquired_on, p.disposed_on
      INTO v_prop_kind, v_prop_acquired_on, v_prop_disposed_on
    FROM public.properties AS p
    WHERE p.workspace_id = v_ve.workspace_id
      AND p.scope_id = v_ve.scope_id
      AND p.id = v_ve.asset_id;

    IF NOT FOUND OR v_prop_kind <> 'vehicle' THEN
      RAISE EXCEPTION 'vehicle_energy entries are only allowed for vehicle properties'
        USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_vehicle_only';
    END IF;

    IF v_ve.day < v_prop_acquired_on
       OR (v_prop_disposed_on IS NOT NULL AND v_ve.day > v_prop_disposed_on) THEN
      RAISE EXCEPTION 'vehicle_energy day (%) falls outside vehicle ownership window [%, %]',
        v_ve.day, v_prop_acquired_on, COALESCE(v_prop_disposed_on::text, 'open')
        USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_ownership_window';
    END IF;

    SELECT t.status, t.voided_at, t.posting_kind, t.currency
      INTO v_tx_status, v_tx_voided_at, v_tx_posting_kind, v_tx_currency
    FROM public.transactions AS t
    WHERE t.workspace_id = v_ve.workspace_id
      AND t.scope_id = v_ve.scope_id
      AND t.id = v_ve.transaction_id;

    IF NOT FOUND OR v_tx_status <> 'posted' OR v_tx_voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'vehicle_energy requires a posted, non-voided linked transaction'
        USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_linked_tx_void_forbidden';
    END IF;

    IF v_tx_posting_kind <> 'ordinary' THEN
      RAISE EXCEPTION 'Balance adjustment transactions cannot be linked in vehicle_energy'
        USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_balance_adjustment_forbidden';
    END IF;

    IF v_ve.currency <> v_tx_currency THEN
      RAISE EXCEPTION 'vehicle_energy currency (%) must match linked transaction currency (%)',
        v_ve.currency, v_tx_currency
        USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_currency_match';
    END IF;

    v_expected_kind := CASE WHEN v_ve.carrier = 'fuel' THEN 'fuel' ELSE 'charging' END;

    SELECT
      COUNT(*),
      COALESCE(SUM(acp.minor::numeric(78, 0)), 0)
      INTO v_part_count, v_part_sum
    FROM public.asset_cost_parts AS acp
    WHERE acp.workspace_id = v_ve.workspace_id
      AND acp.scope_id = v_ve.scope_id
      AND acp.asset_id = v_ve.asset_id
      AND acp.transaction_id = v_ve.transaction_id
      AND acp.split_id IS NOT DISTINCT FROM v_ve.split_id
      AND acp.kind = v_expected_kind;

    IF v_part_count = 0 OR v_ve.cost_minor::numeric(78, 0) > v_part_sum THEN
      RAISE EXCEPTION 'vehicle_energy requires a matching asset_cost_parts allocation with kind "%" and minor >= %',
        v_expected_kind, v_ve.cost_minor
        USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_asset_cost_part_link';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'asset_cost_parts' THEN
    v_workspace_id := COALESCE(NEW.workspace_id, OLD.workspace_id);
    v_scope_id := COALESCE(NEW.scope_id, OLD.scope_id);
    v_transaction_id := COALESCE(NEW.transaction_id, OLD.transaction_id);

    FOR v_ve IN
      SELECT
        ve.asset_id,
        ve.carrier,
        ve.transaction_id,
        ve.split_id,
        ve.cost_minor
      FROM public.vehicle_energy AS ve
      WHERE ve.workspace_id = v_workspace_id
        AND ve.scope_id = v_scope_id
        AND ve.transaction_id = v_transaction_id
    LOOP
      v_expected_kind := CASE WHEN v_ve.carrier = 'fuel' THEN 'fuel' ELSE 'charging' END;

      SELECT
        COUNT(*),
        COALESCE(SUM(acp.minor::numeric(78, 0)), 0)
        INTO v_part_count, v_part_sum
      FROM public.asset_cost_parts AS acp
      WHERE acp.workspace_id = v_workspace_id
        AND acp.scope_id = v_scope_id
        AND acp.asset_id = v_ve.asset_id
        AND acp.transaction_id = v_ve.transaction_id
        AND acp.split_id IS NOT DISTINCT FROM v_ve.split_id
        AND acp.kind = v_expected_kind;

      IF v_part_count = 0 OR v_ve.cost_minor::numeric(78, 0) > v_part_sum THEN
        RAISE EXCEPTION 'Cannot remove or shrink asset_cost_parts still referenced by vehicle_energy'
          USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_asset_cost_part_link';
      END IF;
    END LOOP;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'properties' THEN
    SELECT p.asset_kind, p.acquired_on, p.disposed_on
      INTO v_prop_kind, v_prop_acquired_on, v_prop_disposed_on
    FROM public.properties AS p
    WHERE p.workspace_id = NEW.workspace_id
      AND p.scope_id = NEW.scope_id
      AND p.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.vehicle_energy AS ve
      WHERE ve.workspace_id = NEW.workspace_id
        AND ve.scope_id = NEW.scope_id
        AND ve.asset_id = NEW.id
    ) THEN
      IF v_prop_kind <> 'vehicle' THEN
        RAISE EXCEPTION 'Cannot change property asset_kind from vehicle while vehicle_energy entries exist'
          USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_vehicle_only';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM public.vehicle_energy AS ve
        WHERE ve.workspace_id = NEW.workspace_id
          AND ve.scope_id = NEW.scope_id
          AND ve.asset_id = NEW.id
          AND (
            ve.day < v_prop_acquired_on
            OR (v_prop_disposed_on IS NOT NULL AND ve.day > v_prop_disposed_on)
          )
      ) THEN
        RAISE EXCEPTION 'Cannot narrow vehicle ownership window outside existing vehicle_energy entries'
          USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_ownership_window';
      END IF;
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'transactions' THEN
    SELECT t.status, t.voided_at, t.posting_kind, t.currency
      INTO v_tx_status, v_tx_voided_at, v_tx_posting_kind, v_tx_currency
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.vehicle_energy AS ve
      WHERE ve.workspace_id = NEW.workspace_id
        AND ve.scope_id = NEW.scope_id
        AND ve.transaction_id = NEW.id
    ) THEN
      IF v_tx_status <> 'posted' OR v_tx_voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'Cannot void a transaction referenced by vehicle_energy'
          USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_linked_tx_void_forbidden';
      END IF;

      IF v_tx_posting_kind <> 'ordinary' THEN
        RAISE EXCEPTION 'Cannot change transaction posting_kind while referenced by vehicle_energy'
          USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_balance_adjustment_forbidden';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM public.vehicle_energy AS ve
        WHERE ve.workspace_id = NEW.workspace_id
          AND ve.scope_id = NEW.scope_id
          AND ve.transaction_id = NEW.id
          AND ve.currency <> v_tx_currency
      ) THEN
        RAISE EXCEPTION 'Cannot change transaction currency while referenced by vehicle_energy'
          USING ERRCODE = '23514', CONSTRAINT = 'vehicle_energy_currency_match';
      END IF;
    END IF;

    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_vehicle_energy_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_vehicle_energy_immutable_trg
  BEFORE UPDATE ON public.vehicle_energy
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_vehicle_energy_immutability();

CREATE TRIGGER b_vehicle_energy_lock_parents_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.vehicle_energy
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_vehicle_energy_parents();

CREATE TRIGGER c_enforce_posted_tx_vehicle_energy_trg
  BEFORE INSERT OR UPDATE ON public.vehicle_energy
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_vehicle_energy_trg
  BEFORE INSERT OR UPDATE ON public.vehicle_energy
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE CONSTRAINT TRIGGER vehicle_energy_deferred_invariants_trg
  AFTER INSERT OR UPDATE ON public.vehicle_energy
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_vehicle_energy_deferred();

CREATE CONSTRAINT TRIGGER asset_cost_parts_vehicle_energy_deferred_trg
  AFTER UPDATE OR DELETE ON public.asset_cost_parts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_vehicle_energy_deferred();

CREATE CONSTRAINT TRIGGER properties_vehicle_energy_deferred_trg
  AFTER UPDATE OF asset_kind, acquired_on, disposed_on ON public.properties
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_vehicle_energy_deferred();

CREATE CONSTRAINT TRIGGER transactions_vehicle_energy_deferred_trg
  AFTER UPDATE OF currency, status, voided_at, posting_kind ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_vehicle_energy_deferred();

SELECT app_rls.apply_domain_table_policies('public.vehicle_energy'::regclass);
REVOKE ALL ON TABLE public.vehicle_energy
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
