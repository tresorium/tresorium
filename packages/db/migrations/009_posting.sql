-- 009_posting.sql: RLS-protected M1-11..M1-16 posting, categorization, splitting, transfers, tags, rules, and bank import tables.

-- 1. public.categories
CREATE TABLE public.categories (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT categories_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT categories_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  kind text NOT NULL
    CONSTRAINT categories_kind_check CHECK (kind IN ('expense', 'income', 'transfer')),
  parent_category_id uuid NULL,
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT categories_revision_check CHECK (revision >= 1),
  CONSTRAINT categories_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT categories_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT categories_parent_category_fk
    FOREIGN KEY (workspace_id, scope_id, parent_category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT categories_no_self_parent_check
    CHECK (parent_category_id IS NULL OR parent_category_id <> id)
);

CREATE INDEX categories_scope_fk_idx
  ON public.categories (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX categories_ws_scope_parent_idx
  ON public.categories (workspace_id, scope_id, parent_category_id)
  WHERE parent_category_id IS NOT NULL;

CREATE INDEX categories_ws_scope_active_idx
  ON public.categories (workspace_id, scope_id, kind, name, id)
  WHERE archived_at IS NULL;

SELECT app_rls.apply_domain_table_policies('public.categories'::regclass);
REVOKE ALL ON TABLE public.categories FROM tresorium_auth, tresorium_audit;

-- Wire composite category FK and keyset pagination index on public.transactions
ALTER TABLE public.transactions
  ADD CONSTRAINT transactions_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX transactions_ws_scope_category_idx
  ON public.transactions (workspace_id, scope_id, category_id)
  WHERE category_id IS NOT NULL;

CREATE INDEX transactions_ws_scope_booked_id_desc_idx
  ON public.transactions (workspace_id, scope_id, booked_on DESC, id DESC);

-- 2. public.splits
CREATE TABLE public.splits (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT splits_visibility_check CHECK (visibility IN ('private', 'shared')),
  transaction_id uuid NOT NULL,
  position integer NOT NULL
    CONSTRAINT splits_position_check CHECK (position >= 0),
  category_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  base_amount_minor bigint NOT NULL,
  note text NULL
    CONSTRAINT splits_note_check CHECK (note IS NULL OR length(note) <= 240),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT splits_revision_check CHECK (revision >= 1),
  CONSTRAINT splits_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT splits_ws_scope_tx_position_unique
    UNIQUE (workspace_id, scope_id, transaction_id, position),
  CONSTRAINT splits_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT splits_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT splits_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX splits_scope_fk_idx
  ON public.splits (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX splits_ws_scope_category_idx
  ON public.splits (workspace_id, scope_id, category_id);

SELECT app_rls.apply_domain_table_policies('public.splits'::regclass);
REVOKE ALL ON TABLE public.splits FROM tresorium_auth, tresorium_audit;

-- 3. public.transfer_pairs
CREATE TABLE public.transfer_pairs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT transfer_pairs_visibility_check CHECK (visibility IN ('private', 'shared')),
  left_transaction_id uuid NOT NULL,
  right_transaction_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'confirmed'
    CONSTRAINT transfer_pairs_status_check CHECK (status IN ('proposed', 'confirmed', 'rejected')),
  fee_minor bigint NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT transfer_pairs_revision_check CHECK (revision >= 1),
  CONSTRAINT transfer_pairs_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT transfer_pairs_distinct_tx_check
    CHECK (left_transaction_id <> right_transaction_id),
  CONSTRAINT transfer_pairs_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT transfer_pairs_left_tx_fk
    FOREIGN KEY (workspace_id, scope_id, left_transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT transfer_pairs_right_tx_fk
    FOREIGN KEY (workspace_id, scope_id, right_transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX transfer_pairs_scope_fk_idx
  ON public.transfer_pairs (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX transfer_pairs_ws_scope_left_active_uidx
  ON public.transfer_pairs (workspace_id, scope_id, left_transaction_id)
  WHERE status IN ('proposed', 'confirmed');

CREATE UNIQUE INDEX transfer_pairs_ws_scope_right_active_uidx
  ON public.transfer_pairs (workspace_id, scope_id, right_transaction_id)
  WHERE status IN ('proposed', 'confirmed');

CREATE INDEX transfer_pairs_ws_scope_status_idx
  ON public.transfer_pairs (workspace_id, scope_id, status, created_at DESC, id);

SELECT app_rls.apply_domain_table_policies('public.transfer_pairs'::regclass);
REVOKE ALL ON TABLE public.transfer_pairs FROM tresorium_auth, tresorium_audit;

-- 4. public.tags
CREATE TABLE public.tags (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT tags_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT tags_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  color text NULL
    CONSTRAINT tags_color_check CHECK (color IS NULL OR length(btrim(color)) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT tags_revision_check CHECK (revision >= 1),
  CONSTRAINT tags_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT tags_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX tags_scope_fk_idx
  ON public.tags (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX tags_ws_scope_name_lower_uidx
  ON public.tags (workspace_id, scope_id, lower(btrim(name)));

SELECT app_rls.apply_domain_table_policies('public.tags'::regclass);
REVOKE ALL ON TABLE public.tags FROM tresorium_auth, tresorium_audit;

-- 5. public.transaction_tags
CREATE TABLE public.transaction_tags (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT transaction_tags_visibility_check CHECK (visibility IN ('private', 'shared')),
  transaction_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT transaction_tags_revision_check CHECK (revision >= 1),
  CONSTRAINT transaction_tags_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT transaction_tags_ws_scope_tx_tag_unique
    UNIQUE (workspace_id, scope_id, transaction_id, tag_id),
  CONSTRAINT transaction_tags_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT transaction_tags_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT transaction_tags_tag_fk
    FOREIGN KEY (workspace_id, scope_id, tag_id)
    REFERENCES public.tags(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX transaction_tags_scope_fk_idx
  ON public.transaction_tags (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX transaction_tags_ws_scope_tag_idx
  ON public.transaction_tags (workspace_id, scope_id, tag_id, transaction_id);

SELECT app_rls.apply_domain_table_policies('public.transaction_tags'::regclass);
REVOKE ALL ON TABLE public.transaction_tags FROM tresorium_auth, tresorium_audit;

-- 6. public.rules
CREATE TABLE public.rules (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rules_visibility_check CHECK (visibility IN ('private', 'shared')),
  priority integer NOT NULL DEFAULT 100,
  name text NOT NULL
    CONSTRAINT rules_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  filters jsonb NOT NULL
    CONSTRAINT rules_filters_check CHECK (jsonb_typeof(filters) = 'object'),
  category_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  source_fingerprint text NULL
    CONSTRAINT rules_source_fingerprint_check CHECK (
      source_fingerprint IS NULL OR length(btrim(source_fingerprint)) BETWEEN 1 AND 128
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rules_revision_check CHECK (revision >= 1),
  CONSTRAINT rules_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rules_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT rules_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX rules_scope_fk_idx
  ON public.rules (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX rules_ws_scope_priority_id_idx
  ON public.rules (workspace_id, scope_id, priority, id);

CREATE INDEX rules_ws_scope_category_idx
  ON public.rules (workspace_id, scope_id, category_id);

SELECT app_rls.apply_domain_table_policies('public.rules'::regclass);
REVOKE ALL ON TABLE public.rules FROM tresorium_auth, tresorium_audit;

-- 7. public.import_batches
CREATE TABLE public.import_batches (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT import_batches_visibility_check CHECK (visibility IN ('private', 'shared')),
  account_id uuid NOT NULL,
  format text NOT NULL
    CONSTRAINT import_batches_format_check CHECK (format IN ('csv', 'xlsx', 'mt940', 'camt053', 'ofx')),
  parser_id text NULL
    CONSTRAINT import_batches_parser_id_check CHECK (
      parser_id IS NULL OR length(btrim(parser_id)) BETWEEN 1 AND 120
    ),
  input_hash text NOT NULL
    CONSTRAINT import_batches_input_hash_check CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'preview'
    CONSTRAINT import_batches_status_check CHECK (status IN ('preview', 'committed', 'expired', 'failed')),
  row_count integer NOT NULL DEFAULT 0
    CONSTRAINT import_batches_row_count_check CHECK (row_count >= 0),
  expires_at timestamptz NOT NULL,
  committed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT import_batches_revision_check CHECK (revision >= 1),
  CONSTRAINT import_batches_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT import_batches_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT import_batches_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX import_batches_scope_fk_idx
  ON public.import_batches (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX import_batches_ws_scope_account_created_idx
  ON public.import_batches (workspace_id, scope_id, account_id, created_at DESC, id);

CREATE INDEX import_batches_ws_scope_status_expires_idx
  ON public.import_batches (workspace_id, scope_id, status, expires_at);

SELECT app_rls.apply_domain_table_policies('public.import_batches'::regclass);
REVOKE ALL ON TABLE public.import_batches FROM tresorium_auth, tresorium_audit;

-- 8. public.import_rows
CREATE TABLE public.import_rows (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT import_rows_visibility_check CHECK (visibility IN ('private', 'shared')),
  batch_id uuid NOT NULL,
  row_index integer NOT NULL
    CONSTRAINT import_rows_row_index_check CHECK (row_index >= 0),
  booked_on date NOT NULL,
  occurred_on date NULL,
  amount_minor bigint NOT NULL,
  currency text NOT NULL
    CONSTRAINT import_rows_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  payee text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  source_id text NULL
    CONSTRAINT import_rows_source_id_check CHECK (
      source_id IS NULL OR length(btrim(source_id)) BETWEEN 1 AND 256
    ),
  fingerprint text NOT NULL
    CONSTRAINT import_rows_fingerprint_check CHECK (length(btrim(fingerprint)) BETWEEN 1 AND 128),
  decision text NOT NULL DEFAULT 'import'
    CONSTRAINT import_rows_decision_check CHECK (decision IN ('import', 'duplicate', 'conflict', 'skip', 'error')),
  error_code text NULL
    CONSTRAINT import_rows_error_code_check CHECK (
      error_code IS NULL OR length(btrim(error_code)) BETWEEN 1 AND 128
    ),
  transaction_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT import_rows_revision_check CHECK (revision >= 1),
  CONSTRAINT import_rows_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT import_rows_ws_scope_batch_row_unique
    UNIQUE (workspace_id, scope_id, batch_id, row_index),
  CONSTRAINT import_rows_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT import_rows_batch_fk
    FOREIGN KEY (workspace_id, scope_id, batch_id)
    REFERENCES public.import_batches(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT import_rows_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX import_rows_scope_fk_idx
  ON public.import_rows (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX import_rows_ws_scope_tx_idx
  ON public.import_rows (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX import_rows_ws_scope_batch_decision_idx
  ON public.import_rows (workspace_id, scope_id, batch_id, decision, row_index);

SELECT app_rls.apply_domain_table_policies('public.import_rows'::regclass);
REVOKE ALL ON TABLE public.import_rows FROM tresorium_auth, tresorium_audit;

-- 9. public.mapping_templates
CREATE TABLE public.mapping_templates (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT mapping_templates_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT mapping_templates_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  format text NOT NULL
    CONSTRAINT mapping_templates_format_check CHECK (format IN ('csv', 'xlsx')),
  config jsonb NOT NULL
    CONSTRAINT mapping_templates_config_check CHECK (jsonb_typeof(config) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT mapping_templates_revision_check CHECK (revision >= 1),
  CONSTRAINT mapping_templates_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT mapping_templates_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX mapping_templates_scope_fk_idx
  ON public.mapping_templates (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX mapping_templates_ws_scope_name_lower_uidx
  ON public.mapping_templates (workspace_id, scope_id, lower(btrim(name)));

SELECT app_rls.apply_domain_table_policies('public.mapping_templates'::regclass);
REVOKE ALL ON TABLE public.mapping_templates FROM tresorium_auth, tresorium_audit;
