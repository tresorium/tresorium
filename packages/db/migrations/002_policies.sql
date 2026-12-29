-- 002_policies.sql: Worker role, app_rls helper schema, ENABLE+FORCE RLS policies, immutability triggers, and reusable domain policy installer.

-- 1. Cluster-wide non-privileged background worker role (idempotent for shared PG clusters and parallel test DBs)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'tresorium_worker') THEN
    BEGIN
      CREATE ROLE tresorium_worker
        NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END IF;
END
$$;

-- 2. Defense-in-depth default privileges and strict baseline revocations
ALTER DEFAULT PRIVILEGES IN SCHEMA app_bootstrap REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_bootstrap REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_bootstrap REVOKE ALL ON FUNCTIONS FROM PUBLIC;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, tresorium_worker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, tresorium_worker;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, tresorium_worker;

-- Technical table schema_migrations remains strictly inaccessible to runtime, worker, and bootstrap roles
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap;

-- Bootstrap boundary remains strictly isolated from runtime and worker roles
REVOKE ALL ON SCHEMA app_bootstrap FROM PUBLIC, tresorium_app, tresorium_worker;
REVOKE ALL ON FUNCTION app_bootstrap.resolve_membership(uuid, uuid) FROM PUBLIC, tresorium_app, tresorium_worker;
REVOKE ALL ON FUNCTION app_bootstrap.provision_personal_workspace(uuid, text, text, text) FROM PUBLIC, tresorium_app, tresorium_worker;

GRANT USAGE ON SCHEMA public TO tresorium_worker;

-- 3. Dedicated app_rls schema and hardened helper functions (fixed search_path, zero PUBLIC grants)
CREATE SCHEMA IF NOT EXISTS app_rls;
REVOKE ALL ON SCHEMA app_rls FROM PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA app_rls REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_rls REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_rls REVOKE ALL ON FUNCTIONS FROM PUBLIC;

GRANT USAGE ON SCHEMA app_rls TO tresorium_app, tresorium_worker;

-- Safe GUC readers: unset, empty (''), or malformed values always evaluate to NULL (fail-closed)
CREATE FUNCTION app_rls.ctx_workspace_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.current_setting('app.workspace_id', true) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN pg_catalog.current_setting('app.workspace_id', true)::uuid
    ELSE NULL::uuid
  END;
$$;

CREATE FUNCTION app_rls.ctx_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.current_setting('app.user_id', true) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN pg_catalog.current_setting('app.user_id', true)::uuid
    ELSE NULL::uuid
  END;
$$;

CREATE FUNCTION app_rls.ctx_role()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.current_setting('app.role', true) IN ('owner', 'member', 'viewer')
    THEN pg_catalog.current_setting('app.role', true)
    ELSE NULL::text
  END;
$$;

-- Narrow SECURITY DEFINER active membership & role verifier:
-- - Breaks RLS recursion on public.memberships safely
-- - Rejects forged app.role GUCs by requiring exact match against active row in public.memberships
-- - Takes no user_id/workspace_id arguments (reads only caller transaction GUCs)
CREATE FUNCTION app_rls.verify_context(
  p_allowed_roles text[] DEFAULT ARRAY['owner', 'member', 'viewer']
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    app_rls.ctx_workspace_id() IS NOT NULL
    AND app_rls.ctx_user_id() IS NOT NULL
    AND app_rls.ctx_role() IS NOT NULL
    AND p_allowed_roles IS NOT NULL
    AND app_rls.ctx_role() = ANY (p_allowed_roles)
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = app_rls.ctx_workspace_id()
        AND m.user_id = app_rls.ctx_user_id()
        AND m.status = 'active'
        AND m.role = app_rls.ctx_role()
    );
$$;

