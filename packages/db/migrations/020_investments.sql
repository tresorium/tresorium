-- 020_investments.sql: M3-01 investment portfolios, global instrument dictionary, immutable versioned trade & cash ledger,
-- and M3-12-ready retirement contribution limits & contributions tables with strict PostgreSQL FORCE RLS and composite FKs.

-- =============================================================================
-- 1. public.instruments (shared public financial instrument catalog, zero tenant IDs)
-- =============================================================================

CREATE TABLE public.instruments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  isin text NULL
    CONSTRAINT instruments_isin_check CHECK (
      isin IS NULL OR (isin = upper(btrim(isin)) AND length(isin) BETWEEN 2 AND 32)
    ),
  mic text NULL
    CONSTRAINT instruments_mic_check CHECK (
      mic IS NULL OR (mic = upper(btrim(mic)) AND length(mic) BETWEEN 2 AND 16)
    ),
  symbol text NOT NULL
    CONSTRAINT instruments_symbol_check CHECK (length(btrim(symbol)) BETWEEN 1 AND 64),
  name text NOT NULL
    CONSTRAINT instruments_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  kind text NOT NULL
    CONSTRAINT instruments_kind_check CHECK (
      kind IN ('equity', 'etf', 'fund', 'bond', 'crypto', 'metal', 'other')
    ),
  currency text NOT NULL
    CONSTRAINT instruments_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  scale smallint NOT NULL DEFAULT 8
    CONSTRAINT instruments_scale_check CHECK (scale BETWEEN 0 AND 18),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX instruments_isin_mic_ccy_uidx
  ON public.instruments (isin, COALESCE(mic, ''), currency)
  WHERE isin IS NOT NULL;

CREATE UNIQUE INDEX instruments_symbol_mic_ccy_kind_uidx
  ON public.instruments (symbol, COALESCE(mic, ''), currency, kind)
  WHERE isin IS NULL;

CREATE INDEX instruments_isin_idx
  ON public.instruments (isin)
  WHERE isin IS NOT NULL;

CREATE INDEX instruments_symbol_idx
  ON public.instruments (symbol);

CREATE FUNCTION app_rls.enforce_instrument_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.isin IS DISTINCT FROM OLD.isin
     OR NEW.mic IS DISTINCT FROM OLD.mic
     OR NEW.symbol IS DISTINCT FROM OLD.symbol
     OR NEW.name IS DISTINCT FROM OLD.name
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.scale IS DISTINCT FROM OLD.scale
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Instrument catalog fields are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_instrument_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER instruments_immutable_trg
  BEFORE UPDATE ON public.instruments
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_instrument_immutability();

ALTER TABLE public.instruments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instruments FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.instruments
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT, INSERT, UPDATE ON TABLE public.instruments TO tresorium_app, tresorium_worker;

CREATE POLICY instruments_select_policy ON public.instruments
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY instruments_insert_policy ON public.instruments
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (true);

CREATE POLICY instruments_update_policy ON public.instruments
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 2. public.portfolios (tenant-scoped broker accounts & tax wrappers)
-- =============================================================================

