-- 037_oki_accounts.sql: M3v2-12 Polish OKI accounts, explicit taxpayer binding,
-- immutable OKI tax wrapper regime, transaction-deferred portfolio<->oki_accounts
-- 1:1 consistency, and art. 26 asset classifications with FORCE RLS.

-- =============================================================================
-- 1. Widen public.portfolios.tax_wrapper to include 'oki' and lock OKI regime
-- =============================================================================

ALTER TABLE public.portfolios
  DROP CONSTRAINT portfolios_tax_wrapper_check,
  ADD CONSTRAINT portfolios_tax_wrapper_check CHECK (
    tax_wrapper IN ('taxable', 'ike', 'ikze', 'oipe', 'ppe', 'ppk', 'oki', 'other')
  );

CREATE FUNCTION app_rls.enforce_portfolio_oki_regime_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.tax_wrapper = 'oki' OR NEW.tax_wrapper = 'oki')
     AND NEW.tax_wrapper IS DISTINCT FROM OLD.tax_wrapper THEN
    RAISE EXCEPTION 'Portfolio OKI tax wrapper regime is immutable once created'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_portfolio_oki_regime_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER portfolios_oki_regime_immutable_trg
  BEFORE UPDATE ON public.portfolios
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_portfolio_oki_regime_immutability();

-- Prevent sharing one settlement_account_id across multiple OKI portfolios (C4)
CREATE UNIQUE INDEX portfolios_oki_settlement_account_uidx
  ON public.portfolios (workspace_id, scope_id, settlement_account_id)
  WHERE tax_wrapper = 'oki' AND settlement_account_id IS NOT NULL;

-- =============================================================================
-- 2. public.oki_accounts (1:1 OKI tax configuration bound to a workspace taxpayer)
-- =============================================================================

CREATE TABLE public.oki_accounts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT oki_accounts_visibility_check CHECK (visibility IN ('private', 'shared')),
  portfolio_id uuid NOT NULL,
  taxpayer_user_id uuid NOT NULL,
  taxpayer_confirmed boolean NOT NULL DEFAULT false,
  institution_name text NOT NULL
    CONSTRAINT oki_accounts_institution_name_check CHECK (
      length(btrim(institution_name)) BETWEEN 1 AND 160
      AND institution_name = btrim(institution_name)
    ),
  account_form text NOT NULL
    CONSTRAINT oki_accounts_account_form_check CHECK (
      account_form IN (
        'brokerage',
        'bank_deposit',
        'treasury_bonds',
        'investment_fund',
        'insurance',
        'other'
      )
    ),
  opened_on date NOT NULL,
  closed_on date NULL,
  fund_exception boolean NOT NULL DEFAULT false,
  fund_exception_basis text NULL
    CONSTRAINT oki_accounts_fund_exception_basis_check CHECK (
      fund_exception_basis IS NULL
      OR length(btrim(fund_exception_basis)) BETWEEN 1 AND 200
    ),
  fund_exception_source text NULL
    CONSTRAINT oki_accounts_fund_exception_source_check CHECK (
      fund_exception_source IS NULL
      OR length(btrim(fund_exception_source)) BETWEEN 1 AND 200
    ),
  notes text NULL
    CONSTRAINT oki_accounts_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT oki_accounts_revision_check CHECK (revision >= 1),

  CONSTRAINT oki_accounts_closed_on_check CHECK (
    closed_on IS NULL OR closed_on >= opened_on
  ),
  CONSTRAINT oki_accounts_private_taxpayer_check CHECK (
    visibility <> 'private' OR taxpayer_user_id = owner_user_id
  ),
  CONSTRAINT oki_accounts_shared_confirmed_check CHECK (
    visibility <> 'shared' OR taxpayer_confirmed = true
  ),
  CONSTRAINT oki_accounts_fund_exception_form_check CHECK (
    NOT fund_exception OR account_form = 'investment_fund'
  ),
  CONSTRAINT oki_accounts_fund_exception_evidence_check CHECK (
    NOT fund_exception
    OR (
      fund_exception_basis IS NOT NULL
      AND length(btrim(fund_exception_basis)) BETWEEN 1 AND 200
      AND fund_exception_source IS NOT NULL
      AND length(btrim(fund_exception_source)) BETWEEN 1 AND 200
    )
  ),
  CONSTRAINT oki_accounts_portfolio_unique
    UNIQUE (portfolio_id),
  CONSTRAINT oki_accounts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT oki_accounts_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT oki_accounts_ws_scope_portfolio_unique
    UNIQUE (workspace_id, scope_id, portfolio_id),
  CONSTRAINT oki_accounts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT oki_accounts_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_accounts_taxpayer_membership_fk
    FOREIGN KEY (workspace_id, taxpayer_user_id)
    REFERENCES public.memberships(workspace_id, user_id)
    ON DELETE RESTRICT
);

