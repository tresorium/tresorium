-- 011_household.sql: Household workspaces, SHA-256 hashed 48h email-bound invitations,
-- epoch-enforced RLS context verification, and workspace-locked member role/revocation transitions.

-- 1. Optional human-readable workspace name (defaults to '' for existing personal workspaces)
ALTER TABLE public.workspaces
  ADD COLUMN name text NOT NULL DEFAULT ''
    CONSTRAINT workspaces_name_check CHECK (length(name) <= 120);

-- 2. Epoch-aware RLS context helpers in app_rls (fail-closed on malformed or stale app.epoch)
CREATE FUNCTION app_rls.ctx_epoch()
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.current_setting('app.epoch', true) ~ '^[1-9][0-9]*$'
    THEN pg_catalog.current_setting('app.epoch', true)::bigint
    ELSE NULL::bigint
  END;
$$;

CREATE OR REPLACE FUNCTION app_rls.verify_context(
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
    AND (
      NULLIF(pg_catalog.current_setting('app.epoch', true), '') IS NULL
      OR app_rls.ctx_epoch() IS NOT NULL
    )
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = app_rls.ctx_workspace_id()
        AND m.user_id = app_rls.ctx_user_id()
        AND m.status = 'active'
        AND m.role = app_rls.ctx_role()
        AND (
          app_rls.ctx_epoch() IS NULL
          OR m.epoch = app_rls.ctx_epoch()
        )
    );
$$;

REVOKE ALL ON FUNCTION app_rls.ctx_epoch()
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.ctx_epoch()
  TO tresorium_app, tresorium_worker;

REVOKE ALL ON FUNCTION app_rls.verify_context(text[])
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.verify_context(text[])
  TO tresorium_app, tresorium_worker;

