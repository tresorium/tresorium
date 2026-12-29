-- 053_portfolio_plans.sql: M3v2-36 contribution-only rebalancing plans
-- (`portfolio_plans`, `plan_portfolios`, `plan_targets`).
--
-- Security & Integrity invariants:
-- - `portfolio_plans` supports both `'private'` and `'shared'` visibility within a single scope
--   (`workspace_id, scope_id, owner_user_id, visibility` 4-column FK to `public.scopes`).
-- - `plan_portfolios` enforces single-scope portfolio binding via a 5-column composite FK to
--   both `public.portfolio_plans` and `public.portfolios`, guaranteeing no cross-scope or
--   foreign-private portfolio links can ever be persisted.
-- - `plan_targets` enforces single-axis consistency via a 6-column composite FK to
--   `public.portfolio_plans(workspace_id, scope_id, owner_user_id, visibility, id, axis)` and
--   a deferred constraint trigger verifying `SUM(target_bps) = 10000` on every non-empty plan.
-- - `FORCE ROW LEVEL SECURITY` + `REVOKE ALL` from non-runtime roles + immutability triggers.

-- =============================================================================
-- 1. public.portfolio_plans
-- =============================================================================

CREATE TABLE public.portfolio_plans (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT portfolio_plans_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT portfolio_plans_name_check CHECK (
      length(btrim(name)) BETWEEN 1 AND 120
      AND name = btrim(name)
    ),
  currency text NOT NULL
    CONSTRAINT portfolio_plans_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  objective text NOT NULL
    CONSTRAINT portfolio_plans_objective_check CHECK (objective IN ('squared', 'proportional')),
  axis text NOT NULL
    CONSTRAINT portfolio_plans_axis_check CHECK (
      axis IN ('asset_class', 'instrument', 'currency', 'region')
    ),
  version bigint NOT NULL DEFAULT 1
    CONSTRAINT portfolio_plans_version_check CHECK (version >= 1),
  assumptions jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT portfolio_plans_assumptions_check CHECK (jsonb_typeof(assumptions) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT portfolio_plans_revision_check CHECK (revision >= 1),

  CONSTRAINT portfolio_plans_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT portfolio_plans_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT portfolio_plans_ws_scope_owner_vis_id_axis_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id, axis),
  CONSTRAINT portfolio_plans_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX portfolio_plans_scope_fk_idx
  ON public.portfolio_plans (workspace_id, scope_id, owner_user_id, visibility);

CREATE FUNCTION app_rls.enforce_portfolio_plan_immutability()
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
    RAISE EXCEPTION 'portfolio_plans identity, scope, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'portfolio_plans.version must be monotonically non-decreasing'
      USING ERRCODE = '23514', CONSTRAINT = 'portfolio_plans_version_check';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_portfolio_plan_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER portfolio_plans_immutable_trg
  BEFORE UPDATE ON public.portfolio_plans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_portfolio_plan_immutability();

SELECT app_rls.apply_domain_table_policies('public.portfolio_plans'::regclass);
REVOKE ALL ON TABLE public.portfolio_plans
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.plan_portfolios (same-scope portfolio links for a plan)
-- =============================================================================

CREATE TABLE public.plan_portfolios (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT plan_portfolios_visibility_check CHECK (visibility IN ('private', 'shared')),
  plan_id uuid NOT NULL,
  portfolio_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT plan_portfolios_revision_check CHECK (revision >= 1),

  CONSTRAINT plan_portfolios_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT plan_portfolios_ws_plan_portfolio_unique
    UNIQUE (workspace_id, plan_id, portfolio_id),
  CONSTRAINT plan_portfolios_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT plan_portfolios_plan_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, plan_id)
    REFERENCES public.portfolio_plans(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT plan_portfolios_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX plan_portfolios_scope_fk_idx
  ON public.plan_portfolios (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX plan_portfolios_plan_fk_idx
  ON public.plan_portfolios (workspace_id, scope_id, owner_user_id, visibility, plan_id);

CREATE INDEX plan_portfolios_portfolio_fk_idx
  ON public.plan_portfolios (workspace_id, scope_id, owner_user_id, visibility, portfolio_id);

CREATE FUNCTION app_rls.enforce_plan_portfolio_immutability()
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
     OR NEW.plan_id IS DISTINCT FROM OLD.plan_id
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'plan_portfolios identity, scope, plan_id, portfolio_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_plan_portfolio_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER plan_portfolios_immutable_trg
  BEFORE UPDATE ON public.plan_portfolios
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_plan_portfolio_immutability();

SELECT app_rls.apply_domain_table_policies('public.plan_portfolios'::regclass);
REVOKE ALL ON TABLE public.plan_portfolios
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.plan_targets (single-axis target weights summing to 10000 bp)
-- =============================================================================

CREATE TABLE public.plan_targets (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT plan_targets_visibility_check CHECK (visibility IN ('private', 'shared')),
  plan_id uuid NOT NULL,
  axis text NOT NULL
    CONSTRAINT plan_targets_axis_check CHECK (
      axis IN ('asset_class', 'instrument', 'currency', 'region')
    ),
  target_key text NOT NULL
    CONSTRAINT plan_targets_target_key_check CHECK (
      length(btrim(target_key)) BETWEEN 1 AND 120
      AND target_key = btrim(target_key)
    ),
  label text NOT NULL
    CONSTRAINT plan_targets_label_check CHECK (
      length(btrim(label)) BETWEEN 1 AND 160
      AND label = btrim(label)
    ),
  portfolio_id uuid NULL,
  instrument_id uuid NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  target_bps bigint NOT NULL
    CONSTRAINT plan_targets_target_bps_check CHECK (target_bps >= 0 AND target_bps <= 10000),
  lot_cost_minor bigint NOT NULL DEFAULT 1
    CONSTRAINT plan_targets_lot_cost_minor_check CHECK (lot_cost_minor >= 1),
  fee_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT plan_targets_fee_minor_check CHECK (fee_minor >= 0),
  fee_bps bigint NOT NULL DEFAULT 0
    CONSTRAINT plan_targets_fee_bps_check CHECK (fee_bps >= 0 AND fee_bps < 10000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT plan_targets_revision_check CHECK (revision >= 1),

  CONSTRAINT plan_targets_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT plan_targets_ws_plan_target_key_unique
    UNIQUE (workspace_id, plan_id, target_key),
  CONSTRAINT plan_targets_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT plan_targets_plan_axis_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, plan_id, axis)
    REFERENCES public.portfolio_plans(workspace_id, scope_id, owner_user_id, visibility, id, axis)
    ON DELETE RESTRICT,
  CONSTRAINT plan_targets_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX plan_targets_scope_fk_idx
  ON public.plan_targets (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX plan_targets_plan_fk_idx
  ON public.plan_targets (workspace_id, scope_id, owner_user_id, visibility, plan_id, axis);

CREATE INDEX plan_targets_portfolio_fk_idx
  ON public.plan_targets (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
  WHERE portfolio_id IS NOT NULL;

CREATE INDEX plan_targets_instrument_fk_idx
  ON public.plan_targets (instrument_id)
  WHERE instrument_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_plan_target_immutability()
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
     OR NEW.plan_id IS DISTINCT FROM OLD.plan_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'plan_targets identity, scope, plan_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_plan_target_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER plan_targets_immutable_trg
  BEFORE UPDATE ON public.plan_targets
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_plan_target_immutability();

-- Deferred constraint trigger enforcing SUM(target_bps) = 10000 for every surviving plan
CREATE FUNCTION app_rls.enforce_plan_targets_bps_sum()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_plan_id uuid;
  v_plan_exists boolean;
  v_cnt bigint;
  v_sum bigint;
BEGIN
  IF TG_TABLE_NAME = 'portfolio_plans' THEN
    v_plan_id := NEW.id;
  ELSE
    v_plan_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.plan_id ELSE NEW.plan_id END;
  END IF;

  SELECT EXISTS(SELECT 1 FROM public.portfolio_plans WHERE id = v_plan_id)
    INTO v_plan_exists;

  -- If the parent plan itself was deleted before commit, allow target deletion
  IF NOT v_plan_exists THEN
    RETURN NULL;
  END IF;

  SELECT count(*), COALESCE(sum(target_bps), 0)
    INTO v_cnt, v_sum
  FROM public.plan_targets
  WHERE plan_id = v_plan_id;

  IF v_cnt = 0 OR v_sum <> 10000 THEN
    RAISE EXCEPTION 'plan_targets target_bps for plan % must sum to 10000 (count=%, sum=%)', v_plan_id, v_cnt, v_sum
      USING ERRCODE = '23514', CONSTRAINT = 'plan_targets_bps_sum_10000_check';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_plan_targets_bps_sum()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE CONSTRAINT TRIGGER portfolio_plans_require_targets_bps_sum_trg
  AFTER INSERT ON public.portfolio_plans
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_plan_targets_bps_sum();

CREATE CONSTRAINT TRIGGER plan_targets_bps_sum_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.plan_targets
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_plan_targets_bps_sum();

SELECT app_rls.apply_domain_table_policies('public.plan_targets'::regclass);
REVOKE ALL ON TABLE public.plan_targets
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