CREATE TABLE public.portfolios (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT portfolios_visibility_check CHECK (visibility IN ('private', 'shared')),
  name text NOT NULL
    CONSTRAINT portfolios_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  tax_wrapper text NOT NULL DEFAULT 'taxable'
    CONSTRAINT portfolios_tax_wrapper_check CHECK (
      tax_wrapper IN ('taxable', 'ike', 'ikze', 'oipe', 'ppe', 'ppk', 'other')
    ),
  asset_class text NOT NULL DEFAULT 'mixed'
    CONSTRAINT portfolios_asset_class_check CHECK (
      asset_class IN ('mixed', 'equity', 'etf', 'fund', 'bond', 'crypto', 'metal')
    ),
  currency text NOT NULL
    CONSTRAINT portfolios_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  broker_name text NULL
    CONSTRAINT portfolios_broker_name_check CHECK (
      broker_name IS NULL OR length(btrim(broker_name)) BETWEEN 1 AND 120
    ),
  settlement_account_id uuid NULL,
  notes text NULL
    CONSTRAINT portfolios_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT portfolios_revision_check CHECK (revision >= 1),
  CONSTRAINT portfolios_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT portfolios_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT portfolios_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT portfolios_settlement_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, settlement_account_id)
    REFERENCES public.accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX portfolios_scope_fk_idx
  ON public.portfolios (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX portfolios_ws_scope_active_idx
  ON public.portfolios (workspace_id, scope_id, created_at ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE INDEX portfolios_ws_scope_settlement_idx
  ON public.portfolios (workspace_id, scope_id, settlement_account_id)
  WHERE settlement_account_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_portfolio_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Portfolio id, currency, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_portfolio_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER portfolios_immutable_trg
  BEFORE UPDATE ON public.portfolios
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_portfolio_immutability();

SELECT app_rls.apply_domain_table_policies('public.portfolios'::regclass);
REVOKE ALL ON TABLE public.portfolios
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.trades (tenant-scoped immutable versioned investment trade ledger)
-- =============================================================================

CREATE TABLE public.trades (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT trades_visibility_check CHECK (visibility IN ('private', 'shared')),
  portfolio_id uuid NOT NULL,
  instrument_id uuid NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  kind text NOT NULL
    CONSTRAINT trades_kind_check CHECK (
      kind IN ('buy', 'sell', 'split', 'fee', 'dividend', 'deposit', 'withdrawal')
    ),
  occurred_at timestamptz NOT NULL,
  sequence integer NOT NULL DEFAULT 0
    CONSTRAINT trades_sequence_check CHECK (sequence >= 0),
  tax_day date NOT NULL,
  qty_atoms numeric(78,0) NULL,
  qty_scale smallint NULL,
  gross_minor bigint NULL,
  gross_currency text NULL
    CONSTRAINT trades_gross_currency_check CHECK (
      gross_currency IS NULL OR gross_currency ~ '^[A-Z]{3}$'
    ),
  fee_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT trades_fee_minor_check CHECK (fee_minor >= 0),
  fee_currency text NULL
    CONSTRAINT trades_fee_currency_check CHECK (
      fee_currency IS NULL OR fee_currency ~ '^[A-Z]{3}$'
    ),
  split_n numeric(78,0) NULL,
  split_d numeric(78,0) NULL,
  external_id text NULL
    CONSTRAINT trades_external_id_check CHECK (
      external_id IS NULL OR length(btrim(external_id)) BETWEEN 1 AND 256
    ),
  settlement_account_id uuid NULL,
  linked_transaction_id uuid NULL,
  cash_posted boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT trades_status_check CHECK (status IN ('active', 'superseded', 'voided')),
  version integer NOT NULL DEFAULT 1
    CONSTRAINT trades_version_check CHECK (version >= 1),
  supersedes_trade_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT trades_revision_check CHECK (revision >= 1),
  CONSTRAINT trades_qty_consistency_check CHECK (
    (qty_atoms IS NULL AND qty_scale IS NULL)
    OR (qty_atoms IS NOT NULL AND qty_atoms > 0 AND qty_scale IS NOT NULL AND qty_scale BETWEEN 0 AND 18)
  ),
  CONSTRAINT trades_gross_consistency_check CHECK (
    (gross_minor IS NULL AND gross_currency IS NULL)
    OR (gross_minor IS NOT NULL AND gross_currency IS NOT NULL)
  ),
  CONSTRAINT trades_fee_consistency_check CHECK (
    (fee_minor = 0 AND fee_currency IS NULL)
    OR (fee_minor >= 0 AND fee_currency IS NOT NULL)
  ),
  CONSTRAINT trades_split_consistency_check CHECK (
    (split_n IS NULL AND split_d IS NULL)
    OR (split_n IS NOT NULL AND split_d IS NOT NULL AND split_n > 0 AND split_d > 0)
  ),
  CONSTRAINT trades_kind_fields_check CHECK (
    (
      kind IN ('buy', 'sell')
      AND instrument_id IS NOT NULL
      AND qty_atoms IS NOT NULL AND qty_atoms > 0
      AND gross_minor IS NOT NULL AND gross_minor >= 0
      AND split_n IS NULL AND split_d IS NULL
    )
    OR (
      kind = 'split'
      AND instrument_id IS NOT NULL
      AND split_n IS NOT NULL AND split_d IS NOT NULL AND split_n > 0 AND split_d > 0
      AND qty_atoms IS NULL
      AND gross_minor IS NULL
      AND fee_minor = 0
    )
    OR (
      kind = 'dividend'
      AND instrument_id IS NOT NULL
      AND gross_minor IS NOT NULL AND gross_minor > 0
      AND qty_atoms IS NULL
      AND split_n IS NULL AND split_d IS NULL
    )
    OR (
      kind = 'fee'
      AND fee_minor > 0 AND fee_currency IS NOT NULL
      AND qty_atoms IS NULL
      AND gross_minor IS NULL
      AND split_n IS NULL AND split_d IS NULL
    )
    OR (
      kind IN ('deposit', 'withdrawal')
      AND instrument_id IS NULL
      AND gross_minor IS NOT NULL AND gross_minor > 0
      AND qty_atoms IS NULL
      AND split_n IS NULL AND split_d IS NULL
    )
  ),
  CONSTRAINT trades_cash_consistency_check CHECK (
    NOT cash_posted OR linked_transaction_id IS NOT NULL
  ),
  CONSTRAINT trades_no_self_supersede_check CHECK (
    supersedes_trade_id IS NULL OR supersedes_trade_id <> id
  ),
  CONSTRAINT trades_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT trades_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT trades_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT trades_settlement_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, settlement_account_id)
    REFERENCES public.accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT trades_linked_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, linked_transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT trades_supersedes_fk
    FOREIGN KEY (workspace_id, scope_id, supersedes_trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX trades_scope_fk_idx
  ON public.trades (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX trades_ws_scope_portfolio_order_idx
  ON public.trades (workspace_id, scope_id, portfolio_id, occurred_at ASC, sequence ASC, id ASC);

CREATE INDEX trades_ws_scope_portfolio_inst_order_idx
  ON public.trades (workspace_id, scope_id, portfolio_id, instrument_id, occurred_at ASC, sequence ASC, id ASC)
  WHERE instrument_id IS NOT NULL;

CREATE INDEX trades_ws_scope_settlement_idx
  ON public.trades (workspace_id, scope_id, settlement_account_id)
  WHERE settlement_account_id IS NOT NULL;

CREATE UNIQUE INDEX trades_ws_scope_portfolio_external_active_uidx
  ON public.trades (workspace_id, scope_id, portfolio_id, external_id)
  WHERE external_id IS NOT NULL AND status = 'active';

CREATE UNIQUE INDEX trades_ws_scope_portfolio_external_version_uidx
  ON public.trades (workspace_id, scope_id, portfolio_id, external_id, version)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX trades_ws_scope_linked_tx_uidx
  ON public.trades (workspace_id, scope_id, linked_transaction_id)
  WHERE linked_transaction_id IS NOT NULL AND status = 'active';

CREATE FUNCTION app_rls.enforce_trade_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.instrument_id IS DISTINCT FROM OLD.instrument_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.sequence IS DISTINCT FROM OLD.sequence
     OR NEW.tax_day IS DISTINCT FROM OLD.tax_day
     OR NEW.qty_atoms IS DISTINCT FROM OLD.qty_atoms
     OR NEW.qty_scale IS DISTINCT FROM OLD.qty_scale
     OR NEW.gross_minor IS DISTINCT FROM OLD.gross_minor
     OR NEW.gross_currency IS DISTINCT FROM OLD.gross_currency
     OR NEW.fee_minor IS DISTINCT FROM OLD.fee_minor
     OR NEW.fee_currency IS DISTINCT FROM OLD.fee_currency
     OR NEW.split_n IS DISTINCT FROM OLD.split_n
     OR NEW.split_d IS DISTINCT FROM OLD.split_d
     OR NEW.external_id IS DISTINCT FROM OLD.external_id
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.supersedes_trade_id IS DISTINCT FROM OLD.supersedes_trade_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Recorded trade event fields are immutable; create a superseding version instead'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.status <> 'active' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Non-active trade status cannot be changed'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.linked_transaction_id IS NOT NULL
     AND NEW.linked_transaction_id IS DISTINCT FROM OLD.linked_transaction_id THEN
    RAISE EXCEPTION 'Linked settlement transaction cannot be reassigned once attached'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.cash_posted AND NOT NEW.cash_posted THEN
    RAISE EXCEPTION 'Trade cash_posted flag cannot be reverted'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_trade_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER trades_immutable_trg
  BEFORE UPDATE ON public.trades
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_trade_immutability();

SELECT app_rls.apply_domain_table_policies('public.trades'::regclass);
REVOKE ALL ON TABLE public.trades
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. public.contribution_limits (shared public statutory limit catalog for M3-12)
-- =============================================================================

CREATE TABLE public.contribution_limits (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  country text NOT NULL DEFAULT 'PL'
    CONSTRAINT contribution_limits_country_check CHECK (country ~ '^[A-Z]{2}$'),
  year integer NOT NULL
    CONSTRAINT contribution_limits_year_check CHECK (year BETWEEN 1999 AND 2100),
  kind text NOT NULL
    CONSTRAINT contribution_limits_kind_check CHECK (
      kind IN ('ike', 'ikze', 'oipe', 'ppe', 'ppk')
    ),
  employment_profile text NOT NULL DEFAULT 'standard'
    CONSTRAINT contribution_limits_employment_profile_check CHECK (
      length(btrim(employment_profile)) BETWEEN 1 AND 64
    ),
  allowed_minor bigint NULL
    CONSTRAINT contribution_limits_allowed_minor_check CHECK (
      allowed_minor IS NULL OR allowed_minor >= 0
    ),
  rate_bps integer NULL
    CONSTRAINT contribution_limits_rate_bps_check CHECK (
      rate_bps IS NULL OR (rate_bps >= 0 AND rate_bps <= 10000)
    ),
  currency text NOT NULL DEFAULT 'PLN'
    CONSTRAINT contribution_limits_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  source text NOT NULL
    CONSTRAINT contribution_limits_source_check CHECK (
      length(btrim(source)) BETWEEN 1 AND 128
    ),
  effective_from date NOT NULL,
  version integer NOT NULL DEFAULT 1
    CONSTRAINT contribution_limits_version_check CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contribution_limits_country_year_kind_profile_version_unique
    UNIQUE (country, year, kind, employment_profile, version)
);

CREATE INDEX contribution_limits_lookup_idx
  ON public.contribution_limits (country, year, kind, employment_profile, version DESC);

ALTER TABLE public.contribution_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contribution_limits FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.contribution_limits
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT ON TABLE public.contribution_limits TO tresorium_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.contribution_limits TO tresorium_worker;

CREATE POLICY contribution_limits_select_policy ON public.contribution_limits
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY contribution_limits_insert_policy ON public.contribution_limits
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_worker
  WITH CHECK (true);

CREATE POLICY contribution_limits_update_policy ON public.contribution_limits
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 5. public.contributions (tenant-scoped IKE/IKZE/OIPE/PPE/PPK contributions for M3-12)
-- =============================================================================

CREATE TABLE public.contributions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT contributions_visibility_check CHECK (visibility IN ('private', 'shared')),
  portfolio_id uuid NULL,
  year integer NOT NULL
    CONSTRAINT contributions_year_check CHECK (year BETWEEN 1999 AND 2100),
  kind text NOT NULL
    CONSTRAINT contributions_kind_check CHECK (
      kind IN ('ike', 'ikze', 'oipe', 'ppe', 'ppk')
    ),
  employment_profile text NOT NULL DEFAULT 'standard'
    CONSTRAINT contributions_employment_profile_check CHECK (
      length(btrim(employment_profile)) BETWEEN 1 AND 64
    ),
  party text NOT NULL DEFAULT 'self'
    CONSTRAINT contributions_party_check CHECK (
      party IN ('employee', 'employer', 'self')
    ),
  paid_minor bigint NOT NULL
    CONSTRAINT contributions_paid_minor_check CHECK (paid_minor > 0),
  payroll_minor bigint NULL
    CONSTRAINT contributions_payroll_minor_check CHECK (
      payroll_minor IS NULL OR payroll_minor >= 0
    ),
  currency text NOT NULL DEFAULT 'PLN'
    CONSTRAINT contributions_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_on date NOT NULL,
  source text NOT NULL DEFAULT 'manual'
    CONSTRAINT contributions_source_check CHECK (
      length(btrim(source)) BETWEEN 1 AND 128
    ),
  version integer NOT NULL DEFAULT 1
    CONSTRAINT contributions_version_check CHECK (version >= 1),
  notes text NULL
    CONSTRAINT contributions_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT contributions_revision_check CHECK (revision >= 1),
  CONSTRAINT contributions_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT contributions_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT contributions_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX contributions_scope_fk_idx
  ON public.contributions (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX contributions_ws_scope_year_kind_idx
  ON public.contributions (workspace_id, scope_id, year, kind, occurred_on ASC, id ASC);

CREATE INDEX contributions_ws_scope_portfolio_idx
  ON public.contributions (workspace_id, scope_id, portfolio_id)
  WHERE portfolio_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_contribution_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Contribution id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_contribution_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER contributions_immutable_trg
  BEFORE UPDATE ON public.contributions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_contribution_immutability();

SELECT app_rls.apply_domain_table_policies('public.contributions'::regclass);
REVOKE ALL ON TABLE public.contributions
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
