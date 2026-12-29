-- 047_asset_links.sql: Unified asset cost allocations & same-scope asset_id evidence links (M3v2-27)
--
-- Changes:
--   1. public.splits                  - Add UNIQUE (workspace_id, scope_id, transaction_id, id)
--   2. public.asset_cost_parts        - Single ledger-sourced cost allocations (whole tx OR splits, never both)
--   3. Deferred constraint triggers   - Enforce disjointness, sign, and sum across asset_cost_parts, transactions & splits
--   4. Optional same-scope asset_id   - Extend documents, receipt_items, document_warranty_alerts, scheduled_flows
--                                       with warranty alert asset inheritance from parent document
--
-- Invariants:
-- - Zero changes to append-only public.appraisals or public.installments.
-- - Reuses existing contracts.asset_id, projects.asset_id, and loans.property_id without duplication.
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Deterministic lock order: BEFORE trigger acquires FOR UPDATE on transactions BEFORE FOR SHARE posted-tx check.

-- =============================================================================
-- 1. Extend public.splits with (workspace_id, scope_id, transaction_id, id) UNIQUE
-- =============================================================================

ALTER TABLE public.splits
  ADD CONSTRAINT splits_ws_scope_tx_id_unique
    UNIQUE (workspace_id, scope_id, transaction_id, id);

-- =============================================================================
-- 2. public.asset_cost_parts
-- =============================================================================