CREATE INDEX oki_accounts_scope_fk_idx
  ON public.oki_accounts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX oki_accounts_ws_taxpayer_idx
  ON public.oki_accounts (workspace_id, taxpayer_user_id, opened_on ASC, id ASC);

CREATE INDEX oki_accounts_ws_scope_opened_idx
  ON public.oki_accounts (workspace_id, scope_id, opened_on ASC, id ASC);

-- Verify taxpayer membership is strictly active on initial OKI account binding
-- (missing memberships are rejected by oki_accounts_taxpayer_membership_fk with 23503)
CREATE FUNCTION app_rls.enforce_oki_active_taxpayer_membership()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT m.status
    INTO v_status
  FROM public.memberships AS m
  WHERE m.workspace_id = NEW.workspace_id
    AND m.user_id = NEW.taxpayer_user_id;

  IF FOUND AND v_status <> 'active' THEN
    RAISE EXCEPTION 'OKI taxpayer % membership in workspace % must be active (got %)',
      NEW.taxpayer_user_id, NEW.workspace_id, v_status
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_active_taxpayer_membership()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_accounts_active_taxpayer_trg
  BEFORE INSERT ON public.oki_accounts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_active_taxpayer_membership();

-- Lock OKI account identity, scope, portfolio link, and bound taxpayer
CREATE FUNCTION app_rls.enforce_oki_account_immutability()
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
     OR NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     OR NEW.taxpayer_user_id IS DISTINCT FROM OLD.taxpayer_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'OKI account identity, scope, portfolio_id, taxpayer_user_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_account_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_accounts_immutable_trg
  BEFORE UPDATE ON public.oki_accounts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_account_immutability();

-- Deferred 1:1 consistency between portfolios(tax_wrapper='oki') and oki_accounts
CREATE FUNCTION app_rls.enforce_oki_portfolio_consistency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_portfolio_id uuid;
  v_tax_wrapper text;
  v_workspace_id uuid;
  v_scope_id uuid;
  v_owner_user_id uuid;
  v_visibility text;
  v_has_oki boolean;
BEGIN
  v_portfolio_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;

  SELECT p.tax_wrapper, p.workspace_id, p.scope_id, p.owner_user_id, p.visibility
    INTO v_tax_wrapper, v_workspace_id, v_scope_id, v_owner_user_id, v_visibility
  FROM public.portfolios AS p
  WHERE p.id = v_portfolio_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.oki_accounts AS oa
    WHERE oa.workspace_id = v_workspace_id
      AND oa.scope_id = v_scope_id
      AND oa.owner_user_id = v_owner_user_id
      AND oa.visibility = v_visibility
      AND oa.portfolio_id = v_portfolio_id
  )
    INTO v_has_oki;

  IF v_tax_wrapper = 'oki' AND NOT v_has_oki THEN
    RAISE EXCEPTION 'OKI portfolio % requires a matching oki_accounts row in the same transaction',
      v_portfolio_id
      USING ERRCODE = '23514';
  END IF;

  IF v_tax_wrapper <> 'oki' AND v_has_oki THEN
    RAISE EXCEPTION 'Non-OKI portfolio % cannot have an oki_accounts row',
      v_portfolio_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_portfolio_consistency()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE CONSTRAINT TRIGGER portfolios_oki_consistency_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.portfolios
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_portfolio_consistency();

CREATE FUNCTION app_rls.enforce_oki_account_consistency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_portfolio_id uuid;
  v_tax_wrapper text;
  v_workspace_id uuid;
  v_scope_id uuid;
  v_owner_user_id uuid;
  v_visibility text;
  v_settlement_account_id uuid;
  v_has_oki boolean;
