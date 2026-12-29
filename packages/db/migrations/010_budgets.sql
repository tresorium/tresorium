-- 010_budgets.sql: RLS-protected M1-18 budgets, category mappings, and idempotent per-period threshold alerts.

-- 1. public.budgets
CREATE TABLE public.budgets (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT budgets_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT budgets_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  period_kind text NOT NULL
    CONSTRAINT budgets_period_kind_check CHECK (period_kind IN ('monthly', 'quarterly', 'yearly', 'custom')),
  limit_minor bigint NOT NULL
    CONSTRAINT budgets_limit_minor_check CHECK (limit_minor > 0),
  rollover boolean NOT NULL DEFAULT false,
  starts_on date NOT NULL,
  ends_on date NULL,
  thresholds smallint[] NOT NULL DEFAULT ARRAY[80, 100]::smallint[]
    CONSTRAINT budgets_thresholds_check CHECK (
      cardinality(thresholds) BETWEEN 1 AND 2
      AND thresholds <@ ARRAY[80, 100]::smallint[]
    ),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT budgets_revision_check CHECK (revision >= 1),
  CONSTRAINT budgets_period_dates_check CHECK (
    (period_kind = 'custom' AND ends_on IS NOT NULL AND ends_on > starts_on)
    OR (period_kind <> 'custom' AND (ends_on IS NULL OR ends_on > starts_on))
  ),
  CONSTRAINT budgets_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT budgets_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX budgets_scope_fk_idx
  ON public.budgets (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX budgets_ws_scope_active_idx
  ON public.budgets (workspace_id, scope_id, period_kind, name, id)
  WHERE archived_at IS NULL;

SELECT app_rls.apply_domain_table_policies('public.budgets'::regclass);
REVOKE ALL ON TABLE public.budgets FROM tresorium_auth, tresorium_audit;

-- 2. public.budget_categories
CREATE TABLE public.budget_categories (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT budget_categories_visibility_check CHECK (visibility IN ('private', 'shared')),
  budget_id uuid NOT NULL,
  category_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT budget_categories_revision_check CHECK (revision >= 1),
  CONSTRAINT budget_categories_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT budget_categories_ws_scope_budget_category_unique
    UNIQUE (workspace_id, scope_id, budget_id, category_id),
  CONSTRAINT budget_categories_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT budget_categories_budget_fk
    FOREIGN KEY (workspace_id, scope_id, budget_id)
    REFERENCES public.budgets(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT budget_categories_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX budget_categories_scope_fk_idx
  ON public.budget_categories (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX budget_categories_ws_scope_category_idx
  ON public.budget_categories (workspace_id, scope_id, category_id, budget_id);

SELECT app_rls.apply_domain_table_policies('public.budget_categories'::regclass);
REVOKE ALL ON TABLE public.budget_categories FROM tresorium_auth, tresorium_audit;

-- 3. public.budget_alerts
CREATE TABLE public.budget_alerts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT budget_alerts_visibility_check CHECK (visibility IN ('private', 'shared')),
  budget_id uuid NOT NULL,
  period_key text NOT NULL
    CONSTRAINT budget_alerts_period_key_check CHECK (length(btrim(period_key)) BETWEEN 4 AND 32),
  threshold smallint NOT NULL
    CONSTRAINT budget_alerts_threshold_check CHECK (threshold IN (80, 100)),
  spent_minor bigint NOT NULL,
  effective_limit_minor bigint NOT NULL
    CONSTRAINT budget_alerts_effective_limit_check CHECK (effective_limit_minor > 0),
  triggered_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT budget_alerts_revision_check CHECK (revision >= 1),
  CONSTRAINT budget_alerts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT budget_alerts_scope_budget_period_threshold_unique
    UNIQUE (workspace_id, scope_id, budget_id, period_key, threshold),
  CONSTRAINT budget_alerts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT budget_alerts_budget_fk
    FOREIGN KEY (workspace_id, scope_id, budget_id)
    REFERENCES public.budgets(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX budget_alerts_scope_fk_idx
  ON public.budget_alerts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX budget_alerts_ws_scope_budget_period_idx
  ON public.budget_alerts (workspace_id, scope_id, budget_id, period_key);

CREATE INDEX budget_alerts_ws_scope_triggered_idx
  ON public.budget_alerts (workspace_id, scope_id, triggered_at DESC, id DESC);

SELECT app_rls.apply_domain_table_policies('public.budget_alerts'::regclass);
REVOKE ALL ON TABLE public.budget_alerts FROM tresorium_auth, tresorium_audit;
