-- 055_broker_events.sql: M3v2-41 broker event reconciliation log, incremental checkpoints,
-- coverage windows, and control position/balance observations.
--
-- Security & Integrity invariants:
-- - All four tables are strictly private (`visibility = 'private'` + 4-col FK to public.scopes
--   + owner-only RLS policies + FORCE ROW LEVEL SECURITY + REVOKE ALL from non-runtime roles).
-- - `broker_events` enforces uniqueness per `(workspace_id, broker_account_id, external_id, version)`
--   and preserves third-asset fee units (`fee_asset, fee_atoms, fee_scale`) losslessly.
-- - `broker_checkpoints` stores sync cursors/watermarks and is strictly EXCLUDED from ZIP exports.
-- - `broker_observations` records control positions/balances without ever creating synthetic buys.

-- =============================================================================
-- 1. public.broker_events
-- =============================================================================

CREATE TABLE public.broker_events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_events_visibility_check CHECK (visibility = 'private'),
  broker_account_id uuid NOT NULL,
  external_id text NOT NULL
    CONSTRAINT broker_events_external_id_check CHECK (
      length(btrim(external_id)) BETWEEN 1 AND 240
      AND external_id = btrim(external_id)
    ),
  version integer NOT NULL DEFAULT 1
    CONSTRAINT broker_events_version_check CHECK (version >= 1),
  kind text NOT NULL
    CONSTRAINT broker_events_kind_check CHECK (
      kind IN ('fill', 'cash', 'dividend', 'fee', 'transfer', 'unsupported')
    ),
  occurred_at timestamptz NOT NULL,
  trade_id uuid NULL,
  dividend_id uuid NULL,
  fee_asset text NULL
    CONSTRAINT broker_events_fee_asset_check CHECK (
      fee_asset IS NULL OR (length(btrim(fee_asset)) BETWEEN 1 AND 32 AND fee_asset = btrim(fee_asset))
    ),
  fee_atoms numeric(78, 0) NULL
    CONSTRAINT broker_events_fee_atoms_check CHECK (fee_atoms IS NULL OR fee_atoms >= 0),
  fee_scale smallint NULL
    CONSTRAINT broker_events_fee_scale_check CHECK (fee_scale IS NULL OR fee_scale BETWEEN 0 AND 18),
  source_digest text NOT NULL
    CONSTRAINT broker_events_source_digest_check CHECK (length(source_digest) BETWEEN 16 AND 128),
  state text NOT NULL DEFAULT 'applied'
    CONSTRAINT broker_events_state_check CHECK (
      state IN ('applied', 'linked', 'revised', 'unresolved', 'unsupported', 'ignored')
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_events_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_events_ws_acc_ext_ver_unique
    UNIQUE (workspace_id, broker_account_id, external_id, version),
  CONSTRAINT broker_events_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT broker_events_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, broker_account_id)
    REFERENCES public.broker_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT broker_events_trade_fk
    FOREIGN KEY (workspace_id, scope_id, trade_id)
    REFERENCES public.trades(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT broker_events_dividend_fk
    FOREIGN KEY (workspace_id, scope_id, dividend_id)
    REFERENCES public.dividends(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX broker_events_scope_fk_idx
  ON public.broker_events (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX broker_events_account_fk_idx
  ON public.broker_events (workspace_id, scope_id, owner_user_id, visibility, broker_account_id);

CREATE INDEX broker_events_trade_fk_idx
  ON public.broker_events (workspace_id, scope_id, trade_id)
  WHERE trade_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_broker_event_immutability()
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
     OR NEW.broker_account_id IS DISTINCT FROM OLD.broker_account_id
     OR NEW.external_id IS DISTINCT FROM OLD.external_id
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'broker_events identity, scope, external_id, version, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_broker_event_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER broker_events_immutable_trg
  BEFORE UPDATE ON public.broker_events
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_broker_event_immutability();

SELECT app_rls.apply_domain_table_policies('public.broker_events'::regclass);
REVOKE ALL ON TABLE public.broker_events
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_events;
DROP POLICY rls_insert ON public.broker_events;
DROP POLICY rls_update ON public.broker_events;
DROP POLICY rls_delete ON public.broker_events;

CREATE POLICY rls_select ON public.broker_events
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_events
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_events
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

CREATE POLICY rls_delete ON public.broker_events
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 2. public.broker_checkpoints (incremental sync cursors; EXCLUDED from ZIP)
-- =============================================================================

CREATE TABLE public.broker_checkpoints (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_checkpoints_visibility_check CHECK (visibility = 'private'),
  broker_account_id uuid NOT NULL,
  stream text NOT NULL
    CONSTRAINT broker_checkpoints_stream_check CHECK (
      length(btrim(stream)) BETWEEN 1 AND 64
      AND stream = btrim(stream)
    ),
  cursor text NULL,
  watermark date NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_checkpoints_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_checkpoints_ws_acc_stream_unique
    UNIQUE (workspace_id, broker_account_id, stream),
  CONSTRAINT broker_checkpoints_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT broker_checkpoints_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, broker_account_id)
    REFERENCES public.broker_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX broker_checkpoints_scope_fk_idx
  ON public.broker_checkpoints (workspace_id, scope_id, owner_user_id, visibility);

SELECT app_rls.apply_domain_table_policies('public.broker_checkpoints'::regclass);
REVOKE ALL ON TABLE public.broker_checkpoints
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_checkpoints;
DROP POLICY rls_insert ON public.broker_checkpoints;
DROP POLICY rls_update ON public.broker_checkpoints;
DROP POLICY rls_delete ON public.broker_checkpoints;

CREATE POLICY rls_select ON public.broker_checkpoints
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_checkpoints
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_checkpoints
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

CREATE POLICY rls_delete ON public.broker_checkpoints
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 3. public.broker_coverage (covered history windows per account & event kind)
-- =============================================================================

CREATE TABLE public.broker_coverage (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_coverage_visibility_check CHECK (visibility = 'private'),
  broker_account_id uuid NOT NULL,
  event_kind text NOT NULL
    CONSTRAINT broker_coverage_event_kind_check CHECK (
      event_kind IN ('fill', 'cash', 'dividend', 'fee', 'transfer', 'unsupported')
    ),
  from_day date NOT NULL,
  to_day date NOT NULL,
  state text NOT NULL DEFAULT 'covered'
    CONSTRAINT broker_coverage_state_check CHECK (
      state IN ('covered', 'partial', 'gap', 'unsupported')
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_coverage_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_coverage_day_order_check CHECK (to_day >= from_day),
  CONSTRAINT broker_coverage_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT broker_coverage_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, broker_account_id)
    REFERENCES public.broker_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX broker_coverage_scope_fk_idx
  ON public.broker_coverage (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX broker_coverage_acc_kind_idx
  ON public.broker_coverage (workspace_id, broker_account_id, event_kind, from_day, to_day);

SELECT app_rls.apply_domain_table_policies('public.broker_coverage'::regclass);
REVOKE ALL ON TABLE public.broker_coverage
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_coverage;
DROP POLICY rls_insert ON public.broker_coverage;
DROP POLICY rls_update ON public.broker_coverage;
DROP POLICY rls_delete ON public.broker_coverage;

CREATE POLICY rls_select ON public.broker_coverage
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_coverage
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_coverage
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

CREATE POLICY rls_delete ON public.broker_coverage
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 4. public.broker_observations (control positions & balances; never synthetic buys)
-- =============================================================================

CREATE TABLE public.broker_observations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT broker_observations_visibility_check CHECK (visibility = 'private'),
  broker_account_id uuid NOT NULL,
  as_of timestamptz NOT NULL,
  instrument_id uuid NULL REFERENCES public.instruments(id) ON DELETE RESTRICT,
  atoms numeric(78, 0) NULL
    CONSTRAINT broker_observations_atoms_check CHECK (atoms IS NULL OR atoms >= 0),
  scale smallint NULL
    CONSTRAINT broker_observations_scale_check CHECK (scale IS NULL OR scale BETWEEN 0 AND 18),
  cash_minor bigint NULL,
  currency text NULL
    CONSTRAINT broker_observations_currency_check CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  state text NOT NULL DEFAULT 'matched'
    CONSTRAINT broker_observations_state_check CHECK (
      state IN ('matched', 'basis_missing', 'mismatch')
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT broker_observations_revision_check CHECK (revision >= 1),

  CONSTRAINT broker_observations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT broker_observations_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, broker_account_id)
    REFERENCES public.broker_accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX broker_observations_scope_fk_idx
  ON public.broker_observations (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX broker_observations_acc_asof_idx
  ON public.broker_observations (workspace_id, broker_account_id, as_of DESC);

SELECT app_rls.apply_domain_table_policies('public.broker_observations'::regclass);
REVOKE ALL ON TABLE public.broker_observations
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_select ON public.broker_observations;
DROP POLICY rls_insert ON public.broker_observations;
DROP POLICY rls_update ON public.broker_observations;
DROP POLICY rls_delete ON public.broker_observations;

CREATE POLICY rls_select ON public.broker_observations
  AS PERMISSIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.broker_observations
  AS PERMISSIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.broker_observations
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

CREATE POLICY rls_delete ON public.broker_observations
  AS PERMISSIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );
