-- 052_inflation_baskets.sql: M3v2-35 strictly private consented personal inflation
-- receipt-item baskets (`inflation_baskets` & `basket_items`) with pack size/unit
-- normalization for shrinkflation detection.
--
-- Security & Integrity invariants:
-- - Both tables are strictly private (`visibility = 'private'` CHECK + 4-column FK
--   to public.scopes + owner-only RLS policies): even a workspace `owner` sees 0 rows
--   of another member's `inflation_baskets` or `basket_items`.
-- - `inflation_baskets` tracks explicit consent (`consent_granted` <-> `consent_granted_at`),
--   monotonic `basket_version`, and explicit `shared_summary_opt_in` (only allowed when
--   consent is granted).
-- - `basket_items` references `public.receipt_items(workspace_id, scope_id, id)` with
--   `ON DELETE RESTRICT`, guarded by trigger to allow ONLY `receipt_items` from the owner's
--   private scope or the workspace's shared scope (NEVER another member's private scope)
--   belonging to a `ready`, non-deleted `receipt` or `invoice` document.
-- - Deferred constraint trigger on `public.documents` prevents changing `doc_type` away
--   from `'receipt'`/`'invoice'` or deleting a document while referenced by `basket_items`.
-- - `FORCE ROW LEVEL SECURITY` + `REVOKE ALL` from non-runtime roles + immutability triggers.

-- =============================================================================
-- 1. public.inflation_baskets (strictly private per-user consent & basket root)
-- =============================================================================

CREATE TABLE public.inflation_baskets (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT inflation_baskets_visibility_check CHECK (visibility = 'private'),
  consent_granted boolean NOT NULL DEFAULT false,
  consent_granted_at timestamptz NULL,
  basket_version bigint NOT NULL DEFAULT 1
    CONSTRAINT inflation_baskets_basket_version_check CHECK (basket_version >= 1),
  shared_summary_opt_in boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT inflation_baskets_revision_check CHECK (revision >= 1),

  CONSTRAINT inflation_baskets_consent_timestamp_check CHECK (
    (consent_granted = true AND consent_granted_at IS NOT NULL)
    OR (consent_granted = false AND consent_granted_at IS NULL)
  ),
  CONSTRAINT inflation_baskets_shared_summary_requires_consent_check CHECK (
    shared_summary_opt_in = false OR consent_granted = true
  ),
  CONSTRAINT inflation_baskets_ws_owner_unique
    UNIQUE (workspace_id, owner_user_id),
  CONSTRAINT inflation_baskets_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT inflation_baskets_ws_scope_owner_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, id),
  CONSTRAINT inflation_baskets_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX inflation_baskets_scope_fk_idx
  ON public.inflation_baskets (workspace_id, scope_id, owner_user_id, visibility);

CREATE FUNCTION app_rls.enforce_inflation_basket_immutability()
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
    RAISE EXCEPTION 'inflation_baskets identity, scope, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF NEW.basket_version < OLD.basket_version THEN
    RAISE EXCEPTION 'inflation_baskets.basket_version must be monotonically non-decreasing'
      USING ERRCODE = '23514', CONSTRAINT = 'inflation_baskets_basket_version_check';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_inflation_basket_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER inflation_baskets_immutable_trg
  BEFORE UPDATE ON public.inflation_baskets
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_inflation_basket_immutability();

SELECT app_rls.apply_domain_table_policies('public.inflation_baskets'::regclass);
REVOKE ALL ON TABLE public.inflation_baskets
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Narrow policies strictly to private caller ownership (no shared access)
DROP POLICY rls_select ON public.inflation_baskets;
DROP POLICY rls_insert ON public.inflation_baskets;
DROP POLICY rls_update ON public.inflation_baskets;
DROP POLICY rls_delete ON public.inflation_baskets;

CREATE POLICY rls_select ON public.inflation_baskets
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.inflation_baskets
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.inflation_baskets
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

CREATE POLICY rls_delete ON public.inflation_baskets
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
-- 2. public.basket_items (strictly private SKU/pack/unit receipt line items)
-- =============================================================================

