-- 016_planning.sql: RLS-protected M2-09 scheduled_flows and M2-10-ready goals & allocations
-- with strict 4-column same-scope composite FKs to public.scopes and 5-column same-scope
-- composite FKs to public.accounts / public.goals.

-- =============================================================================
-- 1. public.scheduled_flows (M2-09 recurring inflows & planned events for forecast)
-- =============================================================================

CREATE TABLE public.scheduled_flows (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT scheduled_flows_visibility_check CHECK (visibility IN ('private', 'shared')),
  account_id uuid NULL,
  label text NOT NULL
    CONSTRAINT scheduled_flows_label_check CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  kind text NOT NULL
    CONSTRAINT scheduled_flows_kind_check CHECK (kind IN ('income', 'expense')),
  amount_minor bigint NOT NULL
    CONSTRAINT scheduled_flows_amount_minor_check CHECK (amount_minor > 0),
  currency text NOT NULL
    CONSTRAINT scheduled_flows_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  cadence text NOT NULL
    CONSTRAINT scheduled_flows_cadence_check CHECK (
      cadence IN ('once', 'monthly', 'quarterly', 'yearly')
    ),
  anchor_day smallint NULL
    CONSTRAINT scheduled_flows_anchor_day_check CHECK (
      anchor_day IS NULL OR anchor_day BETWEEN 1 AND 31
    ),
  start_on date NOT NULL,
  end_on date NULL,
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT scheduled_flows_status_check CHECK (status IN ('active', 'paused', 'completed')),
  notes text NULL
    CONSTRAINT scheduled_flows_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT scheduled_flows_revision_check CHECK (revision >= 1),
  CONSTRAINT scheduled_flows_date_range_check CHECK (
    end_on IS NULL OR end_on >= start_on
  ),
  CONSTRAINT scheduled_flows_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT scheduled_flows_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT scheduled_flows_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX scheduled_flows_scope_fk_idx
  ON public.scheduled_flows (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX scheduled_flows_ws_scope_account_idx
  ON public.scheduled_flows (workspace_id, scope_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE INDEX scheduled_flows_ws_scope_active_idx
  ON public.scheduled_flows (workspace_id, scope_id, start_on ASC, id ASC)
  WHERE status = 'active';

CREATE FUNCTION app_rls.enforce_scheduled_flow_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Scheduled flow id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_scheduled_flow_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER scheduled_flows_immutable_trg
  BEFORE UPDATE ON public.scheduled_flows
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_scheduled_flow_immutability();

SELECT app_rls.apply_domain_table_policies('public.scheduled_flows'::regclass);
REVOKE ALL ON TABLE public.scheduled_flows
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.goals (M2-10 ready savings goals & emergency fund targets)
-- =============================================================================

CREATE TABLE public.goals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT goals_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT goals_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  target_minor bigint NOT NULL
    CONSTRAINT goals_target_minor_check CHECK (target_minor > 0),
  currency text NOT NULL
    CONSTRAINT goals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  target_on date NULL,
  funding_mode text NOT NULL DEFAULT 'envelope'
    CONSTRAINT goals_funding_mode_check CHECK (funding_mode IN ('envelope', 'dedicated_account')),
  dedicated_account_id uuid NULL,
  notes text NULL
    CONSTRAINT goals_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT goals_revision_check CHECK (revision >= 1),
  CONSTRAINT goals_funding_account_check CHECK (
    (funding_mode = 'dedicated_account' AND dedicated_account_id IS NOT NULL)
    OR (funding_mode = 'envelope' AND dedicated_account_id IS NULL)
  ),
  CONSTRAINT goals_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT goals_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT goals_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT goals_dedicated_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, dedicated_account_id)
    REFERENCES public.accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE UNIQUE INDEX goals_ws_dedicated_account_active_uidx
  ON public.goals (workspace_id, dedicated_account_id)
  WHERE dedicated_account_id IS NOT NULL AND archived_at IS NULL;

CREATE INDEX goals_scope_fk_idx
  ON public.goals (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX goals_ws_scope_active_idx
  ON public.goals (workspace_id, scope_id, created_at ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE FUNCTION app_rls.enforce_goal_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Goal id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_goal_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER goals_immutable_trg
  BEFORE UPDATE ON public.goals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_goal_immutability();

SELECT app_rls.apply_domain_table_policies('public.goals'::regclass);
REVOKE ALL ON TABLE public.goals
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.allocations (M2-10 ready goal envelope allocations/releases)
-- =============================================================================

CREATE TABLE public.allocations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT allocations_visibility_check CHECK (visibility IN ('private', 'shared')),
  goal_id uuid NOT NULL,
  account_id uuid NOT NULL,
  amount_minor bigint NOT NULL
    CONSTRAINT allocations_amount_minor_check CHECK (amount_minor <> 0),
  allocated_on date NOT NULL DEFAULT CURRENT_DATE,
  notes text NULL
    CONSTRAINT allocations_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT allocations_revision_check CHECK (revision >= 1),
  CONSTRAINT allocations_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT allocations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT allocations_goal_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, goal_id)
    REFERENCES public.goals(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT allocations_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX allocations_scope_fk_idx
  ON public.allocations (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX allocations_ws_scope_goal_idx
  ON public.allocations (workspace_id, scope_id, goal_id, allocated_on DESC, id ASC);

CREATE INDEX allocations_ws_scope_account_idx
  ON public.allocations (workspace_id, scope_id, account_id, allocated_on DESC, id ASC);

CREATE FUNCTION app_rls.enforce_allocation_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Allocation id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_allocation_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allocations_immutable_trg
  BEFORE UPDATE ON public.allocations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_allocation_immutability();

SELECT app_rls.apply_domain_table_policies('public.allocations'::regclass);
REVOKE ALL ON TABLE public.allocations
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
