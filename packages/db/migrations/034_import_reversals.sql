-- 034_import_reversals.sql: Append-only import reversal ledger, reversed batch statuses, and DB-enforced locked posted guards (M3v2-08).

-- =============================================================================
-- 1. Widen public.import_batches status CHECK to allow reversed and partially_reversed
-- =============================================================================

ALTER TABLE public.import_batches
  DROP CONSTRAINT import_batches_status_check;

ALTER TABLE public.import_batches
  ADD CONSTRAINT import_batches_status_check
    CHECK (status IN ('preview', 'committed', 'expired', 'failed', 'reversed', 'partially_reversed'));

-- =============================================================================
-- 2. public.import_reversals (append-only reversal execution audit ledger)
-- =============================================================================

CREATE TABLE public.import_reversals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT import_reversals_visibility_check CHECK (visibility IN ('private', 'shared')),
  batch_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  mode text NOT NULL
    CONSTRAINT import_reversals_mode_check CHECK (mode IN ('full', 'safe')),
  digest text NOT NULL
    CONSTRAINT import_reversals_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  reversed_count integer NOT NULL
    CONSTRAINT import_reversals_reversed_count_check CHECK (reversed_count >= 0),
  blocked_count integer NOT NULL
    CONSTRAINT import_reversals_blocked_count_check CHECK (blocked_count >= 0),
  reason_counts jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT import_reversals_reason_counts_check CHECK (jsonb_typeof(reason_counts) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT import_reversals_revision_check CHECK (revision >= 1),
  CONSTRAINT import_reversals_full_mode_no_blocked_check
    CHECK (mode <> 'full' OR blocked_count = 0),
  CONSTRAINT import_reversals_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT import_reversals_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT import_reversals_batch_fk
    FOREIGN KEY (workspace_id, scope_id, batch_id)
    REFERENCES public.import_batches(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX import_reversals_scope_fk_idx
  ON public.import_reversals (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX import_reversals_ws_scope_batch_created_idx
  ON public.import_reversals (workspace_id, scope_id, batch_id, created_at DESC, id);

CREATE FUNCTION app_rls.enforce_import_reversals_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'import_reversals rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_import_reversals_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER import_reversals_append_only_trg
  BEFORE UPDATE OR DELETE ON public.import_reversals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_import_reversals_append_only();

SELECT app_rls.apply_domain_table_policies('public.import_reversals'::regclass);
REVOKE ALL ON TABLE public.import_reversals
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.import_reversals
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_insert ON public.import_reversals;
DROP POLICY rls_update ON public.import_reversals;
DROP POLICY rls_delete ON public.import_reversals;

CREATE POLICY rls_insert ON public.import_reversals
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND actor_id = (SELECT app_rls.ctx_user_id())
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  );

-- =============================================================================
-- 3. public.reversal_effects (append-only 1:1 settled effect ledger)
-- =============================================================================

CREATE TABLE public.reversal_effects (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT reversal_effects_visibility_check CHECK (visibility IN ('private', 'shared')),
  reversal_id uuid NOT NULL,
  effect_id uuid NOT NULL,
  void_revision bigint NOT NULL
    CONSTRAINT reversal_effects_void_revision_check CHECK (void_revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT reversal_effects_revision_check CHECK (revision >= 1),
  CONSTRAINT reversal_effects_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT reversal_effects_ws_scope_effect_unique
    UNIQUE (workspace_id, scope_id, effect_id),
  CONSTRAINT reversal_effects_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT reversal_effects_reversal_fk
    FOREIGN KEY (workspace_id, scope_id, reversal_id)
    REFERENCES public.import_reversals(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT reversal_effects_effect_fk
    FOREIGN KEY (workspace_id, scope_id, effect_id)
    REFERENCES public.import_effects(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX reversal_effects_scope_fk_idx
  ON public.reversal_effects (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX reversal_effects_ws_scope_reversal_idx
  ON public.reversal_effects (workspace_id, scope_id, reversal_id, id);

CREATE FUNCTION app_rls.enforce_reversal_effects_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'reversal_effects rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_reversal_effects_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER reversal_effects_append_only_trg
  BEFORE UPDATE OR DELETE ON public.reversal_effects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_reversal_effects_append_only();

CREATE FUNCTION app_rls.enforce_reversal_effect_batch_match()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_reversal_batch_id uuid;
  v_effect_batch_id uuid;
BEGIN
  SELECT r.batch_id
    INTO v_reversal_batch_id
  FROM public.import_reversals AS r
  WHERE r.workspace_id = NEW.workspace_id
    AND r.scope_id = NEW.scope_id
    AND r.id = NEW.reversal_id;

  SELECT e.batch_id
    INTO v_effect_batch_id
  FROM public.import_effects AS e
  WHERE e.workspace_id = NEW.workspace_id
    AND e.scope_id = NEW.scope_id
    AND e.id = NEW.effect_id;

  IF v_reversal_batch_id IS NOT NULL
     AND v_effect_batch_id IS NOT NULL
     AND v_reversal_batch_id <> v_effect_batch_id THEN
    RAISE EXCEPTION 'reversal_effects.effect_id must belong to the same import batch as reversal_id'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_reversal_effect_batch_match()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER reversal_effects_batch_match_trg
  BEFORE INSERT ON public.reversal_effects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_reversal_effect_batch_match();

SELECT app_rls.apply_domain_table_policies('public.reversal_effects'::regclass);
REVOKE ALL ON TABLE public.reversal_effects
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.reversal_effects
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.reversal_effects;
DROP POLICY rls_delete ON public.reversal_effects;

-- =============================================================================
-- 4. DB-enforced locked posted guard on child relations referencing transactions
--    Uses FOR SHARE (conflicts with UPDATE/FOR UPDATE voiding, allows concurrent child reads/inserts)
--    and preserves 23503 when referenced transaction does not exist in scope.
-- =============================================================================

CREATE FUNCTION app_rls.enforce_posted_tx_id_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_status text;
  v_voided_at timestamptz;
  v_mode text := COALESCE(TG_ARGV[0], 'always');
BEGIN
  IF NEW.transaction_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND v_mode = 'on_change' AND NEW.transaction_id IS NOT DISTINCT FROM OLD.transaction_id THEN
    RETURN NEW;
  END IF;

  SELECT t.status, t.voided_at
    INTO v_status, v_voided_at
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.transaction_id
  FOR SHARE;

  IF FOUND AND (v_status <> 'posted' OR v_voided_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot link % to a non-posted or voided transaction', TG_TABLE_NAME
      USING ERRCODE = '23514', CONSTRAINT = 'enforce_posted_transaction_link';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_posted_tx_id_link()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_posted_source_tx_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_status text;
  v_voided_at timestamptz;
BEGIN
  IF NEW.source_transaction_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT t.status, t.voided_at
    INTO v_status, v_voided_at
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.source_transaction_id
  FOR SHARE;

  IF FOUND AND (v_status <> 'posted' OR v_voided_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot link % to a non-posted or voided transaction', TG_TABLE_NAME
      USING ERRCODE = '23514', CONSTRAINT = 'enforce_posted_transaction_link';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_posted_source_tx_link()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_posted_linked_tx_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_status text;
  v_voided_at timestamptz;
BEGIN
  IF NEW.linked_transaction_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'trades' AND TG_OP = 'UPDATE' THEN
    IF NEW.linked_transaction_id IS NOT DISTINCT FROM OLD.linked_transaction_id
       AND NOT (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active') THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT t.status, t.voided_at
    INTO v_status, v_voided_at
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.linked_transaction_id
  FOR SHARE;

  IF FOUND AND (v_status <> 'posted' OR v_voided_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot link % to a non-posted or voided transaction', TG_TABLE_NAME
      USING ERRCODE = '23514', CONSTRAINT = 'enforce_posted_transaction_link';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_posted_linked_tx_link()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_posted_transfer_pair_links()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_first_id uuid;
  v_second_id uuid;
  v_status text;
  v_voided_at timestamptz;
BEGIN
  IF NEW.status NOT IN ('proposed', 'confirmed') THEN
    RETURN NEW;
  END IF;

  IF NEW.left_transaction_id <= NEW.right_transaction_id THEN
    v_first_id := NEW.left_transaction_id;
    v_second_id := NEW.right_transaction_id;
  ELSE
    v_first_id := NEW.right_transaction_id;
    v_second_id := NEW.left_transaction_id;
  END IF;

  SELECT t.status, t.voided_at
    INTO v_status, v_voided_at
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = v_first_id
  FOR SHARE;

  IF FOUND AND (v_status <> 'posted' OR v_voided_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot link transfer_pairs to a non-posted or voided transaction'
      USING ERRCODE = '23514', CONSTRAINT = 'enforce_posted_transaction_link';
  END IF;

  IF v_second_id <> v_first_id THEN
    SELECT t.status, t.voided_at
      INTO v_status, v_voided_at
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = v_second_id
    FOR SHARE;

    IF FOUND AND (v_status <> 'posted' OR v_voided_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Cannot link transfer_pairs to a non-posted or voided transaction'
        USING ERRCODE = '23514', CONSTRAINT = 'enforce_posted_transaction_link';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_posted_transfer_pair_links()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Attach triggers to all child relation tables referencing public.transactions
CREATE TRIGGER enforce_posted_tx_splits_trg
  BEFORE INSERT OR UPDATE ON public.splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER enforce_posted_tx_transaction_tags_trg
  BEFORE INSERT OR UPDATE ON public.transaction_tags
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER enforce_posted_tx_document_links_trg
  BEFORE INSERT OR UPDATE ON public.document_transaction_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER enforce_posted_tx_booking_confirmations_trg
  BEFORE INSERT ON public.booking_confirmations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER enforce_posted_tx_category_origins_trg
  BEFORE INSERT OR UPDATE ON public.category_origins
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('on_change');

CREATE TRIGGER enforce_posted_tx_ai_drafts_trg
  BEFORE INSERT OR UPDATE ON public.ai_drafts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('on_change');

CREATE TRIGGER enforce_posted_tx_import_rows_trg
  BEFORE INSERT OR UPDATE ON public.import_rows
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('on_change');

CREATE TRIGGER enforce_posted_tx_settlement_source_links_trg
  BEFORE INSERT OR UPDATE ON public.settlement_source_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_source_tx_link();

CREATE TRIGGER enforce_posted_tx_trades_trg
  BEFORE INSERT OR UPDATE ON public.trades
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_linked_tx_link();

CREATE TRIGGER enforce_posted_tx_installments_trg
  BEFORE INSERT ON public.installments
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_linked_tx_link();

CREATE TRIGGER enforce_posted_tx_transfer_pairs_trg
  BEFORE INSERT OR UPDATE ON public.transfer_pairs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_transfer_pair_links();

-- =============================================================================
-- 5. Narrow RLS UPDATE policy allowing tresorium_app (active owner/member in scope)
--    to cancel pending/dispatched/retry job_outbox rows during import rollback
-- =============================================================================

CREATE POLICY rls_update_app_cancel ON public.job_outbox
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND status IN ('pending', 'dispatched', 'retry')
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND status = 'cancelled'
    AND cancelled_at IS NOT NULL
    AND cancel_reason IS NOT NULL
    AND length(btrim(cancel_reason)) BETWEEN 1 AND 256
    AND lease_expires_at IS NULL
  );
