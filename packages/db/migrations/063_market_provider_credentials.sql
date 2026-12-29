-- 063_market_provider_credentials.sql: Owner-only FORCE RLS table for vault-sealed
-- workspace BYOK market data provider credentials (Twelve Data, CoinGecko, MetalpriceAPI)
-- plus narrow SECURITY DEFINER helpers for non-secret viewer status summary and
-- workspace-wide active bank configuration dependency counting.

-- =============================================================================
-- 1. public.market_provider_credentials (vault-sealed workspace BYOK market keys)
-- =============================================================================

CREATE TABLE public.market_provider_credentials (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT market_provider_credentials_visibility_check CHECK (visibility = 'shared'),
  provider text NOT NULL
    CONSTRAINT market_provider_credentials_provider_check CHECK (
      provider IN ('twelvedata', 'coingecko', 'metalpriceapi')
    ),
  provider_tier text NOT NULL
    CONSTRAINT market_provider_credentials_provider_tier_check CHECK (
      provider_tier IN ('free', 'demo', 'paid', 'pro')
    ),
  key_hint text NOT NULL
    CONSTRAINT market_provider_credentials_key_hint_check CHECK (
      char_length(btrim(key_hint)) BETWEEN 1 AND 32
    ),
  key_fingerprint text NOT NULL
    CONSTRAINT market_provider_credentials_key_fingerprint_check CHECK (
      key_fingerprint ~ '^[0-9a-f]{64}$'
    ),
  secret_key_id uuid NOT NULL,
  secret_dek_version integer NOT NULL
    CONSTRAINT market_provider_credentials_dek_version_check CHECK (secret_dek_version >= 1),
  secret_nonce bytea NOT NULL
    CONSTRAINT market_provider_credentials_nonce_length_check CHECK (octet_length(secret_nonce) = 12),
  secret_tag bytea NOT NULL
    CONSTRAINT market_provider_credentials_tag_length_check CHECK (octet_length(secret_tag) = 16),
  secret_ciphertext bytea NOT NULL
    CONSTRAINT market_provider_credentials_ciphertext_check CHECK (octet_length(secret_ciphertext) > 0),
  configured_by_user_id uuid NOT NULL,
  last_tested_at timestamptz NULL,
  last_test_ok boolean NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT market_provider_credentials_revision_check CHECK (revision >= 1),
  CONSTRAINT market_provider_credentials_provider_tier_compat_check CHECK (
    (provider = 'coingecko' AND provider_tier IN ('demo', 'pro'))
    OR (provider IN ('twelvedata', 'metalpriceapi') AND provider_tier IN ('free', 'paid', 'pro'))
  ),
  CONSTRAINT market_provider_credentials_ws_provider_unique
    UNIQUE (workspace_id, provider),
  CONSTRAINT market_provider_credentials_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT market_provider_credentials_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT market_provider_credentials_key_fk
    FOREIGN KEY (workspace_id, scope_id, secret_key_id)
    REFERENCES public.key_versions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX market_provider_credentials_scope_fk_idx
  ON public.market_provider_credentials (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX market_provider_credentials_key_idx
  ON public.market_provider_credentials (workspace_id, scope_id, secret_key_id);

CREATE FUNCTION app_rls.enforce_market_provider_credentials_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Market provider credential identity and provider are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_market_provider_credentials_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER market_provider_credentials_immutable_trg
  BEFORE UPDATE ON public.market_provider_credentials
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_market_provider_credentials_immutability();

SELECT app_rls.apply_domain_table_policies('public.market_provider_credentials'::regclass);
REVOKE ALL ON TABLE public.market_provider_credentials
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Restrict credentials: owners & members/workers can read for market quote fetching;
-- ONLY owners can mutate; viewers NEVER read secret rows directly!
DROP POLICY rls_select ON public.market_provider_credentials;
DROP POLICY rls_insert ON public.market_provider_credentials;
DROP POLICY rls_update ON public.market_provider_credentials;
DROP POLICY rls_delete ON public.market_provider_credentials;

CREATE POLICY rls_select ON public.market_provider_credentials
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
  );

CREATE POLICY rls_insert ON public.market_provider_credentials
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
    AND visibility = 'shared'
    AND configured_by_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.market_provider_credentials
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
    AND visibility = 'shared'
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
    AND visibility = 'shared'
    AND configured_by_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_delete ON public.market_provider_credentials
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
    AND visibility = 'shared'
  );

-- =============================================================================
-- 2. Narrow SECURITY DEFINER helpers (strict workspace isolation, least privilege)
-- =============================================================================

-- Returns ONLY non-secret credential status metadata for the caller's verified
-- workspace (owner/member/viewer). Zero secret columns or fingerprints exposed.
CREATE FUNCTION app_rls.get_market_provider_status_summary()
RETURNS TABLE (
  provider text,
  provider_tier text,
  key_hint text,
  last_tested_at timestamptz,
  last_test_ok boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
BEGIN
  v_workspace_id := (SELECT app_rls.ctx_workspace_id());
  IF v_workspace_id IS NULL
     OR NOT (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer'])) THEN
    RAISE EXCEPTION 'Active workspace context required for get_market_provider_status_summary'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    c.provider,
    c.provider_tier,
    c.key_hint,
    c.last_tested_at,
    c.last_test_ok
  FROM public.market_provider_credentials AS c
  WHERE c.workspace_id = v_workspace_id
    AND c.visibility = 'shared'
  ORDER BY c.provider ASC;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.get_market_provider_status_summary()
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.get_market_provider_status_summary()
  TO tresorium_app, tresorium_worker;

-- Returns workspace-wide aggregate count of active/in-flight Enable Banking
-- dependencies (non-revoked bank_connections, active/in-flight bank_auth_states,
-- and in-flight banks.revoke_session job_outbox rows) for verified owner ONLY.
-- Exposes zero private member rows or metadata.
CREATE FUNCTION app_rls.count_active_bank_config_dependencies()
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_connections integer;
  v_auth_states integer;
  v_revoke_jobs integer;
BEGIN
  v_workspace_id := (SELECT app_rls.ctx_workspace_id());
  IF v_workspace_id IS NULL
     OR NOT (SELECT app_rls.verify_context(ARRAY['owner'])) THEN
    RAISE EXCEPTION 'Workspace owner context required for count_active_bank_config_dependencies'
      USING ERRCODE = '42501';
  END IF;

  SELECT count(*)::integer
    INTO v_connections
  FROM public.bank_connections AS bc
  WHERE bc.workspace_id = v_workspace_id
    AND bc.status <> 'revoked';

  SELECT count(*)::integer
    INTO v_auth_states
  FROM public.bank_auth_states AS bas
  WHERE bas.workspace_id = v_workspace_id
    AND (
      (bas.consumed_at IS NULL AND bas.expires_at > pg_catalog.now())
      OR bas.consumed_at >= pg_catalog.now() - interval '5 minutes'
    );

  SELECT count(*)::integer
    INTO v_revoke_jobs
  FROM public.job_outbox AS jo
  WHERE jo.workspace_id = v_workspace_id
    AND jo.kind = 'banks.revoke_session'
    AND jo.status IN ('pending', 'dispatched', 'running', 'retry');

  RETURN v_connections + v_auth_states + v_revoke_jobs;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.count_active_bank_config_dependencies()
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.count_active_bank_config_dependencies()
  TO tresorium_app, tresorium_worker;
