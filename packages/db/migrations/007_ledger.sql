-- 007_ledger.sql: RLS-protected ledger accounts and transactions tables with separate opening balances, hierarchy, and nullable B2B seam columns.

-- 1. public.accounts
CREATE TABLE public.accounts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT accounts_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT accounts_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  kind text NOT NULL
    CONSTRAINT accounts_kind_check CHECK (
      kind IN ('checking', 'savings', 'cash', 'credit', 'payment', 'subaccount')
    ),
  currency text NOT NULL
    CONSTRAINT accounts_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  parent_account_id uuid NULL,
  opening_balance_minor bigint NOT NULL DEFAULT 0,
  opening_balance_on date NOT NULL,
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT accounts_revision_check CHECK (revision >= 1),
  CONSTRAINT accounts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT accounts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT accounts_parent_account_fk
    FOREIGN KEY (workspace_id, scope_id, parent_account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT accounts_no_self_parent_check
    CHECK (parent_account_id IS NULL OR parent_account_id <> id)
);

CREATE INDEX accounts_scope_fk_idx
  ON public.accounts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX accounts_ws_scope_parent_idx
  ON public.accounts (workspace_id, scope_id, parent_account_id)
  WHERE parent_account_id IS NOT NULL;

CREATE INDEX accounts_ws_scope_active_idx
  ON public.accounts (workspace_id, scope_id, created_at, id)
  WHERE archived_at IS NULL;

SELECT app_rls.apply_domain_table_policies('public.accounts'::regclass);

-- 2. public.transactions
CREATE TABLE public.transactions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT transactions_visibility_check CHECK (visibility IN ('private', 'shared')),
  account_id uuid NOT NULL,
  booked_on date NOT NULL,
  occurred_on date NULL,
  amount_minor bigint NOT NULL,
  currency text NOT NULL
    CONSTRAINT transactions_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  base_amount_minor bigint NULL,
  base_currency text NULL
    CONSTRAINT transactions_base_currency_check CHECK (
      base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$'
    ),
  fx_snapshot_id uuid NULL,
  payee text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  category_id uuid NULL,
  source text NOT NULL DEFAULT 'manual'
    CONSTRAINT transactions_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  source_id text NULL
    CONSTRAINT transactions_source_id_check CHECK (
      source_id IS NULL OR length(btrim(source_id)) BETWEEN 1 AND 256
    ),
  fingerprint text NULL
    CONSTRAINT transactions_fingerprint_check CHECK (
      fingerprint IS NULL OR length(btrim(fingerprint)) BETWEEN 1 AND 128
    ),
  status text NOT NULL DEFAULT 'posted'
    CONSTRAINT transactions_status_check CHECK (status IN ('posted', 'voided')),
  voided_at timestamptz NULL,
  tax_deductible_pct_bps integer NULL
    CONSTRAINT transactions_tax_deductible_pct_bps_check CHECK (
      tax_deductible_pct_bps IS NULL
      OR (tax_deductible_pct_bps >= 0 AND tax_deductible_pct_bps <= 10000)
    ),
  cost_center text NULL
    CONSTRAINT transactions_cost_center_check CHECK (
      cost_center IS NULL OR length(btrim(cost_center)) <= 120
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT transactions_revision_check CHECK (revision >= 1),
  CONSTRAINT transactions_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT transactions_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT transactions_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX transactions_scope_fk_idx
  ON public.transactions (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX transactions_ws_scope_account_booked_id_idx
  ON public.transactions (workspace_id, scope_id, account_id, booked_on, id);

CREATE UNIQUE INDEX transactions_ws_scope_account_source_id_uidx
  ON public.transactions (workspace_id, scope_id, account_id, source_id)
  WHERE source_id IS NOT NULL;

CREATE INDEX transactions_ws_scope_account_fingerprint_idx
  ON public.transactions (workspace_id, scope_id, account_id, fingerprint)
  WHERE fingerprint IS NOT NULL;

SELECT app_rls.apply_domain_table_policies('public.transactions'::regclass);
