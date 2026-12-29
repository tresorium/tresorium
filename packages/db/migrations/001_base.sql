-- 001_base.sql: Base roles, default-deny schema hygiene, tenant workspaces, N:M memberships, scopes, and isolated bootstrap boundary.

-- 1. Cluster-wide non-privileged roles (idempotent for shared PG clusters and parallel test DBs)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'tresorium_app') THEN
    BEGIN
      CREATE ROLE tresorium_app
        NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'tresorium_bootstrap') THEN
    BEGIN
      CREATE ROLE tresorium_bootstrap
        NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END IF;
END
$$;

-- 2. Default-deny on public schema and future objects
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- 3. Core tenant tables (no ON DELETE CASCADE on history or membership links)
CREATE TABLE public.workspaces (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  kind text NOT NULL DEFAULT 'personal'
    CONSTRAINT workspaces_kind_check CHECK (kind IN ('personal', 'household', 'business')),
  tax_id text NULL,
  base_currency text NOT NULL DEFAULT 'PLN'
    CONSTRAINT workspaces_base_currency_check CHECK (base_currency ~ '^[A-Z]{3}$'),
  timezone text NOT NULL DEFAULT 'Europe/Warsaw'
    CONSTRAINT workspaces_timezone_check CHECK (length(btrim(timezone)) > 0),
  country text NOT NULL DEFAULT 'PL'
    CONSTRAINT workspaces_country_check CHECK (country ~ '^[A-Z]{2}$'),
  enabled_modules jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT workspaces_enabled_modules_is_array CHECK (jsonb_typeof(enabled_modules) = 'array'),
  personal_owner_user_id uuid NULL
    CONSTRAINT workspaces_personal_owner_user_id_unique UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT workspaces_revision_check CHECK (revision >= 1),
  CONSTRAINT workspaces_personal_owner_kind_check
    CHECK (personal_owner_user_id IS NULL OR kind = 'personal')
);

CREATE TABLE public.memberships (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL,
  role text NOT NULL
    CONSTRAINT memberships_role_check CHECK (role IN ('owner', 'member', 'viewer')),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT memberships_status_check CHECK (status IN ('active', 'invited', 'revoked')),
  epoch bigint NOT NULL DEFAULT 1
    CONSTRAINT memberships_epoch_check CHECK (epoch >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

-- Reverse membership lookup index (user -> workspaces)
CREATE INDEX memberships_user_workspace_idx
  ON public.memberships (user_id, workspace_id);

-- Partial covering indexes for active membership resolution and listing
CREATE INDEX memberships_active_workspace_user_idx
  ON public.memberships (workspace_id, user_id)
  INCLUDE (role, epoch)
  WHERE status = 'active';

CREATE INDEX memberships_active_user_workspace_idx
  ON public.memberships (user_id, workspace_id)
  INCLUDE (role, epoch)
  WHERE status = 'active';

CREATE TABLE public.scopes (
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT scopes_visibility_check CHECK (visibility IN ('private', 'shared')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT scopes_revision_check CHECK (revision >= 1),
  PRIMARY KEY (id),
  CONSTRAINT scopes_workspace_id_id_unique
    UNIQUE (workspace_id, id),
  CONSTRAINT scopes_workspace_id_id_owner_visibility_unique
    UNIQUE (workspace_id, id, owner_user_id, visibility)
);

-- At most one shared scope per workspace, and at most one private scope per (workspace, owner)
CREATE UNIQUE INDEX scopes_one_shared_per_workspace_uidx
  ON public.scopes (workspace_id)
  WHERE visibility = 'shared';

CREATE UNIQUE INDEX scopes_one_private_per_user_workspace_uidx
  ON public.scopes (workspace_id, owner_user_id)
  WHERE visibility = 'private';

-- Enforce scope immutability (workspace, owner, and visibility cannot change after creation)
CREATE FUNCTION public.enforce_scope_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility THEN
    RAISE EXCEPTION 'Scope workspace_id, owner_user_id, and visibility are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_scope_immutability() FROM PUBLIC;

CREATE TRIGGER scopes_immutable_identity_trg
  BEFORE UPDATE ON public.scopes
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_scope_immutability();

-- Narrow read-only migration version probe for readiness checks without granting table access to schema_migrations
CREATE FUNCTION public.applied_migration_versions()
RETURNS integer[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(array_agg(version ORDER BY version ASC), ARRAY[]::integer[])
  FROM public.schema_migrations;
$$;

REVOKE ALL ON FUNCTION public.applied_migration_versions() FROM PUBLIC;

-- 4. Isolated bootstrap schema and narrow SECURITY DEFINER boundary
CREATE SCHEMA IF NOT EXISTS app_bootstrap;
REVOKE ALL ON SCHEMA app_bootstrap FROM PUBLIC;

CREATE FUNCTION app_bootstrap.resolve_membership(
  p_user_id uuid,
  p_workspace_id uuid
)
RETURNS TABLE (
  workspace_id uuid,
  user_id uuid,
  role text,
  epoch bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT m.workspace_id, m.user_id, m.role, m.epoch
  FROM public.memberships AS m
  WHERE m.workspace_id = p_workspace_id
    AND m.user_id = p_user_id
    AND m.status = 'active';
$$;

CREATE FUNCTION app_bootstrap.provision_personal_workspace(
  p_user_id uuid,
  p_base_currency text DEFAULT 'PLN',
  p_timezone text DEFAULT 'Europe/Warsaw',
  p_country text DEFAULT 'PL'
)
RETURNS TABLE (
  workspace_id uuid,
  user_id uuid,
  role text,
  shared_scope_id uuid,
  private_scope_id uuid,
  created boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_workspace_id uuid;
  v_shared_scope_id uuid;
  v_private_scope_id uuid;
  v_role text;
  v_created boolean := false;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  -- Serialize concurrent provisioning attempts for the exact same user within this transaction
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('tresorium:provision:' || p_user_id::text, 0)
  );

  INSERT INTO public.workspaces (
    kind,
    tax_id,
    base_currency,
    timezone,
    country,
    enabled_modules,
    personal_owner_user_id
  )
  VALUES (
    'personal',
    NULL,
    COALESCE(NULLIF(btrim(p_base_currency), ''), 'PLN'),
    COALESCE(NULLIF(btrim(p_timezone), ''), 'Europe/Warsaw'),
    COALESCE(NULLIF(btrim(p_country), ''), 'PL'),
    '[]'::jsonb,
    p_user_id
  )
  ON CONFLICT (personal_owner_user_id) DO NOTHING
  RETURNING id INTO v_workspace_id;

  IF v_workspace_id IS NOT NULL THEN
    v_created := true;
  ELSE
    SELECT w.id
      INTO STRICT v_workspace_id
    FROM public.workspaces AS w
    WHERE w.personal_owner_user_id = p_user_id;
  END IF;

  INSERT INTO public.memberships (workspace_id, user_id, role, status)
  VALUES (v_workspace_id, p_user_id, 'owner', 'active')
  ON CONFLICT (workspace_id, user_id) DO NOTHING;

  INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
  VALUES (v_workspace_id, p_user_id, 'shared')
  ON CONFLICT (workspace_id) WHERE visibility = 'shared' DO NOTHING;

  INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
  VALUES (v_workspace_id, p_user_id, 'private')
  ON CONFLICT (workspace_id, owner_user_id) WHERE visibility = 'private' DO NOTHING;

  SELECT s.id
    INTO STRICT v_shared_scope_id
  FROM public.scopes AS s
  WHERE s.workspace_id = v_workspace_id
    AND s.visibility = 'shared';

  SELECT s.id
    INTO STRICT v_private_scope_id
  FROM public.scopes AS s
  WHERE s.workspace_id = v_workspace_id
    AND s.owner_user_id = p_user_id
    AND s.visibility = 'private';

  SELECT m.role
    INTO STRICT v_role
  FROM public.memberships AS m
  WHERE m.workspace_id = v_workspace_id
    AND m.user_id = p_user_id
    AND m.status = 'active';

  RETURN QUERY
  SELECT v_workspace_id, p_user_id, v_role, v_shared_scope_id, v_private_scope_id, v_created;
END;
$$;

-- 5. Strict minimal grants (default-deny on all tables for tresorium_app and tresorium_bootstrap)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, tresorium_app, tresorium_bootstrap;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, tresorium_app, tresorium_bootstrap;

REVOKE ALL ON FUNCTION app_bootstrap.resolve_membership(uuid, uuid) FROM PUBLIC, tresorium_app;
REVOKE ALL ON FUNCTION app_bootstrap.provision_personal_workspace(uuid, text, text, text) FROM PUBLIC, tresorium_app;

-- Regular app role gets schema usage + readiness probe only; zero table grants until explicit M1-03 RLS policies & grants
GRANT USAGE ON SCHEMA public TO tresorium_app;
GRANT EXECUTE ON FUNCTION public.applied_migration_versions() TO tresorium_app;

-- Bootstrap role gets execute only on the two narrow SECURITY DEFINER bootstrap functions; zero direct table privileges
GRANT USAGE ON SCHEMA app_bootstrap TO tresorium_bootstrap;
GRANT EXECUTE ON FUNCTION app_bootstrap.resolve_membership(uuid, uuid) TO tresorium_bootstrap;
GRANT EXECUTE ON FUNCTION app_bootstrap.provision_personal_workspace(uuid, text, text, text) TO tresorium_bootstrap;
