-- 024_crypto.sql: M3-08 watch-only public crypto addresses, append-only balance observations,
-- separated manual/exchange CSV crypto positions, and explicit reconciliation decisions.

-- =============================================================================
-- 1. public.crypto_addresses (watch-only public addresses with explicit disclosure)
-- =============================================================================

CREATE TABLE public.crypto_addresses (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT crypto_addresses_visibility_check CHECK (visibility IN ('private', 'shared')),
  chain text NOT NULL
    CONSTRAINT crypto_addresses_chain_check CHECK (
      chain IN ('bitcoin', 'ethereum', 'base', 'arbitrum', 'polygon', 'solana')
    ),
  address text NOT NULL
    CONSTRAINT crypto_addresses_address_check CHECK (length(btrim(address)) BETWEEN 16 AND 128),
  canonical_address text NOT NULL
    CONSTRAINT crypto_addresses_canonical_address_check CHECK (
      length(btrim(canonical_address)) BETWEEN 16 AND 128
    ),
  label text NOT NULL
    CONSTRAINT crypto_addresses_label_check CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  coingecko_id text NOT NULL
    CONSTRAINT crypto_addresses_coingecko_id_check CHECK (
      coingecko_id ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(coingecko_id) BETWEEN 1 AND 56
    ),
  native_symbol text NOT NULL
    CONSTRAINT crypto_addresses_native_symbol_check CHECK (native_symbol ~ '^[A-Z0-9._-]{1,16}$'),
  disclosure_acknowledged_at timestamptz NOT NULL,
  latest_atoms numeric(78,0) NULL
    CONSTRAINT crypto_addresses_latest_atoms_check CHECK (latest_atoms IS NULL OR latest_atoms >= 0),
  latest_scale smallint NULL
    CONSTRAINT crypto_addresses_latest_scale_check CHECK (
      latest_scale IS NULL OR latest_scale BETWEEN 8 AND 18
    ),
  latest_observed_at timestamptz NULL,
  latest_provider text NULL
    CONSTRAINT crypto_addresses_latest_provider_check CHECK (
      latest_provider IS NULL OR length(btrim(latest_provider)) BETWEEN 1 AND 64
    ),
  reconciliation_status text NOT NULL DEFAULT 'pending_observation'
    CONSTRAINT crypto_addresses_reconcile_status_check CHECK (
      reconciliation_status IN ('aligned', 'conflict', 'resolved', 'pending_observation')
    ),
  reconciliation_choice text NULL
    CONSTRAINT crypto_addresses_reconcile_choice_check CHECK (
      reconciliation_choice IS NULL OR reconciliation_choice IN ('prefer_observed', 'prefer_manual')
    ),
  reconciled_at timestamptz NULL,
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT crypto_addresses_revision_check CHECK (revision >= 1),
  CONSTRAINT crypto_addresses_latest_consistency_check CHECK (
    (
      latest_atoms IS NULL
      AND latest_scale IS NULL
      AND latest_observed_at IS NULL
      AND latest_provider IS NULL
    )
    OR (
      latest_atoms IS NOT NULL
      AND latest_scale IS NOT NULL
      AND latest_observed_at IS NOT NULL
      AND latest_provider IS NOT NULL
    )
  ),
  CONSTRAINT crypto_addresses_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT crypto_addresses_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT crypto_addresses_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX crypto_addresses_scope_fk_idx
  ON public.crypto_addresses (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX crypto_addresses_ws_scope_active_uidx
  ON public.crypto_addresses (workspace_id, scope_id, chain, canonical_address)
  WHERE archived_at IS NULL;

CREATE INDEX crypto_addresses_ws_scope_lookup_idx
  ON public.crypto_addresses (workspace_id, scope_id, chain, coingecko_id, created_at ASC, id ASC);

CREATE FUNCTION app_rls.enforce_crypto_address_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.chain IS DISTINCT FROM OLD.chain
     OR NEW.address IS DISTINCT FROM OLD.address
     OR NEW.canonical_address IS DISTINCT FROM OLD.canonical_address
     OR NEW.coingecko_id IS DISTINCT FROM OLD.coingecko_id
     OR NEW.native_symbol IS DISTINCT FROM OLD.native_symbol
     OR NEW.disclosure_acknowledged_at IS DISTINCT FROM OLD.disclosure_acknowledged_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Crypto address identity and provider disclosure fields are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_crypto_address_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER crypto_addresses_immutable_trg
  BEFORE UPDATE ON public.crypto_addresses
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_crypto_address_immutability();

SELECT app_rls.apply_domain_table_policies('public.crypto_addresses'::regclass);
REVOKE ALL ON TABLE public.crypto_addresses
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.crypto_addresses
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 2. public.crypto_balance_observations (append-only RPC balance snapshots)
-- =============================================================================

CREATE TABLE public.crypto_balance_observations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT crypto_balance_observations_visibility_check CHECK (visibility IN ('private', 'shared')),
  address_id uuid NOT NULL,
  chain text NOT NULL
    CONSTRAINT crypto_balance_observations_chain_check CHECK (
      chain IN ('bitcoin', 'ethereum', 'base', 'arbitrum', 'polygon', 'solana')
    ),
  coingecko_id text NOT NULL
    CONSTRAINT crypto_balance_observations_coingecko_id_check CHECK (
      coingecko_id ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(coingecko_id) BETWEEN 1 AND 56
    ),
  observed_at timestamptz NOT NULL,
  atoms numeric(78,0) NOT NULL
    CONSTRAINT crypto_balance_observations_atoms_check CHECK (atoms >= 0),
  scale smallint NOT NULL
    CONSTRAINT crypto_balance_observations_scale_check CHECK (scale BETWEEN 8 AND 18),
  provider text NOT NULL
    CONSTRAINT crypto_balance_observations_provider_check CHECK (length(btrim(provider)) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT crypto_balance_observations_revision_check CHECK (revision >= 1),
  CONSTRAINT crypto_balance_observations_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT crypto_balance_observations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT crypto_balance_observations_address_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, address_id)
    REFERENCES public.crypto_addresses(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX crypto_balance_observations_scope_fk_idx
  ON public.crypto_balance_observations (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX crypto_balance_observations_addr_time_idx
  ON public.crypto_balance_observations (workspace_id, scope_id, address_id, observed_at DESC, created_at DESC, id DESC);

CREATE FUNCTION app_rls.enforce_crypto_observation_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'crypto_balance_observations rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_crypto_observation_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER crypto_balance_observations_append_only_trg
  BEFORE UPDATE OR DELETE ON public.crypto_balance_observations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_crypto_observation_append_only();

SELECT app_rls.apply_domain_table_policies('public.crypto_balance_observations'::regclass);
REVOKE ALL ON TABLE public.crypto_balance_observations
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE, UPDATE ON TABLE public.crypto_balance_observations
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 3. public.crypto_manual_positions (manual & exchange CSV crypto holdings)
-- =============================================================================

CREATE TABLE public.crypto_manual_positions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT crypto_manual_positions_visibility_check CHECK (visibility IN ('private', 'shared')),
  source text NOT NULL
    CONSTRAINT crypto_manual_positions_source_check CHECK (source IN ('manual', 'exchange_csv')),
  trade_kind text NOT NULL DEFAULT 'buy'
    CONSTRAINT crypto_manual_positions_trade_kind_check CHECK (
      trade_kind IN ('buy', 'sell', 'deposit', 'withdrawal', 'fee')
    ),
  chain text NOT NULL
    CONSTRAINT crypto_manual_positions_chain_check CHECK (
      chain IN ('bitcoin', 'ethereum', 'base', 'arbitrum', 'polygon', 'solana', 'other')
    ),
  coingecko_id text NOT NULL
    CONSTRAINT crypto_manual_positions_coingecko_id_check CHECK (
      coingecko_id ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(coingecko_id) BETWEEN 1 AND 56
    ),
  symbol text NOT NULL
    CONSTRAINT crypto_manual_positions_symbol_check CHECK (symbol ~ '^[A-Z0-9._-]{1,32}$'),
  atoms numeric(78,0) NOT NULL
    CONSTRAINT crypto_manual_positions_atoms_check CHECK (atoms >= 0),
  scale smallint NOT NULL
    CONSTRAINT crypto_manual_positions_scale_check CHECK (scale BETWEEN 8 AND 18),
  cost_basis_minor bigint NULL,
  cost_basis_currency text NULL
    CONSTRAINT crypto_manual_positions_cost_ccy_check CHECK (
      cost_basis_currency IS NULL OR cost_basis_currency ~ '^[A-Z]{3}$'
    ),
  fee_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT crypto_manual_positions_fee_minor_check CHECK (fee_minor >= 0),
  fee_currency text NULL
    CONSTRAINT crypto_manual_positions_fee_ccy_check CHECK (
      fee_currency IS NULL OR fee_currency ~ '^[A-Z]{3}$'
    ),
  acquired_at timestamptz NOT NULL,
  tax_day date NOT NULL,
  external_id text NULL
    CONSTRAINT crypto_manual_positions_external_id_check CHECK (
      external_id IS NULL OR length(btrim(external_id)) BETWEEN 1 AND 256
    ),
  notes text NULL
    CONSTRAINT crypto_manual_positions_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT crypto_manual_positions_revision_check CHECK (revision >= 1),
  CONSTRAINT crypto_manual_positions_qty_kind_check CHECK (
    trade_kind = 'fee' OR atoms > 0
  ),
  CONSTRAINT crypto_manual_positions_cost_consistency_check CHECK (
    (cost_basis_minor IS NULL AND cost_basis_currency IS NULL)
    OR (cost_basis_minor IS NOT NULL AND cost_basis_minor >= 0 AND cost_basis_currency IS NOT NULL)
  ),
  CONSTRAINT crypto_manual_positions_fee_consistency_check CHECK (
    (fee_minor = 0 AND fee_currency IS NULL)
    OR (fee_minor >= 0 AND fee_currency IS NOT NULL)
  ),
  CONSTRAINT crypto_manual_positions_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT crypto_manual_positions_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX crypto_manual_positions_scope_fk_idx
  ON public.crypto_manual_positions (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX crypto_manual_positions_ws_scope_asset_idx
  ON public.crypto_manual_positions (workspace_id, scope_id, chain, coingecko_id, acquired_at ASC, id ASC);

CREATE UNIQUE INDEX crypto_manual_positions_ws_scope_external_uidx
  ON public.crypto_manual_positions (workspace_id, scope_id, external_id)
  WHERE external_id IS NOT NULL;

SELECT app_rls.apply_domain_table_policies('public.crypto_manual_positions'::regclass);
REVOKE ALL ON TABLE public.crypto_manual_positions
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. public.crypto_reconciliations (explicit manual vs observed conflict resolution)
-- =============================================================================

CREATE TABLE public.crypto_reconciliations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT crypto_reconciliations_visibility_check CHECK (visibility IN ('private', 'shared')),
  chain text NOT NULL
    CONSTRAINT crypto_reconciliations_chain_check CHECK (
      chain IN ('bitcoin', 'ethereum', 'base', 'arbitrum', 'polygon', 'solana')
    ),
  coingecko_id text NOT NULL
    CONSTRAINT crypto_reconciliations_coingecko_id_check CHECK (
      coingecko_id ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(coingecko_id) BETWEEN 1 AND 56
    ),
  choice text NOT NULL
    CONSTRAINT crypto_reconciliations_choice_check CHECK (
      choice IN ('prefer_observed', 'prefer_manual')
    ),
  manual_atoms numeric(78,0) NOT NULL,
  observed_atoms numeric(78,0) NOT NULL
    CONSTRAINT crypto_reconciliations_observed_atoms_check CHECK (observed_atoms >= 0),
  delta_atoms numeric(78,0) NOT NULL,
  scale smallint NOT NULL
    CONSTRAINT crypto_reconciliations_scale_check CHECK (scale BETWEEN 8 AND 18),
  reconciled_at timestamptz NOT NULL DEFAULT now(),
  note text NULL
    CONSTRAINT crypto_reconciliations_note_check CHECK (note IS NULL OR length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT crypto_reconciliations_revision_check CHECK (revision >= 1),
  CONSTRAINT crypto_reconciliations_delta_consistency_check CHECK (
    delta_atoms = observed_atoms - manual_atoms
  ),
  CONSTRAINT crypto_reconciliations_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT crypto_reconciliations_ws_scope_asset_unique
    UNIQUE (workspace_id, scope_id, chain, coingecko_id),
  CONSTRAINT crypto_reconciliations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX crypto_reconciliations_scope_fk_idx
  ON public.crypto_reconciliations (workspace_id, scope_id, owner_user_id, visibility);

SELECT app_rls.apply_domain_table_policies('public.crypto_reconciliations'::regclass);
REVOKE ALL ON TABLE public.crypto_reconciliations
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
