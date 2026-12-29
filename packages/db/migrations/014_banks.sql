-- 014_banks.sql: RLS-protected Enable Banking AIS connections (M2-05) and M2-06-ready
-- cursor/watermark/balance sync state, single-use 10-minute OAuth consent state binding,
-- vault-sealed session envelopes, same-scope account links, and vault-sealed self-host
-- provider credentials.

-- =============================================================================
-- 1. public.bank_auth_states (short-lived single-use consent initiation state)
-- =============================================================================

CREATE TABLE public.bank_auth_states (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT bank_auth_states_visibility_check CHECK (visibility IN ('private', 'shared')),
  user_id uuid NOT NULL,
  provider text NOT NULL
    CONSTRAINT bank_auth_states_provider_check CHECK (provider IN ('enable_banking')),
  state_hash text NOT NULL
    CONSTRAINT bank_auth_states_state_hash_unique UNIQUE
    CONSTRAINT bank_auth_states_state_hash_hex_check CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  aspsp_name text NOT NULL
    CONSTRAINT bank_auth_states_aspsp_name_check CHECK (length(btrim(aspsp_name)) BETWEEN 1 AND 200),
  aspsp_country text NOT NULL
    CONSTRAINT bank_auth_states_aspsp_country_check CHECK (aspsp_country ~ '^[A-Z]{2}$'),
  psu_type text NOT NULL DEFAULT 'personal'
    CONSTRAINT bank_auth_states_psu_type_check CHECK (psu_type IN ('personal', 'business')),
  redirect_url text NOT NULL
    CONSTRAINT bank_auth_states_redirect_url_check CHECK (length(btrim(redirect_url)) BETWEEN 1 AND 512),
  valid_until timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT bank_auth_states_revision_check CHECK (revision >= 1),
  CONSTRAINT bank_auth_states_ttl_check CHECK (
    expires_at > created_at
    AND expires_at <= created_at + interval '10 minutes'
  ),
  CONSTRAINT bank_auth_states_consumed_check CHECK (
    consumed_at IS NULL OR consumed_at >= created_at
  ),
  CONSTRAINT bank_auth_states_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT bank_auth_states_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX bank_auth_states_scope_fk_idx
  ON public.bank_auth_states (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX bank_auth_states_unconsumed_expires_idx
  ON public.bank_auth_states (workspace_id, user_id, expires_at ASC)
  WHERE consumed_at IS NULL;

CREATE FUNCTION app_rls.enforce_bank_auth_state_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.state_hash IS DISTINCT FROM OLD.state_hash
     OR NEW.aspsp_name IS DISTINCT FROM OLD.aspsp_name
     OR NEW.aspsp_country IS DISTINCT FROM OLD.aspsp_country
     OR NEW.psu_type IS DISTINCT FROM OLD.psu_type
     OR NEW.redirect_url IS DISTINCT FROM OLD.redirect_url
     OR NEW.valid_until IS DISTINCT FROM OLD.valid_until
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Bank auth state identity, binding, and TTL fields are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'Consumed bank auth state cannot be reset or re-consumed'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_bank_auth_state_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER bank_auth_states_immutable_trg
  BEFORE UPDATE ON public.bank_auth_states
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_bank_auth_state_immutability();

SELECT app_rls.apply_domain_table_policies('public.bank_auth_states'::regclass);
REVOKE ALL ON TABLE public.bank_auth_states
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Tighten RLS so ONLY the initiating owner/member can view, consume, or delete their own consent state
DROP POLICY rls_select ON public.bank_auth_states;
DROP POLICY rls_insert ON public.bank_auth_states;
DROP POLICY rls_update ON public.bank_auth_states;
DROP POLICY rls_delete ON public.bank_auth_states;

CREATE POLICY rls_select ON public.bank_auth_states
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.bank_auth_states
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
    AND user_id = (SELECT app_rls.ctx_user_id())
    AND consumed_at IS NULL
  );

CREATE POLICY rls_update ON public.bank_auth_states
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
    AND user_id = (SELECT app_rls.ctx_user_id())
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_delete ON public.bank_auth_states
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
    AND user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 2. public.bank_connections (vault-sealed AIS sessions + M2-06 sync/reminder state)
-- =============================================================================

CREATE TABLE public.bank_connections (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT bank_connections_visibility_check CHECK (visibility IN ('private', 'shared')),
  connected_by_user_id uuid NOT NULL,
  provider text NOT NULL
    CONSTRAINT bank_connections_provider_check CHECK (provider IN ('enable_banking')),
  aspsp_name text NOT NULL
    CONSTRAINT bank_connections_aspsp_name_check CHECK (length(btrim(aspsp_name)) BETWEEN 1 AND 200),
  aspsp_country text NOT NULL
    CONSTRAINT bank_connections_aspsp_country_check CHECK (aspsp_country ~ '^[A-Z]{2}$'),
  psu_type text NOT NULL DEFAULT 'personal'
    CONSTRAINT bank_connections_psu_type_check CHECK (psu_type IN ('personal', 'business')),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT bank_connections_status_check CHECK (
      status IN ('active', 'revoking', 'revoked', 'expired', 'error')
    ),
  valid_until timestamptz NOT NULL,
  session_key_id uuid NULL,
  session_dek_version integer NULL
    CONSTRAINT bank_connections_session_dek_version_check CHECK (
      session_dek_version IS NULL OR session_dek_version >= 1
    ),
  session_nonce bytea NULL
    CONSTRAINT bank_connections_session_nonce_length_check CHECK (
      session_nonce IS NULL OR octet_length(session_nonce) = 12
    ),
  session_tag bytea NULL
    CONSTRAINT bank_connections_session_tag_length_check CHECK (
      session_tag IS NULL OR octet_length(session_tag) = 16
    ),
  session_ciphertext bytea NULL
    CONSTRAINT bank_connections_session_ciphertext_check CHECK (
      session_ciphertext IS NULL OR octet_length(session_ciphertext) > 0
    ),
  last_sync_at timestamptz NULL,
  last_success_at timestamptz NULL,
  next_sync_at timestamptz NULL,
  retry_after_at timestamptz NULL,
  last_error_code text NULL
    CONSTRAINT bank_connections_last_error_code_check CHECK (
      last_error_code IS NULL OR length(btrim(last_error_code)) BETWEEN 1 AND 128
    ),
  last_error text NULL
    CONSTRAINT bank_connections_last_error_check CHECK (
      last_error IS NULL OR length(btrim(last_error)) <= 500
    ),
  reminder_windows_sent integer[] NOT NULL DEFAULT '{}'
    CONSTRAINT bank_connections_reminder_windows_check CHECK (
      reminder_windows_sent <@ ARRAY[14, 7, 1]::integer[]
    ),
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT bank_connections_revision_check CHECK (revision >= 1),
  CONSTRAINT bank_connections_sealed_session_envelope_check CHECK (
    (
      status = 'revoked'
      AND session_key_id IS NULL
      AND session_dek_version IS NULL
      AND session_nonce IS NULL
      AND session_tag IS NULL
      AND session_ciphertext IS NULL
    )
    OR (
      status <> 'revoked'
      AND session_key_id IS NOT NULL
      AND session_dek_version IS NOT NULL
      AND session_nonce IS NOT NULL
      AND session_tag IS NOT NULL
      AND session_ciphertext IS NOT NULL
    )
  ),
  CONSTRAINT bank_connections_revoked_at_check CHECK (
    (status = 'revoked') = (revoked_at IS NOT NULL)
  ),
  CONSTRAINT bank_connections_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT bank_connections_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT bank_connections_session_key_fk
    FOREIGN KEY (workspace_id, scope_id, session_key_id)
    REFERENCES public.key_versions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX bank_connections_scope_fk_idx
  ON public.bank_connections (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX bank_connections_session_key_idx
  ON public.bank_connections (workspace_id, scope_id, session_key_id)
  WHERE session_key_id IS NOT NULL;

CREATE INDEX bank_connections_ws_scope_status_idx
  ON public.bank_connections (workspace_id, scope_id, status, created_at DESC, id DESC);

CREATE INDEX bank_connections_due_sync_idx
  ON public.bank_connections (next_sync_at ASC, id ASC)
  WHERE status = 'active' AND next_sync_at IS NOT NULL;

CREATE FUNCTION app_rls.enforce_bank_connection_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.connected_by_user_id IS DISTINCT FROM OLD.connected_by_user_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.aspsp_name IS DISTINCT FROM OLD.aspsp_name
     OR NEW.aspsp_country IS DISTINCT FROM OLD.aspsp_country
     OR NEW.psu_type IS DISTINCT FROM OLD.psu_type
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Bank connection identity and provider binding are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.status = 'revoked' AND NEW.status <> 'revoked' THEN
    RAISE EXCEPTION 'Revoked bank connection cannot transition back to non-revoked status'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_bank_connection_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER bank_connections_immutable_trg
  BEFORE UPDATE ON public.bank_connections
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_bank_connection_immutability();

SELECT app_rls.apply_domain_table_policies('public.bank_connections'::regclass);
REVOKE ALL ON TABLE public.bank_connections
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.bank_account_links (remote accounts strictly bound to same-scope accounts)
-- =============================================================================

CREATE TABLE public.bank_account_links (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT bank_account_links_visibility_check CHECK (visibility IN ('private', 'shared')),
  bank_connection_id uuid NOT NULL,
  remote_account_uid text NOT NULL
    CONSTRAINT bank_account_links_remote_uid_check CHECK (length(btrim(remote_account_uid)) BETWEEN 1 AND 256),
  account_id uuid NULL,
  iban_masked text NULL
    CONSTRAINT bank_account_links_iban_masked_check CHECK (
      iban_masked IS NULL OR length(btrim(iban_masked)) BETWEEN 1 AND 64
    ),
  account_name text NOT NULL
    CONSTRAINT bank_account_links_account_name_check CHECK (length(btrim(account_name)) BETWEEN 1 AND 160),
  currency text NOT NULL
    CONSTRAINT bank_account_links_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  sync_cursor text NULL
    CONSTRAINT bank_account_links_sync_cursor_check CHECK (
      sync_cursor IS NULL OR length(sync_cursor) <= 1024
    ),
  watermark_date date NULL,
  last_balance_minor bigint NULL,
  last_balance_currency text NULL
    CONSTRAINT bank_account_links_last_balance_currency_check CHECK (
      last_balance_currency IS NULL OR last_balance_currency ~ '^[A-Z]{3}$'
    ),
  last_balance_at timestamptz NULL,
  pending_count integer NOT NULL DEFAULT 0
    CONSTRAINT bank_account_links_pending_count_check CHECK (pending_count >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT bank_account_links_revision_check CHECK (revision >= 1),
  CONSTRAINT bank_account_links_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT bank_account_links_conn_remote_unique
    UNIQUE (workspace_id, scope_id, bank_connection_id, remote_account_uid),
  CONSTRAINT bank_account_links_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT bank_account_links_conn_fk
    FOREIGN KEY (workspace_id, scope_id, bank_connection_id)
    REFERENCES public.bank_connections(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT bank_account_links_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX bank_account_links_scope_fk_idx
  ON public.bank_account_links (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX bank_account_links_conn_idx
  ON public.bank_account_links (workspace_id, scope_id, bank_connection_id, created_at ASC, id ASC);

CREATE INDEX bank_account_links_account_idx
  ON public.bank_account_links (workspace_id, scope_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_bank_account_link_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.bank_connection_id IS DISTINCT FROM OLD.bank_connection_id
     OR NEW.remote_account_uid IS DISTINCT FROM OLD.remote_account_uid
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Bank account link identity and remote account reference are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_bank_account_link_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER bank_account_links_immutable_trg
  BEFORE UPDATE ON public.bank_account_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_bank_account_link_immutability();

SELECT app_rls.apply_domain_table_policies('public.bank_account_links'::regclass);
REVOKE ALL ON TABLE public.bank_account_links
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. public.bank_provider_credentials (vault-sealed self-host Enable Banking RSA key)
-- =============================================================================

CREATE TABLE public.bank_provider_credentials (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT bank_provider_credentials_visibility_check CHECK (visibility = 'shared'),
  provider text NOT NULL
    CONSTRAINT bank_provider_credentials_provider_check CHECK (provider IN ('enable_banking')),
  app_id text NOT NULL
    CONSTRAINT bank_provider_credentials_app_id_check CHECK (length(btrim(app_id)) BETWEEN 1 AND 128),
  redirect_url text NULL
    CONSTRAINT bank_provider_credentials_redirect_url_check CHECK (
      redirect_url IS NULL OR length(btrim(redirect_url)) BETWEEN 1 AND 512
    ),
  secret_key_id uuid NOT NULL,
  secret_dek_version integer NOT NULL
    CONSTRAINT bank_provider_credentials_dek_version_check CHECK (secret_dek_version >= 1),
  secret_nonce bytea NOT NULL
    CONSTRAINT bank_provider_credentials_nonce_length_check CHECK (octet_length(secret_nonce) = 12),
  secret_tag bytea NOT NULL
    CONSTRAINT bank_provider_credentials_tag_length_check CHECK (octet_length(secret_tag) = 16),
  secret_ciphertext bytea NOT NULL
    CONSTRAINT bank_provider_credentials_ciphertext_check CHECK (octet_length(secret_ciphertext) > 0),
  configured_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT bank_provider_credentials_revision_check CHECK (revision >= 1),
  CONSTRAINT bank_provider_credentials_ws_provider_unique
    UNIQUE (workspace_id, provider),
  CONSTRAINT bank_provider_credentials_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT bank_provider_credentials_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT bank_provider_credentials_key_fk
    FOREIGN KEY (workspace_id, scope_id, secret_key_id)
    REFERENCES public.key_versions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX bank_provider_credentials_scope_fk_idx
  ON public.bank_provider_credentials (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX bank_provider_credentials_key_idx
  ON public.bank_provider_credentials (workspace_id, scope_id, secret_key_id);

CREATE FUNCTION app_rls.enforce_bank_provider_credentials_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Bank provider credential identity and provider are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_bank_provider_credentials_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER bank_provider_credentials_immutable_trg
  BEFORE UPDATE ON public.bank_provider_credentials
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_bank_provider_credentials_immutability();

SELECT app_rls.apply_domain_table_policies('public.bank_provider_credentials'::regclass);
REVOKE ALL ON TABLE public.bank_provider_credentials
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Restrict credentials: owners & members/workers can read for AIS signing; ONLY owners can mutate; viewers NEVER read!
DROP POLICY rls_select ON public.bank_provider_credentials;
DROP POLICY rls_insert ON public.bank_provider_credentials;
DROP POLICY rls_update ON public.bank_provider_credentials;
DROP POLICY rls_delete ON public.bank_provider_credentials;

CREATE POLICY rls_select ON public.bank_provider_credentials
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
  );

CREATE POLICY rls_insert ON public.bank_provider_credentials
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
    AND visibility = 'shared'
    AND configured_by_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.bank_provider_credentials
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

CREATE POLICY rls_delete ON public.bank_provider_credentials
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner']))
    AND visibility = 'shared'
  );
