-- 065_operator_grants_and_settings.sql: Account-scoped M4-01 entitlements,
-- workspace billing_owner_user_id linkage, entitlement hook idempotency inbox,
-- singleton operator runtime settings (default open/unlimited for self-host),
-- pending signup consent/invite metadata, and cross-workspace storage summation.
--
-- Security & RLS invariants:
-- - All 4 new tables have ENABLE + FORCE ROW LEVEL SECURITY and explicit policies.
-- - public.account_entitlements grants SELECT ONLY to tresorium_app & tresorium_worker
--   strictly for rows matching the active session workspace's billing_owner_user_id.
-- - public.entitlement_hook_events, public.operator_runtime_settings, and
--   public.pending_signup_metadata revoke ALL direct privileges from PUBLIC and all
--   non-privileged runtime roles (tresorium_bootstrap holds zero direct table grants
--   and accesses protected tables exclusively via pinned SECURITY DEFINER helpers in
--   app_bootstrap).
-- - All 4 tables are excluded from portable financial ZIP exports (EXPORT_EXCLUDED_TABLES).

-- =============================================================================
-- 0. Unified Account-Lifecycle Lock & Auth User Existence Check (I2)
--
-- Global lock acquisition order across ALL lifecycle mutations:
--   1. pg_advisory_xact_lock(hashtext('tresorium_registration_cap'))  [when needed]
--   2. app_bootstrap.lock_account_lifecycle(user_id)
--   3. auth."user" FOR UPDATE
--   4. public.workspaces ORDER BY id ASC FOR UPDATE
--   5. public.account_entitlements FOR UPDATE
-- =============================================================================

