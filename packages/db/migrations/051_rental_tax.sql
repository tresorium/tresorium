-- 051_rental_tax.sql: M3v2-32 strictly private per-taxpayer Polish rental flat-rate tax
-- (ryczałt od przychodów ewidencjonowanych) profiles and external/adjustment inputs.
--
-- Security & Integrity invariants:
-- - Strictly private tables (`visibility = 'private'` CHECK + private-owner-only RLS policies):
--   even a workspace `owner` sees 0 rows of a partner's `rental_tax_profiles` or `rental_tax_inputs`.
-- - `rental_tax_profiles`: marital_election = true requires BOTH marital_community_confirmed = true
--   AND statement_filed_confirmed = true.
-- - `rental_tax_inputs`: local `property_ref` identifier ONLY — NO cross-scope FK to `properties`
--   or other scopes.
-- - `FORCE ROW LEVEL SECURITY` + `REVOKE ALL` from non-runtime roles + identity immutability triggers.

-- =============================================================================
-- 1. public.rental_tax_profiles (strictly private taxpayer/year configuration)
-- =============================================================================

CREATE TABLE public.rental_tax_profiles (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rental_tax_profiles_visibility_check CHECK (visibility = 'private'),
  year integer NOT NULL
    CONSTRAINT rental_tax_profiles_year_check CHECK (year BETWEEN 2020 AND 2100),
  marital_election boolean NOT NULL DEFAULT false,
  marital_community_confirmed boolean NOT NULL DEFAULT false,
  statement_filed_confirmed boolean NOT NULL DEFAULT false,
  evidence text NULL
    CONSTRAINT rental_tax_profiles_evidence_check CHECK (
      evidence IS NULL
      OR (
        length(btrim(evidence)) BETWEEN 1 AND 500
        AND evidence = btrim(evidence)
      )
    ),
  rule_version text NOT NULL
    CONSTRAINT rental_tax_profiles_rule_version_check CHECK (
      length(btrim(rule_version)) BETWEEN 1 AND 64
      AND rule_version = btrim(rule_version)
    ),
  verified_mixed_excess_split boolean NOT NULL DEFAULT false,
  verified_related_excess_minor bigint NULL
    CONSTRAINT rental_tax_profiles_verified_related_excess_minor_check CHECK (
      verified_related_excess_minor IS NULL OR verified_related_excess_minor >= 0
    ),
  verified_revenue_fingerprint text NULL
    CONSTRAINT rental_tax_profiles_verified_revenue_fingerprint_check CHECK (
      verified_revenue_fingerprint IS NULL
      OR verified_revenue_fingerprint ~ '^[0-9a-f]{64}$'
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rental_tax_profiles_revision_check CHECK (revision >= 1),

  CONSTRAINT rental_tax_profiles_marital_confirmed_check CHECK (
    marital_election = false
    OR (
      marital_community_confirmed = true
      AND statement_filed_confirmed = true
    )
  ),
  CONSTRAINT rental_tax_profiles_verified_mixed_fingerprint_check CHECK (
    (
      verified_mixed_excess_split = false
      AND verified_related_excess_minor IS NULL
      AND verified_revenue_fingerprint IS NULL
    )
    OR (
      verified_mixed_excess_split = true
      AND verified_revenue_fingerprint IS NOT NULL
    )
  ),
  CONSTRAINT rental_tax_profiles_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rental_tax_profiles_ws_scope_owner_year_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, year),
  CONSTRAINT rental_tax_profiles_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX rental_tax_profiles_scope_fk_idx
  ON public.rental_tax_profiles (workspace_id, scope_id, owner_user_id, visibility);

CREATE FUNCTION app_rls.enforce_rental_tax_profile_immutability()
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
     OR NEW.year IS DISTINCT FROM OLD.year
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'rental_tax_profiles identity, scope, year, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_tax_profile_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER rental_tax_profiles_immutable_trg
  BEFORE UPDATE ON public.rental_tax_profiles
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_tax_profile_immutability();

SELECT app_rls.apply_domain_table_policies('public.rental_tax_profiles'::regclass);
REVOKE ALL ON TABLE public.rental_tax_profiles
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Narrow policies strictly to private caller ownership (no shared access)
DROP POLICY rls_select ON public.rental_tax_profiles;
DROP POLICY rls_insert ON public.rental_tax_profiles;
DROP POLICY rls_update ON public.rental_tax_profiles;
DROP POLICY rls_delete ON public.rental_tax_profiles;

CREATE POLICY rls_select ON public.rental_tax_profiles
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.rental_tax_profiles
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.rental_tax_profiles
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_delete ON public.rental_tax_profiles
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 2. public.rental_tax_inputs (strictly private external/adjustment inputs)
-- =============================================================================

CREATE TABLE public.rental_tax_inputs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rental_tax_inputs_visibility_check CHECK (visibility = 'private'),
  year integer NOT NULL
    CONSTRAINT rental_tax_inputs_year_check CHECK (year BETWEEN 2020 AND 2100),
  property_ref text NOT NULL
    CONSTRAINT rental_tax_inputs_property_ref_check CHECK (
      length(btrim(property_ref)) BETWEEN 1 AND 120
      AND property_ref = btrim(property_ref)
    ),
  day date NOT NULL,
  eligible_minor bigint NOT NULL
    CONSTRAINT rental_tax_inputs_eligible_minor_check CHECK (eligible_minor > 0),
  related boolean NOT NULL DEFAULT false,
  confirmed boolean NOT NULL DEFAULT false,
  notes text NULL
    CONSTRAINT rental_tax_inputs_notes_check CHECK (
      notes IS NULL
      OR (
        length(btrim(notes)) BETWEEN 1 AND 500
        AND notes = btrim(notes)
      )
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rental_tax_inputs_revision_check CHECK (revision >= 1),

  CONSTRAINT rental_tax_inputs_day_year_check CHECK (
    EXTRACT(YEAR FROM day)::integer = year
  ),
  CONSTRAINT rental_tax_inputs_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rental_tax_inputs_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX rental_tax_inputs_scope_fk_idx
  ON public.rental_tax_inputs (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX rental_tax_inputs_ws_scope_year_day_idx
  ON public.rental_tax_inputs (workspace_id, scope_id, year, day ASC, property_ref ASC, id ASC);

CREATE FUNCTION app_rls.enforce_rental_tax_input_immutability()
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
     OR NEW.year IS DISTINCT FROM OLD.year
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'rental_tax_inputs identity, scope, year, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_tax_input_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER rental_tax_inputs_immutable_trg
  BEFORE UPDATE ON public.rental_tax_inputs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_tax_input_immutability();

SELECT app_rls.apply_domain_table_policies('public.rental_tax_inputs'::regclass);
REVOKE ALL ON TABLE public.rental_tax_inputs
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Narrow policies strictly to private caller ownership (no shared access)
DROP POLICY rls_select ON public.rental_tax_inputs;
DROP POLICY rls_insert ON public.rental_tax_inputs;
DROP POLICY rls_update ON public.rental_tax_inputs;
DROP POLICY rls_delete ON public.rental_tax_inputs;

CREATE POLICY rls_select ON public.rental_tax_inputs
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.rental_tax_inputs
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.rental_tax_inputs
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_delete ON public.rental_tax_inputs
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 3. public.rental_tax_classifications (strictly private per-property related-party flags)
-- =============================================================================

CREATE TABLE public.rental_tax_classifications (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rental_tax_classifications_visibility_check CHECK (visibility = 'private'),
  year integer NOT NULL
    CONSTRAINT rental_tax_classifications_year_check CHECK (year BETWEEN 2020 AND 2100),
  property_ref text NOT NULL
    CONSTRAINT rental_tax_classifications_property_ref_check CHECK (
      length(btrim(property_ref)) BETWEEN 1 AND 120
      AND property_ref = btrim(property_ref)
    ),
  related boolean NOT NULL DEFAULT false,
  confirmed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rental_tax_classifications_revision_check CHECK (revision >= 1),

  CONSTRAINT rental_tax_classifications_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rental_tax_classifications_ws_scope_owner_year_prop_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, year, property_ref),
  CONSTRAINT rental_tax_classifications_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX rental_tax_classifications_scope_fk_idx
  ON public.rental_tax_classifications (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX rental_tax_classifications_ws_scope_year_prop_idx
  ON public.rental_tax_classifications (workspace_id, scope_id, year, property_ref ASC, id ASC);

CREATE FUNCTION app_rls.enforce_rental_tax_classification_immutability()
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
     OR NEW.year IS DISTINCT FROM OLD.year
     OR NEW.property_ref IS DISTINCT FROM OLD.property_ref
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'rental_tax_classifications identity, scope, year, property_ref, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_tax_classification_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER rental_tax_classifications_immutable_trg
  BEFORE UPDATE ON public.rental_tax_classifications
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_tax_classification_immutability();

SELECT app_rls.apply_domain_table_policies('public.rental_tax_classifications'::regclass);
REVOKE ALL ON TABLE public.rental_tax_classifications
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Narrow policies strictly to private caller ownership (no shared access)
DROP POLICY rls_select ON public.rental_tax_classifications;
DROP POLICY rls_insert ON public.rental_tax_classifications;
DROP POLICY rls_update ON public.rental_tax_classifications;
DROP POLICY rls_delete ON public.rental_tax_classifications;

CREATE POLICY rls_select ON public.rental_tax_classifications
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.rental_tax_classifications
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.rental_tax_classifications
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_delete ON public.rental_tax_classifications
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );
