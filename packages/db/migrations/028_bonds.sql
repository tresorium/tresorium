-- 028_bonds.sql: M3-14 Polish retail Treasury bond issue catalog (shared) and tenant bond positions
-- Covers all 8 families (OTS, ROR, DOR, TOS, COI, EDO, ROS, ROD) with explicit per-series terms.

CREATE TABLE public.issue_terms (
  series text PRIMARY KEY
    CONSTRAINT issue_terms_series_check CHECK (series ~ '^[A-Z0-9_-]{3,32}$'),
  country text NOT NULL
    CONSTRAINT issue_terms_country_check CHECK (country ~ '^[a-z]{2}$'),
  family text NOT NULL
    CONSTRAINT issue_terms_family_check CHECK (
      family IN ('OTS', 'ROR', 'DOR', 'TOS', 'COI', 'EDO', 'ROS', 'ROD')
    ),
  terms jsonb NOT NULL,
  source_url text NOT NULL
    CONSTRAINT issue_terms_source_url_check CHECK (
      length(source_url) <= 512 AND source_url ~ '^https://'
    ),
  letter_ref text NOT NULL
    CONSTRAINT issue_terms_letter_ref_check CHECK (length(btrim(letter_ref)) BETWEEN 1 AND 160),
  version text NOT NULL
    CONSTRAINT issue_terms_version_check CHECK (length(btrim(version)) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX issue_terms_country_family_idx
  ON public.issue_terms (country, family);

CREATE FUNCTION app_rls.enforce_issue_terms_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.series IS DISTINCT FROM OLD.series
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Issue terms series and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_issue_terms_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER issue_terms_immutable_trg
  BEFORE UPDATE ON public.issue_terms
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_issue_terms_immutability();

ALTER TABLE public.issue_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issue_terms FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.issue_terms
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT ON TABLE public.issue_terms TO tresorium_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.issue_terms TO tresorium_worker;

CREATE POLICY issue_terms_select_policy ON public.issue_terms
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY issue_terms_insert_policy ON public.issue_terms
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_worker
  WITH CHECK (true);

CREATE POLICY issue_terms_update_policy ON public.issue_terms
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (true)
  WITH CHECK (true);

CREATE TABLE public.bond_positions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT bond_positions_visibility_check CHECK (visibility IN ('private', 'shared')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT bond_positions_revision_check CHECK (revision >= 1),

  portfolio_id uuid NULL,
  series text NOT NULL
    CONSTRAINT bond_positions_series_check CHECK (series ~ '^[A-Z0-9_-]{3,32}$'),
  units integer NOT NULL
    CONSTRAINT bond_positions_units_check CHECK (units >= 1),
  bought_on date NOT NULL,
  redeemed_on date NULL
    CONSTRAINT bond_positions_redeemed_on_check CHECK (
      redeemed_on IS NULL OR redeemed_on >= bought_on
    ),
  early_redeemed boolean NOT NULL DEFAULT false,
  notes text NULL
    CONSTRAINT bond_positions_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  archived_at timestamptz NULL,

  CONSTRAINT bond_positions_ws_scope_id_uniq
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT bond_positions_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes (workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT bond_positions_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, portfolio_id)
    REFERENCES public.portfolios (workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX bond_positions_scope_fk_idx
  ON public.bond_positions (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX bond_positions_portfolio_fk_idx
  ON public.bond_positions (workspace_id, scope_id, portfolio_id);

CREATE INDEX bond_positions_ws_scope_bought_idx
  ON public.bond_positions (workspace_id, scope_id, bought_on ASC, created_at ASC, id ASC);

CREATE INDEX bond_positions_ws_scope_series_idx
  ON public.bond_positions (workspace_id, scope_id, series);

CREATE FUNCTION app_rls.enforce_bond_position_immutability()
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Bond position identity, scope, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_bond_position_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER bond_positions_immutable_trg
  BEFORE UPDATE ON public.bond_positions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_bond_position_immutability();

SELECT app_rls.apply_domain_table_policies('public.bond_positions'::regclass);
REVOKE ALL ON TABLE public.bond_positions
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.bond_positions
  FROM tresorium_app, tresorium_worker;