-- Narrow pre-commit locking context check: takes FOR SHARE on public.memberships right
-- before COMMIT when expectedEpoch is enforced so concurrent change_member_role (which
-- takes FOR NO KEY UPDATE on workspaces and FOR UPDATE on memberships) cannot race the
-- check-to-commit window, without introducing any AB-BA deadlock against worker FK writes.
CREATE FUNCTION app_rls.lock_and_verify_context(
  p_allowed_roles text[] DEFAULT ARRAY['owner', 'member', 'viewer']
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_user_id uuid;
  v_role text;
  v_epoch bigint;
  v_matched integer;
BEGIN
  v_workspace_id := app_rls.ctx_workspace_id();
  v_user_id := app_rls.ctx_user_id();
  v_role := app_rls.ctx_role();
  v_epoch := app_rls.ctx_epoch();

  IF v_workspace_id IS NULL
     OR v_user_id IS NULL
     OR v_role IS NULL
     OR p_allowed_roles IS NULL
     OR NOT (v_role = ANY (p_allowed_roles)) THEN
    RETURN false;
  END IF;

  IF NULLIF(pg_catalog.current_setting('app.epoch', true), '') IS NOT NULL
     AND v_epoch IS NULL THEN
    RETURN false;
  END IF;

  SELECT 1
    INTO v_matched
  FROM public.memberships AS m
  WHERE m.workspace_id = v_workspace_id
    AND m.user_id = v_user_id
    AND m.status = 'active'
    AND m.role = v_role
    AND (v_epoch IS NULL OR m.epoch = v_epoch)
  FOR SHARE;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_and_verify_context(text[])
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.lock_and_verify_context(text[])
  TO tresorium_app, tresorium_worker;

-- 3. public.workspace_invites (SHA-256 token_hash only, 48h TTL, email-bound, single-use, ENABLE + FORCE RLS)
CREATE TABLE public.workspace_invites (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  invited_by_user_id uuid NOT NULL,
  email text NOT NULL
    CONSTRAINT workspace_invites_email_check CHECK (
      length(btrim(email)) BETWEEN 3 AND 320
      AND email = lower(btrim(email))
      AND position('@' IN email) > 1
    ),
  role text NOT NULL
    CONSTRAINT workspace_invites_role_check CHECK (role IN ('owner', 'member', 'viewer')),
  token_hash text NOT NULL
    CONSTRAINT workspace_invites_token_hash_unique UNIQUE
    CONSTRAINT workspace_invites_token_hash_hex_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz NULL,
  accepted_by_user_id uuid NULL,
  revoked_at timestamptz NULL,
  revoked_by_user_id uuid NULL,
  revoke_reason text NULL
    CONSTRAINT workspace_invites_revoke_reason_check CHECK (
      revoke_reason IS NULL OR length(btrim(revoke_reason)) BETWEEN 1 AND 128
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_invites_expires_after_created_check
    CHECK (expires_at > created_at),
  CONSTRAINT workspace_invites_exclusive_state_check
    CHECK (NOT (accepted_at IS NOT NULL AND revoked_at IS NOT NULL)),
  CONSTRAINT workspace_invites_accepted_consistency_check
    CHECK (
      (accepted_at IS NULL AND accepted_by_user_id IS NULL)
      OR (accepted_at IS NOT NULL AND accepted_by_user_id IS NOT NULL)
    ),
  CONSTRAINT workspace_invites_revoked_consistency_check
    CHECK (
      (revoked_at IS NULL AND revoked_by_user_id IS NULL AND revoke_reason IS NULL)
      OR (revoked_at IS NOT NULL)
    )
);

CREATE INDEX workspace_invites_ws_created_idx
  ON public.workspace_invites (workspace_id, created_at DESC, id DESC);

CREATE INDEX workspace_invites_ws_pending_idx
  ON public.workspace_invites (workspace_id, expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE INDEX workspace_invites_ws_inviter_pending_idx
  ON public.workspace_invites (workspace_id, invited_by_user_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE INDEX workspace_invites_ws_email_pending_idx
  ON public.workspace_invites (workspace_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE FUNCTION app_rls.enforce_workspace_invite_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.invited_by_user_id IS DISTINCT FROM OLD.invited_by_user_id
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'Workspace invite identity, recipient, role, token_hash, and TTL are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF OLD.accepted_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Finalized workspace invite cannot be modified'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_workspace_invite_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER workspace_invites_immutable_identity_trg
  BEFORE UPDATE ON public.workspace_invites
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_workspace_invite_immutability();

ALTER TABLE public.workspace_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_invites FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.workspace_invites
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT SELECT, INSERT, UPDATE ON TABLE public.workspace_invites
  TO tresorium_app, tresorium_worker;

CREATE POLICY workspace_invites_select_policy ON public.workspace_invites
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  );

CREATE POLICY workspace_invites_insert_policy ON public.workspace_invites
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND invited_by_user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
  );

CREATE POLICY workspace_invites_update_policy ON public.workspace_invites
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

-- 4. Narrow SECURITY DEFINER household lifecycle helpers in app_bootstrap (tresorium_bootstrap ONLY)

-- 4a. List all workspaces where p_user_id holds an active membership (for workspace switcher)
CREATE FUNCTION app_bootstrap.list_user_workspaces(
  p_user_id uuid
)
RETURNS TABLE (
  workspace_id uuid,
  kind text,
  name text,
  base_currency text,
  timezone text,
  country text,
  enabled_modules jsonb,
  role text,
  epoch bigint,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    w.id AS workspace_id,
    w.kind,
    w.name,
    w.base_currency,
    w.timezone,
    w.country,
    w.enabled_modules,
    m.role,
    m.epoch,
    w.created_at
  FROM public.memberships AS m
  JOIN public.workspaces AS w ON w.id = m.workspace_id
  WHERE m.user_id = p_user_id
    AND m.status = 'active'
  ORDER BY
    (w.personal_owner_user_id IS NOT DISTINCT FROM p_user_id) DESC,
    m.created_at ASC,
    w.id ASC;
$$;

-- 4b. Create a dedicated household workspace with owner membership + shared & private scopes
CREATE FUNCTION app_bootstrap.create_household_workspace(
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
    'household',
    v_name,
    NULL,
    v_currency,
    v_timezone,
    v_country,
    '["household"]'::jsonb,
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
    'household'::text,
    v_currency,
    v_timezone,
    v_country,
    '["household"]'::jsonb,
    v_created_at;
END;
$$;

-- 4c. Atomic single-use invite acceptance (workspace row locked first to avoid AB-BA deadlocks)
CREATE FUNCTION app_bootstrap.accept_workspace_invite(
  p_token_hash text,
  p_user_id uuid,
  p_user_email text,
  p_email_verified boolean
)
RETURNS TABLE (
  outcome text,
  workspace_id uuid,
  role text,
  epoch bigint,
  invite_id uuid,
  workspace_name text,
  workspace_kind text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_norm_email text;
  v_target_ws_id uuid;
  v_workspace RECORD;
  v_invite RECORD;
  v_existing RECORD;
  v_has_existing boolean := false;
  v_new_epoch bigint;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF p_email_verified IS NOT TRUE THEN
    RETURN QUERY SELECT 'email_not_verified'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  v_norm_email := lower(btrim(COALESCE(p_user_email, '')));
  IF length(v_norm_email) < 3 THEN
    RETURN QUERY SELECT 'email_mismatch'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Locate immutable workspace_id first so we always lock public.workspaces BEFORE child rows
  SELECT wi.workspace_id
    INTO v_target_ws_id
  FROM public.workspace_invites AS wi
  WHERE wi.token_hash = p_token_hash;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT w.id, w.kind, w.name, w.personal_owner_user_id
    INTO v_workspace
  FROM public.workspaces AS w
  WHERE w.id = v_target_ws_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_workspace.kind = 'personal' OR v_workspace.personal_owner_user_id IS NOT NULL THEN
    RETURN QUERY SELECT 'personal_workspace_forbidden'::text, v_workspace.id, NULL::text, NULL::bigint, NULL::uuid, v_workspace.name, v_workspace.kind;
    RETURN;
  END IF;

  SELECT wi.id, wi.workspace_id, wi.email, wi.role, wi.expires_at, wi.accepted_at, wi.revoked_at
    INTO v_invite
  FROM public.workspace_invites AS wi
  WHERE wi.token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_invite.accepted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'already_accepted'::text, v_invite.workspace_id, NULL::text, NULL::bigint, v_invite.id, v_workspace.name, v_workspace.kind;
    RETURN;
  END IF;

  IF v_invite.revoked_at IS NOT NULL THEN
    RETURN QUERY SELECT 'revoked'::text, v_invite.workspace_id, NULL::text, NULL::bigint, v_invite.id, v_workspace.name, v_workspace.kind;
    RETURN;
  END IF;

  IF v_invite.expires_at <= now() THEN
    RETURN QUERY SELECT 'expired'::text, v_invite.workspace_id, NULL::text, NULL::bigint, v_invite.id, v_workspace.name, v_workspace.kind;
    RETURN;
  END IF;

  IF v_invite.email IS DISTINCT FROM v_norm_email THEN
    RETURN QUERY SELECT 'email_mismatch'::text, v_invite.workspace_id, NULL::text, NULL::bigint, v_invite.id, v_workspace.name, v_workspace.kind;
    RETURN;
  END IF;

  -- Lock and inspect any existing membership BEFORE consuming the invite.
  -- Active members MUST transition roles exclusively via change_member_role
  -- (which enforces the last-owner invariant, PAT revocation, and role-change audit).
  SELECT m.role, m.status, m.epoch
    INTO v_existing
  FROM public.memberships AS m
  WHERE m.workspace_id = v_invite.workspace_id
    AND m.user_id = p_user_id
  FOR UPDATE;

  v_has_existing := FOUND;

  IF v_has_existing AND v_existing.status = 'active' THEN
    RETURN QUERY SELECT 'already_member'::text, v_invite.workspace_id, v_existing.role, v_existing.epoch, v_invite.id, v_workspace.name, v_workspace.kind;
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
    RETURN QUERY SELECT 'already_accepted'::text, v_invite.workspace_id, NULL::text, NULL::bigint, v_invite.id, v_workspace.name, v_workspace.kind;
    RETURN;
  END IF;

  IF NOT v_has_existing THEN
    INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
    VALUES (v_invite.workspace_id, p_user_id, v_invite.role, 'active', 1)
    RETURNING epoch INTO v_new_epoch;
  ELSE
    UPDATE public.memberships
    SET role = v_invite.role,
        status = 'active',
        epoch = epoch + 1,
        updated_at = now()
    WHERE workspace_id = v_invite.workspace_id
      AND user_id = p_user_id
    RETURNING epoch INTO v_new_epoch;
  END IF;

  -- Provision user's isolated private scope idempotently without touching any other scopes or DEKs
  INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
  VALUES (v_invite.workspace_id, p_user_id, 'private')
  ON CONFLICT (workspace_id, owner_user_id) WHERE visibility = 'private' DO NOTHING;

  RETURN QUERY
  SELECT
    'accepted'::text,
    v_invite.workspace_id,
    v_invite.role,
    v_new_epoch,
    v_invite.id,
    v_workspace.name,
    v_workspace.kind;
END;
$$;

-- 4d. Workspace-row-locked role change, removal, and voluntary leave (guarantees >= 1 active owner)
CREATE FUNCTION app_bootstrap.change_member_role(
  p_actor_user_id uuid,
  p_actor_expected_role text,
  p_workspace_id uuid,
  p_target_user_id uuid,
  p_new_role text,
  p_target_email text DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  previous_role text,
  new_role text,
  new_epoch bigint,
  revoked_invite_count integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_workspace RECORD;
  v_actor_role text;
  v_target RECORD;
  v_active_owner_count integer;
  v_new_epoch bigint;
  v_norm_target_email text;
  v_revoked_invites integer := 0;
BEGIN
  IF p_actor_user_id IS NULL
     OR p_workspace_id IS NULL
     OR p_target_user_id IS NULL
     OR p_actor_expected_role NOT IN ('owner', 'member', 'viewer')
     OR (p_new_role IS NOT NULL AND p_new_role NOT IN ('owner', 'member', 'viewer')) THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::text, NULL::text, NULL::bigint, 0::integer;
    RETURN;
  END IF;

  -- Lock parent workspace row FIRST (FOR NO KEY UPDATE serializes all concurrent leaves/demotions
  -- without conflicting with FOR KEY SHARE locks held by normal FK child writes)
  SELECT w.id, w.kind, w.personal_owner_user_id
    INTO v_workspace
  FROM public.workspaces AS w
  WHERE w.id = p_workspace_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::bigint, 0::integer;
    RETURN;
  END IF;

  -- Re-verify actor's live active membership AFTER acquiring the workspace lock
  SELECT m.role
    INTO v_actor_role
  FROM public.memberships AS m
  WHERE m.workspace_id = p_workspace_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active';

  IF NOT FOUND OR v_actor_role IS DISTINCT FROM p_actor_expected_role THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::text, NULL::text, NULL::bigint, 0::integer;
    RETURN;
  END IF;

  -- Non-owners may ONLY voluntarily leave themselves (p_new_role IS NULL and self-target)
  IF v_actor_role <> 'owner' THEN
    IF p_target_user_id IS DISTINCT FROM p_actor_user_id OR p_new_role IS NOT NULL THEN
      RETURN QUERY SELECT 'forbidden'::text, NULL::text, NULL::text, NULL::bigint, 0::integer;
      RETURN;
    END IF;
  END IF;

  SELECT m.role, m.status, m.epoch
    INTO v_target
  FROM public.memberships AS m
  WHERE m.workspace_id = p_workspace_id
    AND m.user_id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_target.status <> 'active' THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::bigint, 0::integer;
    RETURN;
  END IF;

  -- Personal workspace owner cannot be demoted or removed from their personal workspace
  IF v_workspace.personal_owner_user_id IS NOT NULL
     AND v_workspace.personal_owner_user_id = p_target_user_id
     AND (p_new_role IS NULL OR p_new_role <> 'owner') THEN
    RETURN QUERY SELECT 'last_owner_required'::text, v_target.role, v_target.role, v_target.epoch, 0::integer;
    RETURN;
  END IF;

  -- Guarantee at least one active owner ALWAYS remains in the workspace
  IF v_target.role = 'owner' AND (p_new_role IS NULL OR p_new_role <> 'owner') THEN
    SELECT COUNT(*)::integer
      INTO v_active_owner_count
    FROM public.memberships AS m
    WHERE m.workspace_id = p_workspace_id
      AND m.status = 'active'
      AND m.role = 'owner';

    IF v_active_owner_count <= 1 THEN
      RETURN QUERY SELECT 'last_owner_required'::text, v_target.role, v_target.role, v_target.epoch, 0::integer;
      RETURN;
    END IF;
  END IF;

  IF p_new_role IS NULL THEN
    UPDATE public.memberships
    SET status = 'revoked',
        epoch = epoch + 1,
        updated_at = now()
    WHERE workspace_id = p_workspace_id
      AND user_id = p_target_user_id
    RETURNING epoch INTO v_new_epoch;
  ELSE
    UPDATE public.memberships
    SET role = p_new_role,
        epoch = epoch + 1,
        updated_at = now()
    WHERE workspace_id = p_workspace_id
      AND user_id = p_target_user_id
    RETURNING epoch INTO v_new_epoch;
  END IF;

  v_norm_target_email := NULLIF(lower(btrim(COALESCE(p_target_email, ''))), '');

  -- Revoke pending invites created by or targeting the removed/role-changed member
  IF p_new_role IS NULL THEN
    UPDATE public.workspace_invites
    SET revoked_at = now(),
        revoked_by_user_id = p_actor_user_id,
        revoke_reason = CASE
          WHEN p_actor_user_id = p_target_user_id THEN 'member_left'
          ELSE 'member_removed'
        END
    WHERE workspace_id = p_workspace_id
      AND accepted_at IS NULL
      AND revoked_at IS NULL
      AND (
        invited_by_user_id = p_target_user_id
        OR (v_norm_target_email IS NOT NULL AND email = v_norm_target_email)
      );
    GET DIAGNOSTICS v_revoked_invites = ROW_COUNT;
  ELSE
    UPDATE public.workspace_invites
    SET revoked_at = now(),
        revoked_by_user_id = p_actor_user_id,
        revoke_reason = CASE
          WHEN v_target.role = 'owner'
               AND p_new_role <> 'owner'
               AND invited_by_user_id = p_target_user_id
            THEN 'inviter_demoted'
          ELSE 'member_role_changed'
        END
    WHERE workspace_id = p_workspace_id
      AND accepted_at IS NULL
      AND revoked_at IS NULL
      AND (
        (v_norm_target_email IS NOT NULL AND email = v_norm_target_email)
        OR (
          v_target.role = 'owner'
          AND p_new_role <> 'owner'
          AND invited_by_user_id = p_target_user_id
        )
      );
    GET DIAGNOSTICS v_revoked_invites = ROW_COUNT;
  END IF;

  RETURN QUERY
  SELECT
    'ok'::text,
    v_target.role,
    p_new_role,
    v_new_epoch,
    v_revoked_invites;
END;
$$;

-- 5. Least-privilege function grants on new app_bootstrap functions (tresorium_bootstrap ONLY)
REVOKE ALL ON FUNCTION app_bootstrap.list_user_workspaces(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.list_user_workspaces(uuid)
  TO tresorium_bootstrap;

REVOKE ALL ON FUNCTION app_bootstrap.create_household_workspace(uuid, text, text, text, text)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.create_household_workspace(uuid, text, text, text, text)
  TO tresorium_bootstrap;

REVOKE ALL ON FUNCTION app_bootstrap.accept_workspace_invite(text, uuid, text, boolean)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.accept_workspace_invite(text, uuid, text, boolean)
  TO tresorium_bootstrap;

REVOKE ALL ON FUNCTION app_bootstrap.change_member_role(uuid, text, uuid, uuid, text, text)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.change_member_role(uuid, text, uuid, uuid, text, text)
  TO tresorium_bootstrap;
