-- 005_access.sql: Refresh token families & atomic rotation ledger, personal access tokens (PAT),
-- PostgreSQL rate-limit buckets, narrow default-workspace bootstrap resolver, and M1-07 idempotency registry.

-- 1. Refresh token families (one family per login/device session; reuse revokes the entire family)
CREATE TABLE auth.refresh_families (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth."user"(id) ON DELETE RESTRICT,
  session_id text NOT NULL
    CONSTRAINT auth_refresh_families_session_id_check CHECK (length(btrim(session_id)) > 0),
  user_agent text NULL
    CONSTRAINT auth_refresh_families_user_agent_length_check CHECK (
      user_agent IS NULL OR length(user_agent) <= 512
    ),
  ip_address text NULL
    CONSTRAINT auth_refresh_families_ip_address_length_check CHECK (
      ip_address IS NULL OR length(ip_address) <= 64
    ),
  revoked_at timestamptz NULL,
  revoke_reason text NULL
    CONSTRAINT auth_refresh_families_revoke_reason_length_check CHECK (
      revoke_reason IS NULL OR length(revoke_reason) <= 128
    ),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_refresh_families_user_id_idx
  ON auth.refresh_families (user_id, created_at DESC);

CREATE INDEX auth_refresh_families_session_id_idx
  ON auth.refresh_families (session_id);

-- 2. Single-use rotating refresh tokens (SHA-256 hex digest only; plaintext is never persisted)
CREATE TABLE auth.refresh_tokens (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES auth.refresh_families(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES auth."user"(id) ON DELETE RESTRICT,
  session_id text NOT NULL
    CONSTRAINT auth_refresh_tokens_session_id_check CHECK (length(btrim(session_id)) > 0),
  token_hash text NOT NULL
    CONSTRAINT auth_refresh_tokens_token_hash_unique UNIQUE
    CONSTRAINT auth_refresh_tokens_token_hash_hex_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz NULL,
  revoked_at timestamptz NULL,
  replaced_by_id uuid NULL REFERENCES auth.refresh_tokens(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_refresh_tokens_family_id_idx
  ON auth.refresh_tokens (family_id, created_at DESC);

CREATE INDEX auth_refresh_tokens_user_id_idx
  ON auth.refresh_tokens (user_id);

CREATE INDEX auth_refresh_tokens_session_id_idx
  ON auth.refresh_tokens (session_id);

CREATE INDEX auth_refresh_tokens_expires_at_idx
  ON auth.refresh_tokens (expires_at);

-- 3. Scoped Personal Access Tokens (PAT) — hashed at rest, workspace-bound, intersected with live role
CREATE TABLE auth.personal_access_tokens (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth."user"(id) ON DELETE RESTRICT,
  workspace_id uuid NOT NULL,
  name text NOT NULL
    CONSTRAINT auth_pat_name_check CHECK (length(btrim(name)) > 0 AND length(name) <= 128),
  token_prefix text NOT NULL
    CONSTRAINT auth_pat_prefix_check CHECK (length(btrim(token_prefix)) > 0 AND length(token_prefix) <= 32),
  token_hash text NOT NULL
    CONSTRAINT auth_pat_token_hash_unique UNIQUE
    CONSTRAINT auth_pat_token_hash_hex_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL
    CONSTRAINT auth_pat_scopes_non_empty CHECK (cardinality(scopes) > 0),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_pat_user_workspace_idx
  ON auth.personal_access_tokens (user_id, workspace_id, created_at DESC);

CREATE INDEX auth_pat_expires_at_idx
  ON auth.personal_access_tokens (expires_at);

-- 4. PostgreSQL-backed rate limiting buckets (per trusted-proxy IP and per account/user)
CREATE TABLE auth.rate_limits (
  bucket_key text PRIMARY KEY
    CONSTRAINT auth_rate_limits_bucket_key_check CHECK (
      length(btrim(bucket_key)) > 0 AND length(bucket_key) <= 256
    ),
  hit_count integer NOT NULL
    CONSTRAINT auth_rate_limits_hit_count_check CHECK (hit_count >= 0),
  window_reset_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_rate_limits_window_reset_idx
  ON auth.rate_limits (window_reset_at);

-- Least-privilege grants on new auth.* tables: ONLY tresorium_auth (zero grants to app/worker/bootstrap/audit/PUBLIC)
REVOKE ALL ON TABLE
  auth.refresh_families,
  auth.refresh_tokens,
  auth.personal_access_tokens,
  auth.rate_limits
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_audit;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  auth.refresh_families,
  auth.refresh_tokens,
  auth.personal_access_tokens,
  auth.rate_limits
  TO tresorium_auth;

-- 5. Narrow read-only default workspace resolver for session-cookie authorize() (bootstrap role only)
CREATE FUNCTION app_bootstrap.resolve_default_workspace(
  p_user_id uuid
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
  JOIN public.workspaces AS w ON w.id = m.workspace_id
  WHERE m.user_id = p_user_id
    AND m.status = 'active'
  ORDER BY (w.personal_owner_user_id IS NOT DISTINCT FROM p_user_id) DESC, m.created_at ASC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.resolve_default_workspace(uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.resolve_default_workspace(uuid)
  TO tresorium_bootstrap;

-- 6. Idempotency key registry (for M1-07 mutating API contracts) with ENABLE + FORCE RLS
CREATE TABLE public.idempotency_keys (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL,
  operation text NOT NULL
    CONSTRAINT idempotency_keys_operation_check CHECK (
      length(btrim(operation)) > 0 AND length(operation) <= 128
    ),
  idempotency_key text NOT NULL
    CONSTRAINT idempotency_keys_key_check CHECK (
      length(btrim(idempotency_key)) > 0 AND length(idempotency_key) <= 256
    ),
  payload_hash text NOT NULL
    CONSTRAINT idempotency_keys_payload_hash_hex_check CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  status_code integer NULL
    CONSTRAINT idempotency_keys_status_code_check CHECK (
      status_code IS NULL OR (status_code >= 100 AND status_code <= 599)
    ),
  response_body jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT idempotency_keys_ws_actor_op_key_unique
    UNIQUE (workspace_id, actor_user_id, operation, idempotency_key),
  CONSTRAINT idempotency_keys_expires_after_created_check
    CHECK (expires_at > created_at)
);

CREATE INDEX idempotency_keys_expires_at_idx
  ON public.idempotency_keys (expires_at);

CREATE INDEX idempotency_keys_ws_actor_idx
  ON public.idempotency_keys (workspace_id, actor_user_id);

CREATE FUNCTION app_rls.enforce_idempotency_key_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id
     OR NEW.operation IS DISTINCT FROM OLD.operation
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Idempotency key identity and payload_hash are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_idempotency_key_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER idempotency_keys_immutable_identity_trg
  BEFORE UPDATE ON public.idempotency_keys
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_idempotency_key_immutability();

ALTER TABLE public.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idempotency_keys FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.idempotency_keys
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.idempotency_keys
  TO tresorium_app, tresorium_worker;

CREATE POLICY idempotency_keys_select_policy ON public.idempotency_keys
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );

CREATE POLICY idempotency_keys_insert_policy ON public.idempotency_keys
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
  );

CREATE POLICY idempotency_keys_update_policy ON public.idempotency_keys
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
  );

CREATE POLICY idempotency_keys_delete_policy ON public.idempotency_keys
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
  );