CREATE FUNCTION app_bootstrap.lock_account_lifecycle(
  p_user_id uuid
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tresorium_account_lifecycle'),
    pg_catalog.hashtext(p_user_id::text)
  );
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.lock_account_lifecycle(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.lock_account_lifecycle(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.assert_auth_user_exists_locked(
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);

  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.assert_auth_user_exists_locked(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.assert_auth_user_exists_locked(uuid)
  TO tresorium_bootstrap;

-- =============================================================================
-- 1. Link every workspace to its billing/entitlement owner account
-- =============================================================================

ALTER TABLE public.workspaces
  ADD COLUMN billing_owner_user_id uuid NULL;

-- Backfill existing workspaces from personal_owner_user_id or earliest owner membership
UPDATE public.workspaces AS w
SET billing_owner_user_id = COALESCE(
  w.personal_owner_user_id,
  (
    SELECT m.user_id
    FROM public.memberships AS m
    WHERE m.workspace_id = w.id
      AND m.role = 'owner'
      AND m.status = 'active'
    ORDER BY m.created_at ASC, m.user_id ASC
    LIMIT 1
  ),
  (
    SELECT m.user_id
    FROM public.memberships AS m
    WHERE m.workspace_id = w.id
      AND m.role = 'owner'
    ORDER BY m.created_at ASC, m.user_id ASC
    LIMIT 1
  )
)
WHERE w.billing_owner_user_id IS NULL;

CREATE INDEX idx_workspaces_billing_owner
  ON public.workspaces (billing_owner_user_id)
  WHERE billing_owner_user_id IS NOT NULL;

-- Prevent runtime tampering with billing_owner_user_id via UPDATE public.workspaces
-- (controlled billing_owner_user_id transfer is permitted ONLY from SECURITY DEFINER
-- app_bootstrap hard-delete routines when a departing co-owner leaves an active co-owner behind)
CREATE OR REPLACE FUNCTION app_rls.enforce_workspace_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.personal_owner_user_id IS DISTINCT FROM OLD.personal_owner_user_id
     OR NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'Workspace id, kind, personal_owner_user_id, and billing_owner_user_id are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF NEW.billing_owner_user_id IS DISTINCT FROM OLD.billing_owner_user_id THEN
    IF NOT (
      current_user NOT IN (
        'tresorium_app', 'tresorium_worker', 'tresorium_auth',
        'tresorium_audit', 'tresorium_bootstrap'
      )
      AND pg_catalog.current_setting('app_bootstrap.reassign_billing_owner_workspace_id', true) = OLD.id::text
    ) THEN
      RAISE EXCEPTION 'Workspace id, kind, personal_owner_user_id, and billing_owner_user_id are immutable'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_workspace_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Update personal, household, and business workspace provisioning helpers to set billing_owner_user_id
CREATE OR REPLACE FUNCTION app_bootstrap.provision_personal_workspace(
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

  -- Serialize concurrent provisioning attempts under the unified account-lifecycle lock
  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);
  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  INSERT INTO public.workspaces (
    kind,
    tax_id,
    base_currency,
    timezone,
    country,
    enabled_modules,
    personal_owner_user_id,
    billing_owner_user_id
  )
  VALUES (
    'personal',
    NULL,
    COALESCE(NULLIF(btrim(p_base_currency), ''), 'PLN'),
    COALESCE(NULLIF(btrim(p_timezone), ''), 'Europe/Warsaw'),
    COALESCE(NULLIF(btrim(p_country), ''), 'PL'),
    '[]'::jsonb,
    p_user_id,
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

REVOKE ALL ON FUNCTION app_bootstrap.provision_personal_workspace(uuid, text, text, text)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.provision_personal_workspace(uuid, text, text, text)
  TO tresorium_bootstrap;

CREATE OR REPLACE FUNCTION app_bootstrap.create_household_workspace(
  p_user_id uuid,
  p_name text,
  p_base_currency text DEFAULT 'PLN',
  p_timezone text DEFAULT 'Europe/Warsaw',
  p_country text DEFAULT 'PL'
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
  v_currency text;
  v_timezone text;
  v_country text;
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
    RAISE EXCEPTION 'Household workspace name must be between 1 and 120 characters'
      USING ERRCODE = '22023';
  END IF;

  v_currency := upper(COALESCE(NULLIF(btrim(p_base_currency), ''), 'PLN'));
  v_timezone := COALESCE(NULLIF(btrim(p_timezone), ''), 'Europe/Warsaw');
  v_country := upper(COALESCE(NULLIF(btrim(p_country), ''), 'PL'));

  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);
  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  INSERT INTO public.workspaces (
    kind,
    name,
    tax_id,
    base_currency,
    timezone,
    country,
    enabled_modules,
    personal_owner_user_id,
    billing_owner_user_id
  )
  VALUES (
    'household',
    v_name,
    NULL,
    v_currency,
    v_timezone,
    v_country,
    '["household"]'::jsonb,
    NULL,
    p_user_id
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
    'household'::text,
    v_currency,
    v_timezone,
    v_country,
    '["household"]'::jsonb,
    v_created_at;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.create_household_workspace(uuid, text, text, text, text)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.create_household_workspace(uuid, text, text, text, text)
  TO tresorium_bootstrap;

CREATE OR REPLACE FUNCTION app_bootstrap.create_business_workspace(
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

  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);
  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  INSERT INTO public.workspaces (
    kind,
    name,
    tax_id,
    base_currency,
    timezone,
    country,
    enabled_modules,
    personal_owner_user_id,
    billing_owner_user_id
  )
  VALUES (
    'business',
    v_name,
    v_tax_id,
    v_currency,
    v_timezone,
    v_country,
    '["business"]'::jsonb,
    NULL,
    p_user_id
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

-- =============================================================================
-- 2. public.account_entitlements (account-scoped grants, quotas & consent)
-- =============================================================================

CREATE TABLE public.account_entitlements (
  owner_user_id uuid PRIMARY KEY,
  plan_code text NOT NULL DEFAULT 'self_host'
    CONSTRAINT account_entitlements_plan_code_check CHECK (
      length(btrim(plan_code)) BETWEEN 1 AND 64
      AND plan_code ~ '^[a-z0-9][a-z0-9._-]*$'
    ),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT account_entitlements_status_check CHECK (
      status IN ('active', 'expired', 'suspended')
    ),
  revision bigint NOT NULL DEFAULT 0
    CONSTRAINT account_entitlements_revision_check CHECK (revision >= 0),
  expires_at timestamptz NULL,
  grace_until timestamptz NULL,
  max_owned_workspaces integer NULL
    CONSTRAINT account_entitlements_max_owned_workspaces_check CHECK (
      max_owned_workspaces IS NULL OR max_owned_workspaces >= 1
    ),
  max_members_per_workspace bigint NULL
    CONSTRAINT account_entitlements_max_members_per_workspace_check CHECK (
      max_members_per_workspace IS NULL OR max_members_per_workspace >= 1
    ),
  max_connections bigint NULL
    CONSTRAINT account_entitlements_max_connections_check CHECK (
      max_connections IS NULL OR max_connections >= 0
    ),
  max_storage_bytes bigint NULL
    CONSTRAINT account_entitlements_max_storage_bytes_check CHECK (
      max_storage_bytes IS NULL OR max_storage_bytes >= 0
    ),
  signup_locale text NULL
    CONSTRAINT account_entitlements_signup_locale_check CHECK (
      signup_locale IS NULL
      OR (
        length(btrim(signup_locale)) BETWEEN 2 AND 16
        AND signup_locale ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$'
      )
    ),
  terms_version text NULL
    CONSTRAINT account_entitlements_terms_version_check CHECK (
      terms_version IS NULL OR length(btrim(terms_version)) BETWEEN 1 AND 64
    ),
  terms_accepted_at timestamptz NULL,
  updates_opt_in boolean NOT NULL DEFAULT false,
  updates_opt_in_at timestamptz NULL,
  expiry_notice_14d_sent_at timestamptz NULL,
  purge_notice_30d_sent_at timestamptz NULL,
  purge_notice_7d_sent_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_entitlements_grace_until_check CHECK (
    grace_until IS NULL OR expires_at IS NULL OR grace_until >= expires_at
  )
);

CREATE INDEX idx_account_entitlements_expires_at
  ON public.account_entitlements (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX idx_account_entitlements_grace_until
  ON public.account_entitlements (grace_until)
  WHERE grace_until IS NOT NULL;

ALTER TABLE public.account_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_entitlements FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.account_entitlements
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
-- Column-level SELECT strictly on non-consent grant columns so tenant roles
-- cannot read owner private consent metadata (signup_locale, terms_version, updates_opt_in, etc.)
GRANT SELECT (
  owner_user_id,
  plan_code,
  status,
  revision,
  expires_at,
  grace_until,
  max_owned_workspaces,
  max_members_per_workspace,
  max_connections,
  max_storage_bytes,
  updated_at
) ON public.account_entitlements
  TO tresorium_app, tresorium_worker;

CREATE POLICY account_entitlements_select_policy ON public.account_entitlements
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND owner_user_id = (
      SELECT w.billing_owner_user_id
      FROM public.workspaces AS w
      WHERE w.id = (SELECT app_rls.ctx_workspace_id())
    )
  );

CREATE FUNCTION app_bootstrap.count_used_accounts()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COUNT(*)::bigint
  FROM public.account_entitlements AS ae
  WHERE NOT (ae.plan_code = 'succession_grace' AND ae.status = 'expired');
$$;

REVOKE ALL ON FUNCTION app_bootstrap.count_used_accounts()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.count_used_accounts()
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.compute_effective_grant_status(
  p_status text,
  p_expires_at timestamptz,
  p_grace_until timestamptz,
  p_now timestamptz
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_status = 'suspended' THEN 'suspended'::text
    WHEN p_status = 'expired' OR (p_expires_at IS NOT NULL AND p_expires_at <= p_now) THEN
      CASE
        WHEN p_grace_until IS NOT NULL AND p_grace_until <= p_now THEN 'past_grace'::text
        ELSE 'expired'::text
      END
    WHEN p_expires_at IS NOT NULL AND p_expires_at <= p_now + interval '14 days' THEN 'expiring_soon'::text
    ELSE 'active'::text
  END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.compute_effective_grant_status(
  text, timestamptz, timestamptz, timestamptz
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.compute_effective_grant_status(
  text, timestamptz, timestamptz, timestamptz
) TO tresorium_bootstrap;

-- =============================================================================
-- 2b. public.account_consents (private per-user consent & locale metadata;
--     inaccessible to tenant runtime roles, bootstrap-only via SECURITY DEFINER)
-- =============================================================================

CREATE TABLE public.account_consents (
  user_id uuid PRIMARY KEY,
  signup_locale text NULL
    CONSTRAINT account_consents_signup_locale_check CHECK (
      signup_locale IS NULL
      OR (
        length(btrim(signup_locale)) BETWEEN 2 AND 16
        AND signup_locale ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$'
      )
    ),
  terms_version text NULL
    CONSTRAINT account_consents_terms_version_check CHECK (
      terms_version IS NULL OR length(btrim(terms_version)) BETWEEN 1 AND 64
    ),
  terms_accepted_at timestamptz NULL,
  updates_opt_in boolean NOT NULL DEFAULT false,
  updates_opt_in_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.account_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_consents FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.account_consents
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE POLICY account_consents_deny_all_policy ON public.account_consents
  AS PERMISSIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING (false)
  WITH CHECK (false);

CREATE FUNCTION app_bootstrap.save_account_consent(
  p_user_id uuid,
  p_signup_locale text DEFAULT NULL,
  p_terms_version text DEFAULT NULL,
  p_terms_accepted_at timestamptz DEFAULT NULL,
  p_updates_opt_in boolean DEFAULT false,
  p_updates_opt_in_at timestamptz DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_locale text;
  v_terms_version text;
  v_updates_opt_in boolean;
  v_updates_opt_in_at timestamptz;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  v_locale := NULLIF(btrim(COALESCE(p_signup_locale, '')), '');
  IF v_locale IS NOT NULL AND (length(v_locale) < 2 OR length(v_locale) > 16 OR v_locale !~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$') THEN
    v_locale := NULL;
  END IF;

  v_terms_version := NULLIF(btrim(COALESCE(p_terms_version, '')), '');
  IF v_terms_version IS NOT NULL AND length(v_terms_version) > 64 THEN
    v_terms_version := left(v_terms_version, 64);
  END IF;

  v_updates_opt_in := COALESCE(p_updates_opt_in, false);
  v_updates_opt_in_at := CASE
    WHEN v_updates_opt_in THEN COALESCE(p_updates_opt_in_at, p_terms_accepted_at, now())
    ELSE NULL
  END;

  INSERT INTO public.account_consents (
    user_id,
    signup_locale,
    terms_version,
    terms_accepted_at,
    updates_opt_in,
    updates_opt_in_at,
    updated_at
  )
  VALUES (
    p_user_id,
    v_locale,
    v_terms_version,
    p_terms_accepted_at,
    v_updates_opt_in,
    v_updates_opt_in_at,
    now()
  )
  ON CONFLICT (user_id) DO UPDATE
  SET
    signup_locale = COALESCE(EXCLUDED.signup_locale, public.account_consents.signup_locale),
    terms_version = COALESCE(EXCLUDED.terms_version, public.account_consents.terms_version),
    terms_accepted_at = COALESCE(EXCLUDED.terms_accepted_at, public.account_consents.terms_accepted_at),
    updates_opt_in = EXCLUDED.updates_opt_in,
    updates_opt_in_at = CASE
      WHEN EXCLUDED.updates_opt_in THEN COALESCE(EXCLUDED.updates_opt_in_at, public.account_consents.updates_opt_in_at, now())
      ELSE NULL
    END,
    updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.save_account_consent(
  uuid, text, text, timestamptz, boolean, timestamptz
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.save_account_consent(
  uuid, text, text, timestamptz, boolean, timestamptz
) TO tresorium_bootstrap;

-- =============================================================================
-- 3. public.entitlement_hook_events (zero-PII M4-01 webhook idempotency inbox)
-- =============================================================================

CREATE TABLE public.entitlement_hook_events (
  event_id text PRIMARY KEY
    CONSTRAINT entitlement_hook_events_event_id_check CHECK (
      length(btrim(event_id)) BETWEEN 1 AND 256
    ),
  payload_sha256 text NOT NULL
    CONSTRAINT entitlement_hook_events_payload_sha256_check CHECK (
      payload_sha256 ~ '^[0-9a-f]{64}$'
    ),
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.entitlement_hook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entitlement_hook_events FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.entitlement_hook_events
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE POLICY entitlement_hook_events_deny_all_policy ON public.entitlement_hook_events
  AS PERMISSIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING (false)
  WITH CHECK (false);

-- =============================================================================
-- 4. public.operator_runtime_settings (singleton; open/unlimited self-host default)
-- =============================================================================

CREATE TABLE public.operator_runtime_settings (
  id integer PRIMARY KEY
    CONSTRAINT operator_runtime_settings_singleton_check CHECK (id = 1),
  registration_mode text NOT NULL DEFAULT 'open'
    CONSTRAINT operator_runtime_settings_registration_mode_check CHECK (
      registration_mode IN ('open', 'closed')
    ),
  max_accounts integer NULL
    CONSTRAINT operator_runtime_settings_max_accounts_check CHECK (
      max_accounts IS NULL OR max_accounts >= 0
    ),
  default_trial_days integer NULL
    CONSTRAINT operator_runtime_settings_default_trial_days_check CHECK (
      default_trial_days IS NULL OR default_trial_days >= 1
    ),
  default_grace_days integer NULL
    CONSTRAINT operator_runtime_settings_default_grace_days_check CHECK (
      default_grace_days IS NULL OR default_grace_days >= 0
    ),
  default_max_owned_workspaces integer NULL
    CONSTRAINT operator_runtime_settings_default_max_owned_workspaces_check CHECK (
      default_max_owned_workspaces IS NULL OR default_max_owned_workspaces >= 1
    ),
  default_max_members bigint NULL
    CONSTRAINT operator_runtime_settings_default_max_members_check CHECK (
      default_max_members IS NULL OR default_max_members >= 1
    ),
  default_max_storage_bytes bigint NULL
    CONSTRAINT operator_runtime_settings_default_max_storage_bytes_check CHECK (
      default_max_storage_bytes IS NULL OR default_max_storage_bytes >= 0
    ),
  operator_modified_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.operator_runtime_settings (
  id,
  registration_mode,
  max_accounts,
  default_trial_days,
  default_grace_days,
  default_max_owned_workspaces,
  default_max_members,
  default_max_storage_bytes
)
VALUES (1, 'open', NULL, NULL, NULL, NULL, NULL, NULL)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.operator_runtime_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.operator_runtime_settings FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.operator_runtime_settings
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE POLICY operator_runtime_settings_deny_all_policy ON public.operator_runtime_settings
  AS PERMISSIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING (false)
  WITH CHECK (false);

-- =============================================================================
-- 5. public.pending_signup_metadata (unverified signup consent/invite staging)
-- =============================================================================

CREATE TABLE public.pending_signup_metadata (
  user_id uuid PRIMARY KEY,
  signup_locale text NULL
    CONSTRAINT pending_signup_metadata_signup_locale_check CHECK (
      signup_locale IS NULL
      OR (
        length(btrim(signup_locale)) BETWEEN 2 AND 16
        AND signup_locale ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$'
      )
    ),
  terms_version text NULL
    CONSTRAINT pending_signup_metadata_terms_version_check CHECK (
      terms_version IS NULL OR length(btrim(terms_version)) BETWEEN 1 AND 64
    ),
  terms_accepted_at timestamptz NULL,
  updates_opt_in boolean NOT NULL DEFAULT false,
  pending_invite_token text NULL
    CONSTRAINT pending_signup_metadata_invite_token_check CHECK (
      pending_invite_token IS NULL OR length(btrim(pending_invite_token)) BETWEEN 1 AND 256
    ),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_pending_signup_metadata_created_at
  ON public.pending_signup_metadata (created_at);

ALTER TABLE public.pending_signup_metadata ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_signup_metadata FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.pending_signup_metadata
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE POLICY pending_signup_metadata_deny_all_policy ON public.pending_signup_metadata
  AS PERMISSIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING (false)
  WITH CHECK (false);

-- =============================================================================
-- 5b. public.pending_storage_deletes (durable post-commit GDPR unlink queue;
--     bootstrap-only via SECURITY DEFINER, excluded from ZIP exports)
-- =============================================================================

CREATE TABLE public.pending_storage_deletes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key text NOT NULL
    CONSTRAINT pending_storage_deletes_storage_key_check CHECK (
      length(btrim(storage_key)) BETWEEN 1 AND 1024
    ),
  attempts integer NOT NULL DEFAULT 0
    CONSTRAINT pending_storage_deletes_attempts_check CHECK (attempts >= 0),
  last_error text NULL
    CONSTRAINT pending_storage_deletes_last_error_check CHECK (
      last_error IS NULL OR length(last_error) <= 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_pending_storage_deletes_next_attempt
  ON public.pending_storage_deletes (next_attempt_at ASC, created_at ASC);

ALTER TABLE public.pending_storage_deletes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_storage_deletes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.pending_storage_deletes
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE POLICY pending_storage_deletes_deny_all_policy ON public.pending_storage_deletes
  AS PERMISSIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING (false)
  WITH CHECK (false);

CREATE FUNCTION app_bootstrap.list_due_pending_storage_deletes(
  p_limit integer DEFAULT 100,
  p_now timestamptz DEFAULT now(),
  p_storage_keys text[] DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  storage_key text,
  attempts integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    d.id,
    d.storage_key,
    d.attempts
  FROM public.pending_storage_deletes AS d
  WHERE d.next_attempt_at <= p_now
    AND (p_storage_keys IS NULL OR d.storage_key = ANY(p_storage_keys))
  ORDER BY d.next_attempt_at ASC, d.created_at ASC, d.id ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 1000));
$$;

REVOKE ALL ON FUNCTION app_bootstrap.list_due_pending_storage_deletes(integer, timestamptz, text[])
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.list_due_pending_storage_deletes(integer, timestamptz, text[])
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.complete_pending_storage_delete(
  p_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  IF p_id IS NULL THEN
    RETURN false;
  END IF;

  DELETE FROM public.pending_storage_deletes
  WHERE id = p_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN v_deleted > 0;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.complete_pending_storage_delete(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.complete_pending_storage_delete(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.fail_pending_storage_delete(
  p_id uuid,
  p_error text DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_sanitized text;
BEGIN
  IF p_id IS NULL THEN
    RETURN;
  END IF;

  v_sanitized := NULLIF(
    left(
      regexp_replace(COALESCE(p_error, ''), E'[\\x00-\\x1F\\x7F]+', ' ', 'g'),
      500
    ),
    ''
  );

  UPDATE public.pending_storage_deletes AS d
  SET
    attempts = d.attempts + 1,
    last_error = v_sanitized,
    next_attempt_at = p_now + make_interval(
      secs => LEAST(3600, (30 * power(2, LEAST(d.attempts, 7)))::integer)
    )
  WHERE d.id = p_id;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.fail_pending_storage_delete(uuid, text, timestamptz)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.fail_pending_storage_delete(uuid, text, timestamptz)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.try_lock_pending_storage_deletes()
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT pg_catalog.pg_try_advisory_lock(
    pg_catalog.hashtext('tresorium_pending_storage_deletes')
  );
$$;

REVOKE ALL ON FUNCTION app_bootstrap.try_lock_pending_storage_deletes()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.try_lock_pending_storage_deletes()
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.unlock_pending_storage_deletes()
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT pg_catalog.pg_advisory_unlock(
    pg_catalog.hashtext('tresorium_pending_storage_deletes')
  );
$$;

REVOKE ALL ON FUNCTION app_bootstrap.unlock_pending_storage_deletes()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.unlock_pending_storage_deletes()
  TO tresorium_bootstrap;

-- =============================================================================
-- 6. Cross-workspace account document storage summation (tresorium_bootstrap ONLY)
-- =============================================================================

CREATE INDEX idx_documents_workspace_active_size
  ON public.documents (workspace_id)
  INCLUDE (cipher_size_bytes, plain_size_bytes)
  WHERE status <> 'deleted' AND deleted_at IS NULL;

CREATE FUNCTION app_bootstrap.get_account_storage_bytes(
  p_owner_user_id uuid
)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(
    SUM(COALESCE(d.cipher_size_bytes, d.plain_size_bytes, 0::bigint)),
    0::bigint
  )::bigint
  FROM public.documents AS d
  JOIN public.workspaces AS w ON w.id = d.workspace_id
  WHERE w.billing_owner_user_id = p_owner_user_id
    AND d.status <> 'deleted'
    AND d.deleted_at IS NULL;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.get_account_storage_bytes(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.get_account_storage_bytes(uuid)
  TO tresorium_bootstrap;

-- =============================================================================
-- 7. Workspace entitlement lookup & atomic M4-01 hook apply helpers
--    (pinned SECURITY DEFINER; EXECUTE granted solely to tresorium_bootstrap)
-- =============================================================================

CREATE FUNCTION app_bootstrap.get_workspace_entitlement(
  p_workspace_id uuid
)
RETURNS TABLE (
  owner_user_id uuid,
  workspace_created_at timestamptz,
  has_entitlement boolean,
  plan_code text,
  status text,
  revision bigint,
  expires_at timestamptz,
  grace_until timestamptz,
  max_owned_workspaces integer,
  max_members_per_workspace bigint,
  max_connections bigint,
  max_storage_bytes bigint,
  storage_used_bytes bigint,
  default_trial_days integer,
  default_grace_days integer,
  default_max_owned_workspaces integer,
  default_max_members bigint,
  default_max_storage_bytes bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_workspace_created_at timestamptz;
  v_owner_user_id uuid;
  v_has_entitlement boolean := false;
  v_ent public.account_entitlements%ROWTYPE;
  v_settings public.operator_runtime_settings%ROWTYPE;
  v_storage_used_bytes bigint := 0;
BEGIN
  IF p_workspace_id IS NULL THEN
    RETURN;
  END IF;

  SELECT
    w.created_at,
    COALESCE(
      w.billing_owner_user_id,
      w.personal_owner_user_id,
      (
        SELECT m.user_id
        FROM public.memberships AS m
        WHERE m.workspace_id = w.id
          AND m.role = 'owner'
          AND m.status = 'active'
        ORDER BY m.created_at ASC, m.user_id ASC
        LIMIT 1
      ),
      (
        SELECT m.user_id
        FROM public.memberships AS m
        WHERE m.workspace_id = w.id
          AND m.role = 'owner'
        ORDER BY m.created_at ASC, m.user_id ASC
        LIMIT 1
      )
    )
    INTO v_workspace_created_at, v_owner_user_id
  FROM public.workspaces AS w
  WHERE w.id = p_workspace_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT *
    INTO v_settings
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;

  IF v_owner_user_id IS NOT NULL THEN
    SELECT *
      INTO v_ent
    FROM public.account_entitlements AS ae
    WHERE ae.owner_user_id = v_owner_user_id;

    v_has_entitlement := FOUND;
    v_storage_used_bytes := app_bootstrap.get_account_storage_bytes(v_owner_user_id);
  END IF;

  RETURN QUERY
  SELECT
    v_owner_user_id,
    v_workspace_created_at,
    v_has_entitlement,
    CASE WHEN v_has_entitlement THEN v_ent.plan_code ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.status ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.revision ELSE 0::bigint END,
    CASE WHEN v_has_entitlement THEN v_ent.expires_at ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.grace_until ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.max_owned_workspaces ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.max_members_per_workspace ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.max_connections ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.max_storage_bytes ELSE NULL END,
    v_storage_used_bytes,
    v_settings.default_trial_days,
    v_settings.default_grace_days,
    v_settings.default_max_owned_workspaces,
    v_settings.default_max_members,
    v_settings.default_max_storage_bytes;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.get_workspace_entitlement(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.get_workspace_entitlement(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.apply_entitlement_hook_event(
  p_event_id text,
  p_payload_sha256 text,
  p_owner_user_id uuid,
  p_workspace_id uuid,
  p_revision bigint,
  p_plan_code text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL,
  p_has_expires_at boolean DEFAULT false,
  p_grace_until timestamptz DEFAULT NULL,
  p_has_grace_until boolean DEFAULT false,
  p_max_owned_workspaces integer DEFAULT NULL,
  p_has_max_owned_workspaces boolean DEFAULT false,
  p_max_members_per_workspace bigint DEFAULT NULL,
  p_has_max_members_per_workspace boolean DEFAULT false,
  p_max_connections bigint DEFAULT NULL,
  p_has_max_connections boolean DEFAULT false,
  p_max_storage_bytes bigint DEFAULT NULL,
  p_has_max_storage_bytes boolean DEFAULT false
)
RETURNS TABLE (
  outcome text,
  resolved_owner_user_id uuid,
  saved_revision bigint,
  saved_plan_code text,
  saved_status text,
  saved_expires_at timestamptz,
  saved_grace_until timestamptz,
  saved_max_owned_workspaces integer,
  saved_max_members_per_workspace bigint,
  saved_max_connections bigint,
  saved_max_storage_bytes bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_event_id text;
  v_existing_sha text;
  v_inserted_event_id text;
  v_owner_user_id uuid;
  v_existing public.account_entitlements%ROWTYPE;
  v_saved public.account_entitlements%ROWTYPE;
  v_settings public.operator_runtime_settings%ROWTYPE;
  v_next_plan_code text;
  v_next_status text;
  v_next_expires_at timestamptz;
  v_next_grace_until timestamptz;
  v_next_max_owned_workspaces integer;
  v_next_max_members bigint;
  v_next_max_connections bigint;
  v_next_max_storage_bytes bigint;
BEGIN
  v_event_id := btrim(COALESCE(p_event_id, ''));
  IF length(v_event_id) < 1 OR length(v_event_id) > 256 THEN
    RAISE EXCEPTION 'event_id must be between 1 and 256 characters'
      USING ERRCODE = '22023';
  END IF;

  IF p_payload_sha256 IS NULL OR p_payload_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'payload_sha256 must be a 64-character lowercase hex digest'
      USING ERRCODE = '22023';
  END IF;

  IF p_revision IS NULL OR p_revision < 0 THEN
    RAISE EXCEPTION 'revision must be a non-negative integer'
      USING ERRCODE = '22023';
  END IF;

  -- Check prior inbox delivery first so exact replays and conflicts are deterministic
  SELECT e.payload_sha256
    INTO v_existing_sha
  FROM public.entitlement_hook_events AS e
  WHERE e.event_id = v_event_id;

  IF FOUND THEN
    IF v_existing_sha <> p_payload_sha256 THEN
      RETURN QUERY
      SELECT
        'conflict'::text,
        NULL::uuid,
        NULL::bigint,
        NULL::text,
        NULL::text,
        NULL::timestamptz,
        NULL::timestamptz,
        NULL::integer,
        NULL::bigint,
        NULL::bigint,
        NULL::bigint;
      RETURN;
    END IF;

    -- Best-effort resolution of current saved grant for replay metadata
    IF p_workspace_id IS NOT NULL THEN
      SELECT COALESCE(w.billing_owner_user_id, w.personal_owner_user_id)
        INTO v_owner_user_id
      FROM public.workspaces AS w
      WHERE w.id = p_workspace_id;
    ELSE
      v_owner_user_id := p_owner_user_id;
    END IF;

    IF v_owner_user_id IS NOT NULL THEN
      SELECT *
        INTO v_saved
      FROM public.account_entitlements AS ae
      WHERE ae.owner_user_id = v_owner_user_id;
    END IF;

    RETURN QUERY
    SELECT
      'replayed'::text,
      v_owner_user_id,
      v_saved.revision,
      v_saved.plan_code,
      v_saved.status,
      v_saved.expires_at,
      v_saved.grace_until,
      v_saved.max_owned_workspaces,
      v_saved.max_members_per_workspace,
      v_saved.max_connections,
      v_saved.max_storage_bytes;
    RETURN;
  END IF;

  -- Resolve target owner_user_id from workspaceId and/or ownerUserId
  IF p_workspace_id IS NOT NULL THEN
    SELECT COALESCE(
      w.billing_owner_user_id,
      w.personal_owner_user_id,
      (
        SELECT m.user_id
        FROM public.memberships AS m
        WHERE m.workspace_id = w.id
          AND m.role = 'owner'
          AND m.status = 'active'
        ORDER BY m.created_at ASC, m.user_id ASC
        LIMIT 1
      ),
      (
        SELECT m.user_id
        FROM public.memberships AS m
        WHERE m.workspace_id = w.id
          AND m.role = 'owner'
        ORDER BY m.created_at ASC, m.user_id ASC
        LIMIT 1
      )
    )
      INTO v_owner_user_id
    FROM public.workspaces AS w
    WHERE w.id = p_workspace_id;

    IF NOT FOUND OR v_owner_user_id IS NULL THEN
      RETURN QUERY
      SELECT
        'owner_not_found'::text,
        NULL::uuid,
        NULL::bigint,
        NULL::text,
        NULL::text,
        NULL::timestamptz,
        NULL::timestamptz,
        NULL::integer,
        NULL::bigint,
        NULL::bigint,
        NULL::bigint;
      RETURN;
    END IF;

    IF p_owner_user_id IS NOT NULL AND p_owner_user_id <> v_owner_user_id THEN
      RETURN QUERY
      SELECT
        'owner_not_found'::text,
        NULL::uuid,
        NULL::bigint,
        NULL::text,
        NULL::text,
        NULL::timestamptz,
        NULL::timestamptz,
        NULL::integer,
        NULL::bigint,
        NULL::bigint,
        NULL::bigint;
      RETURN;
    END IF;
  ELSIF p_owner_user_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM auth."user" AS u WHERE u.id = p_owner_user_id)
       AND NOT EXISTS (SELECT 1 FROM public.account_entitlements AS ae WHERE ae.owner_user_id = p_owner_user_id)
       AND NOT EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.billing_owner_user_id = p_owner_user_id) THEN
      RETURN QUERY
      SELECT
        'owner_not_found'::text,
        NULL::uuid,
        NULL::bigint,
        NULL::text,
        NULL::text,
        NULL::timestamptz,
        NULL::timestamptz,
        NULL::integer,
        NULL::bigint,
        NULL::bigint,
        NULL::bigint;
      RETURN;
    END IF;
    v_owner_user_id := p_owner_user_id;
  ELSE
    RETURN QUERY
    SELECT
      'owner_not_found'::text,
      NULL::uuid,
      NULL::bigint,
      NULL::text,
      NULL::text,
      NULL::timestamptz,
      NULL::timestamptz,
      NULL::integer,
      NULL::bigint,
      NULL::bigint,
      NULL::bigint;
    RETURN;
  END IF;

  -- Serialize concurrent lifecycle/hook operations for the same account owner
  -- under global lock order: lock_account_lifecycle -> auth."user" FOR UPDATE -> workspaces -> account_entitlements
  PERFORM app_bootstrap.lock_account_lifecycle(v_owner_user_id);

  -- Revalidate auth."user" exists AFTER locking so concurrent account deletion
  -- can never leave an orphaned account_entitlements row behind
  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = v_owner_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
      'owner_not_found'::text,
      NULL::uuid,
      NULL::bigint,
      NULL::text,
      NULL::text,
      NULL::timestamptz,
      NULL::timestamptz,
      NULL::integer,
      NULL::bigint,
      NULL::bigint,
      NULL::bigint;
    RETURN;
  END IF;

  IF p_workspace_id IS NOT NULL THEN
    PERFORM 1
    FROM public.workspaces AS w
    WHERE w.id = p_workspace_id
      AND COALESCE(
        w.billing_owner_user_id,
        w.personal_owner_user_id,
        (
          SELECT m.user_id
          FROM public.memberships AS m
          WHERE m.workspace_id = w.id
            AND m.role = 'owner'
            AND m.status = 'active'
          ORDER BY m.created_at ASC, m.user_id ASC
          LIMIT 1
        ),
        (
          SELECT m.user_id
          FROM public.memberships AS m
          WHERE m.workspace_id = w.id
            AND m.role = 'owner'
          ORDER BY m.created_at ASC, m.user_id ASC
          LIMIT 1
        )
      ) = v_owner_user_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RETURN QUERY
      SELECT
        'owner_not_found'::text,
        NULL::uuid,
        NULL::bigint,
        NULL::text,
        NULL::text,
        NULL::timestamptz,
        NULL::timestamptz,
        NULL::integer,
        NULL::bigint,
        NULL::bigint,
        NULL::bigint;
      RETURN;
    END IF;
  END IF;

  -- Record idempotency inbox entry atomically
  INSERT INTO public.entitlement_hook_events (event_id, payload_sha256)
  VALUES (v_event_id, p_payload_sha256)
  ON CONFLICT (event_id) DO NOTHING
  RETURNING event_id INTO v_inserted_event_id;

  IF v_inserted_event_id IS NULL THEN
    SELECT e.payload_sha256
      INTO STRICT v_existing_sha
    FROM public.entitlement_hook_events AS e
    WHERE e.event_id = v_event_id;

    IF v_existing_sha <> p_payload_sha256 THEN
      RETURN QUERY
      SELECT
        'conflict'::text,
        v_owner_user_id,
        NULL::bigint,
        NULL::text,
        NULL::text,
        NULL::timestamptz,
        NULL::timestamptz,
        NULL::integer,
        NULL::bigint,
        NULL::bigint,
        NULL::bigint;
      RETURN;
    END IF;

    SELECT *
      INTO v_saved
    FROM public.account_entitlements AS ae
    WHERE ae.owner_user_id = v_owner_user_id;

    RETURN QUERY
    SELECT
      'replayed'::text,
      v_owner_user_id,
      v_saved.revision,
      v_saved.plan_code,
      v_saved.status,
      v_saved.expires_at,
      v_saved.grace_until,
      v_saved.max_owned_workspaces,
      v_saved.max_members_per_workspace,
      v_saved.max_connections,
      v_saved.max_storage_bytes;
    RETURN;
  END IF;

  SELECT *
    INTO v_settings
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;

  SELECT *
    INTO v_existing
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = v_owner_user_id
  FOR UPDATE;

  IF NULLIF(btrim(COALESCE(p_plan_code, '')), '') = 'succession_grace' THEN
    RAISE EXCEPTION 'plan_code succession_grace is reserved for internal grace succession'
      USING ERRCODE = '22023';
  END IF;

  IF NOT FOUND THEN
    v_next_plan_code := COALESCE(NULLIF(btrim(COALESCE(p_plan_code, '')), ''), 'trial');
    v_next_status := COALESCE(NULLIF(btrim(COALESCE(p_status, '')), ''), 'active');
    v_next_expires_at := CASE WHEN p_has_expires_at THEN p_expires_at ELSE NULL END;
    v_next_grace_until := CASE WHEN p_has_grace_until THEN p_grace_until ELSE NULL END;
    IF NOT p_has_grace_until AND v_next_expires_at IS NOT NULL THEN
      v_next_grace_until := v_next_expires_at + make_interval(days => COALESCE(v_settings.default_grace_days, 60));
    END IF;
    v_next_max_owned_workspaces := CASE
      WHEN p_has_max_owned_workspaces THEN p_max_owned_workspaces
      ELSE v_settings.default_max_owned_workspaces
    END;
    v_next_max_members := CASE
      WHEN p_has_max_members_per_workspace THEN p_max_members_per_workspace
      ELSE v_settings.default_max_members
    END;
    v_next_max_connections := CASE
      WHEN p_has_max_connections THEN p_max_connections
      ELSE NULL
    END;
    v_next_max_storage_bytes := CASE
      WHEN p_has_max_storage_bytes THEN p_max_storage_bytes
      ELSE v_settings.default_max_storage_bytes
    END;

    INSERT INTO public.account_entitlements (
      owner_user_id,
      plan_code,
      status,
      revision,
      expires_at,
      grace_until,
      max_owned_workspaces,
      max_members_per_workspace,
      max_connections,
      max_storage_bytes,
      updated_at
    )
    VALUES (
      v_owner_user_id,
      v_next_plan_code,
      v_next_status,
      p_revision,
      v_next_expires_at,
      v_next_grace_until,
      v_next_max_owned_workspaces,
      v_next_max_members,
      v_next_max_connections,
      v_next_max_storage_bytes,
      now()
    )
    RETURNING * INTO v_saved;

    RETURN QUERY
    SELECT
      'applied'::text,
      v_owner_user_id,
      v_saved.revision,
      v_saved.plan_code,
      v_saved.status,
      v_saved.expires_at,
      v_saved.grace_until,
      v_saved.max_owned_workspaces,
      v_saved.max_members_per_workspace,
      v_saved.max_connections,
      v_saved.max_storage_bytes;
    RETURN;
  END IF;

  -- Monotonic revision guard: ignore stale revisions without mutating account_entitlements
  IF p_revision <= v_existing.revision THEN
    RETURN QUERY
    SELECT
      'stale'::text,
      v_owner_user_id,
      v_existing.revision,
      v_existing.plan_code,
      v_existing.status,
      v_existing.expires_at,
      v_existing.grace_until,
      v_existing.max_owned_workspaces,
      v_existing.max_members_per_workspace,
      v_existing.max_connections,
      v_existing.max_storage_bytes;
    RETURN;
  END IF;

  v_next_plan_code := COALESCE(NULLIF(btrim(COALESCE(p_plan_code, '')), ''), v_existing.plan_code);
  v_next_status := COALESCE(NULLIF(btrim(COALESCE(p_status, '')), ''), v_existing.status);
  IF v_next_plan_code = 'succession_grace' AND v_next_status <> 'expired' THEN
    RAISE EXCEPTION 'reactivating a succession_grace account requires an explicit non-reserved plan_code'
      USING ERRCODE = '22023';
  END IF;
  v_next_expires_at := CASE WHEN p_has_expires_at THEN p_expires_at ELSE v_existing.expires_at END;
  v_next_grace_until := CASE WHEN p_has_grace_until THEN p_grace_until ELSE v_existing.grace_until END;
  IF p_has_expires_at AND NOT p_has_grace_until THEN
    v_next_grace_until := CASE
      WHEN v_next_expires_at IS NULL THEN NULL
      ELSE v_next_expires_at + make_interval(days => COALESCE(v_settings.default_grace_days, 60))
    END;
  END IF;
  v_next_max_owned_workspaces := CASE
    WHEN p_has_max_owned_workspaces THEN p_max_owned_workspaces
    ELSE v_existing.max_owned_workspaces
  END;
  v_next_max_members := CASE
    WHEN p_has_max_members_per_workspace THEN p_max_members_per_workspace
    ELSE v_existing.max_members_per_workspace
  END;
  v_next_max_connections := CASE
    WHEN p_has_max_connections THEN p_max_connections
    ELSE v_existing.max_connections
  END;
  v_next_max_storage_bytes := CASE
    WHEN p_has_max_storage_bytes THEN p_max_storage_bytes
    ELSE v_existing.max_storage_bytes
  END;

  UPDATE public.account_entitlements
  SET
    plan_code = v_next_plan_code,
    status = v_next_status,
    revision = p_revision,
    expires_at = v_next_expires_at,
    grace_until = v_next_grace_until,
    max_owned_workspaces = v_next_max_owned_workspaces,
    max_members_per_workspace = v_next_max_members,
    max_connections = v_next_max_connections,
    max_storage_bytes = v_next_max_storage_bytes,
    expiry_notice_14d_sent_at = CASE
      WHEN v_next_expires_at IS DISTINCT FROM v_existing.expires_at
           AND (
             v_next_expires_at IS NULL
             OR v_existing.expires_at IS NULL
             OR v_next_expires_at > v_existing.expires_at
           )
      THEN NULL
      ELSE v_existing.expiry_notice_14d_sent_at
    END,
    purge_notice_30d_sent_at = CASE
      WHEN v_next_grace_until IS DISTINCT FROM v_existing.grace_until
           AND (
             v_next_grace_until IS NULL
             OR v_existing.grace_until IS NULL
             OR v_next_grace_until > v_existing.grace_until
           )
      THEN NULL
      ELSE v_existing.purge_notice_30d_sent_at
    END,
    purge_notice_7d_sent_at = CASE
      WHEN v_next_grace_until IS DISTINCT FROM v_existing.grace_until
           AND (
             v_next_grace_until IS NULL
             OR v_existing.grace_until IS NULL
             OR v_next_grace_until > v_existing.grace_until
           )
      THEN NULL
      ELSE v_existing.purge_notice_7d_sent_at
    END,
    updated_at = now()
  WHERE owner_user_id = v_owner_user_id
  RETURNING * INTO v_saved;

  RETURN QUERY
  SELECT
    'applied'::text,
    v_owner_user_id,
    v_saved.revision,
    v_saved.plan_code,
    v_saved.status,
    v_saved.expires_at,
    v_saved.grace_until,
    v_saved.max_owned_workspaces,
    v_saved.max_members_per_workspace,
    v_saved.max_connections,
    v_saved.max_storage_bytes;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.apply_entitlement_hook_event(
  text, text, uuid, uuid, bigint, text, text,
  timestamptz, boolean, timestamptz, boolean,
  integer, boolean, bigint, boolean, bigint, boolean, bigint, boolean
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.apply_entitlement_hook_event(
  text, text, uuid, uuid, bigint, text, text,
  timestamptz, boolean, timestamptz, boolean,
  integer, boolean, bigint, boolean, bigint, boolean, bigint, boolean
) TO tresorium_bootstrap;

-- =============================================================================
-- 8. Advisory-locked account quota helpers (tresorium_bootstrap ONLY)
-- =============================================================================

CREATE FUNCTION app_bootstrap.lock_and_get_account_storage_bytes(
  p_owner_user_id uuid
)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'owner_user_id must not be null' USING ERRCODE = '22004';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('tresorium:quota:storage:' || p_owner_user_id::text, 0)
  );

  RETURN app_bootstrap.get_account_storage_bytes(p_owner_user_id);
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.lock_and_get_account_storage_bytes(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.lock_and_get_account_storage_bytes(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.lock_and_get_account_workspace_quota(
  p_owner_user_id uuid
)
RETURNS TABLE (
  owned_workspace_count integer,
  has_entitlement boolean,
  status text,
  expires_at timestamptz,
  max_owned_workspaces integer,
  default_max_owned_workspaces integer,
  earliest_workspace_created_at timestamptz,
  default_trial_days integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_owned_count integer := 0;
  v_earliest_created_at timestamptz := NULL;
  v_has_entitlement boolean := false;
  v_ent public.account_entitlements%ROWTYPE;
  v_settings public.operator_runtime_settings%ROWTYPE;
BEGIN
  IF p_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'owner_user_id must not be null' USING ERRCODE = '22004';
  END IF;

  PERFORM app_bootstrap.lock_account_lifecycle(p_owner_user_id);

  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_owner_user_id
  FOR UPDATE;

  SELECT
    COUNT(*)::integer,
    MIN(w.created_at)
    INTO v_owned_count, v_earliest_created_at
  FROM public.workspaces AS w
  WHERE w.billing_owner_user_id = p_owner_user_id;

  SELECT *
    INTO v_settings
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;

  SELECT *
    INTO v_ent
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = p_owner_user_id
  FOR UPDATE;

  v_has_entitlement := FOUND;

  RETURN QUERY
  SELECT
    v_owned_count,
    v_has_entitlement,
    CASE WHEN v_has_entitlement THEN v_ent.status ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.expires_at ELSE NULL END,
    CASE WHEN v_has_entitlement THEN v_ent.max_owned_workspaces ELSE NULL END,
    v_settings.default_max_owned_workspaces,
    v_earliest_created_at,
    v_settings.default_trial_days;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.lock_and_get_account_workspace_quota(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.lock_and_get_account_workspace_quota(uuid)
  TO tresorium_bootstrap;

-- Atomically promotes an invited-only member (zero account_entitlements, zero owned workspaces)
-- to a registered owner under global registration cap + account lifecycle locks before creating
-- their first household or business workspace in local_grants mode.
CREATE FUNCTION app_bootstrap.ensure_owner_entitlement_for_workspace_creation(
  p_user_id uuid,
  p_fallback_trial_days integer DEFAULT NULL,
  p_fallback_grace_days integer DEFAULT NULL,
  p_fallback_max_owned_workspaces integer DEFAULT NULL,
  p_fallback_max_members bigint DEFAULT NULL,
  p_fallback_max_storage_bytes bigint DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_settings public.operator_runtime_settings%ROWTYPE;
  v_consent public.account_consents%ROWTYPE;
  v_has_consent boolean := false;
  v_used_accounts bigint := 0;
  v_trial_days integer;
  v_grace_days integer;
  v_max_ws integer;
  v_max_members bigint;
  v_max_storage bigint;
  v_plan_code text;
  v_expires_at timestamptz;
  v_grace_until timestamptz;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  -- Global lock order: registration_cap -> account_lifecycle -> auth."user" -> workspaces -> account_entitlements
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tresorium_registration_cap')
  );
  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);

  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'user_not_found'::text;
  END IF;

  PERFORM 1
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = p_user_id
  FOR UPDATE;

  IF FOUND THEN
    RETURN 'already_entitled'::text;
  END IF;

  -- If user already owns a workspace without an entitlement row, preserve fail-closed behavior
  -- rather than minting a fresh trial.
  IF EXISTS (
    SELECT 1
    FROM public.workspaces AS w
    WHERE w.billing_owner_user_id = p_user_id
       OR w.personal_owner_user_id = p_user_id
  ) THEN
    RETURN 'missing_existing_owner_grant'::text;
  END IF;

  SELECT *
    INTO v_settings
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;

  IF FOUND AND v_settings.registration_mode <> 'open' THEN
    RETURN 'registration_closed'::text;
  END IF;

  IF FOUND AND v_settings.max_accounts IS NOT NULL THEN
    v_used_accounts := app_bootstrap.count_used_accounts();

    IF v_used_accounts >= v_settings.max_accounts THEN
      RETURN 'registration_cap_reached'::text;
    END IF;
  END IF;

  SELECT *
    INTO v_consent
  FROM public.account_consents AS ac
  WHERE ac.user_id = p_user_id;
  v_has_consent := FOUND;

  v_trial_days := COALESCE(v_settings.default_trial_days, p_fallback_trial_days, 90);
  v_grace_days := COALESCE(v_settings.default_grace_days, p_fallback_grace_days, 60);
  v_max_ws := COALESCE(v_settings.default_max_owned_workspaces, p_fallback_max_owned_workspaces, 3);
  v_max_members := COALESCE(v_settings.default_max_members, p_fallback_max_members, 5::bigint);
  v_max_storage := COALESCE(v_settings.default_max_storage_bytes, p_fallback_max_storage_bytes, 524288000::bigint);

  v_plan_code := CASE WHEN v_trial_days IS NOT NULL THEN 'trial' ELSE 'self_host' END;
  v_expires_at := CASE
    WHEN v_trial_days IS NOT NULL THEN now() + make_interval(days => v_trial_days)
    ELSE NULL
  END;
  v_grace_until := CASE
    WHEN v_expires_at IS NOT NULL THEN v_expires_at + make_interval(days => COALESCE(v_grace_days, 60))
    ELSE NULL
  END;

  INSERT INTO public.account_entitlements (
    owner_user_id,
    plan_code,
    status,
    revision,
    expires_at,
    grace_until,
    max_owned_workspaces,
    max_members_per_workspace,
    max_connections,
    max_storage_bytes,
    signup_locale,
    terms_version,
    terms_accepted_at,
    updates_opt_in,
    updates_opt_in_at,
    updated_at
  )
  VALUES (
    p_user_id,
    v_plan_code,
    'active',
    0,
    v_expires_at,
    v_grace_until,
    v_max_ws,
    v_max_members,
    NULL,
    v_max_storage,
    CASE WHEN v_has_consent THEN v_consent.signup_locale ELSE NULL END,
    CASE WHEN v_has_consent THEN v_consent.terms_version ELSE NULL END,
    CASE WHEN v_has_consent THEN v_consent.terms_accepted_at ELSE NULL END,
    CASE WHEN v_has_consent THEN COALESCE(v_consent.updates_opt_in, false) ELSE false END,
    CASE WHEN v_has_consent THEN v_consent.updates_opt_in_at ELSE NULL END,
    now()
  )
  ON CONFLICT (owner_user_id) DO NOTHING;

  RETURN 'promoted'::text;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.ensure_owner_entitlement_for_workspace_creation(
  uuid, integer, integer, integer, bigint, bigint
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.ensure_owner_entitlement_for_workspace_creation(
  uuid, integer, integer, integer, bigint, bigint
) TO tresorium_bootstrap;

-- =============================================================================
-- 9. Registration cap gate, pending signup staging, invite bypass, 24h cleanup
--    & trial lifecycle reminder helpers (tresorium_bootstrap ONLY)
-- =============================================================================

CREATE FUNCTION app_bootstrap.get_registration_status()
RETURNS TABLE (
  registration_mode text,
  max_accounts integer,
  used_accounts bigint,
  default_trial_days integer,
  default_grace_days integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    s.registration_mode,
    s.max_accounts,
    app_bootstrap.count_used_accounts() AS used_accounts,
    s.default_trial_days,
    s.default_grace_days
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.get_registration_status()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.get_registration_status()
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.seed_operator_runtime_settings(
  p_max_accounts integer DEFAULT NULL,
  p_default_trial_days integer DEFAULT NULL,
  p_default_grace_days integer DEFAULT NULL,
  p_default_max_owned_workspaces integer DEFAULT NULL,
  p_default_max_members bigint DEFAULT NULL,
  p_default_max_storage_bytes bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.operator_runtime_settings (
    id,
    registration_mode,
    max_accounts,
    default_trial_days,
    default_grace_days,
    default_max_owned_workspaces,
    default_max_members,
    default_max_storage_bytes,
    updated_at
  )
  VALUES (
    1,
    'open',
    p_max_accounts,
    p_default_trial_days,
    p_default_grace_days,
    p_default_max_owned_workspaces,
    p_default_max_members,
    p_default_max_storage_bytes,
    now()
  )
  ON CONFLICT (id) DO UPDATE
  SET
    max_accounts = COALESCE(public.operator_runtime_settings.max_accounts, EXCLUDED.max_accounts),
    default_trial_days = COALESCE(public.operator_runtime_settings.default_trial_days, EXCLUDED.default_trial_days),
    default_grace_days = COALESCE(public.operator_runtime_settings.default_grace_days, EXCLUDED.default_grace_days),
    default_max_owned_workspaces = COALESCE(public.operator_runtime_settings.default_max_owned_workspaces, EXCLUDED.default_max_owned_workspaces),
    default_max_members = COALESCE(public.operator_runtime_settings.default_max_members, EXCLUDED.default_max_members),
    default_max_storage_bytes = COALESCE(public.operator_runtime_settings.default_max_storage_bytes, EXCLUDED.default_max_storage_bytes),
    updated_at = now()
  WHERE public.operator_runtime_settings.operator_modified_at IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.seed_operator_runtime_settings(
  integer, integer, integer, integer, bigint, bigint
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.seed_operator_runtime_settings(
  integer, integer, integer, integer, bigint, bigint
) TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.save_pending_signup_metadata(
  p_user_id uuid,
  p_signup_locale text DEFAULT NULL,
  p_terms_version text DEFAULT NULL,
  p_terms_accepted_at timestamptz DEFAULT NULL,
  p_updates_opt_in boolean DEFAULT false,
  p_pending_invite_token text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_locale text;
  v_terms_version text;
  v_invite_token text;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  v_locale := NULLIF(btrim(COALESCE(p_signup_locale, '')), '');
  IF v_locale IS NOT NULL AND (length(v_locale) < 2 OR length(v_locale) > 16 OR v_locale !~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$') THEN
    v_locale := NULL;
  END IF;

  v_terms_version := NULLIF(btrim(COALESCE(p_terms_version, '')), '');
  IF v_terms_version IS NOT NULL AND length(v_terms_version) > 64 THEN
    v_terms_version := left(v_terms_version, 64);
  END IF;

  v_invite_token := NULLIF(btrim(COALESCE(p_pending_invite_token, '')), '');

  INSERT INTO public.pending_signup_metadata (
    user_id,
    signup_locale,
    terms_version,
    terms_accepted_at,
    updates_opt_in,
    pending_invite_token,
    created_at
  )
  VALUES (
    p_user_id,
    v_locale,
    v_terms_version,
    p_terms_accepted_at,
    COALESCE(p_updates_opt_in, false),
    v_invite_token,
    now()
  )
  ON CONFLICT (user_id) DO UPDATE
  SET
    signup_locale = EXCLUDED.signup_locale,
    terms_version = EXCLUDED.terms_version,
    terms_accepted_at = EXCLUDED.terms_accepted_at,
    updates_opt_in = EXCLUDED.updates_opt_in,
    pending_invite_token = EXCLUDED.pending_invite_token;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.save_pending_signup_metadata(
  uuid, text, text, timestamptz, boolean, text
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.save_pending_signup_metadata(
  uuid, text, text, timestamptz, boolean, text
) TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.get_pending_signup_metadata(
  p_user_id uuid
)
RETURNS TABLE (
  user_id uuid,
  signup_locale text,
  terms_version text,
  terms_accepted_at timestamptz,
  updates_opt_in boolean,
  pending_invite_token text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    m.user_id,
    m.signup_locale,
    m.terms_version,
    m.terms_accepted_at,
    m.updates_opt_in,
    m.pending_invite_token
  FROM public.pending_signup_metadata AS m
  WHERE m.user_id = p_user_id;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.get_pending_signup_metadata(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.get_pending_signup_metadata(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.delete_pending_signup_metadata(
  p_user_id uuid
)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM public.pending_signup_metadata
  WHERE user_id = p_user_id;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.delete_pending_signup_metadata(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.delete_pending_signup_metadata(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.check_signup_eligibility(
  p_email text,
  p_invite_token_hash text DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  target_workspace_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_norm_email text;
  v_invite RECORD;
  v_ws RECORD;
  v_owner_ent public.account_entitlements%ROWTYPE;
  v_settings public.operator_runtime_settings%ROWTYPE;
  v_used_accounts bigint := 0;
BEGIN
  v_norm_email := lower(btrim(COALESCE(p_email, '')));

  IF p_invite_token_hash IS NOT NULL THEN
    IF p_invite_token_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN QUERY SELECT 'invalid_invite'::text, NULL::uuid;
      RETURN;
    END IF;

    SELECT wi.id, wi.workspace_id, wi.email, wi.expires_at, wi.accepted_at, wi.revoked_at
      INTO v_invite
    FROM public.workspace_invites AS wi
    WHERE wi.token_hash = p_invite_token_hash;

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid_invite'::text, NULL::uuid;
      RETURN;
    END IF;

    IF v_invite.accepted_at IS NOT NULL THEN
      RETURN QUERY SELECT 'invite_already_used'::text, v_invite.workspace_id;
      RETURN;
    END IF;

    IF v_invite.revoked_at IS NOT NULL THEN
      RETURN QUERY SELECT 'invite_revoked'::text, v_invite.workspace_id;
      RETURN;
    END IF;

    IF v_invite.expires_at <= now() THEN
      RETURN QUERY SELECT 'invite_expired'::text, v_invite.workspace_id;
      RETURN;
    END IF;

    IF length(v_norm_email) > 0 AND v_invite.email IS DISTINCT FROM v_norm_email THEN
      RETURN QUERY SELECT 'invite_email_mismatch'::text, v_invite.workspace_id;
      RETURN;
    END IF;

    SELECT w.id, w.kind, w.personal_owner_user_id, w.billing_owner_user_id
      INTO v_ws
    FROM public.workspaces AS w
    WHERE w.id = v_invite.workspace_id;

    IF NOT FOUND OR v_ws.kind = 'personal' OR v_ws.personal_owner_user_id IS NOT NULL THEN
      RETURN QUERY SELECT 'invalid_invite'::text, NULL::uuid;
      RETURN;
    END IF;

    IF v_ws.billing_owner_user_id IS NOT NULL THEN
      SELECT *
        INTO v_owner_ent
      FROM public.account_entitlements AS ae
      WHERE ae.owner_user_id = v_ws.billing_owner_user_id;

      IF FOUND THEN
        IF v_owner_ent.status = 'suspended' THEN
          RETURN QUERY SELECT 'target_workspace_suspended'::text, v_ws.id;
          RETURN;
        END IF;
        IF v_owner_ent.status = 'expired'
           OR (v_owner_ent.expires_at IS NOT NULL AND v_owner_ent.expires_at <= now()) THEN
          RETURN QUERY SELECT 'target_workspace_expired'::text, v_ws.id;
          RETURN;
        END IF;
      END IF;
    END IF;

    RETURN QUERY SELECT 'invite_allowed'::text, v_ws.id;
    RETURN;
  END IF;

  SELECT *
    INTO v_settings
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;

  IF FOUND AND v_settings.registration_mode <> 'open' THEN
    RETURN QUERY SELECT 'registration_closed'::text, NULL::uuid;
    RETURN;
  END IF;

  IF FOUND AND v_settings.max_accounts IS NOT NULL THEN
    v_used_accounts := app_bootstrap.count_used_accounts();

    IF v_used_accounts >= v_settings.max_accounts THEN
      RETURN QUERY SELECT 'registration_cap_reached'::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT 'allowed'::text, NULL::uuid;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.check_signup_eligibility(text, text)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.check_signup_eligibility(text, text)
  TO tresorium_bootstrap;

-- Atomic verification-time registration gate serialized by pg_advisory_xact_lock.
-- - Valid invited users bypass registration_mode='closed' and max_accounts without
--   claiming a slot or creating account_entitlements.
-- - Owner signups atomically verify open/cap and insert public.account_entitlements
--   inside the same advisory-locked transaction before emailVerified becomes true.
CREATE FUNCTION app_bootstrap.claim_registration_slot_on_verification(
  p_user_id uuid,
  p_user_email text,
  p_fallback_trial_days integer DEFAULT NULL,
  p_fallback_grace_days integer DEFAULT NULL,
  p_fallback_max_owned_workspaces integer DEFAULT NULL,
  p_fallback_max_members bigint DEFAULT NULL,
  p_fallback_max_storage_bytes bigint DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  mode text,
  invite_token_hash text,
  signup_locale text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_norm_email text;
  v_pending public.pending_signup_metadata%ROWTYPE;
  v_has_pending boolean := false;
  v_target_ws_id uuid;
  v_invite RECORD;
  v_ws RECORD;
  v_existing RECORD;
  v_has_existing boolean := false;
  v_owner_ent public.account_entitlements%ROWTYPE;
  v_settings public.operator_runtime_settings%ROWTYPE;
  v_used_accounts bigint := 0;
  v_trial_days integer;
  v_grace_days integer;
  v_max_ws integer;
  v_max_members bigint;
  v_max_storage bigint;
  v_plan_code text;
  v_expires_at timestamptz;
  v_grace_until timestamptz;
  v_updates_opt_in boolean;
  v_updates_opt_in_at timestamptz;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  v_norm_email := lower(btrim(COALESCE(p_user_email, '')));

  -- Global lock order: registration_cap -> account_lifecycle -> auth."user" FOR UPDATE -> workspaces -> account_entitlements
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tresorium_registration_cap')
  );
  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);

  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'user_not_found'::text, 'owner'::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT *
    INTO v_pending
  FROM public.pending_signup_metadata AS m
  WHERE m.user_id = p_user_id
  FOR UPDATE;
  v_has_pending := FOUND;

  -- Path A: Invited household member bypass — atomically validates, consumes invite,
  -- creates household membership + private scope, and clears pending_signup_metadata
  -- BEFORE emailVerified flips to true (never claims a slot or creates account_entitlements).
  IF v_has_pending AND v_pending.pending_invite_token IS NOT NULL THEN
    IF v_pending.pending_invite_token !~ '^[0-9a-f]{64}$' THEN
      RETURN QUERY SELECT 'invalid_invite'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    -- Locate immutable workspace_id first so we lock public.workspaces BEFORE child rows
    SELECT wi.workspace_id
      INTO v_target_ws_id
    FROM public.workspace_invites AS wi
    WHERE wi.token_hash = v_pending.pending_invite_token;

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid_invite'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    SELECT w.id, w.kind, w.personal_owner_user_id, w.billing_owner_user_id
      INTO v_ws
    FROM public.workspaces AS w
    WHERE w.id = v_target_ws_id
    FOR NO KEY UPDATE;

    IF NOT FOUND OR v_ws.kind = 'personal' OR v_ws.personal_owner_user_id IS NOT NULL THEN
      RETURN QUERY SELECT 'invalid_invite'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    SELECT wi.id, wi.workspace_id, wi.email, wi.role, wi.expires_at,
           wi.accepted_at, wi.accepted_by_user_id, wi.revoked_at
      INTO v_invite
    FROM public.workspace_invites AS wi
    WHERE wi.token_hash = v_pending.pending_invite_token
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid_invite'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    IF v_invite.email IS DISTINCT FROM v_norm_email THEN
      RETURN QUERY SELECT 'invite_email_mismatch'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    IF v_invite.revoked_at IS NOT NULL THEN
      RETURN QUERY SELECT 'invite_revoked'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    SELECT m.role, m.status, m.epoch
      INTO v_existing
    FROM public.memberships AS m
    WHERE m.workspace_id = v_invite.workspace_id
      AND m.user_id = p_user_id
    FOR UPDATE;
    v_has_existing := FOUND;

    -- Idempotent double-click: same user already accepted this invite and is active in household
    IF v_invite.accepted_at IS NOT NULL THEN
      IF v_invite.accepted_by_user_id = p_user_id
         AND v_has_existing
         AND v_existing.status = 'active' THEN
        IF v_pending.signup_locale IS NOT NULL
           OR v_pending.terms_version IS NOT NULL
           OR v_pending.terms_accepted_at IS NOT NULL
           OR COALESCE(v_pending.updates_opt_in, false) = true THEN
          PERFORM app_bootstrap.save_account_consent(
            p_user_id,
            v_pending.signup_locale,
            v_pending.terms_version,
            v_pending.terms_accepted_at,
            COALESCE(v_pending.updates_opt_in, false),
            CASE
              WHEN COALESCE(v_pending.updates_opt_in, false)
              THEN COALESCE(v_pending.terms_accepted_at, now())
              ELSE NULL
            END
          );
        END IF;
        DELETE FROM public.pending_signup_metadata WHERE user_id = p_user_id;
        RETURN QUERY SELECT
          'allowed'::text,
          'invite'::text,
          v_pending.pending_invite_token,
          v_pending.signup_locale;
        RETURN;
      END IF;
      RETURN QUERY SELECT 'invite_already_used'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    IF v_invite.expires_at <= now() THEN
      RETURN QUERY SELECT 'invite_expired'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    IF v_ws.billing_owner_user_id IS NOT NULL THEN
      SELECT *
        INTO v_owner_ent
      FROM public.account_entitlements AS ae
      WHERE ae.owner_user_id = v_ws.billing_owner_user_id;

      IF FOUND THEN
        IF v_owner_ent.status = 'suspended' THEN
          RETURN QUERY SELECT 'target_workspace_suspended'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
          RETURN;
        END IF;
        IF v_owner_ent.status = 'expired'
           OR (v_owner_ent.expires_at IS NOT NULL AND v_owner_ent.expires_at <= now()) THEN
          RETURN QUERY SELECT 'target_workspace_expired'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
          RETURN;
        END IF;
      END IF;
    END IF;

    IF v_has_existing AND v_existing.status = 'active' THEN
      IF v_pending.signup_locale IS NOT NULL
         OR v_pending.terms_version IS NOT NULL
         OR v_pending.terms_accepted_at IS NOT NULL
         OR COALESCE(v_pending.updates_opt_in, false) = true THEN
        PERFORM app_bootstrap.save_account_consent(
          p_user_id,
          v_pending.signup_locale,
          v_pending.terms_version,
          v_pending.terms_accepted_at,
          COALESCE(v_pending.updates_opt_in, false),
          CASE
            WHEN COALESCE(v_pending.updates_opt_in, false)
            THEN COALESCE(v_pending.terms_accepted_at, now())
            ELSE NULL
          END
        );
      END IF;
      DELETE FROM public.pending_signup_metadata WHERE user_id = p_user_id;
      RETURN QUERY SELECT
        'allowed'::text,
        'invite'::text,
        v_pending.pending_invite_token,
        v_pending.signup_locale;
      RETURN;
    END IF;

    UPDATE public.workspace_invites
    SET accepted_at = now(),
        accepted_by_user_id = p_user_id
    WHERE id = v_invite.id
      AND accepted_at IS NULL
      AND revoked_at IS NULL
      AND expires_at > now();

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invite_already_used'::text, 'invite'::text, NULL::text, v_pending.signup_locale;
      RETURN;
    END IF;

    IF NOT v_has_existing THEN
      INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
      VALUES (v_invite.workspace_id, p_user_id, v_invite.role, 'active', 1);
    ELSE
      UPDATE public.memberships
      SET role = v_invite.role,
          status = 'active',
          epoch = epoch + 1,
          updated_at = now()
      WHERE workspace_id = v_invite.workspace_id
        AND user_id = p_user_id;
    END IF;

    INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
    VALUES (v_invite.workspace_id, p_user_id, 'private')
    ON CONFLICT (workspace_id, owner_user_id) WHERE visibility = 'private' DO NOTHING;

    -- Persist invited member consent metadata into public.account_consents BEFORE deleting staged row
    PERFORM app_bootstrap.save_account_consent(
      p_user_id,
      v_pending.signup_locale,
      v_pending.terms_version,
      v_pending.terms_accepted_at,
      COALESCE(v_pending.updates_opt_in, false),
      CASE
        WHEN COALESCE(v_pending.updates_opt_in, false)
        THEN COALESCE(v_pending.terms_accepted_at, now())
        ELSE NULL
      END
    );

    DELETE FROM public.pending_signup_metadata WHERE user_id = p_user_id;

    RETURN QUERY SELECT
      'allowed'::text,
      'invite'::text,
      v_pending.pending_invite_token,
      v_pending.signup_locale;
    RETURN;
  END IF;

  -- Path B: Idempotent double-click for an already-accepted invited-only member
  -- (pending_signup_metadata already consumed, zero account_entitlements, active membership exists)
  IF NOT v_has_pending
     AND NOT EXISTS (
       SELECT 1
       FROM public.account_entitlements AS ae
       WHERE ae.owner_user_id = p_user_id
     )
     AND EXISTS (
       SELECT 1
       FROM public.memberships AS m
       WHERE m.user_id = p_user_id
         AND m.status = 'active'
     ) THEN
    RETURN QUERY SELECT
      'allowed'::text,
      'invite'::text,
      NULL::text,
      NULL::text;
    RETURN;
  END IF;

  -- Path C: Owner account signup (idempotent if entitlement already claimed or pre-applied)
  IF EXISTS (
    SELECT 1
    FROM public.account_entitlements AS ae
    WHERE ae.owner_user_id = p_user_id
  ) THEN
    IF v_has_pending
       AND (
         v_pending.signup_locale IS NOT NULL
         OR v_pending.terms_version IS NOT NULL
         OR v_pending.terms_accepted_at IS NOT NULL
         OR COALESCE(v_pending.updates_opt_in, false) = true
       ) THEN
      PERFORM app_bootstrap.save_account_consent(
        p_user_id,
        v_pending.signup_locale,
        v_pending.terms_version,
        v_pending.terms_accepted_at,
        COALESCE(v_pending.updates_opt_in, false),
        CASE
          WHEN COALESCE(v_pending.updates_opt_in, false)
          THEN COALESCE(v_pending.terms_accepted_at, now())
          ELSE NULL
        END
      );
    END IF;
    DELETE FROM public.pending_signup_metadata WHERE user_id = p_user_id;
    RETURN QUERY SELECT
      'allowed'::text,
      'owner'::text,
      NULL::text,
      CASE WHEN v_has_pending THEN v_pending.signup_locale ELSE NULL END;
    RETURN;
  END IF;

  SELECT *
    INTO v_settings
  FROM public.operator_runtime_settings AS s
  WHERE s.id = 1;

  IF FOUND AND v_settings.registration_mode <> 'open' THEN
    RETURN QUERY SELECT
      'registration_closed'::text,
      'owner'::text,
      NULL::text,
      CASE WHEN v_has_pending THEN v_pending.signup_locale ELSE NULL END;
    RETURN;
  END IF;

  IF FOUND AND v_settings.max_accounts IS NOT NULL THEN
    v_used_accounts := app_bootstrap.count_used_accounts();

    IF v_used_accounts >= v_settings.max_accounts THEN
      RETURN QUERY SELECT
        'registration_cap_reached'::text,
        'owner'::text,
        NULL::text,
        CASE WHEN v_has_pending THEN v_pending.signup_locale ELSE NULL END;
      RETURN;
    END IF;
  END IF;

  v_trial_days := COALESCE(v_settings.default_trial_days, p_fallback_trial_days);
  v_grace_days := COALESCE(v_settings.default_grace_days, p_fallback_grace_days);
  v_max_ws := COALESCE(v_settings.default_max_owned_workspaces, p_fallback_max_owned_workspaces);
  v_max_members := COALESCE(v_settings.default_max_members, p_fallback_max_members);
  v_max_storage := COALESCE(v_settings.default_max_storage_bytes, p_fallback_max_storage_bytes);

  v_plan_code := CASE WHEN v_trial_days IS NOT NULL THEN 'trial' ELSE 'self_host' END;
  v_expires_at := CASE
    WHEN v_trial_days IS NOT NULL THEN now() + make_interval(days => v_trial_days)
    ELSE NULL
  END;
  v_grace_until := CASE
    WHEN v_expires_at IS NOT NULL THEN v_expires_at + make_interval(days => COALESCE(v_grace_days, 60))
    ELSE NULL
  END;

  v_updates_opt_in := CASE WHEN v_has_pending THEN COALESCE(v_pending.updates_opt_in, false) ELSE false END;
  v_updates_opt_in_at := CASE
    WHEN v_updates_opt_in THEN COALESCE(v_pending.terms_accepted_at, now())
    ELSE NULL
  END;

  -- Persist owner consent metadata into public.account_consents BEFORE deleting staged row
  IF v_has_pending THEN
    PERFORM app_bootstrap.save_account_consent(
      p_user_id,
      v_pending.signup_locale,
      v_pending.terms_version,
      v_pending.terms_accepted_at,
      v_updates_opt_in,
      v_updates_opt_in_at
    );
  END IF;

  INSERT INTO public.account_entitlements (
    owner_user_id,
    plan_code,
    status,
    revision,
    expires_at,
    grace_until,
    max_owned_workspaces,
    max_members_per_workspace,
    max_connections,
    max_storage_bytes,
    signup_locale,
    terms_version,
    terms_accepted_at,
    updates_opt_in,
    updates_opt_in_at,
    updated_at
  )
  VALUES (
    p_user_id,
    v_plan_code,
    'active',
    0,
    v_expires_at,
    v_grace_until,
    v_max_ws,
    v_max_members,
    NULL,
    v_max_storage,
    CASE WHEN v_has_pending THEN v_pending.signup_locale ELSE NULL END,
    CASE WHEN v_has_pending THEN v_pending.terms_version ELSE NULL END,
    CASE WHEN v_has_pending THEN v_pending.terms_accepted_at ELSE NULL END,
    v_updates_opt_in,
    v_updates_opt_in_at,
    now()
  )
  ON CONFLICT (owner_user_id) DO NOTHING;

  DELETE FROM public.pending_signup_metadata WHERE user_id = p_user_id;

  RETURN QUERY SELECT
    'allowed'::text,
    'owner'::text,
    NULL::text,
    CASE WHEN v_has_pending THEN v_pending.signup_locale ELSE NULL END;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.claim_registration_slot_on_verification(
  uuid, text, integer, integer, integer, bigint, bigint
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.claim_registration_slot_on_verification(
  uuid, text, integer, integer, integer, bigint, bigint
) TO tresorium_bootstrap;

-- Provisions a personal workspace strictly if the user holds an active/trial
-- account_entitlements row AND currently owns ZERO workspaces (preserving crash
-- recovery for state 2->3 without bypassing max_owned_workspaces for promoted
-- invited members or owners in grace/expired/suspended state).
CREATE FUNCTION app_bootstrap.provision_owner_workspace_if_entitled(
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_email_verified boolean;
  v_ent public.account_entitlements%ROWTYPE;
  v_effective_status text;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);

  SELECT u."emailVerified"
    INTO v_email_verified
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR COALESCE(v_email_verified, false) = false THEN
    RETURN false;
  END IF;

  -- Never auto-provision an additional personal workspace if the user already owns one
  IF EXISTS (
    SELECT 1
    FROM public.workspaces AS w
    WHERE w.billing_owner_user_id = p_user_id
       OR w.personal_owner_user_id = p_user_id
  ) THEN
    RETURN false;
  END IF;

  SELECT *
    INTO v_ent
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  v_effective_status := app_bootstrap.compute_effective_grant_status(
    v_ent.status,
    v_ent.expires_at,
    v_ent.grace_until,
    now()
  );

  IF v_effective_status NOT IN ('active', 'expiring_soon') THEN
    RETURN false;
  END IF;

  IF v_ent.max_owned_workspaces IS NOT NULL AND v_ent.max_owned_workspaces < 1 THEN
    RETURN false;
  END IF;

  PERFORM * FROM app_bootstrap.provision_personal_workspace(p_user_id);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.provision_owner_workspace_if_entitled(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.provision_owner_workspace_if_entitled(uuid)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.cleanup_expired_unverified_users(
  p_cutoff timestamptz DEFAULT (now() - interval '24 hours')
)
RETURNS TABLE (
  deleted_users integer,
  deleted_pending_metadata integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_candidate_ids uuid[];
  v_uid uuid;
  v_user_verified boolean;
  v_user_created_at timestamptz;
  v_ws_ids uuid[];
  v_ws_id uuid;
  v_deleted_users integer := 0;
  v_deleted_pending integer := 0;
  v_row_count integer := 0;
  v_extra_pending integer := 0;
BEGIN
  -- Serialize unverified cleanup with verification slot claiming under global lock order:
  -- registration_cap -> account_lifecycle(uid ORDER BY uid ASC) -> auth."user" FOR UPDATE -> workspaces -> account_entitlements
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tresorium_registration_cap')
  );

  -- Select expired (>24h) unverified users with zero owned workspaces, zero owner memberships,
  -- and zero sessions/refresh/PAT tokens. Includes:
  --   1) normal unverified signups,
  --   2) crash-stranded unverified owner signups with an orphaned account_entitlements row (0 workspaces, 0 memberships),
  --   3) crash-stranded unverified invited members (0 entitlements, 0 owned workspaces, 0 sessions/tokens).
  SELECT COALESCE(array_agg(u.id ORDER BY u.id ASC), ARRAY[]::uuid[])
    INTO v_candidate_ids
  FROM auth."user" AS u
  WHERE u."emailVerified" = false
    AND u."createdAt" < p_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.personal_owner_user_id = u.id OR w.billing_owner_user_id = u.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.memberships AS m
      WHERE m.user_id = u.id AND m.role = 'owner'
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth."session" AS s WHERE s."userId" = u.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth.refresh_families AS rf WHERE rf.user_id = u.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth.refresh_tokens AS rt WHERE rt.user_id = u.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth.personal_access_tokens AS pat WHERE pat.user_id = u.id
    );

  FOREACH v_uid IN ARRAY v_candidate_ids LOOP
    PERFORM app_bootstrap.lock_account_lifecycle(v_uid);

    -- Lock auth."user" FOR UPDATE first, then re-verify ALL eligibility predicates
    -- inside the locked critical section against the post-lock committed state.
    SELECT u."emailVerified", u."createdAt"
      INTO v_user_verified, v_user_created_at
    FROM auth."user" AS u
    WHERE u.id = v_uid
    FOR UPDATE;

    IF NOT FOUND
       OR COALESCE(v_user_verified, false) <> false
       OR v_user_created_at >= p_cutoff
       OR EXISTS (
         SELECT 1 FROM public.workspaces AS w
         WHERE w.personal_owner_user_id = v_uid OR w.billing_owner_user_id = v_uid
       )
       OR EXISTS (
         SELECT 1 FROM public.memberships AS m
         WHERE m.user_id = v_uid AND m.role = 'owner'
       )
       OR EXISTS (
         SELECT 1 FROM auth."session" AS s WHERE s."userId" = v_uid
       )
       OR EXISTS (
         SELECT 1 FROM auth.refresh_families AS rf WHERE rf.user_id = v_uid
       )
       OR EXISTS (
         SELECT 1 FROM auth.refresh_tokens AS rt WHERE rt.user_id = v_uid
       )
       OR EXISTS (
         SELECT 1 FROM auth.personal_access_tokens AS pat WHERE pat.user_id = v_uid
       ) THEN
      CONTINUE;
    END IF;

    -- Clean any stranded non-owner household memberships + empty private scopes (invited crash 1->2)
    SELECT COALESCE(array_agg(DISTINCT m.workspace_id ORDER BY m.workspace_id ASC), ARRAY[]::uuid[])
      INTO v_ws_ids
    FROM public.memberships AS m
    WHERE m.user_id = v_uid;

    FOREACH v_ws_id IN ARRAY v_ws_ids LOOP
      PERFORM * FROM app_bootstrap.hard_delete_member_private_data(v_ws_id, v_uid);
    END LOOP;

    -- Reclaim any orphaned account_entitlements row (owner crash 1->2) so the registration slot is freed!
    DELETE FROM public.account_entitlements WHERE owner_user_id = v_uid;
    DELETE FROM public.account_consents WHERE user_id = v_uid;

    DELETE FROM public.pending_signup_metadata WHERE user_id = v_uid;
    GET DIAGNOSTICS v_row_count = ROW_COUNT;
    v_deleted_pending := v_deleted_pending + v_row_count;

    DELETE FROM auth."verification" AS v
    WHERE v.value = v_uid::text;

    IF app_bootstrap._hard_delete_auth_user(v_uid) THEN
      v_deleted_users := v_deleted_users + 1;
    END IF;
  END LOOP;

  -- Also prune orphaned pending_signup_metadata older than cutoff
  DELETE FROM public.pending_signup_metadata AS pm
  WHERE pm.created_at < p_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM auth."user" AS u WHERE u.id = pm.user_id
    );
  GET DIAGNOSTICS v_extra_pending = ROW_COUNT;
  v_deleted_pending := v_deleted_pending + v_extra_pending;

  RETURN QUERY SELECT v_deleted_users, v_deleted_pending;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.cleanup_expired_unverified_users(timestamptz)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.cleanup_expired_unverified_users(timestamptz)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.list_due_trial_lifecycle_reminders(
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE (
  owner_user_id uuid,
  email text,
  name text,
  signup_locale text,
  expires_at timestamptz,
  grace_until timestamptz,
  milestone text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  -- 14-day pre-expiry reminder
  SELECT
    ae.owner_user_id,
    u.email,
    u.name,
    COALESCE(ac.signup_locale, ae.signup_locale) AS signup_locale,
    ae.expires_at,
    ae.grace_until,
    'expiry_14d'::text AS milestone
  FROM public.account_entitlements AS ae
  JOIN auth."user" AS u ON u.id = ae.owner_user_id
  LEFT JOIN public.account_consents AS ac ON ac.user_id = ae.owner_user_id
  WHERE u."emailVerified" = true
    AND ae.status = 'active'
    AND ae.expires_at IS NOT NULL
    AND ae.expires_at > p_now
    AND ae.expires_at <= p_now + interval '14 days'
    AND ae.expiry_notice_14d_sent_at IS NULL

  UNION ALL

  -- 30-day pre-purge reminder (30 days after expiry when grace = 60d)
  SELECT
    ae.owner_user_id,
    u.email,
    u.name,
    COALESCE(ac.signup_locale, ae.signup_locale) AS signup_locale,
    ae.expires_at,
    ae.grace_until,
    'purge_30d'::text AS milestone
  FROM public.account_entitlements AS ae
  JOIN auth."user" AS u ON u.id = ae.owner_user_id
  LEFT JOIN public.account_consents AS ac ON ac.user_id = ae.owner_user_id
  WHERE u."emailVerified" = true
    AND ae.status IN ('active', 'expired')
    AND ae.expires_at IS NOT NULL
    AND ae.expires_at <= p_now
    AND ae.grace_until IS NOT NULL
    AND ae.grace_until > p_now + interval '7 days'
    AND ae.grace_until <= p_now + interval '30 days'
    AND ae.purge_notice_30d_sent_at IS NULL

  UNION ALL

  -- 7-day final pre-purge reminder
  SELECT
    ae.owner_user_id,
    u.email,
    u.name,
    COALESCE(ac.signup_locale, ae.signup_locale) AS signup_locale,
    ae.expires_at,
    ae.grace_until,
    'purge_7d'::text AS milestone
  FROM public.account_entitlements AS ae
  JOIN auth."user" AS u ON u.id = ae.owner_user_id
  LEFT JOIN public.account_consents AS ac ON ac.user_id = ae.owner_user_id
  WHERE u."emailVerified" = true
    AND ae.status IN ('active', 'expired')
    AND ae.expires_at IS NOT NULL
    AND ae.expires_at <= p_now
    AND ae.grace_until IS NOT NULL
    AND ae.grace_until > p_now
    AND ae.grace_until <= p_now + interval '7 days'
    AND ae.purge_notice_7d_sent_at IS NULL;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.list_due_trial_lifecycle_reminders(timestamptz)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.list_due_trial_lifecycle_reminders(timestamptz)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.mark_trial_lifecycle_reminder_sent(
  p_owner_user_id uuid,
  p_milestone text,
  p_sent_at timestamptz DEFAULT now(),
  p_expected_deadline timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  IF p_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'owner_user_id must not be null' USING ERRCODE = '22004';
  END IF;

  IF p_milestone = 'expiry_14d' THEN
    UPDATE public.account_entitlements
    SET expiry_notice_14d_sent_at = COALESCE(expiry_notice_14d_sent_at, p_sent_at),
        updated_at = now()
    WHERE owner_user_id = p_owner_user_id
      AND status = 'active'
      AND expiry_notice_14d_sent_at IS NULL
      AND (
        p_expected_deadline IS NULL
        OR date_trunc('milliseconds', expires_at) = date_trunc('milliseconds', p_expected_deadline)
      );
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  ELSIF p_milestone = 'purge_30d' THEN
    UPDATE public.account_entitlements
    SET purge_notice_30d_sent_at = COALESCE(purge_notice_30d_sent_at, p_sent_at),
        updated_at = now()
    WHERE owner_user_id = p_owner_user_id
      AND status IN ('active', 'expired')
      AND purge_notice_30d_sent_at IS NULL
      AND (
        p_expected_deadline IS NULL
        OR date_trunc('milliseconds', grace_until) = date_trunc('milliseconds', p_expected_deadline)
      );
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  ELSIF p_milestone = 'purge_7d' THEN
    UPDATE public.account_entitlements
    SET purge_notice_7d_sent_at = COALESCE(purge_notice_7d_sent_at, p_sent_at),
        updated_at = now()
    WHERE owner_user_id = p_owner_user_id
      AND status IN ('active', 'expired')
      AND purge_notice_7d_sent_at IS NULL
      AND (
        p_expected_deadline IS NULL
        OR date_trunc('milliseconds', grace_until) = date_trunc('milliseconds', p_expected_deadline)
      );
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  ELSE
    RAISE EXCEPTION 'Unsupported reminder milestone: %', p_milestone
      USING ERRCODE = '22023';
  END IF;

  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.mark_trial_lifecycle_reminder_sent(
  uuid, text, timestamptz, timestamptz
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.mark_trial_lifecycle_reminder_sent(
  uuid, text, timestamptz, timestamptz
) TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.try_lock_trial_lifecycle_reminders()
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT pg_catalog.pg_try_advisory_lock(
    pg_catalog.hashtext('tresorium_trial_lifecycle_reminders')
  );
$$;

REVOKE ALL ON FUNCTION app_bootstrap.try_lock_trial_lifecycle_reminders()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.try_lock_trial_lifecycle_reminders()
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.unlock_trial_lifecycle_reminders()
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT pg_catalog.pg_advisory_unlock(
    pg_catalog.hashtext('tresorium_trial_lifecycle_reminders')
  );
$$;

REVOKE ALL ON FUNCTION app_bootstrap.unlock_trial_lifecycle_reminders()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.unlock_trial_lifecycle_reminders()
  TO tresorium_bootstrap;

-- =============================================================================
-- 10. Loopback/JWS Operator Metadata & Control API helpers (tresorium_bootstrap ONLY)
--
-- Strict Zero Financial Data Privacy Boundary:
--   These helpers read ONLY metadata tables:
--     - auth."user" (id, email, name, "emailVerified", "createdAt")
--     - public.account_entitlements
--     - public.operator_runtime_settings
--     - public.workspaces (id, kind, billing_owner_user_id, created_at)
--     - public.memberships (workspace_id, user_id, role, status)
--     - public.documents (cipher_size_bytes, plain_size_bytes, status, deleted_at ONLY)
--   They NEVER query financial ledgers, balances, holdings, debts, categories,
--   document filenames, or storage keys.
-- =============================================================================

CREATE FUNCTION app_bootstrap.get_operator_overview(
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE (
  registration_mode text,
  max_accounts integer,
  default_trial_days integer,
  default_grace_days integer,
  default_max_owned_workspaces integer,
  default_max_members bigint,
  default_max_storage_bytes bigint,
  settings_updated_at timestamptz,
  used_accounts bigint,
  verified_owner_accounts bigint,
  active_accounts bigint,
  expiring_soon_accounts bigint,
  expired_grace_accounts bigint,
  past_grace_accounts bigint,
  suspended_accounts bigint,
  unverified_pending_users bigint,
  updates_opt_in_count bigint,
  total_storage_bytes_used bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH classified AS (
    SELECT
      ae.owner_user_id,
      COALESCE(ac.updates_opt_in, ae.updates_opt_in, false) AS updates_opt_in,
      app_bootstrap.compute_effective_grant_status(
        ae.status,
        ae.expires_at,
        ae.grace_until,
        p_now
      ) AS effective_status
    FROM public.account_entitlements AS ae
    JOIN auth."user" AS u ON u.id = ae.owner_user_id
    LEFT JOIN public.account_consents AS ac ON ac.user_id = ae.owner_user_id
  ),
  agg AS (
    SELECT
      COUNT(*)::bigint AS verified_owner_accounts,
      COUNT(*) FILTER (WHERE effective_status = 'active')::bigint AS active_accounts,
      COUNT(*) FILTER (WHERE effective_status = 'expiring_soon')::bigint AS expiring_soon_accounts,
      COUNT(*) FILTER (WHERE effective_status = 'expired')::bigint AS expired_grace_accounts,
      COUNT(*) FILTER (WHERE effective_status = 'past_grace')::bigint AS past_grace_accounts,
      COUNT(*) FILTER (WHERE effective_status = 'suspended')::bigint AS suspended_accounts,
      COUNT(*) FILTER (WHERE updates_opt_in = true)::bigint AS updates_opt_in_count
    FROM classified
  ),
  unverified AS (
    SELECT COUNT(*)::bigint AS unverified_pending_users
    FROM auth."user" AS u
    WHERE u."emailVerified" = false
      AND NOT EXISTS (
        SELECT 1 FROM public.account_entitlements AS ae WHERE ae.owner_user_id = u.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.memberships AS m WHERE m.user_id = u.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.workspaces AS w
        WHERE w.personal_owner_user_id = u.id OR w.billing_owner_user_id = u.id
      )
  ),
  storage AS (
    SELECT COALESCE(
      SUM(COALESCE(d.cipher_size_bytes, d.plain_size_bytes, 0::bigint)),
      0::bigint
    )::bigint AS total_storage_bytes_used
    FROM public.documents AS d
    JOIN public.workspaces AS w ON w.id = d.workspace_id
    WHERE d.status <> 'deleted'
      AND d.deleted_at IS NULL
  )
  SELECT
    s.registration_mode,
    s.max_accounts,
    s.default_trial_days,
    s.default_grace_days,
    s.default_max_owned_workspaces,
    s.default_max_members,
    s.default_max_storage_bytes,
    s.updated_at AS settings_updated_at,
    app_bootstrap.count_used_accounts() AS used_accounts,
    agg.verified_owner_accounts,
    agg.active_accounts,
    agg.expiring_soon_accounts,
    agg.expired_grace_accounts,
    agg.past_grace_accounts,
    agg.suspended_accounts,
    unverified.unverified_pending_users,
    agg.updates_opt_in_count,
    storage.total_storage_bytes_used
  FROM public.operator_runtime_settings AS s
  CROSS JOIN agg
  CROSS JOIN unverified
  CROSS JOIN storage
  WHERE s.id = 1;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.get_operator_overview(timestamptz)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.get_operator_overview(timestamptz)
  TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.update_operator_runtime_settings(
  p_registration_mode text DEFAULT NULL,
  p_has_registration_mode boolean DEFAULT false,
  p_max_accounts integer DEFAULT NULL,
  p_has_max_accounts boolean DEFAULT false,
  p_default_trial_days integer DEFAULT NULL,
  p_has_default_trial_days boolean DEFAULT false,
  p_default_grace_days integer DEFAULT NULL,
  p_has_default_grace_days boolean DEFAULT false,
  p_default_max_owned_workspaces integer DEFAULT NULL,
  p_has_default_max_owned_workspaces boolean DEFAULT false,
  p_default_max_members bigint DEFAULT NULL,
  p_has_default_max_members boolean DEFAULT false,
  p_default_max_storage_bytes bigint DEFAULT NULL,
  p_has_default_max_storage_bytes boolean DEFAULT false
)
RETURNS TABLE (
  registration_mode text,
  max_accounts integer,
  default_trial_days integer,
  default_grace_days integer,
  default_max_owned_workspaces integer,
  default_max_members bigint,
  default_max_storage_bytes bigint,
  updated_at timestamptz,
  used_accounts bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_saved public.operator_runtime_settings%ROWTYPE;
  v_used_accounts bigint := 0;
BEGIN
  IF p_has_registration_mode AND (p_registration_mode IS NULL OR p_registration_mode NOT IN ('open', 'closed')) THEN
    RAISE EXCEPTION 'registration_mode must be open or closed'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.operator_runtime_settings (id)
  VALUES (1)
  ON CONFLICT (id) DO NOTHING;

  UPDATE public.operator_runtime_settings AS s
  SET
    registration_mode = CASE WHEN p_has_registration_mode THEN p_registration_mode ELSE s.registration_mode END,
    max_accounts = CASE WHEN p_has_max_accounts THEN p_max_accounts ELSE s.max_accounts END,
    default_trial_days = CASE WHEN p_has_default_trial_days THEN p_default_trial_days ELSE s.default_trial_days END,
    default_grace_days = CASE WHEN p_has_default_grace_days THEN p_default_grace_days ELSE s.default_grace_days END,
    default_max_owned_workspaces = CASE WHEN p_has_default_max_owned_workspaces THEN p_default_max_owned_workspaces ELSE s.default_max_owned_workspaces END,
    default_max_members = CASE WHEN p_has_default_max_members THEN p_default_max_members ELSE s.default_max_members END,
    default_max_storage_bytes = CASE WHEN p_has_default_max_storage_bytes THEN p_default_max_storage_bytes ELSE s.default_max_storage_bytes END,
    operator_modified_at = now(),
    updated_at = now()
  WHERE s.id = 1
  RETURNING * INTO STRICT v_saved;

  v_used_accounts := app_bootstrap.count_used_accounts();

  RETURN QUERY
  SELECT
    v_saved.registration_mode,
    v_saved.max_accounts,
    v_saved.default_trial_days,
    v_saved.default_grace_days,
    v_saved.default_max_owned_workspaces,
    v_saved.default_max_members,
    v_saved.default_max_storage_bytes,
    v_saved.updated_at,
    v_used_accounts;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.update_operator_runtime_settings(
  text, boolean,
  integer, boolean,
  integer, boolean,
  integer, boolean,
  integer, boolean,
  bigint, boolean,
  bigint, boolean
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.update_operator_runtime_settings(
  text, boolean,
  integer, boolean,
  integer, boolean,
  integer, boolean,
  integer, boolean,
  bigint, boolean,
  bigint, boolean
) TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.count_operator_accounts(
  p_status text DEFAULT 'all',
  p_search text DEFAULT NULL,
  p_updates_opt_in boolean DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_status text;
  v_trimmed_search text;
  v_escaped_search text;
  v_total bigint := 0;
BEGIN
  v_status := COALESCE(NULLIF(btrim(p_status), ''), 'all');
  IF v_status NOT IN ('all', 'active', 'expiring_soon', 'expired', 'past_grace', 'suspended') THEN
    RAISE EXCEPTION 'Invalid operator accounts status filter: %', v_status
      USING ERRCODE = '22023';
  END IF;

  v_trimmed_search := NULLIF(btrim(COALESCE(p_search, '')), '');
  IF v_trimmed_search IS NOT NULL THEN
    v_escaped_search := replace(replace(replace(v_trimmed_search, '\', '\\'), '%', '\%'), '_', '\_');
  END IF;

  SELECT COUNT(*)::bigint
    INTO v_total
  FROM public.account_entitlements AS ae
  JOIN auth."user" AS u ON u.id = ae.owner_user_id
  LEFT JOIN public.account_consents AS ac ON ac.user_id = ae.owner_user_id
  WHERE (p_updates_opt_in IS NULL OR COALESCE(ac.updates_opt_in, ae.updates_opt_in, false) = p_updates_opt_in)
    AND (
      v_escaped_search IS NULL
      OR u.email ILIKE ('%' || v_escaped_search || '%') ESCAPE '\'
      OR COALESCE(u.name, '') ILIKE ('%' || v_escaped_search || '%') ESCAPE '\'
    )
    AND (
      v_status = 'all'
      OR app_bootstrap.compute_effective_grant_status(
        ae.status,
        ae.expires_at,
        ae.grace_until,
        p_now
      ) = v_status
    );

  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.count_operator_accounts(
  text, text, boolean, timestamptz
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.count_operator_accounts(
  text, text, boolean, timestamptz
) TO tresorium_bootstrap;

CREATE FUNCTION app_bootstrap.list_operator_accounts(
  p_status text DEFAULT 'all',
  p_search text DEFAULT NULL,
  p_updates_opt_in boolean DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE (
  user_id uuid,
  email text,
  name text,
  email_verified boolean,
  created_at timestamptz,
  signup_locale text,
  terms_version text,
  terms_accepted_at timestamptz,
  updates_opt_in boolean,
  updates_opt_in_at timestamptz,
  owned_workspace_count integer,
  total_members integer,
  storage_bytes_used bigint,
  effective_status text,
  plan_code text,
  grant_status text,
  revision bigint,
  expires_at timestamptz,
  grace_until timestamptz,
  max_owned_workspaces integer,
  max_members_per_workspace bigint,
  max_connections bigint,
  max_storage_bytes bigint,
  expiry_notice_14d_sent_at timestamptz,
  purge_notice_30d_sent_at timestamptz,
  purge_notice_7d_sent_at timestamptz,
  grant_updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_status text;
  v_trimmed_search text;
  v_escaped_search text;
BEGIN
  v_status := COALESCE(NULLIF(btrim(p_status), ''), 'all');
  IF v_status NOT IN ('all', 'active', 'expiring_soon', 'expired', 'past_grace', 'suspended') THEN
    RAISE EXCEPTION 'Invalid operator accounts status filter: %', v_status
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'limit must be between 1 and 200'
      USING ERRCODE = '22023';
  END IF;

  IF p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'offset must be a non-negative integer'
      USING ERRCODE = '22023';
  END IF;

  v_trimmed_search := NULLIF(btrim(COALESCE(p_search, '')), '');
  IF v_trimmed_search IS NOT NULL THEN
    v_escaped_search := replace(replace(replace(v_trimmed_search, '\', '\\'), '%', '\%'), '_', '\_');
  END IF;

  RETURN QUERY
  WITH filtered AS (
    SELECT
      ae.owner_user_id,
      u.email,
      u.name,
      u."emailVerified" AS email_verified,
      u."createdAt" AS created_at,
      COALESCE(ac.signup_locale, ae.signup_locale) AS signup_locale,
      COALESCE(ac.terms_version, ae.terms_version) AS terms_version,
      COALESCE(ac.terms_accepted_at, ae.terms_accepted_at) AS terms_accepted_at,
      COALESCE(ac.updates_opt_in, ae.updates_opt_in, false) AS updates_opt_in,
      COALESCE(ac.updates_opt_in_at, ae.updates_opt_in_at) AS updates_opt_in_at,
      ae.plan_code,
      ae.status AS grant_status,
      ae.revision,
      ae.expires_at,
      ae.grace_until,
      ae.max_owned_workspaces,
      ae.max_members_per_workspace,
      ae.max_connections,
      ae.max_storage_bytes,
      ae.expiry_notice_14d_sent_at,
      ae.purge_notice_30d_sent_at,
      ae.purge_notice_7d_sent_at,
      ae.updated_at AS grant_updated_at,
      app_bootstrap.compute_effective_grant_status(
        ae.status,
        ae.expires_at,
        ae.grace_until,
        p_now
      ) AS effective_status
    FROM public.account_entitlements AS ae
    JOIN auth."user" AS u ON u.id = ae.owner_user_id
    LEFT JOIN public.account_consents AS ac ON ac.user_id = ae.owner_user_id
    WHERE (p_updates_opt_in IS NULL OR COALESCE(ac.updates_opt_in, ae.updates_opt_in, false) = p_updates_opt_in)
      AND (
        v_escaped_search IS NULL
        OR u.email ILIKE ('%' || v_escaped_search || '%') ESCAPE '\'
        OR COALESCE(u.name, '') ILIKE ('%' || v_escaped_search || '%') ESCAPE '\'
      )
  ),
  paged AS (
    SELECT f.*
    FROM filtered AS f
    WHERE v_status = 'all' OR f.effective_status = v_status
    ORDER BY f.created_at DESC, f.owner_user_id ASC
    LIMIT p_limit
    OFFSET p_offset
  )
  SELECT
    p.owner_user_id AS user_id,
    p.email,
    p.name,
    p.email_verified,
    p.created_at,
    p.signup_locale,
    p.terms_version,
    p.terms_accepted_at,
    p.updates_opt_in,
    p.updates_opt_in_at,
    COALESCE(ws_stats.owned_workspace_count, 0)::integer AS owned_workspace_count,
    COALESCE(mem_stats.total_members, 0)::integer AS total_members,
    COALESCE(doc_stats.storage_bytes_used, 0::bigint)::bigint AS storage_bytes_used,
    p.effective_status,
    p.plan_code,
    p.grant_status,
    p.revision,
    p.expires_at,
    p.grace_until,
    p.max_owned_workspaces,
    p.max_members_per_workspace,
    p.max_connections,
    p.max_storage_bytes,
    p.expiry_notice_14d_sent_at,
    p.purge_notice_30d_sent_at,
    p.purge_notice_7d_sent_at,
    p.grant_updated_at
  FROM paged AS p
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::integer AS owned_workspace_count
    FROM public.workspaces AS w
    WHERE w.billing_owner_user_id = p.owner_user_id
  ) AS ws_stats ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(DISTINCT m.user_id)::integer AS total_members
    FROM public.workspaces AS w
    JOIN public.memberships AS m ON m.workspace_id = w.id
    WHERE w.billing_owner_user_id = p.owner_user_id
      AND m.status = 'active'
  ) AS mem_stats ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(
      SUM(COALESCE(d.cipher_size_bytes, d.plain_size_bytes, 0::bigint)),
      0::bigint
    )::bigint AS storage_bytes_used
    FROM public.workspaces AS w
    JOIN public.documents AS d ON d.workspace_id = w.id
    WHERE w.billing_owner_user_id = p.owner_user_id
      AND d.status <> 'deleted'
      AND d.deleted_at IS NULL
  ) AS doc_stats ON true
  ORDER BY p.created_at DESC, p.owner_user_id ASC;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.list_operator_accounts(
  text, text, boolean, integer, integer, timestamptz
) FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.list_operator_accounts(
  text, text, boolean, integer, integer, timestamptz
) TO tresorium_bootstrap;

-- =============================================================================
-- 11. Safe GDPR Hard-Deletion Routines (Task 6 — tresorium_bootstrap ONLY)
--
-- Security & Integrity Invariants:
-- - public.audit_events and public.audit_checkpoints (and public.forbid_audit_mutation)
--   are NEVER modified, disabled, updated, or deleted. Hash-chain integrity stays 100%
--   intact after both self-service and operator hard-deletion.
-- - public.entitlement_hook_events tombstones are NEVER deleted.
-- - The 13 non-audit domain append-only triggers below remain strictly append-only for
--   ALL runtime roles (even if a runtime role sets the GUC) and for normal admin queries;
--   they allow DELETE solely when executed inside an owner-level SECURITY DEFINER
--   app_bootstrap teardown routine whose transaction-local GUC matches OLD.workspace_id.
-- - Dynamic topological FK deletion via pg_catalog.pg_constraint handles all ~128+
--   ON DELETE RESTRICT workspace/scope FKs and self-referencing FKs without missing
--   tables or violating BEFORE UPDATE immutability triggers.
-- =============================================================================

CREATE OR REPLACE FUNCTION app_rls.enforce_job_effects_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Committed job effects are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_job_effects_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_crypto_observation_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'crypto_balance_observations rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_crypto_observation_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_appraisal_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'appraisals rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_appraisal_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_installment_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'installments rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_installment_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_wealth_day_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'wealth_days rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_wealth_day_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_import_effects_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'import_effects rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_import_effects_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_booking_confirmations_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'booking_confirmations rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_booking_confirmations_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_import_reversals_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'import_reversals rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_import_reversals_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_reversal_effects_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'reversal_effects rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_reversal_effects_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_oki_day_components_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'oki_day_components rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_day_components_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_oki_days_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'oki_days rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_days_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_booking_review_dismissals_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'booking_review_dismissals rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_booking_review_dismissals_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE OR REPLACE FUNCTION app_rls.enforce_rental_deposits_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user NOT IN (
       'tresorium_app', 'tresorium_worker', 'tresorium_auth',
       'tresorium_audit', 'tresorium_bootstrap'
     )
     AND pg_catalog.current_setting('app_bootstrap.hard_delete_workspace_id', true) = OLD.workspace_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'rental_deposits rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_deposits_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Private internal helper: deletes rows for a workspace (or single scope) from a
-- public table, automatically deleting leaf-to-root if the table has self-referencing
-- ON DELETE RESTRICT FKs (never using UPDATE, so immutability triggers stay intact).
CREATE FUNCTION app_bootstrap._delete_table_rows_handling_self_fks(
  p_relid oid,
  p_workspace_id uuid,
  p_scope_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_relname text;
  v_where text;
  v_child_where text;
  v_self_predicates text[];
  v_not_exists_clauses text := '';
  v_pred text;
  v_sql text;
  v_deleted integer;
  v_remaining_count bigint;
  v_iter integer := 0;
BEGIN
  SELECT c.relname
    INTO STRICT v_relname
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.oid = p_relid
    AND n.nspname = 'public';

  IF p_scope_id IS NULL THEN
    v_where := 't.workspace_id = $1';
    v_child_where := 'child.workspace_id = $1';
  ELSE
    v_where := 't.workspace_id = $1 AND t.scope_id = $2';
    v_child_where := 'child.workspace_id = $1 AND child.scope_id = $2';
  END IF;

  SELECT COALESCE(array_agg(fk_pred ORDER BY conname), ARRAY[]::text[])
    INTO v_self_predicates
  FROM (
    SELECT
      con.conname,
      string_agg(
        format('child.%I = t.%I', la.attname, ra.attname),
        ' AND '
        ORDER BY u.ord
      ) AS fk_pred
    FROM pg_catalog.pg_constraint AS con
    CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS u(local_attnum, ref_attnum, ord)
    JOIN pg_catalog.pg_attribute AS la
      ON la.attrelid = con.conrelid AND la.attnum = u.local_attnum
    JOIN pg_catalog.pg_attribute AS ra
      ON ra.attrelid = con.confrelid AND ra.attnum = u.ref_attnum
    WHERE con.contype = 'f'
      AND con.conrelid = p_relid
      AND con.confrelid = p_relid
    GROUP BY con.oid, con.conname
  ) AS self_fks;

  IF cardinality(v_self_predicates) = 0 THEN
    v_sql := format('DELETE FROM public.%I AS t WHERE %s', v_relname, v_where);
    IF p_scope_id IS NULL THEN
      EXECUTE v_sql USING p_workspace_id;
    ELSE
      EXECUTE v_sql USING p_workspace_id, p_scope_id;
    END IF;
    RETURN;
  END IF;

  FOREACH v_pred IN ARRAY v_self_predicates LOOP
    v_not_exists_clauses := v_not_exists_clauses || format(
      ' AND NOT EXISTS (SELECT 1 FROM public.%I AS child WHERE %s AND child.ctid <> t.ctid AND (%s))',
      v_relname,
      v_child_where,
      v_pred
    );
  END LOOP;

  v_sql := format(
    'DELETE FROM public.%I AS t WHERE %s%s',
    v_relname,
    v_where,
    v_not_exists_clauses
  );

  LOOP
    v_iter := v_iter + 1;
    IF v_iter > 1000 THEN
      RAISE EXCEPTION 'Self-referencing FK deletion exceeded 1000 iterations on public.%', v_relname
        USING ERRCODE = '54001';
    END IF;

    IF p_scope_id IS NULL THEN
      EXECUTE v_sql USING p_workspace_id;
    ELSE
      EXECUTE v_sql USING p_workspace_id, p_scope_id;
    END IF;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    EXIT WHEN v_deleted = 0;
  END LOOP;

  IF p_scope_id IS NULL THEN
    EXECUTE format('SELECT COUNT(*)::bigint FROM public.%I AS t WHERE %s', v_relname, v_where)
      INTO v_remaining_count
      USING p_workspace_id;
  ELSE
    EXECUTE format('SELECT COUNT(*)::bigint FROM public.%I AS t WHERE %s', v_relname, v_where)
      INTO v_remaining_count
      USING p_workspace_id, p_scope_id;
  END IF;

  IF v_remaining_count > 0 THEN
    RAISE EXCEPTION 'Cyclic self-referencing rows remain in public.% during GDPR hard-delete (% rows)',
      v_relname, v_remaining_count
      USING ERRCODE = '23503';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap._delete_table_rows_handling_self_fks(oid, uuid, uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Private internal helper: deletes all auth.* credentials, sessions, tokens, and
-- the auth."user" row for a single user (handling auth.refresh_tokens self-FK).
CREATE FUNCTION app_bootstrap._hard_delete_auth_user(
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_email text;
  v_deleted_users integer := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT u.email
    INTO v_email
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  -- Erase plaintext email PII from surviving workspace_invites targeting this user
  -- and revoke any still-pending invites issued by this departing user
  DELETE FROM public.workspace_invites AS wi
  WHERE wi.accepted_by_user_id = p_user_id
     OR (v_email IS NOT NULL AND wi.email = lower(btrim(v_email)));

  UPDATE public.workspace_invites AS wi
  SET revoked_at = now(),
      revoked_by_user_id = p_user_id,
      revoke_reason = 'member_deleted'
  WHERE wi.invited_by_user_id = p_user_id
    AND wi.accepted_at IS NULL
    AND wi.revoked_at IS NULL;

  -- Break self-referencing ON DELETE RESTRICT FK on auth.refresh_tokens.replaced_by_id
  UPDATE auth.refresh_tokens
  SET replaced_by_id = NULL
  WHERE user_id = p_user_id
    AND replaced_by_id IS NOT NULL;

  DELETE FROM auth.refresh_tokens WHERE user_id = p_user_id;
  DELETE FROM auth.refresh_families WHERE user_id = p_user_id;
  DELETE FROM auth.personal_access_tokens WHERE user_id = p_user_id;

  DELETE FROM auth."verification" AS v
  WHERE v.value = p_user_id::text
     OR (v_email IS NOT NULL AND (v.identifier = v_email OR v.value = v_email));

  DELETE FROM auth."session" WHERE "userId" = p_user_id;
  DELETE FROM auth."passkey" WHERE "userId" = p_user_id;
  DELETE FROM auth."twoFactor" WHERE "userId" = p_user_id;
  DELETE FROM auth."account" WHERE "userId" = p_user_id;
  DELETE FROM public.account_consents WHERE user_id = p_user_id;

  DELETE FROM auth."user" WHERE id = p_user_id;
  GET DIAGNOSTICS v_deleted_users = ROW_COUNT;

  RETURN v_deleted_users > 0;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap._hard_delete_auth_user(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Hard-deletes an entire workspace across ALL workspace-scoped public.* tables in
-- dynamic pg_constraint topological order, skipping immutable public.audit_events,
-- and returning collected document storage_keys for post-commit file unlinking.
CREATE FUNCTION app_bootstrap.hard_delete_workspace(
  p_workspace_id uuid
)
RETURNS TABLE (
  deleted boolean,
  storage_keys text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_storage_keys text[] := ARRAY[]::text[];
  v_remaining oid[] := ARRAY[]::oid[];
  v_leaf_batch oid[] := ARRAY[]::oid[];
  v_relid oid;
  v_remaining_names text;
BEGIN
  IF p_workspace_id IS NULL THEN
    RAISE EXCEPTION 'workspace_id must not be null' USING ERRCODE = '22004';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = p_workspace_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, ARRAY[]::text[];
    RETURN;
  END IF;

  -- Collect every document storage_key BEFORE deleting any rows
  SELECT COALESCE(
    array_agg(DISTINCT d.storage_key ORDER BY d.storage_key)
      FILTER (WHERE d.storage_key IS NOT NULL AND btrim(d.storage_key) <> ''),
    ARRAY[]::text[]
  )
    INTO v_storage_keys
  FROM public.documents AS d
  WHERE d.workspace_id = p_workspace_id;

  PERFORM pg_catalog.set_config(
    'app_bootstrap.hard_delete_workspace_id',
    p_workspace_id::text,
    true
  );

  -- Pre-delete business_cost_allocations so business_invoices_guard_cost_allocations_trg
  -- never blocks business_invoices regardless of topological tie-breaking
  DELETE FROM public.business_cost_allocations
  WHERE workspace_id = p_workspace_id;

  -- Discover EVERY public table containing a workspace_id column (excluding immutable
  -- audit tables and workspaces itself)
  SELECT COALESCE(array_agg(c.oid ORDER BY c.relname), ARRAY[]::oid[])
    INTO v_remaining
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND NOT c.relispartition
    AND c.relname NOT IN ('audit_events', 'audit_checkpoints', 'workspaces')
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute AS a
      WHERE a.attrelid = c.oid
        AND a.attname = 'workspace_id'
        AND a.attnum > 0
        AND NOT a.attisdropped
    );

  -- Kahn's topological peel: delete tables with zero remaining child FKs pointing to them
  WHILE cardinality(v_remaining) > 0 LOOP
    SELECT COALESCE(array_agg(c.oid ORDER BY c.relname), ARRAY[]::oid[])
      INTO v_leaf_batch
    FROM pg_catalog.pg_class AS c
    WHERE c.oid = ANY(v_remaining)
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint AS con
        WHERE con.contype = 'f'
          AND con.confrelid = c.oid
          AND con.conrelid <> c.oid
          AND con.conrelid = ANY(v_remaining)
      );

    IF cardinality(v_leaf_batch) = 0 THEN
      SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
        INTO v_remaining_names
      FROM pg_catalog.pg_class AS c
      WHERE c.oid = ANY(v_remaining);

      PERFORM pg_catalog.set_config('app_bootstrap.hard_delete_workspace_id', '', true);
      RAISE EXCEPTION 'Detected cyclic foreign-key dependency among workspace tables: %', v_remaining_names
        USING ERRCODE = '23503';
    END IF;

    FOREACH v_relid IN ARRAY v_leaf_batch LOOP
      PERFORM app_bootstrap._delete_table_rows_handling_self_fks(
        v_relid,
        p_workspace_id,
        NULL
      );
    END LOOP;

    SELECT COALESCE(array_agg(x), ARRAY[]::oid[])
      INTO v_remaining
    FROM unnest(v_remaining) AS x
    WHERE NOT (x = ANY(v_leaf_batch));
  END LOOP;

  DELETE FROM public.workspaces WHERE id = p_workspace_id;

  PERFORM pg_catalog.set_config('app_bootstrap.hard_delete_workspace_id', '', true);

  RETURN QUERY SELECT true, v_storage_keys;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.hard_delete_workspace(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.hard_delete_workspace(uuid)
  TO tresorium_bootstrap;

-- Internal helper (C1): assigns a successor entitlement when a departing billing owner
-- leaves behind a surviving workspace with a non-entitled successor, without ever
-- multiplying 1 occupied registration slot into 2+ slots above max_accounts.
CREATE FUNCTION app_bootstrap._assign_successor_entitlement(
  p_departing_user_id uuid,
  p_successor_user_id uuid
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_departing_ent public.account_entitlements%ROWTYPE;
  v_next_consent public.account_consents%ROWTYPE;
  v_has_next_consent boolean := false;
  v_settings public.operator_runtime_settings%ROWTYPE;
  v_has_settings boolean := false;
  v_slot_already_reused boolean := false;
  v_used_excluding_departing bigint := 0;
  v_grant_full_slot boolean := false;
  v_grace_until timestamptz;
BEGIN
  IF p_departing_user_id IS NULL OR p_successor_user_id IS NULL THEN
    RETURN;
  END IF;

  SELECT *
    INTO v_departing_ent
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = p_departing_user_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.account_entitlements AS ae
    WHERE ae.owner_user_id = p_successor_user_id
  ) THEN
    RETURN;
  END IF;

  SELECT *
    INTO v_next_consent
  FROM public.account_consents AS ac
  WHERE ac.user_id = p_successor_user_id;
  v_has_next_consent := FOUND;

  v_slot_already_reused :=
    (pg_catalog.current_setting('app_bootstrap.departing_slot_reused_user_id', true) = p_departing_user_id::text);

  IF v_departing_ent.plan_code <> 'succession_grace' THEN
    IF NOT v_slot_already_reused THEN
      -- 1-for-1 reuse of the departing owner's occupied slot (net slot change = 0)
      v_grant_full_slot := true;
    ELSE
      SELECT *
        INTO v_settings
      FROM public.operator_runtime_settings AS s
      WHERE s.id = 1;
      v_has_settings := FOUND;

      SELECT COUNT(*)::bigint
        INTO v_used_excluding_departing
      FROM public.account_entitlements AS ae
      WHERE ae.plan_code <> 'succession_grace'
        AND ae.owner_user_id <> p_departing_user_id;

      IF NOT v_has_settings
         OR v_settings.max_accounts IS NULL
         OR v_used_excluding_departing < v_settings.max_accounts THEN
        v_grant_full_slot := true;
      END IF;
    END IF;
  END IF;

  IF v_grant_full_slot THEN
    INSERT INTO public.account_entitlements (
      owner_user_id,
      plan_code,
      status,
      revision,
      expires_at,
      grace_until,
      max_owned_workspaces,
      max_members_per_workspace,
      max_connections,
      max_storage_bytes,
      signup_locale,
      terms_version,
      terms_accepted_at,
      updates_opt_in,
      updates_opt_in_at,
      expiry_notice_14d_sent_at,
      purge_notice_30d_sent_at,
      purge_notice_7d_sent_at,
      updated_at
    )
    VALUES (
      p_successor_user_id,
      v_departing_ent.plan_code,
      v_departing_ent.status,
      v_departing_ent.revision,
      v_departing_ent.expires_at,
      v_departing_ent.grace_until,
      v_departing_ent.max_owned_workspaces,
      v_departing_ent.max_members_per_workspace,
      v_departing_ent.max_connections,
      v_departing_ent.max_storage_bytes,
      CASE WHEN v_has_next_consent THEN v_next_consent.signup_locale ELSE NULL END,
      CASE WHEN v_has_next_consent THEN v_next_consent.terms_version ELSE NULL END,
      CASE WHEN v_has_next_consent THEN v_next_consent.terms_accepted_at ELSE NULL END,
      CASE WHEN v_has_next_consent THEN COALESCE(v_next_consent.updates_opt_in, false) ELSE false END,
      CASE WHEN v_has_next_consent THEN v_next_consent.updates_opt_in_at ELSE NULL END,
      v_departing_ent.expiry_notice_14d_sent_at,
      v_departing_ent.purge_notice_30d_sent_at,
      v_departing_ent.purge_notice_7d_sent_at,
      now()
    )
    ON CONFLICT (owner_user_id) DO NOTHING;

    IF NOT v_slot_already_reused THEN
      PERFORM pg_catalog.set_config(
        'app_bootstrap.departing_slot_reused_user_id',
        p_departing_user_id::text,
        true
      );
    END IF;
  ELSE
    -- Registration cap is full (or departing grant was already succession_grace):
    -- grant a 60-day read-only export grace entitlement excluded from used_accounts
    -- so GDPR deletion never blocks and surviving household members keep ZIP export access.
    v_grace_until := GREATEST(
      COALESCE(v_departing_ent.grace_until, now() + interval '60 days'),
      now() + interval '60 days'
    );

    INSERT INTO public.account_entitlements (
      owner_user_id,
      plan_code,
      status,
      revision,
      expires_at,
      grace_until,
      max_owned_workspaces,
      max_members_per_workspace,
      max_connections,
      max_storage_bytes,
      signup_locale,
      terms_version,
      terms_accepted_at,
      updates_opt_in,
      updates_opt_in_at,
      updated_at
    )
    VALUES (
      p_successor_user_id,
      'succession_grace',
      'expired',
      0,
      now(),
      v_grace_until,
      1,
      v_departing_ent.max_members_per_workspace,
      v_departing_ent.max_connections,
      v_departing_ent.max_storage_bytes,
      CASE WHEN v_has_next_consent THEN v_next_consent.signup_locale ELSE NULL END,
      CASE WHEN v_has_next_consent THEN v_next_consent.terms_version ELSE NULL END,
      CASE WHEN v_has_next_consent THEN v_next_consent.terms_accepted_at ELSE NULL END,
      CASE WHEN v_has_next_consent THEN COALESCE(v_next_consent.updates_opt_in, false) ELSE false END,
      CASE WHEN v_has_next_consent THEN v_next_consent.updates_opt_in_at ELSE NULL END,
      now()
    )
    ON CONFLICT (owner_user_id) DO NOTHING;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap._assign_successor_entitlement(uuid, uuid)
  FROM PUBLIC, tresorium_bootstrap, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;

-- Hard-deletes a single departing member's private scope data, encrypted document
-- records, UI preferences, and membership inside a shared workspace while leaving
-- shared household data and all other members 100% intact.
CREATE FUNCTION app_bootstrap.hard_delete_member_private_data(
  p_workspace_id uuid,
  p_user_id uuid
)
RETURNS TABLE (
  membership_removed boolean,
  membership_revoked boolean,
  storage_keys text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_private_scope_id uuid;
  v_storage_keys text[] := ARRAY[]::text[];
  v_remaining oid[] := ARRAY[]::oid[];
  v_leaf_batch oid[] := ARRAY[]::oid[];
  v_relid oid;
  v_remaining_names text;
  v_current_billing_owner uuid;
  v_next_owner_id uuid;
  v_departing_ent public.account_entitlements%ROWTYPE;
  v_has_departing_ent boolean := false;
  v_next_consent public.account_consents%ROWTYPE;
  v_has_next_consent boolean := false;
  v_has_shared_member_refs boolean := false;
  v_removed integer := 0;
  v_revoked integer := 0;
BEGIN
  IF p_workspace_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'workspace_id and user_id must not be null' USING ERRCODE = '22004';
  END IF;

  SELECT w.billing_owner_user_id
    INTO v_current_billing_owner
  FROM public.workspaces AS w
  WHERE w.id = p_workspace_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, ARRAY[]::text[];
    RETURN;
  END IF;

  SELECT s.id
    INTO v_private_scope_id
  FROM public.scopes AS s
  WHERE s.workspace_id = p_workspace_id
    AND s.owner_user_id = p_user_id
    AND s.visibility = 'private'
  FOR UPDATE;

  PERFORM pg_catalog.set_config(
    'app_bootstrap.hard_delete_workspace_id',
    p_workspace_id::text,
    true
  );

  IF v_private_scope_id IS NOT NULL THEN
    -- Collect encrypted document storage_keys from the member's private scope BEFORE deletion
    SELECT COALESCE(
      array_agg(DISTINCT d.storage_key ORDER BY d.storage_key)
        FILTER (WHERE d.storage_key IS NOT NULL AND btrim(d.storage_key) <> ''),
      ARRAY[]::text[]
    )
      INTO v_storage_keys
    FROM public.documents AS d
    WHERE d.workspace_id = p_workspace_id
      AND d.scope_id = v_private_scope_id;

    -- Remove any cross-scope basket_items pointing into the departing member's private receipt_items
    DELETE FROM public.basket_items
    WHERE workspace_id = p_workspace_id
      AND receipt_item_scope_id = v_private_scope_id;

    -- Pre-delete business_cost_allocations in this private scope
    DELETE FROM public.business_cost_allocations
    WHERE workspace_id = p_workspace_id
      AND scope_id = v_private_scope_id;

    -- Discover EVERY public table containing both workspace_id and scope_id columns
    -- (excluding immutable audit tables and scopes itself)
    SELECT COALESCE(array_agg(c.oid ORDER BY c.relname), ARRAY[]::oid[])
      INTO v_remaining
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relispartition
      AND c.relname NOT IN ('audit_events', 'audit_checkpoints', 'scopes')
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = c.oid AND a.attname = 'workspace_id'
          AND a.attnum > 0 AND NOT a.attisdropped
      )
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = c.oid AND a.attname = 'scope_id'
          AND a.attnum > 0 AND NOT a.attisdropped
      );

    WHILE cardinality(v_remaining) > 0 LOOP
      SELECT COALESCE(array_agg(c.oid ORDER BY c.relname), ARRAY[]::oid[])
        INTO v_leaf_batch
      FROM pg_catalog.pg_class AS c
      WHERE c.oid = ANY(v_remaining)
        AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_constraint AS con
          WHERE con.contype = 'f'
            AND con.confrelid = c.oid
            AND con.conrelid <> c.oid
            AND con.conrelid = ANY(v_remaining)
        );

      IF cardinality(v_leaf_batch) = 0 THEN
        SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
          INTO v_remaining_names
        FROM pg_catalog.pg_class AS c
        WHERE c.oid = ANY(v_remaining);

        PERFORM pg_catalog.set_config('app_bootstrap.hard_delete_workspace_id', '', true);
        RAISE EXCEPTION 'Detected cyclic foreign-key dependency among scope tables: %', v_remaining_names
          USING ERRCODE = '23503';
      END IF;

      FOREACH v_relid IN ARRAY v_leaf_batch LOOP
        PERFORM app_bootstrap._delete_table_rows_handling_self_fks(
          v_relid,
          p_workspace_id,
          v_private_scope_id
        );
      END LOOP;

      SELECT COALESCE(array_agg(x), ARRAY[]::oid[])
        INTO v_remaining
      FROM unnest(v_remaining) AS x
      WHERE NOT (x = ANY(v_leaf_batch));
    END LOOP;

    DELETE FROM public.scopes
    WHERE workspace_id = p_workspace_id
      AND id = v_private_scope_id;
  END IF;

  -- Remove user-scoped preferences and idempotency keys in this workspace,
  -- and revoke any pending invites created by this departing member
  DELETE FROM public.user_ui_preferences
  WHERE workspace_id = p_workspace_id
    AND user_id = p_user_id;

  DELETE FROM public.idempotency_keys
  WHERE workspace_id = p_workspace_id
    AND actor_user_id = p_user_id;

  UPDATE public.workspace_invites AS wi
  SET revoked_at = now(),
      revoked_by_user_id = p_user_id,
      revoke_reason = 'member_deleted'
  WHERE wi.workspace_id = p_workspace_id
    AND wi.invited_by_user_id = p_user_id
    AND wi.accepted_at IS NULL
    AND wi.revoked_at IS NULL;

  -- If departing co-owner was billing_owner_user_id, reassign to surviving active owner
  -- (preferring an owner who already holds an account_entitlements row), and ensure the
  -- new billing owner inherits a valid entitlement row if they were invited-only so the
  -- surviving household never ends up with a broken billing-owner/entitlement state.
  IF v_current_billing_owner = p_user_id THEN
    SELECT m.user_id
      INTO v_next_owner_id
    FROM public.memberships AS m
    WHERE m.workspace_id = p_workspace_id
      AND m.user_id <> p_user_id
      AND m.role = 'owner'
      AND m.status = 'active'
    ORDER BY
      EXISTS (
        SELECT 1 FROM public.account_entitlements AS ae
        WHERE ae.owner_user_id = m.user_id
      ) DESC,
      m.created_at ASC,
      m.user_id ASC
    LIMIT 1;

    IF v_next_owner_id IS NOT NULL THEN
      PERFORM pg_catalog.set_config(
        'app_bootstrap.reassign_billing_owner_workspace_id',
        p_workspace_id::text,
        true
      );
      UPDATE public.workspaces
      SET billing_owner_user_id = v_next_owner_id
      WHERE id = p_workspace_id;
      PERFORM pg_catalog.set_config(
        'app_bootstrap.reassign_billing_owner_workspace_id',
        '',
        true
      );

      PERFORM app_bootstrap._assign_successor_entitlement(p_user_id, v_next_owner_id);
    END IF;
  END IF;

  -- Check if any surviving shared household rows reference memberships(workspace_id, user_id)
  SELECT (
    EXISTS (
      SELECT 1 FROM public.payment_methods AS pm
      WHERE pm.workspace_id = p_workspace_id AND pm.holder_user_id = p_user_id
    )
    OR EXISTS (
      SELECT 1 FROM public.oki_accounts AS oa
      WHERE oa.workspace_id = p_workspace_id AND oa.taxpayer_user_id = p_user_id
    )
    OR EXISTS (
      SELECT 1 FROM public.allowance_programs AS ap
      WHERE ap.workspace_id = p_workspace_id AND ap.guardian_id = p_user_id
    )
    OR EXISTS (
      SELECT 1 FROM public.allowance_guardians AS ag
      WHERE ag.workspace_id = p_workspace_id
        AND (ag.guardian_user_id = p_user_id OR ag.assigned_by_user_id = p_user_id)
    )
  ) INTO v_has_shared_member_refs;

  IF v_has_shared_member_refs THEN
    UPDATE public.memberships
    SET status = 'revoked',
        epoch = epoch + 1,
        updated_at = now()
    WHERE workspace_id = p_workspace_id
      AND user_id = p_user_id;
    GET DIAGNOSTICS v_revoked = ROW_COUNT;
  ELSE
    DELETE FROM public.memberships
    WHERE workspace_id = p_workspace_id
      AND user_id = p_user_id;
    GET DIAGNOSTICS v_removed = ROW_COUNT;
  END IF;

  PERFORM pg_catalog.set_config('app_bootstrap.hard_delete_workspace_id', '', true);

  RETURN QUERY SELECT (v_removed > 0), (v_revoked > 0), v_storage_keys;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.hard_delete_member_private_data(uuid, uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.hard_delete_member_private_data(uuid, uuid)
  TO tresorium_bootstrap;

-- Atomic self-service GDPR account deletion.
-- Refuses with status='ownership_transfer_required' (and modifies ZERO rows) if the
-- caller is the sole active owner of any workspace with another active member.
CREATE FUNCTION app_bootstrap.hard_delete_self_account(
  p_user_id uuid
)
RETURNS TABLE (
  status text,
  blocking_workspace_ids uuid[],
  deleted_workspace_ids uuid[],
  departed_workspace_ids uuid[],
  storage_keys text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_blocking_ws_ids uuid[] := ARRAY[]::uuid[];
  v_depart_ws_ids uuid[] := ARRAY[]::uuid[];
  v_delete_ws_ids uuid[] := ARRAY[]::uuid[];
  v_deleted_ws_ids uuid[] := ARRAY[]::uuid[];
  v_departed_ws_ids uuid[] := ARRAY[]::uuid[];
  v_all_storage_keys text[] := ARRAY[]::text[];
  v_ws_id uuid;
  v_del_result record;
  v_dep_result record;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be null' USING ERRCODE = '22004';
  END IF;

  -- Global lock order: registration_cap -> account_lifecycle -> auth."user" FOR UPDATE -> workspaces ORDER BY id ASC -> account_entitlements
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tresorium_registration_cap')
  );
  PERFORM pg_catalog.set_config(
    'app_bootstrap.departing_slot_reused_user_id',
    '',
    true
  );
  PERFORM app_bootstrap.lock_account_lifecycle(p_user_id);

  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT 'not_found'::text, ARRAY[]::uuid[], ARRAY[]::uuid[], ARRAY[]::uuid[], ARRAY[]::text[];
    RETURN;
  END IF;

  -- Lock all related workspaces in deterministic id ASC order to prevent races
  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.personal_owner_user_id = p_user_id
     OR w.billing_owner_user_id = p_user_id
     OR EXISTS (
       SELECT 1 FROM public.memberships AS m
       WHERE m.workspace_id = w.id AND m.user_id = p_user_id
     )
  ORDER BY w.id ASC
  FOR UPDATE;

  PERFORM 1
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = p_user_id
  FOR UPDATE;

  -- Check sole-owner shared workspace invariant
  SELECT COALESCE(array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_blocking_ws_ids
  FROM public.workspaces AS w
  WHERE EXISTS (
      SELECT 1 FROM public.memberships AS m_self
      WHERE m_self.workspace_id = w.id
        AND m_self.user_id = p_user_id
        AND m_self.role = 'owner'
        AND m_self.status = 'active'
    )
    AND EXISTS (
      SELECT 1 FROM public.memberships AS m_other
      WHERE m_other.workspace_id = w.id
        AND m_other.user_id <> p_user_id
        AND m_other.status = 'active'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.memberships AS m_co_owner
      WHERE m_co_owner.workspace_id = w.id
        AND m_co_owner.user_id <> p_user_id
        AND m_co_owner.role = 'owner'
        AND m_co_owner.status = 'active'
    );

  IF cardinality(v_blocking_ws_ids) > 0 THEN
    RETURN QUERY
    SELECT
      'ownership_transfer_required'::text,
      v_blocking_ws_ids,
      ARRAY[]::uuid[],
      ARRAY[]::uuid[],
      ARRAY[]::text[];
    RETURN;
  END IF;

  -- Shared workspaces with other active members -> depart & purge private data only
  SELECT COALESCE(array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_depart_ws_ids
  FROM public.workspaces AS w
  WHERE EXISTS (
      SELECT 1 FROM public.memberships AS m_self
      WHERE m_self.workspace_id = w.id
        AND m_self.user_id = p_user_id
    )
    AND EXISTS (
      SELECT 1 FROM public.memberships AS m_other
      WHERE m_other.workspace_id = w.id
        AND m_other.user_id <> p_user_id
        AND m_other.status = 'active'
    );

  -- Solo / owned workspaces with zero other active members -> hard-delete completely
  SELECT COALESCE(array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_delete_ws_ids
  FROM public.workspaces AS w
  WHERE NOT (w.id = ANY(v_depart_ws_ids))
    AND (
      w.personal_owner_user_id = p_user_id
      OR w.billing_owner_user_id = p_user_id
      OR EXISTS (
        SELECT 1 FROM public.memberships AS m_self
        WHERE m_self.workspace_id = w.id
          AND m_self.user_id = p_user_id
          AND m_self.status = 'active'
      )
    );

  FOREACH v_ws_id IN ARRAY v_depart_ws_ids LOOP
    SELECT * INTO v_dep_result
    FROM app_bootstrap.hard_delete_member_private_data(v_ws_id, p_user_id);

    v_departed_ws_ids := array_append(v_departed_ws_ids, v_ws_id);
    IF v_dep_result.storage_keys IS NOT NULL AND cardinality(v_dep_result.storage_keys) > 0 THEN
      v_all_storage_keys := v_all_storage_keys || v_dep_result.storage_keys;
    END IF;
  END LOOP;

  FOREACH v_ws_id IN ARRAY v_delete_ws_ids LOOP
    SELECT * INTO v_del_result
    FROM app_bootstrap.hard_delete_workspace(v_ws_id);

    IF v_del_result.deleted THEN
      v_deleted_ws_ids := array_append(v_deleted_ws_ids, v_ws_id);
    END IF;
    IF v_del_result.storage_keys IS NOT NULL AND cardinality(v_del_result.storage_keys) > 0 THEN
      v_all_storage_keys := v_all_storage_keys || v_del_result.storage_keys;
    END IF;
  END LOOP;

  -- Delete account-level metadata & auth user (entitlement_hook_events & audit_events untouched)
  DELETE FROM public.account_entitlements WHERE owner_user_id = p_user_id;
  DELETE FROM public.pending_signup_metadata WHERE user_id = p_user_id;
  PERFORM app_bootstrap._hard_delete_auth_user(p_user_id);

  -- Deduplicate storage keys deterministically and enqueue durably BEFORE commit (I4)
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::text[])
    INTO v_all_storage_keys
  FROM unnest(v_all_storage_keys) AS k
  WHERE k IS NOT NULL AND btrim(k) <> '';

  IF cardinality(v_all_storage_keys) > 0 THEN
    INSERT INTO public.pending_storage_deletes (storage_key)
    SELECT k FROM unnest(v_all_storage_keys) AS k;
  END IF;

  RETURN QUERY
  SELECT
    'deleted'::text,
    ARRAY[]::uuid[],
    v_deleted_ws_ids,
    v_departed_ws_ids,
    v_all_storage_keys;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.hard_delete_self_account(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.hard_delete_self_account(uuid)
  TO tresorium_bootstrap;

-- Atomic operator GDPR hard-deletion.
-- Hard-deletes all workspaces owned by p_owner_user_id, removes private data in any
-- other workspaces where p_owner_user_id was a member, deletes p_owner_user_id's
-- account_entitlements and auth."user" plus any orphaned members of deleted workspaces
-- who hold zero remaining memberships/workspaces/entitlements elsewhere, while keeping
-- public.entitlement_hook_events tombstones and public.audit_events hash chain intact.
CREATE FUNCTION app_bootstrap.hard_delete_operator_account(
  p_owner_user_id uuid
)
RETURNS TABLE (
  status text,
  deleted_workspace_ids uuid[],
  departed_workspace_ids uuid[],
  deleted_user_ids uuid[],
  storage_keys text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_exists boolean := false;
  v_owned_ws_ids uuid[] := ARRAY[]::uuid[];
  v_depart_ws_ids uuid[] := ARRAY[]::uuid[];
  v_candidate_orphan_ids uuid[] := ARRAY[]::uuid[];
  v_deleted_ws_ids uuid[] := ARRAY[]::uuid[];
  v_departed_ws_ids uuid[] := ARRAY[]::uuid[];
  v_deleted_user_ids uuid[] := ARRAY[]::uuid[];
  v_all_storage_keys text[] := ARRAY[]::text[];
  v_ws_id uuid;
  v_member_id uuid;
  v_del_result record;
  v_dep_result record;
  v_owner_deleted boolean := false;
  v_member_deleted boolean := false;
  v_has_other_active_member boolean := false;
  v_has_other_active_owner boolean := false;
  v_promote_user_id uuid;
  v_ws_billing_owner uuid;
  v_departing_ent public.account_entitlements%ROWTYPE;
  v_has_departing_ent boolean := false;
  v_promote_consent public.account_consents%ROWTYPE;
  v_has_promote_consent boolean := false;
  v_extra_orphans uuid[] := ARRAY[]::uuid[];
BEGIN
  IF p_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'owner_user_id must not be null' USING ERRCODE = '22004';
  END IF;

  -- Global lock order BEFORE v_exists: registration_cap -> account_lifecycle -> auth."user" FOR UPDATE -> workspaces -> account_entitlements
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tresorium_registration_cap')
  );
  PERFORM pg_catalog.set_config(
    'app_bootstrap.departing_slot_reused_user_id',
    '',
    true
  );
  PERFORM app_bootstrap.lock_account_lifecycle(p_owner_user_id);

  PERFORM 1
  FROM auth."user" AS u
  WHERE u.id = p_owner_user_id
  FOR UPDATE;

  SELECT (
    EXISTS (SELECT 1 FROM auth."user" AS u WHERE u.id = p_owner_user_id)
    OR EXISTS (SELECT 1 FROM public.account_entitlements AS ae WHERE ae.owner_user_id = p_owner_user_id)
    OR EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.billing_owner_user_id = p_owner_user_id
         OR w.personal_owner_user_id = p_owner_user_id
    )
  ) INTO v_exists;

  IF NOT v_exists THEN
    RETURN QUERY
    SELECT 'not_found'::text, ARRAY[]::uuid[], ARRAY[]::uuid[], ARRAY[]::uuid[], ARRAY[]::text[];
    RETURN;
  END IF;

  -- Lock all related workspaces in deterministic id ASC order
  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.personal_owner_user_id = p_owner_user_id
     OR w.billing_owner_user_id = p_owner_user_id
     OR EXISTS (
       SELECT 1 FROM public.memberships AS m
       WHERE m.workspace_id = w.id AND m.user_id = p_owner_user_id
     )
  ORDER BY w.id ASC
  FOR UPDATE;

  SELECT *
    INTO v_departing_ent
  FROM public.account_entitlements AS ae
  WHERE ae.owner_user_id = p_owner_user_id
  FOR UPDATE;
  v_has_departing_ent := FOUND;

  SELECT COALESCE(array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_owned_ws_ids
  FROM public.workspaces AS w
  WHERE w.billing_owner_user_id = p_owner_user_id
     OR w.personal_owner_user_id = p_owner_user_id;

  -- Capture members of workspaces about to be hard-deleted BEFORE deleting them
  IF cardinality(v_owned_ws_ids) > 0 THEN
    SELECT COALESCE(array_agg(DISTINCT m.user_id ORDER BY m.user_id), ARRAY[]::uuid[])
      INTO v_candidate_orphan_ids
    FROM public.memberships AS m
    WHERE m.workspace_id = ANY(v_owned_ws_ids)
      AND m.user_id <> p_owner_user_id;
  END IF;

  -- Hard-delete all owned workspaces
  FOREACH v_ws_id IN ARRAY v_owned_ws_ids LOOP
    SELECT * INTO v_del_result
    FROM app_bootstrap.hard_delete_workspace(v_ws_id);

    IF v_del_result.deleted THEN
      v_deleted_ws_ids := array_append(v_deleted_ws_ids, v_ws_id);
    END IF;
    IF v_del_result.storage_keys IS NOT NULL AND cardinality(v_del_result.storage_keys) > 0 THEN
      v_all_storage_keys := v_all_storage_keys || v_del_result.storage_keys;
    END IF;
  END LOOP;

  -- Depart any remaining workspaces where p_owner_user_id was a non-billing member,
  -- guaranteeing no surviving workspace is ever stranded with zero active owners
  -- (or zero active members)
  SELECT COALESCE(array_agg(DISTINCT m.workspace_id ORDER BY m.workspace_id), ARRAY[]::uuid[])
    INTO v_depart_ws_ids
  FROM public.memberships AS m
  WHERE m.user_id = p_owner_user_id;

  FOREACH v_ws_id IN ARRAY v_depart_ws_ids LOOP
    SELECT EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = v_ws_id
        AND m.user_id <> p_owner_user_id
        AND m.status = 'active'
    ) INTO v_has_other_active_member;

    IF NOT v_has_other_active_member THEN
      -- Capture any remaining inactive/revoked members before hard-deleting this stranded workspace
      SELECT COALESCE(array_agg(DISTINCT m.user_id ORDER BY m.user_id), ARRAY[]::uuid[])
        INTO v_extra_orphans
      FROM public.memberships AS m
      WHERE m.workspace_id = v_ws_id
        AND m.user_id <> p_owner_user_id;

      IF cardinality(v_extra_orphans) > 0 THEN
        SELECT COALESCE(array_agg(DISTINCT u ORDER BY u), ARRAY[]::uuid[])
          INTO v_candidate_orphan_ids
        FROM unnest(v_candidate_orphan_ids || v_extra_orphans) AS u;
      END IF;

      SELECT * INTO v_del_result
      FROM app_bootstrap.hard_delete_workspace(v_ws_id);

      IF v_del_result.deleted THEN
        v_deleted_ws_ids := array_append(v_deleted_ws_ids, v_ws_id);
      END IF;
      IF v_del_result.storage_keys IS NOT NULL AND cardinality(v_del_result.storage_keys) > 0 THEN
        v_all_storage_keys := v_all_storage_keys || v_del_result.storage_keys;
      END IF;
    ELSE
      SELECT EXISTS (
        SELECT 1
        FROM public.memberships AS m
        WHERE m.workspace_id = v_ws_id
          AND m.user_id <> p_owner_user_id
          AND m.role = 'owner'
          AND m.status = 'active'
      ) INTO v_has_other_active_owner;

      IF NOT v_has_other_active_owner THEN
        -- Promote active billing owner if active, else earliest active member (preferring 'member' over 'viewer')
        SELECT m.user_id
          INTO v_promote_user_id
        FROM public.memberships AS m
        JOIN public.workspaces AS w ON w.id = m.workspace_id
        WHERE m.workspace_id = v_ws_id
          AND m.user_id <> p_owner_user_id
          AND m.status = 'active'
        ORDER BY
          COALESCE(m.user_id = w.billing_owner_user_id, false) DESC,
          (m.role = 'member') DESC,
          m.created_at ASC,
          m.user_id ASC
        LIMIT 1;

        IF v_promote_user_id IS NOT NULL THEN
          UPDATE public.memberships
          SET role = 'owner',
              epoch = epoch + 1,
              updated_at = now()
          WHERE workspace_id = v_ws_id
            AND user_id = v_promote_user_id;

          -- Ensure surviving workspace has a valid billing owner with entitlement if billing_owner was missing/deleted
          SELECT w.billing_owner_user_id
            INTO v_ws_billing_owner
          FROM public.workspaces AS w
          WHERE w.id = v_ws_id;

          IF v_ws_billing_owner IS NULL
             OR v_ws_billing_owner = p_owner_user_id
             OR NOT EXISTS (SELECT 1 FROM auth."user" AS u WHERE u.id = v_ws_billing_owner) THEN
            PERFORM pg_catalog.set_config(
              'app_bootstrap.reassign_billing_owner_workspace_id',
              v_ws_id::text,
              true
            );
            UPDATE public.workspaces
            SET billing_owner_user_id = v_promote_user_id
            WHERE id = v_ws_id;
            PERFORM pg_catalog.set_config(
              'app_bootstrap.reassign_billing_owner_workspace_id',
              '',
              true
            );

            PERFORM app_bootstrap._assign_successor_entitlement(
              p_owner_user_id,
              v_promote_user_id
            );
          END IF;
        END IF;
      END IF;

      SELECT * INTO v_dep_result
      FROM app_bootstrap.hard_delete_member_private_data(v_ws_id, p_owner_user_id);

      v_departed_ws_ids := array_append(v_departed_ws_ids, v_ws_id);
      IF v_dep_result.storage_keys IS NOT NULL AND cardinality(v_dep_result.storage_keys) > 0 THEN
        v_all_storage_keys := v_all_storage_keys || v_dep_result.storage_keys;
      END IF;
    END IF;
  END LOOP;

  -- Delete owner's entitlement & pending metadata & auth user (entitlement_hook_events preserved!)
  DELETE FROM public.account_entitlements WHERE owner_user_id = p_owner_user_id;
  DELETE FROM public.pending_signup_metadata WHERE user_id = p_owner_user_id;
  v_owner_deleted := app_bootstrap._hard_delete_auth_user(p_owner_user_id);
  IF v_owner_deleted THEN
    v_deleted_user_ids := array_append(v_deleted_user_ids, p_owner_user_id);
  END IF;

  -- Delete truly orphaned members (zero remaining memberships, workspaces, or entitlements)
  -- Serialize each candidate under lock_account_lifecycle + auth."user" FOR UPDATE in uid ASC order
  FOREACH v_member_id IN ARRAY v_candidate_orphan_ids LOOP
    PERFORM app_bootstrap.lock_account_lifecycle(v_member_id);

    PERFORM 1
    FROM auth."user" AS u
    WHERE u.id = v_member_id
    FOR UPDATE;

    IF FOUND
       AND NOT EXISTS (
         SELECT 1 FROM public.memberships AS m WHERE m.user_id = v_member_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.workspaces AS w
         WHERE w.personal_owner_user_id = v_member_id
            OR w.billing_owner_user_id = v_member_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.account_entitlements AS ae
         WHERE ae.owner_user_id = v_member_id
       ) THEN
      DELETE FROM public.pending_signup_metadata WHERE user_id = v_member_id;
      DELETE FROM public.account_consents WHERE user_id = v_member_id;
      v_member_deleted := app_bootstrap._hard_delete_auth_user(v_member_id);
      IF v_member_deleted THEN
        v_deleted_user_ids := array_append(v_deleted_user_ids, v_member_id);
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::text[])
    INTO v_all_storage_keys
  FROM unnest(v_all_storage_keys) AS k
  WHERE k IS NOT NULL AND btrim(k) <> '';

  IF cardinality(v_all_storage_keys) > 0 THEN
    INSERT INTO public.pending_storage_deletes (storage_key)
    SELECT k FROM unnest(v_all_storage_keys) AS k;
  END IF;

  RETURN QUERY
  SELECT
    'deleted'::text,
    v_deleted_ws_ids,
    v_departed_ws_ids,
    v_deleted_user_ids,
    v_all_storage_keys;
END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.hard_delete_operator_account(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.hard_delete_operator_account(uuid)
  TO tresorium_bootstrap;