-- Reusable row-level access helpers for domain tables and SQL checks
CREATE FUNCTION app_rls.can_read_row(
  p_workspace_id uuid,
  p_owner_user_id uuid,
  p_visibility text
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    p_workspace_id = app_rls.ctx_workspace_id()
    AND app_rls.verify_context(ARRAY['owner', 'member', 'viewer'])
    AND (
      p_visibility = 'shared'
      OR (p_visibility = 'private' AND p_owner_user_id = app_rls.ctx_user_id())
    );
$$;

CREATE FUNCTION app_rls.can_write_row(
  p_workspace_id uuid,
  p_owner_user_id uuid,
  p_visibility text
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    p_workspace_id = app_rls.ctx_workspace_id()
    AND app_rls.verify_context(ARRAY['owner', 'member'])
    AND (
      p_visibility = 'shared'
      OR (p_visibility = 'private' AND p_owner_user_id = app_rls.ctx_user_id())
    );
$$;

REVOKE ALL ON FUNCTION app_rls.ctx_workspace_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.ctx_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.ctx_role() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.verify_context(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.can_read_row(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.can_write_row(uuid, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_rls.ctx_workspace_id() TO tresorium_app, tresorium_worker;
GRANT EXECUTE ON FUNCTION app_rls.ctx_user_id() TO tresorium_app, tresorium_worker;
GRANT EXECUTE ON FUNCTION app_rls.ctx_role() TO tresorium_app, tresorium_worker;
GRANT EXECUTE ON FUNCTION app_rls.verify_context(text[]) TO tresorium_app, tresorium_worker;
GRANT EXECUTE ON FUNCTION app_rls.can_read_row(uuid, uuid, text) TO tresorium_app, tresorium_worker;
GRANT EXECUTE ON FUNCTION app_rls.can_write_row(uuid, uuid, text) TO tresorium_app, tresorium_worker;

-- 4. Immutability triggers (prevent silent tenant/scope reassignment via UPDATE)
CREATE FUNCTION app_rls.enforce_workspace_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.personal_owner_user_id IS DISTINCT FROM OLD.personal_owner_user_id THEN
    RAISE EXCEPTION 'Workspace id and personal_owner_user_id are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION app_rls.enforce_scope_id_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'Scope id is immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION app_rls.enforce_domain_scope_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.scope_id IS DISTINCT FROM OLD.scope_id
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility THEN
    RAISE EXCEPTION 'Domain row workspace_id, scope_id, owner_user_id, and visibility are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_workspace_immutability() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.enforce_scope_id_immutability() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rls.enforce_domain_scope_immutability() FROM PUBLIC;

-- 5. Reusable migration helper for standard domain tables (M1-04..M1-18 and production-modeled tests)
-- Restricted to migration/table owner only (SECURITY INVOKER, revoked from PUBLIC and runtime roles)
CREATE FUNCTION app_rls.apply_domain_table_policies(p_table regclass)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_schema text;
  v_table text;
BEGIN
  SELECT n.nspname, c.relname
    INTO STRICT v_schema, v_table
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.oid = p_table
    AND c.relkind IN ('r', 'p');

  EXECUTE pg_catalog.format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_schema, v_table);
  EXECUTE pg_catalog.format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', v_schema, v_table);

  EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC, tresorium_bootstrap', v_schema, v_table);
  EXECUTE pg_catalog.format(
    'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO tresorium_app, tresorium_worker',
    v_schema,
    v_table
  );

  EXECUTE pg_catalog.format('DROP POLICY IF EXISTS rls_select ON %I.%I', v_schema, v_table);
  EXECUTE pg_catalog.format('DROP POLICY IF EXISTS rls_insert ON %I.%I', v_schema, v_table);
  EXECUTE pg_catalog.format('DROP POLICY IF EXISTS rls_update ON %I.%I', v_schema, v_table);
  EXECUTE pg_catalog.format('DROP POLICY IF EXISTS rls_delete ON %I.%I', v_schema, v_table);

  EXECUTE pg_catalog.format($pol$
    CREATE POLICY rls_select ON %I.%I
      AS PERMISSIVE
      FOR SELECT
      TO tresorium_app, tresorium_worker
      USING (
        workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
        AND (
          visibility = 'shared'
          OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
        )
      )
  $pol$, v_schema, v_table);

  EXECUTE pg_catalog.format($pol$
    CREATE POLICY rls_insert ON %I.%I
      AS PERMISSIVE
      FOR INSERT
      TO tresorium_app, tresorium_worker
      WITH CHECK (
        workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
        AND (
          visibility = 'shared'
          OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
        )
      )
  $pol$, v_schema, v_table);

  EXECUTE pg_catalog.format($pol$
    CREATE POLICY rls_update ON %I.%I
      AS PERMISSIVE
      FOR UPDATE
      TO tresorium_app, tresorium_worker
      USING (
        workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
        AND (
          visibility = 'shared'
          OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
        )
      )
      WITH CHECK (
        workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
        AND (
          visibility = 'shared'
          OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
        )
      )
  $pol$, v_schema, v_table);

  EXECUTE pg_catalog.format($pol$
    CREATE POLICY rls_delete ON %I.%I
      AS PERMISSIVE
      FOR DELETE
      TO tresorium_app, tresorium_worker
      USING (
        workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
        AND (
          visibility = 'shared'
          OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
        )
      )
  $pol$, v_schema, v_table);

  EXECUTE pg_catalog.format(
    'DROP TRIGGER IF EXISTS enforce_domain_scope_immutability_trg ON %I.%I',
    v_schema,
    v_table
  );
  EXECUTE pg_catalog.format(
    'CREATE TRIGGER enforce_domain_scope_immutability_trg BEFORE UPDATE ON %I.%I FOR EACH ROW EXECUTE FUNCTION app_rls.enforce_domain_scope_immutability()',
    v_schema,
    v_table
  );
END;
$$;

REVOKE ALL ON FUNCTION app_rls.apply_domain_table_policies(regclass) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap;

-- 6. Core tenant table RLS policies, immutability triggers, and minimal grants

-- 6a. public.workspaces
CREATE TRIGGER workspaces_immutable_identity_trg
  BEFORE UPDATE ON public.workspaces
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_workspace_immutability();

ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.workspaces FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap;
GRANT SELECT, UPDATE ON TABLE public.workspaces TO tresorium_app, tresorium_worker;

CREATE POLICY workspaces_select_policy ON public.workspaces
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );

CREATE POLICY workspaces_update_policy ON public.workspaces
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  )
  WITH CHECK (
    id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  );

-- 6b. public.memberships
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.memberships FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.memberships TO tresorium_app, tresorium_worker;

CREATE POLICY memberships_select_policy ON public.memberships
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );

CREATE POLICY memberships_insert_policy ON public.memberships
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  );

CREATE POLICY memberships_update_policy ON public.memberships
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  );

CREATE POLICY memberships_delete_policy ON public.memberships
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  );

-- 6c. public.scopes
CREATE TRIGGER scopes_immutable_id_trg
  BEFORE UPDATE ON public.scopes
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_scope_id_immutability();

ALTER TABLE public.scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scopes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.scopes FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap;
GRANT SELECT, INSERT, UPDATE ON TABLE public.scopes TO tresorium_app, tresorium_worker;

CREATE POLICY scopes_select_policy ON public.scopes
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  );

CREATE POLICY scopes_insert_policy ON public.scopes
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
    AND visibility IN ('shared', 'private')
  );

CREATE POLICY scopes_update_policy ON public.scopes
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  );
