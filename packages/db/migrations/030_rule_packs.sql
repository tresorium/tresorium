-- 030_rule_packs.sql: RLS-protected country rule-pack entries and transaction category assignment origins (M3v2-04).

-- 1. public.rule_pack_entries
CREATE TABLE public.rule_pack_entries (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rule_pack_entries_visibility_check CHECK (visibility IN ('private', 'shared')),
  pack_id text NOT NULL
    CONSTRAINT rule_pack_entries_pack_id_check CHECK (length(btrim(pack_id)) BETWEEN 1 AND 120),
  pack_version text NOT NULL
    CONSTRAINT rule_pack_entries_pack_version_check CHECK (length(btrim(pack_version)) BETWEEN 1 AND 64),
  rule_key text NOT NULL
    CONSTRAINT rule_pack_entries_rule_key_check CHECK (length(btrim(rule_key)) BETWEEN 1 AND 128),
  rule_id uuid NULL,
  installed_revision bigint NOT NULL
    CONSTRAINT rule_pack_entries_installed_revision_check CHECK (installed_revision >= 1),
  category_key text NOT NULL
    CONSTRAINT rule_pack_entries_category_key_check CHECK (length(btrim(category_key)) BETWEEN 1 AND 80),
  state text NOT NULL DEFAULT 'active'
    CONSTRAINT rule_pack_entries_state_check CHECK (state IN ('active', 'disabled', 'detached')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rule_pack_entries_revision_check CHECK (revision >= 1),
  CONSTRAINT rule_pack_entries_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rule_pack_entries_ws_scope_pack_rule_unique
    UNIQUE (workspace_id, scope_id, pack_id, rule_key),
  CONSTRAINT rule_pack_entries_state_rule_check
    CHECK (state = 'detached' OR rule_id IS NOT NULL),
  CONSTRAINT rule_pack_entries_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT rule_pack_entries_rule_fk
    FOREIGN KEY (workspace_id, scope_id, rule_id)
    REFERENCES public.rules(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX rule_pack_entries_scope_fk_idx
  ON public.rule_pack_entries (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX rule_pack_entries_ws_scope_rule_uidx
  ON public.rule_pack_entries (workspace_id, scope_id, rule_id)
  WHERE rule_id IS NOT NULL;

CREATE INDEX rule_pack_entries_ws_scope_pack_state_idx
  ON public.rule_pack_entries (workspace_id, scope_id, pack_id, state);

SELECT app_rls.apply_domain_table_policies('public.rule_pack_entries'::regclass);
REVOKE ALL ON TABLE public.rule_pack_entries FROM tresorium_auth, tresorium_audit;

-- 2. public.category_origins
CREATE TABLE public.category_origins (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT category_origins_visibility_check CHECK (visibility IN ('private', 'shared')),
  transaction_id uuid NOT NULL,
  rule_id uuid NULL,
  pack_id text NULL
    CONSTRAINT category_origins_pack_id_check CHECK (
      pack_id IS NULL OR length(btrim(pack_id)) BETWEEN 1 AND 120
    ),
  pack_version text NULL
    CONSTRAINT category_origins_pack_version_check CHECK (
      pack_version IS NULL OR length(btrim(pack_version)) BETWEEN 1 AND 64
    ),
  assigned_revision bigint NOT NULL
    CONSTRAINT category_origins_assigned_revision_check CHECK (assigned_revision >= 1),
  previous_category_id uuid NULL,
  category_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT category_origins_revision_check CHECK (revision >= 1),
  CONSTRAINT category_origins_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT category_origins_ws_scope_tx_unique
    UNIQUE (workspace_id, scope_id, transaction_id),
  CONSTRAINT category_origins_pack_pair_check
    CHECK ((pack_id IS NULL) = (pack_version IS NULL)),
  CONSTRAINT category_origins_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT category_origins_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT category_origins_rule_fk
    FOREIGN KEY (workspace_id, scope_id, rule_id)
    REFERENCES public.rules(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT category_origins_previous_category_fk
    FOREIGN KEY (workspace_id, scope_id, previous_category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT category_origins_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX category_origins_scope_fk_idx
  ON public.category_origins (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX category_origins_ws_scope_rule_idx
  ON public.category_origins (workspace_id, scope_id, rule_id)
  WHERE rule_id IS NOT NULL;

CREATE INDEX category_origins_ws_scope_pack_idx
  ON public.category_origins (workspace_id, scope_id, pack_id, pack_version)
  WHERE pack_id IS NOT NULL;

CREATE INDEX category_origins_ws_scope_category_idx
  ON public.category_origins (workspace_id, scope_id, category_id);

CREATE INDEX category_origins_ws_scope_prev_category_idx
  ON public.category_origins (workspace_id, scope_id, previous_category_id)
  WHERE previous_category_id IS NOT NULL;

SELECT app_rls.apply_domain_table_policies('public.category_origins'::regclass);
REVOKE ALL ON TABLE public.category_origins FROM tresorium_auth, tresorium_audit;
