-- 049_property_usage.sql: Real estate property profiles, usage periods & ownership shares (M3v2-30)
--
-- Changes:
--   1. public.property_profiles  - 1-to-1 real_estate metadata (area_milli_m2, purchase_fees_minor, equity_minor)
--   2. public.property_usage     - Non-overlapping half-open [from_day, to_day) usage periods (own | rent | vacant)
--                                  with composite UNIQUE (workspace_id, scope_id, asset_id, id) for M3v2-31 rent_dues FK
--   3. public.property_ownership - Non-overlapping half-open [from_day, to_day) ownership share fractions in (0, 1]
--   4. Immutability, parent FOR UPDATE locking, and deferred cross-row/parent invariant triggers
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes and properties (ON DELETE RESTRICT).
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Parent properties row locked FOR UPDATE on every write to serialize period overlap checks.
-- - Deferred constraint triggers re-read CURRENT rows from DB (never stale NEW snapshots).

-- =============================================================================
-- 1. public.property_profiles
-- =============================================================================

CREATE TABLE public.property_profiles (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT property_profiles_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  area_milli_m2 bigint NULL
    CONSTRAINT property_profiles_area_milli_m2_check CHECK (area_milli_m2 IS NULL OR area_milli_m2 > 0),
  purchase_fees_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT property_profiles_purchase_fees_minor_check CHECK (purchase_fees_minor >= 0),
  equity_minor bigint NULL
    CONSTRAINT property_profiles_equity_minor_check CHECK (equity_minor IS NULL OR equity_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT property_profiles_revision_check CHECK (revision >= 1),

  CONSTRAINT property_profiles_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT property_profiles_ws_scope_asset_unique
    UNIQUE (workspace_id, scope_id, asset_id),
  CONSTRAINT property_profiles_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT property_profiles_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX property_profiles_scope_fk_idx
  ON public.property_profiles (workspace_id, scope_id, owner_user_id, visibility);

-- =============================================================================
-- 2. public.property_usage
-- =============================================================================

CREATE TABLE public.property_usage (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT property_usage_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  from_day date NOT NULL,
  to_day date NULL,
  kind text NOT NULL
    CONSTRAINT property_usage_kind_check CHECK (kind IN ('own', 'rent', 'vacant')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT property_usage_revision_check CHECK (revision >= 1),

  CONSTRAINT property_usage_period_check
    CHECK (to_day IS NULL OR to_day > from_day),
  CONSTRAINT property_usage_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT property_usage_ws_scope_asset_id_unique
    UNIQUE (workspace_id, scope_id, asset_id, id),
  CONSTRAINT property_usage_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT property_usage_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX property_usage_scope_fk_idx
  ON public.property_usage (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX property_usage_ws_scope_asset_from_idx
  ON public.property_usage (workspace_id, scope_id, asset_id, from_day ASC, id ASC);

-- =============================================================================
-- 3. public.property_ownership
-- =============================================================================

CREATE TABLE public.property_ownership (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT property_ownership_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  from_day date NOT NULL,
  to_day date NULL,
  share_n numeric(78, 0) NOT NULL
    CONSTRAINT property_ownership_share_n_check CHECK (share_n > 0 AND scale(share_n) = 0),
  share_d numeric(78, 0) NOT NULL
    CONSTRAINT property_ownership_share_d_check CHECK (share_d > 0 AND scale(share_d) = 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT property_ownership_revision_check CHECK (revision >= 1),

  CONSTRAINT property_ownership_period_check
    CHECK (to_day IS NULL OR to_day > from_day),
  CONSTRAINT property_ownership_share_range_check
    CHECK (share_n <= share_d),
  CONSTRAINT property_ownership_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT property_ownership_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT property_ownership_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX property_ownership_scope_fk_idx
  ON public.property_ownership (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX property_ownership_ws_scope_asset_from_idx
  ON public.property_ownership (workspace_id, scope_id, asset_id, from_day ASC, id ASC);

-- =============================================================================
-- 4. Immutability, parent FOR UPDATE lock, and deferred invariant triggers
-- =============================================================================

CREATE FUNCTION app_rls.enforce_property_usage_immutability()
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
     OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION '% identity, scope, asset_id, and created_at are immutable', TG_TABLE_NAME
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_property_usage_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.lock_property_usage_parent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_asset_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_workspace_id := OLD.workspace_id;
    v_scope_id := OLD.scope_id;
    v_asset_id := OLD.asset_id;
  ELSE
    v_workspace_id := NEW.workspace_id;
    v_scope_id := NEW.scope_id;
    v_asset_id := NEW.asset_id;
  END IF;

  -- Serialize all profile/usage/ownership mutations per property under parent row lock
  PERFORM 1
  FROM public.properties AS p
  WHERE p.workspace_id = v_workspace_id
    AND p.scope_id = v_scope_id
    AND p.id = v_asset_id
  FOR UPDATE;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_property_usage_parent()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_property_usage_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prof record;
  v_usage record;
  v_own record;
  v_prop_kind text;
  v_prop_acquired_on date;
  v_prop_disposed_on date;
BEGIN
  IF TG_TABLE_NAME = 'property_profiles' THEN
    SELECT pp.workspace_id, pp.scope_id, pp.asset_id
      INTO v_prof
    FROM public.property_profiles AS pp
    WHERE pp.workspace_id = NEW.workspace_id
      AND pp.scope_id = NEW.scope_id
      AND pp.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT p.asset_kind
      INTO v_prop_kind
    FROM public.properties AS p
    WHERE p.workspace_id = v_prof.workspace_id
      AND p.scope_id = v_prof.scope_id
      AND p.id = v_prof.asset_id;

    IF NOT FOUND OR v_prop_kind <> 'real_estate' THEN
      RAISE EXCEPTION 'property_profiles entries are only allowed for real_estate properties'
        USING ERRCODE = '23514', CONSTRAINT = 'property_usage_real_estate_only';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'property_usage' THEN
    SELECT pu.id, pu.workspace_id, pu.scope_id, pu.asset_id, pu.from_day, pu.to_day
      INTO v_usage
    FROM public.property_usage AS pu
    WHERE pu.workspace_id = NEW.workspace_id
      AND pu.scope_id = NEW.scope_id
      AND pu.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT p.asset_kind, p.acquired_on, p.disposed_on
      INTO v_prop_kind, v_prop_acquired_on, v_prop_disposed_on
    FROM public.properties AS p
    WHERE p.workspace_id = v_usage.workspace_id
      AND p.scope_id = v_usage.scope_id
      AND p.id = v_usage.asset_id;

    IF NOT FOUND OR v_prop_kind <> 'real_estate' THEN
      RAISE EXCEPTION 'property_usage periods are only allowed for real_estate properties'
        USING ERRCODE = '23514', CONSTRAINT = 'property_usage_real_estate_only';
    END IF;

    IF v_usage.from_day < v_prop_acquired_on
       OR (
         v_prop_disposed_on IS NOT NULL
         AND (
           v_usage.from_day > v_prop_disposed_on
           OR v_usage.to_day IS NULL
           OR v_usage.to_day > (v_prop_disposed_on + 1)
         )
       ) THEN
      RAISE EXCEPTION 'property_usage period [%, %) falls outside property ownership window [%, %)',
        v_usage.from_day,
        COALESCE(v_usage.to_day::text, 'open'),
        v_prop_acquired_on,
        COALESCE((v_prop_disposed_on + 1)::text, 'open')
        USING ERRCODE = '23514', CONSTRAINT = 'property_usage_ownership_window';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.property_usage AS other
      WHERE other.workspace_id = v_usage.workspace_id
        AND other.scope_id = v_usage.scope_id
        AND other.asset_id = v_usage.asset_id
        AND other.id <> v_usage.id
        AND (v_usage.to_day IS NULL OR other.from_day < v_usage.to_day)
        AND (other.to_day IS NULL OR v_usage.from_day < other.to_day)
    ) THEN
      RAISE EXCEPTION 'property_usage periods must not overlap for the same property'
        USING ERRCODE = '23514', CONSTRAINT = 'property_usage_no_overlap';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'property_ownership' THEN
    SELECT po.id, po.workspace_id, po.scope_id, po.asset_id, po.from_day, po.to_day
      INTO v_own
    FROM public.property_ownership AS po
    WHERE po.workspace_id = NEW.workspace_id
      AND po.scope_id = NEW.scope_id
      AND po.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT p.asset_kind, p.acquired_on, p.disposed_on
      INTO v_prop_kind, v_prop_acquired_on, v_prop_disposed_on
    FROM public.properties AS p
    WHERE p.workspace_id = v_own.workspace_id
      AND p.scope_id = v_own.scope_id
      AND p.id = v_own.asset_id;

    IF NOT FOUND OR v_prop_kind <> 'real_estate' THEN
      RAISE EXCEPTION 'property_ownership periods are only allowed for real_estate properties'
        USING ERRCODE = '23514', CONSTRAINT = 'property_usage_real_estate_only';
    END IF;

    IF v_own.from_day < v_prop_acquired_on
       OR (
         v_prop_disposed_on IS NOT NULL
         AND (
           v_own.from_day > v_prop_disposed_on
           OR v_own.to_day IS NULL
           OR v_own.to_day > (v_prop_disposed_on + 1)
         )
       ) THEN
      RAISE EXCEPTION 'property_ownership period [%, %) falls outside property ownership window [%, %)',
        v_own.from_day,
        COALESCE(v_own.to_day::text, 'open'),
        v_prop_acquired_on,
        COALESCE((v_prop_disposed_on + 1)::text, 'open')
        USING ERRCODE = '23514', CONSTRAINT = 'property_ownership_ownership_window';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.property_ownership AS other
      WHERE other.workspace_id = v_own.workspace_id
        AND other.scope_id = v_own.scope_id
        AND other.asset_id = v_own.asset_id
        AND other.id <> v_own.id
        AND (v_own.to_day IS NULL OR other.from_day < v_own.to_day)
        AND (other.to_day IS NULL OR v_own.from_day < other.to_day)
    ) THEN
      RAISE EXCEPTION 'property_ownership periods must not overlap for the same property'
        USING ERRCODE = '23514', CONSTRAINT = 'property_ownership_no_overlap';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'properties' THEN
    SELECT p.asset_kind, p.acquired_on, p.disposed_on
      INTO v_prop_kind, v_prop_acquired_on, v_prop_disposed_on
    FROM public.properties AS p
    WHERE p.workspace_id = NEW.workspace_id
      AND p.scope_id = NEW.scope_id
      AND p.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF v_prop_kind <> 'real_estate' THEN
      IF EXISTS (
        SELECT 1 FROM public.property_profiles AS pp
        WHERE pp.workspace_id = NEW.workspace_id AND pp.scope_id = NEW.scope_id AND pp.asset_id = NEW.id
      ) OR EXISTS (
        SELECT 1 FROM public.property_usage AS pu
        WHERE pu.workspace_id = NEW.workspace_id AND pu.scope_id = NEW.scope_id AND pu.asset_id = NEW.id
      ) OR EXISTS (
        SELECT 1 FROM public.property_ownership AS po
        WHERE po.workspace_id = NEW.workspace_id AND po.scope_id = NEW.scope_id AND po.asset_id = NEW.id
      ) THEN
        RAISE EXCEPTION 'Cannot change property asset_kind from real_estate while property profile, usage, or ownership records exist'
          USING ERRCODE = '23514', CONSTRAINT = 'property_usage_real_estate_only';
      END IF;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.property_usage AS pu
      WHERE pu.workspace_id = NEW.workspace_id
        AND pu.scope_id = NEW.scope_id
        AND pu.asset_id = NEW.id
        AND (
          pu.from_day < v_prop_acquired_on
          OR (
            v_prop_disposed_on IS NOT NULL
            AND (
              pu.from_day > v_prop_disposed_on
              OR pu.to_day IS NULL
              OR pu.to_day > (v_prop_disposed_on + 1)
            )
          )
        )
    ) THEN
      RAISE EXCEPTION 'Cannot narrow property ownership window outside existing property_usage periods'
        USING ERRCODE = '23514', CONSTRAINT = 'property_usage_ownership_window';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.property_ownership AS po
      WHERE po.workspace_id = NEW.workspace_id
        AND po.scope_id = NEW.scope_id
        AND po.asset_id = NEW.id
        AND (
          po.from_day < v_prop_acquired_on
          OR (
            v_prop_disposed_on IS NOT NULL
            AND (
              po.from_day > v_prop_disposed_on
              OR po.to_day IS NULL
              OR po.to_day > (v_prop_disposed_on + 1)
            )
          )
        )
    ) THEN
      RAISE EXCEPTION 'Cannot narrow property ownership window outside existing property_ownership periods'
        USING ERRCODE = '23514', CONSTRAINT = 'property_ownership_ownership_window';
    END IF;

    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_property_usage_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- property_profiles triggers
CREATE TRIGGER a_property_profiles_immutable_trg
  BEFORE UPDATE ON public.property_profiles
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_immutability();

CREATE TRIGGER b_property_profiles_lock_parent_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.property_profiles
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_property_usage_parent();

CREATE CONSTRAINT TRIGGER property_profiles_deferred_invariants_trg
  AFTER INSERT OR UPDATE ON public.property_profiles
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_deferred();

-- property_usage triggers
CREATE TRIGGER a_property_usage_immutable_trg
  BEFORE UPDATE ON public.property_usage
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_immutability();

CREATE TRIGGER b_property_usage_lock_parent_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.property_usage
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_property_usage_parent();

CREATE CONSTRAINT TRIGGER property_usage_deferred_invariants_trg
  AFTER INSERT OR UPDATE ON public.property_usage
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_deferred();

-- property_ownership triggers
CREATE TRIGGER a_property_ownership_immutable_trg
  BEFORE UPDATE ON public.property_ownership
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_immutability();

CREATE TRIGGER b_property_ownership_lock_parent_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.property_ownership
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_property_usage_parent();

CREATE CONSTRAINT TRIGGER property_ownership_deferred_invariants_trg
  AFTER INSERT OR UPDATE ON public.property_ownership
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_deferred();

-- Parent properties guard trigger
CREATE CONSTRAINT TRIGGER properties_property_usage_deferred_trg
  AFTER UPDATE OF asset_kind, acquired_on, disposed_on ON public.properties
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_property_usage_deferred();

-- =============================================================================
-- 5. FORCE RLS and strict role privileges
-- =============================================================================

SELECT app_rls.apply_domain_table_policies('public.property_profiles'::regclass);
REVOKE ALL ON TABLE public.property_profiles
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

SELECT app_rls.apply_domain_table_policies('public.property_usage'::regclass);
REVOKE ALL ON TABLE public.property_usage
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

SELECT app_rls.apply_domain_table_policies('public.property_ownership'::regclass);
REVOKE ALL ON TABLE public.property_ownership
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
