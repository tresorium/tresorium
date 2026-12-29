-- 012_shares.sql: RLS-protected M2-03 minimal shared settlement snapshots (sealed under workspace shared DEK),
-- strictly private source-transaction links, and M2-12-ready revocation/attachment cleanup queue.

-- 1. public.shared_settlements (workspace shared scope ONLY; sealed with workspace shared DEK)
CREATE TABLE public.shared_settlements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT shared_settlements_visibility_check CHECK (visibility = 'shared'),
  shared_by_user_id uuid NOT NULL,
  day date NOT NULL,
  payload_key_id uuid NOT NULL,
  payload_key_version integer NOT NULL
    CONSTRAINT shared_settlements_payload_key_version_check CHECK (payload_key_version >= 1),
  payload_nonce bytea NOT NULL
    CONSTRAINT shared_settlements_payload_nonce_length_check CHECK (octet_length(payload_nonce) = 12),
  payload_tag bytea NOT NULL
    CONSTRAINT shared_settlements_payload_tag_length_check CHECK (octet_length(payload_tag) = 16),
  payload_ciphertext bytea NOT NULL
    CONSTRAINT shared_settlements_payload_ciphertext_check CHECK (octet_length(payload_ciphertext) > 0),
  shared_document_id uuid NULL,
  share_link_token_hash text NOT NULL
    CONSTRAINT shared_settlements_link_token_hash_unique UNIQUE
    CONSTRAINT shared_settlements_link_token_hash_hex_check CHECK (share_link_token_hash ~ '^[0-9a-f]{64}$'),
  published_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT shared_settlements_revision_check CHECK (revision >= 1),
  CONSTRAINT shared_settlements_ws_id_unique
    UNIQUE (workspace_id, id),
  CONSTRAINT shared_settlements_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT shared_settlements_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT shared_settlements_payload_key_fk
    FOREIGN KEY (workspace_id, scope_id, payload_key_id)
    REFERENCES public.key_versions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX shared_settlements_scope_fk_idx
  ON public.shared_settlements (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX shared_settlements_ws_scope_day_idx
  ON public.shared_settlements (workspace_id, scope_id, day DESC, created_at DESC, id DESC);

CREATE INDEX shared_settlements_ws_sharer_idx
  ON public.shared_settlements (workspace_id, shared_by_user_id, id);

CREATE INDEX shared_settlements_payload_key_idx
  ON public.shared_settlements (workspace_id, scope_id, payload_key_id);

CREATE FUNCTION app_rls.enforce_shared_settlement_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.shared_by_user_id IS DISTINCT FROM OLD.shared_by_user_id THEN
    RAISE EXCEPTION 'Shared settlement id and shared_by_user_id are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_shared_settlement_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER shared_settlements_immutable_identity_trg
  BEFORE UPDATE ON public.shared_settlements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_shared_settlement_immutability();

SELECT app_rls.apply_domain_table_policies('public.shared_settlements'::regclass);
REVOKE ALL ON TABLE public.shared_settlements
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Tighten mutating RLS policies so ONLY the sharer (owner/member) may create, republish, or revoke their own snapshot
DROP POLICY rls_insert ON public.shared_settlements;
DROP POLICY rls_update ON public.shared_settlements;
DROP POLICY rls_delete ON public.shared_settlements;

CREATE POLICY rls_insert ON public.shared_settlements
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
    AND shared_by_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.shared_settlements
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
    AND shared_by_user_id = (SELECT app_rls.ctx_user_id())
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
    AND shared_by_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_delete ON public.shared_settlements
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
    AND shared_by_user_id = (SELECT app_rls.ctx_user_id())
  );

