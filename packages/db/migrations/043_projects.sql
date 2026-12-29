-- 043_projects.sql: Multi-currency project & trip budgets (M3v2-22)
--
-- Tables:
--   1. public.projects          - Project/trip budget envelopes with optional asset link and exclude_typical flag
--   2. public.project_limits    - Optional per-category limits in project currency
--   3. public.project_parts     - Actual ledger allocations (tx or split) with frozen 3-currency FX + planned/expected items with separate scenario FX
--   4. public.project_documents - Same-scope document attachments for projects
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes, properties, categories, transactions, splits, and documents.
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Zero PostgreSQL 3VL CHECK holes (every nullable branch explicitly asserts IS NULL / IS NOT NULL).
-- - Deterministic trigger lock order: project_parts source trigger acquires FOR UPDATE on transactions
--   BEFORE enforce_posted_tx_id_link('always') (FOR SHARE) to prevent lock-upgrade deadlocks, and checks
--   currency match, split->transaction ownership, sign compatibility, and anti-over-allocation across ALL projects.
-- - Historical FX ratios & amounts on actual ('expense' | 'refund') rows are immutable; scenario FX is isolated
--   strictly to planned ('planned_expense' | 'expected_refund') rows and never mutates historical entries.

-- =============================================================================
-- 1. public.projects
-- =============================================================================