BEGIN
  v_portfolio_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.portfolio_id ELSE NEW.portfolio_id END;

  SELECT p.tax_wrapper, p.workspace_id, p.scope_id, p.owner_user_id, p.visibility, p.settlement_account_id
    INTO v_tax_wrapper, v_workspace_id, v_scope_id, v_owner_user_id, v_visibility, v_settlement_account_id
  FROM public.portfolios AS p
  WHERE p.id = v_portfolio_id;

  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'OKI account references missing portfolio %', v_portfolio_id
      USING ERRCODE = '23503';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.oki_accounts AS oa
    WHERE oa.workspace_id = v_workspace_id
      AND oa.scope_id = v_scope_id
      AND oa.owner_user_id = v_owner_user_id
      AND oa.visibility = v_visibility
      AND oa.portfolio_id = v_portfolio_id
  )
    INTO v_has_oki;

  IF v_tax_wrapper = 'oki' AND NOT v_has_oki THEN
    RAISE EXCEPTION 'OKI portfolio % cannot remain without a matching oki_accounts row',
      v_portfolio_id
      USING ERRCODE = '23514';
  END IF;

  IF v_tax_wrapper <> 'oki' AND v_has_oki THEN
    RAISE EXCEPTION 'oki_accounts row cannot attach to non-OKI portfolio % (tax_wrapper=%)',
      v_portfolio_id, v_tax_wrapper
      USING ERRCODE = '23514';
  END IF;

  IF v_tax_wrapper = 'oki'
     AND v_has_oki
     AND v_settlement_account_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.portfolios AS p2
       WHERE p2.workspace_id = v_workspace_id
         AND p2.scope_id = v_scope_id
         AND p2.tax_wrapper = 'oki'
         AND p2.settlement_account_id = v_settlement_account_id
         AND p2.id <> v_portfolio_id
     ) THEN
    RAISE EXCEPTION 'Settlement account % cannot be shared across multiple OKI portfolios',
      v_settlement_account_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_account_consistency()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE CONSTRAINT TRIGGER oki_accounts_portfolio_consistency_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.oki_accounts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_account_consistency();

SELECT app_rls.apply_domain_table_policies('public.oki_accounts'::regclass);
REVOKE ALL ON TABLE public.oki_accounts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.oki_accounts
  FROM tresorium_app, tresorium_worker;

-- =============================================================================
-- 3. public.oki_classifications (art. 26 statutory asset qualification evidence)
-- =============================================================================

CREATE TABLE public.oki_classifications (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT oki_classifications_visibility_check CHECK (visibility IN ('private', 'shared')),
  oki_account_id uuid NOT NULL,
  instrument_id uuid NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  bond_position_id uuid NULL,
  cash_kind text NULL
    CONSTRAINT oki_classifications_cash_kind_check CHECK (
      cash_kind IS NULL OR cash_kind IN (
        'pln_cash',
        'foreign_cash',
        'pln_deposit',
        'foreign_deposit',
        'settlement_receivable'
      )
    ),
  valid_from date NOT NULL,
  valid_to date NULL,
  oki_group text NOT NULL
    CONSTRAINT oki_classifications_group_check CHECK (
      oki_group IN ('savings', 'investment', 'non_exempt', 'unclassified')
    ),
  legal_article text NULL
    CONSTRAINT oki_classifications_legal_article_check CHECK (
      legal_article IS NULL OR length(btrim(legal_article)) BETWEEN 1 AND 160
    ),
  source text NOT NULL
    CONSTRAINT oki_classifications_source_check CHECK (
      length(btrim(source)) BETWEEN 1 AND 200
    ),
  confirmed boolean NOT NULL DEFAULT false,
  valuation_basis text NULL
    CONSTRAINT oki_classifications_valuation_basis_check CHECK (
      valuation_basis IS NULL OR valuation_basis IN ('issue_price', 'linear_discount')
    ),
  issue_price_minor bigint NULL,
  nominal_minor bigint NULL,
  issue_on date NULL,
  maturity_on date NULL,
  notes text NULL
    CONSTRAINT oki_classifications_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT oki_classifications_revision_check CHECK (revision >= 1),

  CONSTRAINT oki_classifications_exactly_one_target_check CHECK (
    ((instrument_id IS NOT NULL)::integer
     + (bond_position_id IS NOT NULL)::integer
     + (cash_kind IS NOT NULL)::integer) = 1
  ),
  CONSTRAINT oki_classifications_valid_range_check CHECK (
    valid_to IS NULL OR valid_to >= valid_from
  ),
  CONSTRAINT oki_classifications_confirmed_art26_check CHECK (
    NOT confirmed
    OR oki_group = 'unclassified'
    OR (
      legal_article IS NOT NULL
      AND legal_article ~* '(^|[^[:alnum:]])art\.?[[:space:]]*26([^[:alnum:]]|$)'
    )
  ),
  CONSTRAINT oki_classifications_cash_kind_group_check CHECK (
    cash_kind IS NULL
    OR (
      cash_kind IN ('foreign_cash', 'foreign_deposit')
      AND oki_group IN ('non_exempt', 'unclassified')
    )
    OR (
      cash_kind IN ('pln_cash', 'pln_deposit')
      AND oki_group IN ('savings', 'non_exempt', 'unclassified')
    )
    OR cash_kind = 'settlement_receivable'
  ),
  CONSTRAINT oki_classifications_valuation_spec_check CHECK (
    (
      valuation_basis IS NULL
      AND issue_price_minor IS NULL
      AND nominal_minor IS NULL
      AND issue_on IS NULL
      AND maturity_on IS NULL
    )
    OR (
      instrument_id IS NOT NULL
      AND valuation_basis IS NOT NULL
      AND valuation_basis = 'issue_price'
      AND issue_price_minor IS NOT NULL
      AND issue_price_minor > 0
      AND nominal_minor IS NULL
      AND issue_on IS NOT NULL
      AND maturity_on IS NULL
    )
    OR (
      instrument_id IS NOT NULL
      AND valuation_basis IS NOT NULL
      AND valuation_basis = 'linear_discount'
      AND issue_price_minor IS NOT NULL
      AND issue_price_minor > 0
      AND nominal_minor IS NOT NULL
      AND nominal_minor > 0
      AND issue_on IS NOT NULL
      AND maturity_on IS NOT NULL
      AND maturity_on > issue_on
    )
  ),
  CONSTRAINT oki_classifications_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT oki_classifications_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT oki_classifications_oki_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, oki_account_id)
    REFERENCES public.oki_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT oki_classifications_bond_position_fk
    FOREIGN KEY (workspace_id, scope_id, bond_position_id)
    REFERENCES public.bond_positions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX oki_classifications_scope_fk_idx
  ON public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX oki_classifications_account_idx
  ON public.oki_classifications (workspace_id, scope_id, oki_account_id, valid_from ASC, id ASC);

