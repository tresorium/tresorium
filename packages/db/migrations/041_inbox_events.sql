-- 041_inbox_events.sql: Strictly private Inbox account aliases & minimal webhook events (M3v2-19).
-- Both tables are strictly private (visibility = 'private' + private-only FORCE RLS policies).
-- inbox_aliases enforces composite FK (workspace_id, scope_id, account_id) -> public.accounts(workspace_id, scope_id, id)
-- so an alias can NEVER target a shared account or another user's private account.
-- inbox_events enforces all 6 spec §6.5 states right away ('pending', 'accepted', 'matched',
-- 'review_required', 'rejected', 'expired') and uniqueness per (workspace_id, scope_id, source, external_event_id).

-- =============================================================================
-- 1. public.inbox_aliases (strictly private per-user account aliases)
-- =============================================================================

CREATE TABLE public.inbox_aliases (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT inbox_aliases_visibility_check CHECK (visibility = 'private'),
  alias text NOT NULL
    CONSTRAINT inbox_aliases_alias_check CHECK (
      length(btrim(alias)) BETWEEN 1 AND 64
      AND alias = btrim(alias)
      AND alias ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
    ),
  account_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT inbox_aliases_revision_check CHECK (revision >= 1),

  CONSTRAINT inbox_aliases_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT inbox_aliases_ws_scope_alias_unique
    UNIQUE (workspace_id, scope_id, alias),
  CONSTRAINT inbox_aliases_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT inbox_aliases_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX inbox_aliases_scope_fk_idx
  ON public.inbox_aliases (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX inbox_aliases_ws_scope_account_idx
  ON public.inbox_aliases (workspace_id, scope_id, account_id);

CREATE FUNCTION app_rls.enforce_inbox_alias_immutability()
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
     OR NEW.alias IS DISTINCT FROM OLD.alias
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Inbox alias identity, scope, alias key, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_inbox_alias_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER inbox_aliases_immutable_trg
  BEFORE UPDATE ON public.inbox_aliases
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_inbox_alias_immutability();

SELECT app_rls.apply_domain_table_policies('public.inbox_aliases'::regclass);
REVOKE ALL ON TABLE public.inbox_aliases
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.inbox_aliases;
DROP POLICY rls_insert ON public.inbox_aliases;
DROP POLICY rls_update ON public.inbox_aliases;
DROP POLICY rls_delete ON public.inbox_aliases;

CREATE POLICY rls_select ON public.inbox_aliases
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.inbox_aliases
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.inbox_aliases
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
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

CREATE POLICY rls_delete ON public.inbox_aliases
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 2. public.inbox_events (strictly private minimal incoming inbox proposals)
-- =============================================================================

CREATE TABLE public.inbox_events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT inbox_events_visibility_check CHECK (visibility = 'private'),
  alias_id uuid NOT NULL,
  source text NOT NULL
    CONSTRAINT inbox_events_source_check CHECK (
      length(btrim(source)) BETWEEN 1 AND 64
      AND source = btrim(source)
      AND source ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
    ),
  external_event_id text NOT NULL
    CONSTRAINT inbox_events_external_event_id_check CHECK (
      length(btrim(external_event_id)) BETWEEN 1 AND 128
      AND external_event_id = btrim(external_event_id)
    ),
  ingestion_digest text NOT NULL
    CONSTRAINT inbox_events_ingestion_digest_check CHECK (
      ingestion_digest ~ '^[0-9a-f]{64}$'
    ),
  amount_minor bigint NOT NULL
    CONSTRAINT inbox_events_amount_minor_check CHECK (amount_minor <> 0),
  currency text NOT NULL
    CONSTRAINT inbox_events_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_at timestamptz NOT NULL,
  merchant text NOT NULL
    CONSTRAINT inbox_events_merchant_check CHECK (
      length(btrim(merchant)) BETWEEN 1 AND 160
      AND merchant = btrim(merchant)
    ),
  state text NOT NULL DEFAULT 'pending'
    CONSTRAINT inbox_events_state_check CHECK (
      state IN ('pending', 'accepted', 'matched', 'review_required', 'rejected', 'expired')
    ),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT inbox_events_revision_check CHECK (revision >= 1),

  CONSTRAINT inbox_events_expires_after_created_check CHECK (
    expires_at > created_at
  ),
  CONSTRAINT inbox_events_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT inbox_events_ws_scope_source_ext_id_unique
    UNIQUE (workspace_id, scope_id, source, external_event_id),
  CONSTRAINT inbox_events_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT inbox_events_alias_fk
    FOREIGN KEY (workspace_id, scope_id, alias_id)
    REFERENCES public.inbox_aliases(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX inbox_events_scope_fk_idx
  ON public.inbox_events (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX inbox_events_ws_scope_alias_idx
  ON public.inbox_events (workspace_id, scope_id, alias_id);

CREATE INDEX inbox_events_ws_scope_state_occurred_idx
  ON public.inbox_events (workspace_id, scope_id, state, occurred_at DESC, id DESC);

CREATE INDEX inbox_events_pending_expires_idx
  ON public.inbox_events (workspace_id, scope_id, expires_at ASC)
  WHERE state = 'pending';

CREATE FUNCTION app_rls.enforce_inbox_event_immutability()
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
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.external_event_id IS DISTINCT FROM OLD.external_event_id
     OR NEW.ingestion_digest IS DISTINCT FROM OLD.ingestion_digest
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Inbox event identity, scope, source, external_event_id, ingestion_digest, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_inbox_event_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER inbox_events_immutable_trg
  BEFORE UPDATE ON public.inbox_events
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_inbox_event_immutability();

SELECT app_rls.apply_domain_table_policies('public.inbox_events'::regclass);
REVOKE ALL ON TABLE public.inbox_events
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.inbox_events;
DROP POLICY rls_insert ON public.inbox_events;
DROP POLICY rls_update ON public.inbox_events;
DROP POLICY rls_delete ON public.inbox_events;

CREATE POLICY rls_select ON public.inbox_events
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.inbox_events
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.inbox_events
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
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

CREATE POLICY rls_delete ON public.inbox_events
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );
