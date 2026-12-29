-- 054_broker_connections.sql: M3v2-40 strictly private broker sync connections,
-- DEK/KEK encrypted credentials, and selected account-to-portfolio mappings.
--
-- Security & Integrity invariants:
-- - All three tables are strictly private (`visibility = 'private'` CHECK + 4-column FK
--   to `public.scopes` + owner-only RLS policies): even a workspace `owner` sees 0 rows
--   of another member's broker connections, credentials, or accounts.
-- - `broker_credentials` stores only DEK/KEK AES-GCM envelopes (`key_id, dek_version,
--   nonce, tag, ciphertext`) and is strictly excluded from ZIP exports.
-- - `broker_accounts.portfolio_id` references `public.portfolios(workspace_id, scope_id,
--   owner_user_id, visibility, id)` with `ON DELETE RESTRICT`, guaranteeing an account can
--   only bind to the connection owner's own private portfolio.
-- - `FORCE ROW LEVEL SECURITY` + `REVOKE ALL` from non-runtime roles + immutability triggers.

-- =============================================================================
-- 1. public.broker_connections
-- =============================================================================

CREATE TABLE public.broker_connections (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_connections_visibility_check CHECK (visibility = 'private'),
  provider text NOT NULL
    CONSTRAINT broker_connections_provider_check CHECK (
      length(btrim(provider)) BETWEEN 1 AND 64
      AND provider = lower(btrim(provider))
    ),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT broker_connections_status_check CHECK (
      status IN ('pending', 'active', 'paused_drift', 'revoked', 'error')
    ),
  checked_at timestamptz NULL,
  proof_version bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_connections_proof_version_check CHECK (proof_version >= 1),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_connections_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_connections_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT broker_connections_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT broker_connections_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX broker_connections_scope_fk_idx
  ON public.broker_connections (workspace_id, scope_id, owner_user_id, visibility);

CREATE FUNCTION app_rls.enforce_broker_connection_immutability()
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
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'broker_connections identity, scope, provider, created_by, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF NEW.proof_version < OLD.proof_version THEN
    RAISE EXCEPTION 'broker_connections.proof_version must be monotonically non-decreasing'
      USING ERRCODE = '23514', CONSTRAINT = 'broker_connections_proof_version_check';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_broker_connection_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER broker_connections_immutable_trg
  BEFORE UPDATE ON public.broker_connections
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_broker_connection_immutability();

SELECT app_rls.apply_domain_table_policies('public.broker_connections'::regclass);
REVOKE ALL ON TABLE public.broker_connections
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_connections;
DROP POLICY rls_insert ON public.broker_connections;
DROP POLICY rls_update ON public.broker_connections;
DROP POLICY rls_delete ON public.broker_connections;

CREATE POLICY rls_select ON public.broker_connections
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_connections
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_connections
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

CREATE POLICY rls_delete ON public.broker_connections
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 2. public.broker_credentials (DEK/KEK encrypted secret envelope; never exported)
-- =============================================================================

CREATE TABLE public.broker_credentials (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_credentials_visibility_check CHECK (visibility = 'private'),
  connection_id uuid NOT NULL,
  key_id text NOT NULL
    CONSTRAINT broker_credentials_key_id_check CHECK (length(btrim(key_id)) BETWEEN 1 AND 128),
  dek_version integer NOT NULL
    CONSTRAINT broker_credentials_dek_version_check CHECK (dek_version >= 1),
  nonce bytea NOT NULL
    CONSTRAINT broker_credentials_nonce_check CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL
    CONSTRAINT broker_credentials_tag_check CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL
    CONSTRAINT broker_credentials_ciphertext_check CHECK (octet_length(ciphertext) >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_credentials_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_credentials_ws_connection_unique
    UNIQUE (workspace_id, connection_id),
  CONSTRAINT broker_credentials_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT broker_credentials_connection_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, connection_id)
    REFERENCES public.broker_connections(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX broker_credentials_scope_fk_idx
  ON public.broker_credentials (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX broker_credentials_connection_fk_idx
  ON public.broker_credentials (workspace_id, scope_id, owner_user_id, visibility, connection_id);

CREATE FUNCTION app_rls.enforce_broker_credential_immutability()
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
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'broker_credentials identity, scope, connection_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_broker_credential_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER broker_credentials_immutable_trg
  BEFORE UPDATE ON public.broker_credentials
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_broker_credential_immutability();

SELECT app_rls.apply_domain_table_policies('public.broker_credentials'::regclass);
REVOKE ALL ON TABLE public.broker_credentials
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_credentials;
DROP POLICY rls_insert ON public.broker_credentials;
DROP POLICY rls_update ON public.broker_credentials;
DROP POLICY rls_delete ON public.broker_credentials;

CREATE POLICY rls_select ON public.broker_credentials
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_credentials
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_credentials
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

CREATE POLICY rls_delete ON public.broker_credentials
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 3. public.broker_accounts (selected remote accounts bound to owner's portfolio)
-- =============================================================================

CREATE TABLE public.broker_accounts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_accounts_visibility_check CHECK (visibility = 'private'),
  connection_id uuid NOT NULL,
  remote_ref text NOT NULL
    CONSTRAINT broker_accounts_remote_ref_check CHECK (
      length(btrim(remote_ref)) BETWEEN 1 AND 160
      AND remote_ref = btrim(remote_ref)
    ),
  portfolio_id uuid NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_accounts_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_accounts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT broker_accounts_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT broker_accounts_ws_conn_remote_ref_unique
    UNIQUE (workspace_id, connection_id, remote_ref),
  CONSTRAINT broker_accounts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT broker_accounts_connection_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, connection_id)
    REFERENCES public.broker_connections(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT broker_accounts_portfolio_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
    REFERENCES public.portfolios(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX broker_accounts_scope_fk_idx
  ON public.broker_accounts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX broker_accounts_connection_fk_idx
  ON public.broker_accounts (workspace_id, scope_id, owner_user_id, visibility, connection_id);

CREATE INDEX broker_accounts_portfolio_fk_idx
  ON public.broker_accounts (workspace_id, scope_id, owner_user_id, visibility, portfolio_id)
  WHERE portfolio_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_broker_account_immutability()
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
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.remote_ref IS DISTINCT FROM OLD.remote_ref
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'broker_accounts identity, scope, connection_id, remote_ref, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_broker_account_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER broker_accounts_immutable_trg
  BEFORE UPDATE ON public.broker_accounts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_broker_account_immutability();

SELECT app_rls.apply_domain_table_policies('public.broker_accounts'::regclass);
REVOKE ALL ON TABLE public.broker_accounts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_accounts;
DROP POLICY rls_insert ON public.broker_accounts;
DROP POLICY rls_update ON public.broker_accounts;
DROP POLICY rls_delete ON public.broker_accounts;

CREATE POLICY rls_select ON public.broker_accounts
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_accounts
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_accounts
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

CREATE POLICY rls_delete ON public.broker_accounts
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );
