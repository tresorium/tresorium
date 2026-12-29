-- 022_dividends.sql: M3-05 immutable dividend & foreign withholding tax ledger with NBP Table A tax FX provenance and optional DRIP reinvest buy trade linkage.

CREATE TABLE public.dividends (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT dividends_visibility_check CHECK (visibility IN ('private', 'shared')),
  portfolio_id uuid NOT NULL,
  instrument_id uuid NOT NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  country text NOT NULL
    CONSTRAINT dividends_country_check CHECK (country ~ '^[A-Z]{2}$'),
  ex_day date NULL,
  pay_day date NOT NULL,
  withholding_tax_day date NOT NULL,
  fee_tax_day date NOT NULL,
  gross_minor bigint NOT NULL
    CONSTRAINT dividends_gross_minor_check CHECK (gross_minor > 0),
  gross_currency text NOT NULL
    CONSTRAINT dividends_gross_currency_check CHECK (gross_currency ~ '^[A-Z]{3}$'),
  withheld_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT dividends_withheld_minor_check CHECK (withheld_minor >= 0),
  withheld_currency text NOT NULL
    CONSTRAINT dividends_withheld_currency_check CHECK (withheld_currency ~ '^[A-Z]{3}$'),
  fee_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT dividends_fee_minor_check CHECK (fee_minor >= 0),
  fee_currency text NOT NULL
    CONSTRAINT dividends_fee_currency_check CHECK (fee_currency ~ '^[A-Z]{3}$'),
  net_minor bigint NOT NULL
    CONSTRAINT dividends_net_minor_check CHECK (net_minor >= 0),
  net_currency text NOT NULL
    CONSTRAINT dividends_net_currency_check CHECK (net_currency ~ '^[A-Z]{3}$'),
  gross_pln bigint NULL
    CONSTRAINT dividends_gross_pln_check CHECK (gross_pln IS NULL OR gross_pln >= 0),
  withheld_pln bigint NULL
    CONSTRAINT dividends_withheld_pln_check CHECK (withheld_pln IS NULL OR withheld_pln >= 0),
  fee_pln bigint NULL
    CONSTRAINT dividends_fee_pln_check CHECK (fee_pln IS NULL OR fee_pln >= 0),
  net_pln bigint NULL,
  gross_fx_source text NULL
    CONSTRAINT dividends_gross_fx_source_check CHECK (
      gross_fx_source IS NULL OR length(btrim(gross_fx_source)) BETWEEN 1 AND 64
    ),
  gross_fx_table_number text NULL
    CONSTRAINT dividends_gross_fx_table_check CHECK (
      gross_fx_table_number IS NULL OR length(btrim(gross_fx_table_number)) BETWEEN 1 AND 64
    ),
  gross_fx_effective_day date NULL,
  gross_fx_rate_n numeric(78,0) NULL,
  gross_fx_rate_d numeric(78,0) NULL,
  withheld_fx_source text NULL
    CONSTRAINT dividends_withheld_fx_source_check CHECK (
      withheld_fx_source IS NULL OR length(btrim(withheld_fx_source)) BETWEEN 1 AND 64
    ),
  withheld_fx_table_number text NULL
    CONSTRAINT dividends_withheld_fx_table_check CHECK (
      withheld_fx_table_number IS NULL OR length(btrim(withheld_fx_table_number)) BETWEEN 1 AND 64
    ),
  withheld_fx_effective_day date NULL,
  withheld_fx_rate_n numeric(78,0) NULL,
  withheld_fx_rate_d numeric(78,0) NULL,
  fee_fx_source text NULL
    CONSTRAINT dividends_fee_fx_source_check CHECK (
      fee_fx_source IS NULL OR length(btrim(fee_fx_source)) BETWEEN 1 AND 64
    ),
  fee_fx_table_number text NULL
    CONSTRAINT dividends_fee_fx_table_check CHECK (
      fee_fx_table_number IS NULL OR length(btrim(fee_fx_table_number)) BETWEEN 1 AND 64
    ),
  fee_fx_effective_day date NULL,
  fee_fx_rate_n numeric(78,0) NULL,
  fee_fx_rate_d numeric(78,0) NULL,
  calc_version text NOT NULL DEFAULT 'pl.taxfx.art11a.v1'
    CONSTRAINT dividends_calc_version_check CHECK (length(btrim(calc_version)) BETWEEN 1 AND 64),
  fx_pending boolean NOT NULL DEFAULT false,
  reinvest_trade_id uuid NULL,
  external_id text NULL
    CONSTRAINT dividends_external_id_check CHECK (
      external_id IS NULL OR length(btrim(external_id)) BETWEEN 1 AND 256
    ),
  notes text NULL
    CONSTRAINT dividends_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT dividends_revision_check CHECK (revision >= 1),
  CONSTRAINT dividends_net_consistency_check CHECK (
    net_currency = gross_currency
    AND (withheld_minor = 0 OR withheld_currency = gross_currency)
    AND (fee_minor = 0 OR fee_currency = gross_currency)
    AND net_minor = gross_minor - withheld_minor - fee_minor
  ),
  CONSTRAINT dividends_pln_consistency_check CHECK (
    (fx_pending = true AND net_pln IS NULL)
    OR (
      fx_pending = false
      AND gross_pln IS NOT NULL
      AND withheld_pln IS NOT NULL
      AND fee_pln IS NOT NULL
      AND net_pln IS NOT NULL
      AND net_pln = gross_pln - withheld_pln - fee_pln
    )
  ),
  CONSTRAINT dividends_gross_fx_rate_check CHECK (
    (gross_fx_rate_n IS NULL AND gross_fx_rate_d IS NULL)
    OR (gross_fx_rate_n IS NOT NULL AND gross_fx_rate_d IS NOT NULL AND gross_fx_rate_n > 0 AND gross_fx_rate_d > 0)
  ),
  CONSTRAINT dividends_withheld_fx_rate_check CHECK (
    (withheld_fx_rate_n IS NULL AND withheld_fx_rate_d IS NULL)
    OR (withheld_fx_rate_n IS NOT NULL AND withheld_fx_rate_d IS NOT NULL AND withheld_fx_rate_n > 0 AND withheld_fx_rate_d > 0)
  ),
  CONSTRAINT dividends_fee_fx_rate_check CHECK (
    (fee_fx_rate_n IS NULL AND fee_fx_rate_d IS NULL)
    OR (fee_fx_rate_n IS NOT NULL AND fee_fx_rate_d IS NOT NULL AND fee_fx_rate_n > 0 AND fee_fx_rate_d > 0)
  ),
  CONSTRAINT dividends_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT dividends_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT dividends_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT dividends_reinvest_trade_fk
    FOREIGN KEY (workspace_id, scope_id, reinvest_trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX dividends_scope_fk_idx
  ON public.dividends (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX dividends_ws_scope_port_pay_idx
  ON public.dividends (workspace_id, scope_id, portfolio_id, pay_day DESC, created_at DESC, id DESC);

CREATE INDEX dividends_instrument_idx
  ON public.dividends (instrument_id);

CREATE UNIQUE INDEX dividends_ws_scope_reinvest_trade_uidx
  ON public.dividends (workspace_id, scope_id, reinvest_trade_id)
  WHERE reinvest_trade_id IS NOT NULL;

CREATE UNIQUE INDEX dividends_ws_scope_port_external_uidx
  ON public.dividends (workspace_id, scope_id, portfolio_id, external_id)
  WHERE external_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_dividend_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.instrument_id IS DISTINCT FROM OLD.instrument_id
     OR NEW.country IS DISTINCT FROM OLD.country
     OR NEW.ex_day IS DISTINCT FROM OLD.ex_day
     OR NEW.pay_day IS DISTINCT FROM OLD.pay_day
     OR NEW.withholding_tax_day IS DISTINCT FROM OLD.withholding_tax_day
     OR NEW.fee_tax_day IS DISTINCT FROM OLD.fee_tax_day
     OR NEW.gross_minor IS DISTINCT FROM OLD.gross_minor
     OR NEW.gross_currency IS DISTINCT FROM OLD.gross_currency
     OR NEW.withheld_minor IS DISTINCT FROM OLD.withheld_minor
     OR NEW.withheld_currency IS DISTINCT FROM OLD.withheld_currency
     OR NEW.fee_minor IS DISTINCT FROM OLD.fee_minor
     OR NEW.fee_currency IS DISTINCT FROM OLD.fee_currency
     OR NEW.net_minor IS DISTINCT FROM OLD.net_minor
     OR NEW.net_currency IS DISTINCT FROM OLD.net_currency
     OR NEW.reinvest_trade_id IS DISTINCT FROM OLD.reinvest_trade_id
     OR NEW.external_id IS DISTINCT FROM OLD.external_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Recorded dividend event fields are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF NOT OLD.fx_pending THEN
    IF NEW.gross_pln IS DISTINCT FROM OLD.gross_pln
       OR NEW.withheld_pln IS DISTINCT FROM OLD.withheld_pln
       OR NEW.fee_pln IS DISTINCT FROM OLD.fee_pln
       OR NEW.net_pln IS DISTINCT FROM OLD.net_pln
       OR NEW.gross_fx_source IS DISTINCT FROM OLD.gross_fx_source
       OR NEW.gross_fx_table_number IS DISTINCT FROM OLD.gross_fx_table_number
       OR NEW.gross_fx_effective_day IS DISTINCT FROM OLD.gross_fx_effective_day
       OR NEW.gross_fx_rate_n IS DISTINCT FROM OLD.gross_fx_rate_n
       OR NEW.gross_fx_rate_d IS DISTINCT FROM OLD.gross_fx_rate_d
       OR NEW.withheld_fx_source IS DISTINCT FROM OLD.withheld_fx_source
       OR NEW.withheld_fx_table_number IS DISTINCT FROM OLD.withheld_fx_table_number
       OR NEW.withheld_fx_effective_day IS DISTINCT FROM OLD.withheld_fx_effective_day
       OR NEW.withheld_fx_rate_n IS DISTINCT FROM OLD.withheld_fx_rate_n
       OR NEW.withheld_fx_rate_d IS DISTINCT FROM OLD.withheld_fx_rate_d
       OR NEW.fee_fx_source IS DISTINCT FROM OLD.fee_fx_source
       OR NEW.fee_fx_table_number IS DISTINCT FROM OLD.fee_fx_table_number
       OR NEW.fee_fx_effective_day IS DISTINCT FROM OLD.fee_fx_effective_day
       OR NEW.fee_fx_rate_n IS DISTINCT FROM OLD.fee_fx_rate_n
       OR NEW.fee_fx_rate_d IS DISTINCT FROM OLD.fee_fx_rate_d
       OR NEW.calc_version IS DISTINCT FROM OLD.calc_version
       OR NEW.fx_pending IS DISTINCT FROM OLD.fx_pending THEN
      RAISE EXCEPTION 'Frozen dividend tax FX values are immutable'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_dividend_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER dividends_immutable_trg
  BEFORE UPDATE ON public.dividends
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_dividend_immutability();

SELECT app_rls.apply_domain_table_policies('public.dividends'::regclass);
REVOKE ALL ON TABLE public.dividends
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.dividends
  FROM tresorium_app, tresorium_worker;