CREATE INDEX oki_classifications_instrument_idx
  ON public.oki_classifications (workspace_id, scope_id, oki_account_id, instrument_id)
  WHERE instrument_id IS NOT NULL;

CREATE INDEX oki_classifications_bond_position_idx
  ON public.oki_classifications (workspace_id, scope_id, oki_account_id, bond_position_id)
  WHERE bond_position_id IS NOT NULL;

CREATE INDEX oki_classifications_cash_kind_idx
  ON public.oki_classifications (workspace_id, scope_id, oki_account_id, cash_kind)
  WHERE cash_kind IS NOT NULL;

CREATE INDEX oki_classifications_bond_position_fk_idx
  ON public.oki_classifications (workspace_id, scope_id, bond_position_id)
  WHERE bond_position_id IS NOT NULL;

CREATE INDEX oki_classifications_instrument_fk_idx
  ON public.oki_classifications (instrument_id)
  WHERE instrument_id IS NOT NULL;

-- Ensure bond_position_id belongs strictly to the same OKI portfolio (reject standalone NULL portfolio_id too)
CREATE FUNCTION app_rls.enforce_oki_classification_bond_portfolio()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_oki_portfolio_id uuid;
  v_bond_portfolio_id uuid;
BEGIN
  IF NEW.bond_position_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT oa.portfolio_id
    INTO v_oki_portfolio_id
  FROM public.oki_accounts AS oa
  WHERE oa.workspace_id = NEW.workspace_id
    AND oa.scope_id = NEW.scope_id
    AND oa.id = NEW.oki_account_id;

  SELECT bp.portfolio_id
    INTO v_bond_portfolio_id
  FROM public.bond_positions AS bp
  WHERE bp.workspace_id = NEW.workspace_id
    AND bp.scope_id = NEW.scope_id
    AND bp.id = NEW.bond_position_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF v_oki_portfolio_id IS NOT NULL
     AND v_bond_portfolio_id IS DISTINCT FROM v_oki_portfolio_id THEN
    RAISE EXCEPTION 'Bond position % must belong to OKI portfolio % (got %)',
      NEW.bond_position_id, v_oki_portfolio_id, v_bond_portfolio_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_classification_bond_portfolio()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_classifications_bond_portfolio_trg
  BEFORE INSERT OR UPDATE ON public.oki_classifications
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_classification_bond_portfolio();

-- Guard against detaching or reparenting a bond_positions row referenced by oki_classifications
CREATE FUNCTION app_rls.enforce_classified_bond_portfolio_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.portfolio_id IS DISTINCT FROM OLD.portfolio_id
     AND EXISTS (
       SELECT 1
       FROM public.oki_classifications AS oc
       WHERE oc.workspace_id = OLD.workspace_id
         AND oc.scope_id = OLD.scope_id
         AND oc.bond_position_id = OLD.id
     ) THEN
    RAISE EXCEPTION 'Cannot change portfolio_id of bond position % while referenced by oki_classifications',
      OLD.id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_classified_bond_portfolio_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER bond_positions_oki_classified_portfolio_trg
  BEFORE UPDATE ON public.bond_positions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_classified_bond_portfolio_immutability();

CREATE FUNCTION app_rls.enforce_oki_classification_immutability()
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
     OR NEW.oki_account_id IS DISTINCT FROM OLD.oki_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'OKI classification identity, scope, oki_account_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_classification_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_classifications_immutable_trg
  BEFORE UPDATE ON public.oki_classifications
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_classification_immutability();

SELECT app_rls.apply_domain_table_policies('public.oki_classifications'::regclass);
REVOKE ALL ON TABLE public.oki_classifications
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