CREATE TABLE public.projects (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT projects_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT projects_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  icon text NULL
    CONSTRAINT projects_icon_check CHECK (
      icon IS NULL OR (length(btrim(icon)) BETWEEN 1 AND 48 AND icon = btrim(icon))
    ),
  color text NULL
    CONSTRAINT projects_color_check CHECK (
      color IS NULL OR (length(btrim(color)) BETWEEN 1 AND 32 AND color = btrim(color))
    ),
  starts_on date NULL,
  ends_on date NULL,
  currency text NOT NULL
    CONSTRAINT projects_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  budget_minor bigint NOT NULL
    CONSTRAINT projects_budget_minor_check CHECK (budget_minor >= 0),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT projects_status_check CHECK (
      status IN ('planned', 'active', 'completed', 'archived')
    ),
  asset_id uuid NULL,
  exclude_typical boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT projects_revision_check CHECK (revision >= 1),

  CONSTRAINT projects_date_range_check CHECK (
    starts_on IS NULL OR ends_on IS NULL OR ends_on >= starts_on
  ),
  CONSTRAINT projects_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT projects_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT projects_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX projects_scope_fk_idx
  ON public.projects (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX projects_ws_scope_status_idx
  ON public.projects (workspace_id, scope_id, status, created_at DESC, id DESC);

CREATE INDEX projects_ws_scope_asset_idx
  ON public.projects (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

CREATE INDEX projects_ws_scope_exclude_typical_idx
  ON public.projects (workspace_id, scope_id, id)
  WHERE exclude_typical = true;

CREATE FUNCTION app_rls.enforce_project_immutability()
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
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project identity, scope, currency, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_project_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER projects_immutable_trg
  BEFORE UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_project_immutability();

SELECT app_rls.apply_domain_table_policies('public.projects'::regclass);
REVOKE ALL ON TABLE public.projects
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.project_limits
-- =============================================================================

CREATE TABLE public.project_limits (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT project_limits_visibility_check CHECK (visibility IN ('private', 'shared')),
  project_id uuid NOT NULL,
  category_id uuid NOT NULL,
  limit_minor bigint NOT NULL
    CONSTRAINT project_limits_limit_minor_check CHECK (limit_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT project_limits_revision_check CHECK (revision >= 1),

  CONSTRAINT project_limits_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT project_limits_ws_scope_project_cat_unique
    UNIQUE (workspace_id, scope_id, project_id, category_id),
  CONSTRAINT project_limits_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT project_limits_project_fk
    FOREIGN KEY (workspace_id, scope_id, project_id)
    REFERENCES public.projects(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_limits_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX project_limits_scope_fk_idx
  ON public.project_limits (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX project_limits_ws_scope_category_idx
  ON public.project_limits (workspace_id, scope_id, category_id);

CREATE FUNCTION app_rls.enforce_project_limit_immutability()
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
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.category_id IS DISTINCT FROM OLD.category_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project limit identity, scope, project_id, category_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_project_limit_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER project_limits_immutable_trg
  BEFORE UPDATE ON public.project_limits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_project_limit_immutability();

SELECT app_rls.apply_domain_table_policies('public.project_limits'::regclass);
REVOKE ALL ON TABLE public.project_limits
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.project_parts
-- =============================================================================

CREATE TABLE public.project_parts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT project_parts_visibility_check CHECK (visibility IN ('private', 'shared')),
  project_id uuid NOT NULL,
  part_kind text NOT NULL
    CONSTRAINT project_parts_part_kind_check CHECK (
      part_kind IN ('expense', 'refund', 'planned_expense', 'expected_refund')
    ),
  transaction_id uuid NULL,
  split_id uuid NULL,
  category_id uuid NULL,
  label text NULL
    CONSTRAINT project_parts_label_check CHECK (
      label IS NULL OR length(btrim(label)) BETWEEN 1 AND 200
    ),
  occurred_on date NOT NULL,
  original_minor bigint NOT NULL
    CONSTRAINT project_parts_original_minor_check CHECK (original_minor > 0),
  original_currency text NOT NULL
    CONSTRAINT project_parts_original_currency_check CHECK (
      original_currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  project_minor bigint NULL,
  base_minor bigint NULL,
  base_currency text NULL
    CONSTRAINT project_parts_base_currency_check CHECK (
      base_currency IS NULL OR base_currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  project_fx_n numeric(78, 0) NULL,
  project_fx_d numeric(78, 0) NULL,
  project_fx_source text NULL,
  project_fx_as_of date NULL,
  base_fx_n numeric(78, 0) NULL,
  base_fx_d numeric(78, 0) NULL,
  base_fx_source text NULL,
  base_fx_as_of date NULL,
  scenario_fx_n numeric(78, 0) NULL,
  scenario_fx_d numeric(78, 0) NULL,
  scenario_fx_source text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT project_parts_revision_check CHECK (revision >= 1),

  CONSTRAINT project_parts_actual_vs_planned_check CHECK (
    (
      part_kind IN ('expense', 'refund')
      AND transaction_id IS NOT NULL
      AND project_minor IS NOT NULL AND project_minor > 0
      AND base_minor IS NOT NULL AND base_minor > 0
      AND base_currency IS NOT NULL AND base_currency ~ '^[A-Z]{3}$'
      AND project_fx_n IS NOT NULL AND project_fx_n > 0
      AND project_fx_d IS NOT NULL AND project_fx_d > 0
      AND project_fx_source IS NOT NULL
      AND length(btrim(project_fx_source)) BETWEEN 1 AND 120
      AND project_fx_source = btrim(project_fx_source)
      AND project_fx_as_of IS NOT NULL
      AND base_fx_n IS NOT NULL AND base_fx_n > 0
      AND base_fx_d IS NOT NULL AND base_fx_d > 0
      AND base_fx_source IS NOT NULL
      AND length(btrim(base_fx_source)) BETWEEN 1 AND 120
      AND base_fx_source = btrim(base_fx_source)
      AND base_fx_as_of IS NOT NULL
      AND scenario_fx_n IS NULL
      AND scenario_fx_d IS NULL
      AND scenario_fx_source IS NULL
    )
    OR (
      part_kind IN ('planned_expense', 'expected_refund')
      AND transaction_id IS NULL
      AND split_id IS NULL
      AND label IS NOT NULL AND length(btrim(label)) BETWEEN 1 AND 200
      AND (project_minor IS NULL OR project_minor > 0)
      AND (base_minor IS NULL OR base_minor > 0)
      AND (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$')
      AND project_fx_n IS NULL
      AND project_fx_d IS NULL
      AND project_fx_source IS NULL
      AND project_fx_as_of IS NULL
      AND base_fx_n IS NULL
      AND base_fx_d IS NULL
      AND base_fx_source IS NULL
      AND base_fx_as_of IS NULL
      AND (
        (scenario_fx_n IS NULL AND scenario_fx_d IS NULL AND scenario_fx_source IS NULL)
        OR (
          scenario_fx_n IS NOT NULL AND scenario_fx_n > 0
          AND scenario_fx_d IS NOT NULL AND scenario_fx_d > 0
          AND scenario_fx_source IS NOT NULL
          AND length(btrim(scenario_fx_source)) BETWEEN 1 AND 120
          AND scenario_fx_source = btrim(scenario_fx_source)
        )
      )
    )
  ),
  CONSTRAINT project_parts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT project_parts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT project_parts_project_fk
    FOREIGN KEY (workspace_id, scope_id, project_id)
    REFERENCES public.projects(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_parts_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_parts_split_fk
    FOREIGN KEY (workspace_id, scope_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_parts_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX project_parts_scope_fk_idx
  ON public.project_parts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX project_parts_ws_scope_project_idx
  ON public.project_parts (workspace_id, scope_id, project_id, occurred_on DESC, id DESC);

CREATE INDEX project_parts_ws_scope_tx_idx
  ON public.project_parts (workspace_id, scope_id, transaction_id, split_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX project_parts_ws_scope_split_idx
  ON public.project_parts (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

CREATE INDEX project_parts_ws_scope_category_idx
  ON public.project_parts (workspace_id, scope_id, category_id)
  WHERE category_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_project_part_immutability()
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
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.part_kind IS DISTINCT FROM OLD.part_kind
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
     OR NEW.split_id IS DISTINCT FROM OLD.split_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project part identity, scope, project_id, part_kind, source links, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.part_kind IN ('expense', 'refund') AND (
       NEW.original_minor IS DISTINCT FROM OLD.original_minor
       OR NEW.original_currency IS DISTINCT FROM OLD.original_currency
       OR NEW.project_minor IS DISTINCT FROM OLD.project_minor
       OR NEW.base_minor IS DISTINCT FROM OLD.base_minor
       OR NEW.base_currency IS DISTINCT FROM OLD.base_currency
       OR NEW.project_fx_n IS DISTINCT FROM OLD.project_fx_n
       OR NEW.project_fx_d IS DISTINCT FROM OLD.project_fx_d
       OR NEW.project_fx_source IS DISTINCT FROM OLD.project_fx_source
       OR NEW.project_fx_as_of IS DISTINCT FROM OLD.project_fx_as_of
       OR NEW.base_fx_n IS DISTINCT FROM OLD.base_fx_n
       OR NEW.base_fx_d IS DISTINCT FROM OLD.base_fx_d
       OR NEW.base_fx_source IS DISTINCT FROM OLD.base_fx_source
       OR NEW.base_fx_as_of IS DISTINCT FROM OLD.base_fx_as_of
     ) THEN
    RAISE EXCEPTION 'Historical project allocation amounts and frozen FX rates are immutable'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_project_part_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_project_part_source_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tx_amount_minor bigint;
  v_tx_currency text;
  v_split_tx_id uuid;
  v_split_amount_minor bigint;
  v_allocated_split numeric(78, 0);
  v_whole_tx_allocated numeric(78, 0);
  v_all_same_kind_allocated numeric(78, 0);
BEGIN
  IF NEW.transaction_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Lock parent transaction FOR UPDATE first (before FOR SHARE posted-tx trigger)
  -- to serialize concurrent allocations across all projects and prevent lock-upgrade deadlocks.
  SELECT t.amount_minor, t.currency
    INTO v_tx_amount_minor, v_tx_currency
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Let composite FK raise standard 23503 foreign_key_violation
    RETURN NEW;
  END IF;

  IF NEW.original_currency <> v_tx_currency THEN
    RAISE EXCEPTION 'project_parts.original_currency (%) must match transaction currency (%)',
      NEW.original_currency, v_tx_currency
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_currency_match';
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN pp.split_id IS NULL AND pp.part_kind = NEW.part_kind THEN pp.original_minor::numeric(78, 0) ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN pp.part_kind = NEW.part_kind THEN pp.original_minor::numeric(78, 0) ELSE 0 END), 0)
    INTO v_whole_tx_allocated, v_all_same_kind_allocated
  FROM public.project_parts AS pp
  WHERE pp.workspace_id = NEW.workspace_id
    AND pp.scope_id = NEW.scope_id
    AND pp.transaction_id = NEW.transaction_id
    AND (TG_OP <> 'UPDATE' OR pp.id <> OLD.id);

  IF NEW.split_id IS NOT NULL THEN
    SELECT s.transaction_id, s.amount_minor
      INTO v_split_tx_id, v_split_amount_minor
    FROM public.splits AS s
    WHERE s.workspace_id = NEW.workspace_id
      AND s.scope_id = NEW.scope_id
      AND s.id = NEW.split_id;

    IF NOT FOUND THEN
      -- Let composite FK raise standard 23503 foreign_key_violation
      RETURN NEW;
    END IF;

    IF v_split_tx_id <> NEW.transaction_id THEN
      RAISE EXCEPTION 'project_parts.split_id does not belong to transaction_id'
        USING ERRCODE = '23514', CONSTRAINT = 'project_parts_split_tx_match';
    END IF;

    IF (NEW.part_kind = 'expense' AND v_split_amount_minor >= 0)
       OR (NEW.part_kind = 'refund' AND v_split_amount_minor <= 0) THEN
      RAISE EXCEPTION 'project_parts.part_kind (%) is incompatible with split sign', NEW.part_kind
        USING ERRCODE = '23514', CONSTRAINT = 'project_parts_sign_compatibility';
    END IF;

    SELECT COALESCE(SUM(pp.original_minor::numeric(78, 0)), 0)
      INTO v_allocated_split
    FROM public.project_parts AS pp
    WHERE pp.workspace_id = NEW.workspace_id
      AND pp.scope_id = NEW.scope_id
      AND pp.transaction_id = NEW.transaction_id
      AND pp.split_id = NEW.split_id
      AND (TG_OP <> 'UPDATE' OR pp.id <> OLD.id);

    IF v_allocated_split + NEW.original_minor::numeric(78, 0) > ABS(v_split_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Allocated project parts exceed source split amount'
        USING ERRCODE = '23514', CONSTRAINT = 'project_parts_over_allocation';
    END IF;

    IF v_whole_tx_allocated > 0
       AND v_all_same_kind_allocated + NEW.original_minor::numeric(78, 0) > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Combined whole-transaction and split project parts exceed transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'project_parts_over_allocation';
    END IF;
  ELSE
    IF (NEW.part_kind = 'expense' AND v_tx_amount_minor >= 0)
       OR (NEW.part_kind = 'refund' AND v_tx_amount_minor <= 0) THEN
      RAISE EXCEPTION 'project_parts.part_kind (%) is incompatible with transaction sign', NEW.part_kind
        USING ERRCODE = '23514', CONSTRAINT = 'project_parts_sign_compatibility';
    END IF;

    IF v_all_same_kind_allocated + NEW.original_minor::numeric(78, 0) > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Allocated project parts exceed source transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'project_parts_over_allocation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_project_part_source_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_project_parts_immutable_trg
  BEFORE UPDATE ON public.project_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_project_part_immutability();

CREATE TRIGGER b_project_parts_source_invariants_trg
  BEFORE INSERT OR UPDATE ON public.project_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_project_part_source_invariants();

CREATE TRIGGER c_enforce_posted_tx_project_parts_trg
  BEFORE INSERT OR UPDATE ON public.project_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_project_parts_trg
  BEFORE INSERT OR UPDATE ON public.project_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.project_parts'::regclass);
REVOKE ALL ON TABLE public.project_parts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Defense-in-depth: protect posted transactions & splits referenced by project_parts
-- against voiding, currency changes, sign flips, or shrinking below allocated totals.
CREATE FUNCTION app_rls.protect_project_parts_tx_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_parts boolean;
  v_max_allocated numeric(78, 0);
  v_has_expense boolean;
  v_has_refund boolean;
  v_has_foreign_fx boolean;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at
     AND NEW.currency IS NOT DISTINCT FROM OLD.currency
     AND NEW.amount_minor IS NOT DISTINCT FROM OLD.amount_minor
     AND NEW.booked_on IS NOT DISTINCT FROM OLD.booked_on THEN
    RETURN NEW;
  END IF;

  SELECT
    COUNT(*) > 0,
    COALESCE(GREATEST(
      COALESCE(SUM(CASE WHEN pp.part_kind = 'expense' THEN pp.original_minor::numeric(78, 0) ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN pp.part_kind = 'refund' THEN pp.original_minor::numeric(78, 0) ELSE 0 END), 0)
    ), 0),
    BOOL_OR(pp.part_kind = 'expense' AND pp.split_id IS NULL),
    BOOL_OR(pp.part_kind = 'refund' AND pp.split_id IS NULL),
    BOOL_OR(pp.original_currency <> pp.base_currency OR pp.original_currency <> p.currency)
    INTO v_has_parts, v_max_allocated, v_has_expense, v_has_refund, v_has_foreign_fx
  FROM public.project_parts AS pp
  JOIN public.projects AS p
    ON p.workspace_id = pp.workspace_id
   AND p.scope_id = pp.scope_id
   AND p.id = pp.project_id
  WHERE pp.workspace_id = OLD.workspace_id
    AND pp.scope_id = OLD.scope_id
    AND pp.transaction_id = OLD.id;

  IF NOT v_has_parts THEN
    RETURN NEW;
  END IF;

  IF NEW.status <> 'posted' OR NEW.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot void a transaction referenced by project_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_linked_tx_void_forbidden';
  END IF;

  IF NEW.currency IS DISTINCT FROM OLD.currency THEN
    RAISE EXCEPTION 'Cannot change currency of a transaction referenced by project_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_currency_match';
  END IF;

  IF NEW.booked_on IS DISTINCT FROM OLD.booked_on AND COALESCE(v_has_foreign_fx, false) THEN
    RAISE EXCEPTION 'Cannot change booked_on of a transaction referenced by foreign-currency project_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_linked_tx_date_immutable';
  END IF;

  IF (COALESCE(v_has_expense, false) AND NEW.amount_minor >= 0)
     OR (COALESCE(v_has_refund, false) AND NEW.amount_minor <= 0) THEN
    RAISE EXCEPTION 'Cannot flip sign of a transaction referenced by project_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_sign_compatibility';
  END IF;

  IF (COALESCE(v_has_expense, false) OR COALESCE(v_has_refund, false))
     AND v_max_allocated > ABS(NEW.amount_minor::numeric(78, 0)) THEN
    RAISE EXCEPTION 'Cannot shrink transaction below allocated project_parts total'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_over_allocation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_project_parts_tx_update()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER protect_project_parts_tx_update_trg
  BEFORE UPDATE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_project_parts_tx_update();

CREATE FUNCTION app_rls.protect_project_parts_split_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_allocated numeric(78, 0);
  v_has_expense boolean;
  v_has_refund boolean;
BEGIN
  IF NEW.amount_minor IS NOT DISTINCT FROM OLD.amount_minor
     AND NEW.transaction_id IS NOT DISTINCT FROM OLD.transaction_id THEN
    RETURN NEW;
  END IF;

  SELECT
    COALESCE(SUM(pp.original_minor::numeric(78, 0)), 0),
    BOOL_OR(pp.part_kind = 'expense'),
    BOOL_OR(pp.part_kind = 'refund')
    INTO v_allocated, v_has_expense, v_has_refund
  FROM public.project_parts AS pp
  WHERE pp.workspace_id = OLD.workspace_id
    AND pp.scope_id = OLD.scope_id
    AND pp.split_id = OLD.id;

  IF v_allocated = 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.transaction_id IS DISTINCT FROM OLD.transaction_id THEN
    RAISE EXCEPTION 'Cannot reassign transaction_id of a split referenced by project_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_split_tx_match';
  END IF;

  IF (COALESCE(v_has_expense, false) AND NEW.amount_minor >= 0)
     OR (COALESCE(v_has_refund, false) AND NEW.amount_minor <= 0) THEN
    RAISE EXCEPTION 'Cannot flip sign of a split referenced by project_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_sign_compatibility';
  END IF;

  IF v_allocated > ABS(NEW.amount_minor::numeric(78, 0)) THEN
    RAISE EXCEPTION 'Cannot shrink split below allocated project_parts total'
      USING ERRCODE = '23514', CONSTRAINT = 'project_parts_over_allocation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_project_parts_split_update()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER protect_project_parts_split_update_trg
  BEFORE UPDATE ON public.splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_project_parts_split_update();

-- =============================================================================
-- 4. public.project_documents
-- =============================================================================

CREATE TABLE public.project_documents (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT project_documents_visibility_check CHECK (visibility IN ('private', 'shared')),
  project_id uuid NOT NULL,
  document_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT project_documents_revision_check CHECK (revision >= 1),

  CONSTRAINT project_documents_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT project_documents_ws_scope_project_doc_unique
    UNIQUE (workspace_id, scope_id, project_id, document_id),
  CONSTRAINT project_documents_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT project_documents_project_fk
    FOREIGN KEY (workspace_id, scope_id, project_id)
    REFERENCES public.projects(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_documents_document_fk
    FOREIGN KEY (workspace_id, scope_id, document_id)
    REFERENCES public.documents(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX project_documents_scope_fk_idx
  ON public.project_documents (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX project_documents_ws_scope_doc_idx
  ON public.project_documents (workspace_id, scope_id, document_id);

CREATE FUNCTION app_rls.enforce_project_document_immutability()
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
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project document identity, scope, project_id, document_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_project_document_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER project_documents_immutable_trg
  BEFORE UPDATE ON public.project_documents
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_project_document_immutability();

SELECT app_rls.apply_domain_table_policies('public.project_documents'::regclass);
REVOKE ALL ON TABLE public.project_documents
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
