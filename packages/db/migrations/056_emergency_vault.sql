-- 056_emergency_vault.sql: M3v2-50 Emergency Vault controlled encrypted items
-- (`emergency_items`) and strictly private single-use export authorization grants
-- (`sensitive_export_grants`).
--
-- Security & Integrity invariants:
-- - `emergency_items` stores only DEK/KEK AES-256-GCM envelopes (`key_id,
--   dek_version, nonce, tag, ciphertext`) sealed under each row's own `id` and
--   scope (`private` or `shared`), restricted to §7.2 closed sections.
-- - `emergency_items` uses standard domain RLS (`apply_domain_table_policies`):
--   owner/member can read & write own `private` and workspace `shared` rows;
--   `viewer` has read-only access to `shared` only; even a workspace `owner`
--   sees 0 rows of another member's `private` items.
-- - `sensitive_export_grants` is strictly `visibility = 'private'` with
--   owner-only RLS (`owner`/`member` only), globally unique `nonce`, max 5 min
--   TTL bound at insert time, append + one-time `consumed_at` update only
--   (`DELETE` revoked from app/worker roles so consumed grants cannot be replayed).
-- - Both tables are excluded from standard portable ZIP exports (`EXPORT_EXCLUDED_TABLES`).

-- =============================================================================
-- 1. public.emergency_items
-- =============================================================================

CREATE TABLE public.emergency_items (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT emergency_items_visibility_check CHECK (visibility IN ('private', 'shared')),
  section text NOT NULL
    CONSTRAINT emergency_items_section_check CHECK (
      section IN (
        'banks',
        'brokers',
        'bonds',
        'crypto',
        'metals',
        'real_estate',
        'vehicles',
        'loans',
        'policies',
        'business',
        'instructions'
      )
    ),
  key_id uuid NOT NULL,
  dek_version integer NOT NULL
    CONSTRAINT emergency_items_dek_version_check CHECK (dek_version >= 1),
  nonce bytea NOT NULL
    CONSTRAINT emergency_items_nonce_check CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL
    CONSTRAINT emergency_items_tag_check CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL
    CONSTRAINT emergency_items_ciphertext_check CHECK (octet_length(ciphertext) >= 1),
  review_on date NULL,
  wealth_revision_watermark bigint NOT NULL DEFAULT 0
    CONSTRAINT emergency_items_wealth_watermark_check CHECK (wealth_revision_watermark >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT emergency_items_revision_check CHECK (revision >= 1),

  CONSTRAINT emergency_items_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT emergency_items_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT emergency_items_key_fk
    FOREIGN KEY (workspace_id, scope_id, key_id)
    REFERENCES public.key_versions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX emergency_items_scope_fk_idx
  ON public.emergency_items (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX emergency_items_scope_section_idx
  ON public.emergency_items (workspace_id, scope_id, section, id);

CREATE INDEX emergency_items_scope_review_idx
  ON public.emergency_items (workspace_id, scope_id, review_on)
  WHERE review_on IS NOT NULL;

CREATE INDEX emergency_items_key_fk_idx
  ON public.emergency_items (workspace_id, scope_id, key_id);

CREATE FUNCTION app_rls.enforce_emergency_item_immutability()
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
    RAISE EXCEPTION 'emergency_items identity, scope, visibility, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_emergency_item_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER emergency_items_immutable_trg
  BEFORE UPDATE ON public.emergency_items
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_emergency_item_immutability();

SELECT app_rls.apply_domain_table_policies('public.emergency_items'::regclass);
REVOKE ALL ON TABLE public.emergency_items
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.sensitive_export_grants (strictly private single-use export grants)
-- =============================================================================

CREATE TABLE public.sensitive_export_grants (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT sensitive_export_grants_visibility_check CHECK (visibility = 'private'),
  session_digest text NOT NULL
    CONSTRAINT sensitive_export_grants_session_digest_check CHECK (
      session_digest ~ '^[0-9a-f]{64}$'
    ),
  request_digest text NOT NULL
    CONSTRAINT sensitive_export_grants_request_digest_check CHECK (
      request_digest ~ '^[0-9a-f]{64}$'
    ),
  nonce text NOT NULL
    CONSTRAINT sensitive_export_grants_nonce_check CHECK (
      length(btrim(nonce)) BETWEEN 16 AND 128
      AND nonce = btrim(nonce)
    ),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT sensitive_export_grants_revision_check CHECK (revision >= 1),

  CONSTRAINT sensitive_export_grants_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT sensitive_export_grants_nonce_unique
    UNIQUE (nonce),
  CONSTRAINT sensitive_export_grants_expires_check CHECK (
    expires_at > created_at
    AND expires_at <= created_at + interval '5 minutes'
  ),
  CONSTRAINT sensitive_export_grants_consumed_check CHECK (
    consumed_at IS NULL OR consumed_at >= created_at
  ),
  CONSTRAINT sensitive_export_grants_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX sensitive_export_grants_scope_fk_idx
  ON public.sensitive_export_grants (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX sensitive_export_grants_lookup_idx
  ON public.sensitive_export_grants (workspace_id, scope_id, session_digest, request_digest, expires_at)
  WHERE consumed_at IS NULL;

CREATE FUNCTION app_rls.enforce_sensitive_export_grant_immutability()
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
     OR NEW.session_digest IS DISTINCT FROM OLD.session_digest
     OR NEW.request_digest IS DISTINCT FROM OLD.request_digest
     OR NEW.nonce IS DISTINCT FROM OLD.nonce
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'sensitive_export_grants identity, digests, nonce, expires_at, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF OLD.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'sensitive_export_grants cannot be modified after consumption'
      USING ERRCODE = '22023';
  END IF;
  IF NEW.consumed_at IS NULL THEN
    RAISE EXCEPTION 'sensitive_export_grants update must set consumed_at'
      USING ERRCODE = '23514', CONSTRAINT = 'sensitive_export_grants_consumed_check';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_sensitive_export_grant_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER sensitive_export_grants_immutable_trg
  BEFORE UPDATE ON public.sensitive_export_grants
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_sensitive_export_grant_immutability();

SELECT app_rls.apply_domain_table_policies('public.sensitive_export_grants'::regclass);
REVOKE ALL ON TABLE public.sensitive_export_grants
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.sensitive_export_grants;
DROP POLICY rls_insert ON public.sensitive_export_grants;
DROP POLICY rls_update ON public.sensitive_export_grants;
DROP POLICY rls_delete ON public.sensitive_export_grants;

CREATE POLICY rls_select ON public.sensitive_export_grants
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.sensitive_export_grants
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.sensitive_export_grants
  AS PERMISSIVE FOR UPDATE TO tresorium_app, tresorium_worker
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

-- Single-use grants are append + atomic consume only: forbid DELETE and limit UPDATE to consumed_at/revision
REVOKE DELETE, UPDATE ON TABLE public.sensitive_export_grants
  FROM tresorium_app, tresorium_worker;
GRANT UPDATE (consumed_at, revision) ON TABLE public.sensitive_export_grants
  TO tresorium_app, tresorium_worker;

-- Narrow SECURITY DEFINER helper that acquires a row-level FOR SHARE lock on
-- ONLY the caller's own active membership row inside the current transaction
-- and verifies exact expected epoch (works for both owner and member roles
-- without granting UPDATE on public.memberships to non-owners).
CREATE FUNCTION app_rls.lock_caller_membership_for_release(
  p_expected_epoch bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_epoch bigint;
BEGIN
  IF p_expected_epoch IS NULL OR p_expected_epoch < 1 THEN
    RETURN false;
  END IF;
  IF app_rls.ctx_workspace_id() IS NULL
     OR app_rls.ctx_user_id() IS NULL
     OR app_rls.ctx_role() IS NULL THEN
    RETURN false;
  END IF;

  SELECT m.epoch
  INTO v_epoch
  FROM public.memberships AS m
  WHERE m.workspace_id = app_rls.ctx_workspace_id()
    AND m.user_id = app_rls.ctx_user_id()
    AND m.status = 'active'
    AND m.role = app_rls.ctx_role()
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  RETURN v_epoch = p_expected_epoch;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_caller_membership_for_release(bigint)
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.lock_caller_membership_for_release(bigint)
  TO tresorium_app, tresorium_worker;