CREATE TABLE public.basket_items (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private'
    CONSTRAINT basket_items_visibility_check CHECK (visibility = 'private'),
  basket_id uuid NOT NULL,
  receipt_item_scope_id uuid NOT NULL,
  receipt_item_id uuid NOT NULL,
  product_key text NOT NULL
    CONSTRAINT basket_items_product_key_check CHECK (
      length(btrim(product_key)) BETWEEN 1 AND 120
      AND product_key = btrim(product_key)
    ),
  pack_atoms numeric(78, 0) NOT NULL
    CONSTRAINT basket_items_pack_atoms_check CHECK (pack_atoms > 0),
  pack_scale integer NOT NULL
    CONSTRAINT basket_items_pack_scale_check CHECK (pack_scale BETWEEN 0 AND 12),
  unit text NOT NULL
    CONSTRAINT basket_items_unit_check CHECK (unit IN ('g', 'kg', 'ml', 'l', 'piece')),
  confirmed boolean NOT NULL DEFAULT false,
  confirmed_receipt_revision bigint NULL
    CONSTRAINT basket_items_confirmed_receipt_revision_check CHECK (
      confirmed_receipt_revision IS NULL OR confirmed_receipt_revision >= 1
    ),
  confirmed_label text NULL,
  confirmed_quantity_milli bigint NULL
    CONSTRAINT basket_items_confirmed_quantity_milli_check CHECK (
      confirmed_quantity_milli IS NULL OR confirmed_quantity_milli > 0
    ),
  confirmed_amount_minor bigint NULL
    CONSTRAINT basket_items_confirmed_amount_minor_check CHECK (
      confirmed_amount_minor IS NULL OR confirmed_amount_minor > 0
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT basket_items_revision_check CHECK (revision >= 1),

  CONSTRAINT basket_items_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT basket_items_ws_basket_receipt_item_unique
    UNIQUE (workspace_id, basket_id, receipt_item_id),
  CONSTRAINT basket_items_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT basket_items_basket_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, basket_id)
    REFERENCES public.inflation_baskets(workspace_id, scope_id, owner_user_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT basket_items_receipt_item_fk
    FOREIGN KEY (workspace_id, receipt_item_scope_id, receipt_item_id)
    REFERENCES public.receipt_items(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX basket_items_scope_fk_idx
  ON public.basket_items (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX basket_items_basket_fk_idx
  ON public.basket_items (workspace_id, scope_id, owner_user_id, basket_id);

CREATE INDEX basket_items_receipt_item_fk_idx
  ON public.basket_items (workspace_id, receipt_item_scope_id, receipt_item_id);

CREATE INDEX basket_items_ws_basket_product_idx
  ON public.basket_items (workspace_id, basket_id, product_key, id);

CREATE FUNCTION app_rls.enforce_basket_item_immutability()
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
     OR NEW.basket_id IS DISTINCT FROM OLD.basket_id
     OR NEW.receipt_item_scope_id IS DISTINCT FROM OLD.receipt_item_scope_id
     OR NEW.receipt_item_id IS DISTINCT FROM OLD.receipt_item_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'basket_items identity, scope, basket_id, receipt_item reference, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_basket_item_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Guard: receipt_item_scope_id must be caller's own private scope or workspace shared scope,
-- and referenced receipt_item must belong to a ready, non-deleted receipt or invoice document.
CREATE FUNCTION app_rls.enforce_basket_item_receipt_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ri_visibility text;
  v_ri_owner_user_id uuid;
  v_doc_type text;
  v_doc_status text;
  v_doc_deleted_at timestamptz;
BEGIN
  SELECT s.visibility, s.owner_user_id
    INTO v_ri_visibility, v_ri_owner_user_id
  FROM public.scopes AS s
  WHERE s.workspace_id = NEW.workspace_id
    AND s.id = NEW.receipt_item_scope_id;

  IF NOT FOUND OR NOT (
    v_ri_visibility = 'shared'
    OR (v_ri_visibility = 'private' AND v_ri_owner_user_id = NEW.owner_user_id)
  ) THEN
    RAISE EXCEPTION 'basket_items may only reference receipt_items in the basket owner private scope or the workspace shared scope'
      USING ERRCODE = '23514', CONSTRAINT = 'basket_items_receipt_scope_forbidden';
  END IF;

  SELECT d.doc_type, d.status, d.deleted_at
    INTO v_doc_type, v_doc_status, v_doc_deleted_at
  FROM public.documents AS d
  JOIN public.receipt_items AS ri
    ON ri.workspace_id = d.workspace_id
   AND ri.scope_id = d.scope_id
   AND ri.document_id = d.id
  WHERE ri.workspace_id = NEW.workspace_id
    AND ri.scope_id = NEW.receipt_item_scope_id
    AND ri.id = NEW.receipt_item_id
  FOR SHARE OF d, ri;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Referenced receipt_item or parent document does not exist'
      USING ERRCODE = '23503', CONSTRAINT = 'basket_items_receipt_item_fk';
  END IF;

  IF v_doc_type NOT IN ('receipt', 'invoice') THEN
    RAISE EXCEPTION 'basket_items may only reference receipt or invoice documents (got %)', v_doc_type
      USING ERRCODE = '23514', CONSTRAINT = 'basket_items_document_type_check';
  END IF;

  IF v_doc_status <> 'ready' OR v_doc_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'basket_items may only reference ready, non-deleted documents'
      USING ERRCODE = '23514', CONSTRAINT = 'basket_items_document_ready_check';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_basket_item_receipt_guard()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deferred guard on public.documents: re-read CURRENT row state at commit time
-- and forbid mutating doc_type away from receipt/invoice or marking a document
-- deleted/non-ready while any basket_items row references its receipt_items.
CREATE FUNCTION app_rls.enforce_document_basket_items_deferred()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_doc record;
  v_has_basket_refs boolean;
BEGIN
  SELECT d.doc_type, d.status, d.deleted_at
    INTO v_doc
  FROM public.documents AS d
  WHERE d.workspace_id = NEW.workspace_id
    AND d.scope_id = NEW.scope_id
    AND d.id = NEW.id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_doc.doc_type IN ('receipt', 'invoice')
     AND v_doc.status = 'ready'
     AND v_doc.deleted_at IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.receipt_items AS ri
    JOIN public.basket_items AS bi
      ON bi.workspace_id = ri.workspace_id
     AND bi.receipt_item_scope_id = ri.scope_id
     AND bi.receipt_item_id = ri.id
    WHERE ri.workspace_id = NEW.workspace_id
      AND ri.scope_id = NEW.scope_id
      AND ri.document_id = NEW.id
  ) INTO v_has_basket_refs;

  IF v_has_basket_refs THEN
    IF v_doc.doc_type NOT IN ('receipt', 'invoice') THEN
      RAISE EXCEPTION 'Cannot change document doc_type to % while receipt_items are referenced by inflation basket_items', v_doc.doc_type
        USING ERRCODE = '23514', CONSTRAINT = 'basket_items_document_type_check';
    ELSE
      RAISE EXCEPTION 'Cannot revoke or delete document while receipt_items are referenced by inflation basket_items'
        USING ERRCODE = '23514', CONSTRAINT = 'basket_items_document_ready_check';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_document_basket_items_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deferred guard on public.receipt_items: forbid reparenting a receipt_item
-- referenced by basket_items onto a non-receipt/non-invoice or non-ready/deleted document.
CREATE FUNCTION app_rls.enforce_receipt_item_reparent_basket_deferred()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ri record;
  v_doc record;
  v_has_basket_refs boolean;
BEGIN
  SELECT ri.workspace_id, ri.scope_id, ri.id, ri.document_id
    INTO v_ri
  FROM public.receipt_items AS ri
  WHERE ri.workspace_id = NEW.workspace_id
    AND ri.scope_id = NEW.scope_id
    AND ri.id = NEW.id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT d.doc_type, d.status, d.deleted_at
    INTO v_doc
  FROM public.documents AS d
  WHERE d.workspace_id = v_ri.workspace_id
    AND d.scope_id = v_ri.scope_id
    AND d.id = v_ri.document_id
  FOR SHARE;

  SELECT EXISTS (
    SELECT 1
    FROM public.basket_items AS bi
    WHERE bi.workspace_id = v_ri.workspace_id
      AND bi.receipt_item_scope_id = v_ri.scope_id
      AND bi.receipt_item_id = v_ri.id
  ) INTO v_has_basket_refs;

  IF NOT v_has_basket_refs THEN
    RETURN NULL;
  END IF;

  IF NOT FOUND OR v_doc.doc_type NOT IN ('receipt', 'invoice') THEN
    RAISE EXCEPTION 'Cannot reparent receipt_item referenced by inflation basket_items to non-receipt/non-invoice document'
      USING ERRCODE = '23514', CONSTRAINT = 'basket_items_document_type_check';
  END IF;

  IF v_doc.status <> 'ready' OR v_doc.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot reparent receipt_item referenced by inflation basket_items to non-ready or deleted document'
      USING ERRCODE = '23514', CONSTRAINT = 'basket_items_document_ready_check';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_receipt_item_reparent_basket_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Non-disclosing, non-blocking cleanup for shared receipt maintenance:
-- Releases basket_items referencing shared-scope receipt_items ONLY when owned by
-- another member, belonging to a revoked-consent basket, or belonging to a
-- non-active workspace member. Returns void to avoid any existence oracle.
CREATE FUNCTION app_rls.release_non_owner_or_revoked_basket_refs(
  p_workspace_id uuid,
  p_scope_id uuid,
  p_receipt_item_ids uuid[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_scope_visibility text;
  v_caller_user_id uuid;
BEGIN
  IF p_workspace_id IS NULL
     OR p_scope_id IS NULL
     OR p_workspace_id <> app_rls.ctx_workspace_id()
     OR NOT app_rls.verify_context(ARRAY['owner', 'member']) THEN
    RAISE EXCEPTION 'Unauthorized scope context for release_non_owner_or_revoked_basket_refs'
      USING ERRCODE = '42501';
  END IF;

  IF p_receipt_item_ids IS NULL OR cardinality(p_receipt_item_ids) = 0 THEN
    RETURN;
  END IF;

  SELECT s.visibility
    INTO v_scope_visibility
  FROM public.scopes AS s
  WHERE s.workspace_id = p_workspace_id
    AND s.id = p_scope_id;

  IF NOT FOUND OR v_scope_visibility <> 'shared' THEN
    RETURN;
  END IF;

  v_caller_user_id := app_rls.ctx_user_id();

  DELETE FROM public.basket_items AS bi
  USING public.inflation_baskets AS ib
  WHERE bi.workspace_id = p_workspace_id
    AND bi.receipt_item_scope_id = p_scope_id
    AND bi.receipt_item_id = ANY(p_receipt_item_ids)
    AND ib.workspace_id = bi.workspace_id
    AND ib.scope_id = bi.scope_id
    AND ib.owner_user_id = bi.owner_user_id
    AND ib.id = bi.basket_id
    AND (
      bi.owner_user_id <> v_caller_user_id
      OR ib.consent_granted = false
      OR NOT EXISTS (
        SELECT 1
        FROM public.memberships AS m
        WHERE m.workspace_id = p_workspace_id
          AND m.user_id = bi.owner_user_id
          AND m.status = 'active'
      )
    );
END;
$$;

REVOKE ALL ON FUNCTION app_rls.release_non_owner_or_revoked_basket_refs(uuid, uuid, uuid[])
  FROM PUBLIC, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.release_non_owner_or_revoked_basket_refs(uuid, uuid, uuid[])
  TO tresorium_app;

CREATE TRIGGER a_basket_items_immutable_trg
  BEFORE UPDATE ON public.basket_items
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_basket_item_immutability();

CREATE TRIGGER b_basket_items_receipt_guard_trg
  BEFORE INSERT OR UPDATE ON public.basket_items
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_basket_item_receipt_guard();

CREATE CONSTRAINT TRIGGER documents_basket_items_deferred_trg
  AFTER UPDATE OF doc_type, status, deleted_at ON public.documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_document_basket_items_deferred();

CREATE CONSTRAINT TRIGGER receipt_items_basket_reparent_deferred_trg
  AFTER UPDATE OF document_id ON public.receipt_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_receipt_item_reparent_basket_deferred();

SELECT app_rls.apply_domain_table_policies('public.basket_items'::regclass);
REVOKE ALL ON TABLE public.basket_items
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Narrow policies strictly to private caller ownership (no shared access)
DROP POLICY rls_select ON public.basket_items;
DROP POLICY rls_insert ON public.basket_items;
DROP POLICY rls_update ON public.basket_items;
DROP POLICY rls_delete ON public.basket_items;

CREATE POLICY rls_select ON public.basket_items
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.basket_items
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.basket_items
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

CREATE POLICY rls_delete ON public.basket_items
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );
