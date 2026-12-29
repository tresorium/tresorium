-- 058_business_workspaces.sql: Separate business workspaces (M3v2-55), immutable workspace kind,
-- strict business-only tax_id hygiene, narrow bootstrap business workspace creation,
-- and independent transactions.owner_transfer flag without cross-workspace links.

-- 1. Prevent conversion of existing workspaces between personal / household / business
CREATE OR REPLACE FUNCTION app_rls.enforce_workspace_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.personal_owner_user_id IS DISTINCT FROM OLD.personal_owner_user_id
     OR NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'Workspace id, kind, and personal_owner_user_id are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_workspace_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- 2. Enforce that tax_id is only ever stored on business workspaces and is bounded/sanitized
ALTER TABLE public.workspaces
  ADD CONSTRAINT workspaces_tax_id_kind_check
    CHECK (tax_id IS NULL OR kind = 'business'),
  ADD CONSTRAINT workspaces_tax_id_length_check
    CHECK (
      tax_id IS NULL
      OR (
        length(btrim(tax_id)) BETWEEN 1 AND 64
        AND tax_id !~ E'[\\x00-\\x1F\\x7F]'
      )
    );

-- 3. Narrow SECURITY DEFINER business workspace provisioning helper (tresorium_bootstrap ONLY)
-- Patterned directly on app_bootstrap.create_household_workspace from 011_household.sql.
CREATE FUNCTION app_bootstrap.create_business_workspace(
  p_user_id uuid,
  p_name text,
  p_country text DEFAULT 'PL',
  p_tax_id text DEFAULT NULL,
  p_base_currency text DEFAULT 'PLN',
  p_timezone text DEFAULT 'Europe/Warsaw'
)
RETURNS TABLE (
  workspace_id uuid,
  user_id uuid,
  role text,
  epoch bigint,
  shared_scope_id uuid,
  private_scope_id uuid,
  name text,
  kind text,
  tax_id text,
  base_currency text,
  timezone text,
  country text,
  enabled_modules jsonb,
  created_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_name text;
  v_country text;
  v_tax_id text;
  v_currency text;
  v_timezone text;
  v_workspace_id uuid;
  v_created_at timestamptz;
  v_shared_scope_id uuid;
  v_private_scope_id uuid;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  v_name := btrim(COALESCE(p_name, ''));
  IF length(v_name) < 1 OR length(v_name) > 120 THEN
    RAISE EXCEPTION 'Business workspace name must be between 1 and 120 characters'
      USING ERRCODE = '22023';
  END IF;

  v_country := upper(COALESCE(NULLIF(btrim(p_country), ''), 'PL'));
  IF v_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION 'Business workspace country must be a 2-letter ISO code'
      USING ERRCODE = '22023';
  END IF;

  v_tax_id := NULLIF(btrim(COALESCE(p_tax_id, '')), '');
  IF v_tax_id IS NOT NULL AND (length(v_tax_id) > 64 OR v_tax_id ~ E'[\\x00-\\x1F\\x7F]') THEN
    RAISE EXCEPTION 'Business tax_id must be at most 64 printable characters'
      USING ERRCODE = '22023';
  END IF;

  v_currency := upper(COALESCE(NULLIF(btrim(p_base_currency), ''), 'PLN'));
  IF v_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'Business workspace base_currency must be a 3-letter ISO code'
      USING ERRCODE = '22023';
  END IF;

  v_timezone := COALESCE(NULLIF(btrim(p_timezone), ''), 'Europe/Warsaw');

  INSERT INTO public.workspaces (
    kind,
    name,
    tax_id,
    base_currency,
    timezone,
    country,
    enabled_modules,
    personal_owner_user_id
  )
  VALUES (
    'business',
    v_name,
    v_tax_id,
    v_currency,
    v_timezone,
    v_country,
    '["business"]'::jsonb,
    NULL
  )
  RETURNING id, created_at INTO v_workspace_id, v_created_at;

  INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
  VALUES (v_workspace_id, p_user_id, 'owner', 'active', 1);

  INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
  VALUES (v_workspace_id, p_user_id, 'shared')
  RETURNING id INTO v_shared_scope_id;

  INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
  VALUES (v_workspace_id, p_user_id, 'private')
  RETURNING id INTO v_private_scope_id;

  RETURN QUERY
  SELECT
    v_workspace_id,
    p_user_id,
    'owner'::text,
    1::bigint,
    v_shared_scope_id,
    v_private_scope_id,
    v_name,
    'business'::text,
    v_tax_id,
    v_currency,
    v_timezone,
    v_country,
    '["business"]'::jsonb,
    v_created_at;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.create_business_workspace(uuid, text, text, text, text, text)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.create_business_workspace(uuid, text, text, text, text, text)
  TO tresorium_bootstrap;

-- 4. Independent owner_transfer flag on public.transactions (default false, no cross-workspace FK)
ALTER TABLE public.transactions
  ADD COLUMN owner_transfer boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT transactions_owner_transfer_posting_kind_check
    CHECK (NOT owner_transfer OR posting_kind = 'ordinary');

CREATE INDEX transactions_ws_scope_owner_transfer_idx
  ON public.transactions (workspace_id, scope_id, booked_on, id)
  WHERE owner_transfer = true;