-- 2. public.settlement_source_links (STRICTLY private-scoped mapping from private transaction -> shared settlement)
CREATE TABLE public.settlement_source_links (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT settlement_source_links_visibility_check CHECK (visibility = 'private'),
  source_transaction_id uuid NOT NULL,
  shared_settlement_id uuid NOT NULL,
  published_source_revision bigint NOT NULL
    CONSTRAINT settlement_source_links_source_revision_check CHECK (published_source_revision >= 1),
  has_custom_label boolean NOT NULL DEFAULT false,
  include_receipt boolean NOT NULL DEFAULT false,
  published_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT settlement_source_links_revision_check CHECK (revision >= 1),
  CONSTRAINT settlement_source_links_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT settlement_source_links_ws_scope_tx_unique
    UNIQUE (workspace_id, scope_id, source_transaction_id),
  CONSTRAINT settlement_source_links_ws_share_unique
    UNIQUE (workspace_id, shared_settlement_id),
  CONSTRAINT settlement_source_links_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT settlement_source_links_tx_fk
    FOREIGN KEY (workspace_id, scope_id, source_transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT settlement_source_links_share_fk
    FOREIGN KEY (workspace_id, shared_settlement_id)
    REFERENCES public.shared_settlements(workspace_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX settlement_source_links_scope_fk_idx
  ON public.settlement_source_links (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX settlement_source_links_ws_scope_share_idx
  ON public.settlement_source_links (workspace_id, scope_id, shared_settlement_id);

CREATE FUNCTION app_rls.enforce_settlement_source_link_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source_transaction_id IS DISTINCT FROM OLD.source_transaction_id
     OR NEW.shared_settlement_id IS DISTINCT FROM OLD.shared_settlement_id THEN
    RAISE EXCEPTION 'Settlement source link identity and references are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_settlement_source_link_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER settlement_source_links_immutable_identity_trg
  BEFORE UPDATE ON public.settlement_source_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_settlement_source_link_immutability();

SELECT app_rls.apply_domain_table_policies('public.settlement_source_links'::regclass);
REVOKE ALL ON TABLE public.settlement_source_links
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- 3. public.settlement_cleanup_queue (M2-12-ready durable revocation & shared receipt attachment deletion queue)
CREATE TABLE public.settlement_cleanup_queue (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT settlement_cleanup_queue_visibility_check CHECK (visibility = 'shared'),
  revoked_by_user_id uuid NOT NULL,
  shared_settlement_id uuid NOT NULL,
  shared_document_id uuid NULL,
  share_link_token_hash text NOT NULL
    CONSTRAINT settlement_cleanup_queue_token_hash_hex_check CHECK (share_link_token_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT settlement_cleanup_queue_status_check CHECK (status IN ('pending', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0
    CONSTRAINT settlement_cleanup_queue_attempts_check CHECK (attempts >= 0),
  last_error text NULL
    CONSTRAINT settlement_cleanup_queue_last_error_check CHECK (
      last_error IS NULL OR length(btrim(last_error)) <= 500
    ),
  queued_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT settlement_cleanup_queue_revision_check CHECK (revision >= 1),
  CONSTRAINT settlement_cleanup_queue_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT settlement_cleanup_queue_ws_share_unique
    UNIQUE (workspace_id, shared_settlement_id),
  CONSTRAINT settlement_cleanup_queue_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX settlement_cleanup_queue_scope_fk_idx
  ON public.settlement_cleanup_queue (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX settlement_cleanup_queue_ws_pending_idx
  ON public.settlement_cleanup_queue (workspace_id, queued_at ASC, id ASC)
  WHERE status = 'pending';

CREATE FUNCTION app_rls.enforce_settlement_cleanup_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.revoked_by_user_id IS DISTINCT FROM OLD.revoked_by_user_id
     OR NEW.shared_settlement_id IS DISTINCT FROM OLD.shared_settlement_id
     OR NEW.shared_document_id IS DISTINCT FROM OLD.shared_document_id
     OR NEW.share_link_token_hash IS DISTINCT FROM OLD.share_link_token_hash THEN
    RAISE EXCEPTION 'Settlement cleanup queue immutable fields cannot be modified'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_settlement_cleanup_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER settlement_cleanup_queue_immutable_identity_trg
  BEFORE UPDATE ON public.settlement_cleanup_queue
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_settlement_cleanup_immutability();

SELECT app_rls.apply_domain_table_policies('public.settlement_cleanup_queue'::regclass);
REVOKE ALL ON TABLE public.settlement_cleanup_queue
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.settlement_cleanup_queue FROM tresorium_app;

DROP POLICY rls_select ON public.settlement_cleanup_queue;
DROP POLICY rls_insert ON public.settlement_cleanup_queue;
DROP POLICY rls_update ON public.settlement_cleanup_queue;
DROP POLICY rls_delete ON public.settlement_cleanup_queue;

CREATE POLICY rls_select ON public.settlement_cleanup_queue
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
  );

CREATE POLICY rls_insert ON public.settlement_cleanup_queue
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
    AND revoked_by_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.settlement_cleanup_queue
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
  );

CREATE POLICY rls_delete ON public.settlement_cleanup_queue
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'shared'
  );