CREATE TABLE public.asset_cost_parts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT asset_cost_parts_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  split_id uuid NULL,
  minor bigint NOT NULL
    CONSTRAINT asset_cost_parts_minor_check CHECK (minor > 0),
  kind text NOT NULL
    CONSTRAINT asset_cost_parts_kind_check CHECK (
      kind IN (
        'fuel',
        'charging',
        'insurance',
        'service',
        'tires',
        'parking_tolls',
        'inspection',
        'wash_other',
        'financing_fee',
        'utilities',
        'admin_hoa',
        'property_tax',
        'maintenance',
        'renovation',
        'capex',
        'other'
      )
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT asset_cost_parts_revision_check CHECK (revision >= 1),

  CONSTRAINT asset_cost_parts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT asset_cost_parts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT asset_cost_parts_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT asset_cost_parts_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT asset_cost_parts_split_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, transaction_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX asset_cost_parts_scope_fk_idx
  ON public.asset_cost_parts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX asset_cost_parts_ws_scope_asset_idx
  ON public.asset_cost_parts (workspace_id, scope_id, asset_id, created_at DESC, id DESC);

CREATE INDEX asset_cost_parts_ws_scope_tx_idx
  ON public.asset_cost_parts (workspace_id, scope_id, transaction_id, split_id);

CREATE INDEX asset_cost_parts_ws_scope_split_idx
  ON public.asset_cost_parts (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

CREATE UNIQUE INDEX asset_cost_parts_ws_scope_tx_whole_uidx
  ON public.asset_cost_parts (workspace_id, scope_id, transaction_id)
  WHERE split_id IS NULL;

CREATE FUNCTION app_rls.enforce_asset_cost_part_immutability()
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
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Asset cost part identity, scope, transaction_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_asset_cost_part_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.lock_asset_cost_part_transaction()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_transaction_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_workspace_id := OLD.workspace_id;
    v_scope_id := OLD.scope_id;
    v_transaction_id := OLD.transaction_id;
  ELSE
    v_workspace_id := NEW.workspace_id;
    v_scope_id := NEW.scope_id;
    v_transaction_id := NEW.transaction_id;
  END IF;

  -- Acquire FOR UPDATE on parent transaction BEFORE FOR SHARE posted-tx trigger
  -- to serialize concurrent allocations and prevent lock-upgrade deadlocks.
  PERFORM 1
  FROM public.transactions AS t
  WHERE t.workspace_id = v_workspace_id
    AND t.scope_id = v_scope_id
    AND t.id = v_transaction_id
  FOR UPDATE;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_asset_cost_part_transaction()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_asset_cost_parts_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_transaction_id uuid;
  v_tx_amount_minor bigint;
  v_tx_status text;
  v_tx_voided_at timestamptz;
  v_tx_posting_kind text;
  v_whole_count bigint;
  v_split_count bigint;
  v_total_minor numeric(78, 0);
  v_bad_split_sign boolean;
  v_bad_split_sum boolean;
BEGIN
  IF TG_TABLE_NAME = 'transactions' THEN
    v_workspace_id := NEW.workspace_id;
    v_scope_id := NEW.scope_id;
    v_transaction_id := NEW.id;
  ELSIF TG_TABLE_NAME = 'splits' THEN
    v_workspace_id := COALESCE(NEW.workspace_id, OLD.workspace_id);
    v_scope_id := COALESCE(NEW.scope_id, OLD.scope_id);
    v_transaction_id := COALESCE(NEW.transaction_id, OLD.transaction_id);
  ELSE
    v_workspace_id := COALESCE(NEW.workspace_id, OLD.workspace_id);
    v_scope_id := COALESCE(NEW.scope_id, OLD.scope_id);
    v_transaction_id := COALESCE(NEW.transaction_id, OLD.transaction_id);
  END IF;

  IF v_transaction_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE acp.split_id IS NULL),
    COUNT(*) FILTER (WHERE acp.split_id IS NOT NULL),
    COALESCE(SUM(acp.minor::numeric(78, 0)), 0)
    INTO v_whole_count, v_split_count, v_total_minor
  FROM public.asset_cost_parts AS acp
  WHERE acp.workspace_id = v_workspace_id
    AND acp.scope_id = v_scope_id
    AND acp.transaction_id = v_transaction_id;

  IF v_whole_count = 0 AND v_split_count = 0 THEN
    RETURN NULL;
  END IF;

  SELECT t.amount_minor, t.status, t.voided_at, t.posting_kind
    INTO v_tx_amount_minor, v_tx_status, v_tx_voided_at, v_tx_posting_kind
  FROM public.transactions AS t
  WHERE t.workspace_id = v_workspace_id
    AND t.scope_id = v_scope_id
    AND t.id = v_transaction_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_tx_status <> 'posted' OR v_tx_voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot allocate or void a transaction referenced by asset_cost_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_linked_tx_void_forbidden';
  END IF;

  IF v_tx_posting_kind <> 'ordinary' THEN
    RAISE EXCEPTION 'Balance adjustment transactions cannot be allocated in asset_cost_parts'
      USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_balance_adjustment_forbidden';
  END IF;

  IF v_whole_count > 0 AND v_split_count > 0 THEN
    RAISE EXCEPTION 'Cannot mix whole-transaction and split asset cost allocations on the same transaction'
      USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_disjointness';
  END IF;

  IF v_whole_count > 1 THEN
    RAISE EXCEPTION 'Whole-transaction asset cost allocation permits at most one entry without splits'
      USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_whole_tx_single';
  END IF;

  IF v_tx_amount_minor >= 0 THEN
    RAISE EXCEPTION 'Asset cost allocations require an expense (negative) transaction amount'
      USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_sign_compatibility';
  END IF;

  IF v_total_minor > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
    RAISE EXCEPTION 'Allocated asset_cost_parts sum (%) exceeds transaction amount (%)',
      v_total_minor, ABS(v_tx_amount_minor::numeric(78, 0))
      USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_over_allocation';
  END IF;

  IF v_split_count > 0 THEN
    SELECT
      COALESCE(BOOL_OR(s.amount_minor >= 0), false),
      COALESCE(BOOL_OR(grp.split_sum > ABS(s.amount_minor::numeric(78, 0))), false)
      INTO v_bad_split_sign, v_bad_split_sum
    FROM (
      SELECT
        acp.split_id,
        SUM(acp.minor::numeric(78, 0)) AS split_sum
      FROM public.asset_cost_parts AS acp
      WHERE acp.workspace_id = v_workspace_id
        AND acp.scope_id = v_scope_id
        AND acp.transaction_id = v_transaction_id
        AND acp.split_id IS NOT NULL
      GROUP BY acp.split_id
    ) AS grp
    JOIN public.splits AS s
      ON s.workspace_id = v_workspace_id
     AND s.scope_id = v_scope_id
     AND s.transaction_id = v_transaction_id
     AND s.id = grp.split_id;

    IF v_bad_split_sign THEN
      RAISE EXCEPTION 'Asset cost allocations on splits require negative (expense) split amounts'
        USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_sign_compatibility';
    END IF;

    IF v_bad_split_sum THEN
      RAISE EXCEPTION 'Allocated asset_cost_parts sum exceeds source split amount'
        USING ERRCODE = '23514', CONSTRAINT = 'asset_cost_parts_over_allocation';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_asset_cost_parts_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_asset_cost_parts_immutable_trg
  BEFORE UPDATE ON public.asset_cost_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_asset_cost_part_immutability();

CREATE TRIGGER b_asset_cost_parts_lock_tx_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.asset_cost_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_asset_cost_part_transaction();

CREATE TRIGGER c_enforce_posted_tx_asset_cost_parts_trg
  BEFORE INSERT OR UPDATE ON public.asset_cost_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_asset_cost_parts_trg
  BEFORE INSERT OR UPDATE ON public.asset_cost_parts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE CONSTRAINT TRIGGER asset_cost_parts_deferred_invariants_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.asset_cost_parts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_asset_cost_parts_deferred();

CREATE CONSTRAINT TRIGGER transactions_asset_cost_parts_deferred_trg
  AFTER UPDATE OF amount_minor, status, voided_at, posting_kind ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_asset_cost_parts_deferred();

CREATE CONSTRAINT TRIGGER splits_asset_cost_parts_deferred_trg
  AFTER UPDATE OF amount_minor, transaction_id ON public.splits
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_asset_cost_parts_deferred();

SELECT app_rls.apply_domain_table_policies('public.asset_cost_parts'::regclass);
REVOKE ALL ON TABLE public.asset_cost_parts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. Optional same-scope asset_id on documents, receipt_items,
--    document_warranty_alerts (with document inheritance), and scheduled_flows
-- =============================================================================

ALTER TABLE public.documents
  ADD COLUMN asset_id uuid NULL,
  ADD CONSTRAINT documents_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX documents_ws_scope_asset_idx
  ON public.documents (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

ALTER TABLE public.receipt_items
  ADD COLUMN asset_id uuid NULL,
  ADD CONSTRAINT receipt_items_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX receipt_items_ws_scope_asset_idx
  ON public.receipt_items (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

ALTER TABLE public.document_warranty_alerts
  ADD COLUMN asset_id uuid NULL,
  ADD CONSTRAINT document_warranty_alerts_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX document_warranty_alerts_ws_scope_asset_idx
  ON public.document_warranty_alerts (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

ALTER TABLE public.scheduled_flows
  ADD COLUMN asset_id uuid NULL,
  ADD CONSTRAINT scheduled_flows_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX scheduled_flows_ws_scope_asset_idx
  ON public.scheduled_flows (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

-- Inherit asset_id onto newly inserted warranty alerts when not explicitly specified
CREATE FUNCTION app_rls.inherit_document_warranty_alert_asset()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_doc_asset_id uuid;
BEGIN
  IF NEW.asset_id IS NULL THEN
    SELECT d.asset_id
      INTO v_doc_asset_id
    FROM public.documents AS d
    WHERE d.workspace_id = NEW.workspace_id
      AND d.scope_id = NEW.scope_id
      AND d.id = NEW.document_id;

    IF FOUND AND v_doc_asset_id IS NOT NULL THEN
      NEW.asset_id := v_doc_asset_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.inherit_document_warranty_alert_asset()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER document_warranty_alerts_inherit_asset_trg
  BEFORE INSERT ON public.document_warranty_alerts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.inherit_document_warranty_alert_asset();

-- Propagate document.asset_id updates to inherited document_warranty_alerts
CREATE FUNCTION app_rls.propagate_document_asset_to_warranty_alerts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.asset_id IS NOT DISTINCT FROM OLD.asset_id THEN
    RETURN NEW;
  END IF;

  UPDATE public.document_warranty_alerts AS a
  SET asset_id = NEW.asset_id,
      updated_at = now(),
      revision = a.revision + 1
  WHERE a.workspace_id = NEW.workspace_id
    AND a.scope_id = NEW.scope_id
    AND a.document_id = NEW.id
    AND (a.asset_id IS NULL OR a.asset_id IS NOT DISTINCT FROM OLD.asset_id)
    AND a.asset_id IS DISTINCT FROM NEW.asset_id;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.propagate_document_asset_to_warranty_alerts()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER documents_propagate_asset_to_warranties_trg
  AFTER UPDATE OF asset_id ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.propagate_document_asset_to_warranty_alerts();
