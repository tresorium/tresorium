-- 018_receipts.sql: RLS-protected M2-13 document-transaction N:M allocated links,
-- manual receipt line items (with discounts & categories), and M2-14-ready archive
-- metadata, full-text search (search_tsv GIN), and warranty/statutory reminder alerts.

-- =============================================================================
-- 1. Extend public.documents with M2-13 / M2-14 metadata, warranties & FTS vector
-- =============================================================================

ALTER TABLE public.documents
  ADD COLUMN vendor_name text NULL
    CONSTRAINT documents_vendor_name_check CHECK (
      vendor_name IS NULL OR char_length(vendor_name) <= 200
    ),
  ADD COLUMN notes text NULL
    CONSTRAINT documents_notes_check CHECK (
      notes IS NULL OR char_length(notes) <= 2000
    ),
  ADD COLUMN warranty_until date NULL,
  ADD COLUMN statutory_warranty_until date NULL,
  ADD COLUMN search_tsv tsvector NOT NULL DEFAULT ''::tsvector;

CREATE INDEX documents_search_tsv_gin_idx
  ON public.documents USING GIN (search_tsv);

CREATE INDEX documents_ws_scope_warranty_idx
  ON public.documents (workspace_id, scope_id, warranty_until)
  WHERE status = 'ready' AND warranty_until IS NOT NULL;

CREATE INDEX documents_ws_scope_statutory_warranty_idx
  ON public.documents (workspace_id, scope_id, statutory_warranty_until)
  WHERE status = 'ready' AND statutory_warranty_until IS NOT NULL;

-- =============================================================================
-- 2. public.document_transaction_links (N:M allocated links, strictly same-scope)
-- =============================================================================

CREATE TABLE public.document_transaction_links (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT document_transaction_links_visibility_check CHECK (
      visibility IN ('private', 'shared')
    ),
  document_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  allocated_minor bigint NOT NULL
    CONSTRAINT document_transaction_links_allocated_minor_check CHECK (
      allocated_minor > 0
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT document_transaction_links_revision_check CHECK (revision >= 1),

  CONSTRAINT document_transaction_links_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT document_transaction_links_ws_scope_doc_tx_unique
    UNIQUE (workspace_id, scope_id, document_id, transaction_id),
  CONSTRAINT document_transaction_links_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT document_transaction_links_document_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, document_id)
    REFERENCES public.documents(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT document_transaction_links_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX document_transaction_links_scope_fk_idx
  ON public.document_transaction_links (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX document_transaction_links_ws_scope_doc_idx
  ON public.document_transaction_links (workspace_id, scope_id, document_id);

CREATE INDEX document_transaction_links_ws_scope_tx_idx
  ON public.document_transaction_links (workspace_id, scope_id, transaction_id);

CREATE FUNCTION app_rls.enforce_document_transaction_link_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Document-transaction link id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_document_transaction_link_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER document_transaction_links_immutable_trg
  BEFORE UPDATE ON public.document_transaction_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_document_transaction_link_immutability();

SELECT app_rls.apply_domain_table_policies('public.document_transaction_links'::regclass);
REVOKE ALL ON TABLE public.document_transaction_links
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.receipt_items (manual line items, per-line/basket discounts & categories)
-- =============================================================================

CREATE TABLE public.receipt_items (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT receipt_items_visibility_check CHECK (
      visibility IN ('private', 'shared')
    ),
  document_id uuid NOT NULL,
  line_no integer NOT NULL
    CONSTRAINT receipt_items_line_no_check CHECK (line_no >= 1),
  label text NOT NULL
    CONSTRAINT receipt_items_label_check CHECK (
      char_length(btrim(label)) BETWEEN 1 AND 200
    ),
  quantity_milli integer NOT NULL DEFAULT 1000
    CONSTRAINT receipt_items_quantity_milli_check CHECK (quantity_milli > 0),
  gross_minor bigint NOT NULL
    CONSTRAINT receipt_items_gross_minor_check CHECK (gross_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT receipt_items_discount_minor_check CHECK (discount_minor >= 0),
  amount_minor bigint NOT NULL
    CONSTRAINT receipt_items_amount_minor_check CHECK (
      amount_minor = gross_minor - discount_minor
    ),
  category_id uuid NULL,
  notes text NULL
    CONSTRAINT receipt_items_notes_check CHECK (
      notes IS NULL OR char_length(notes) <= 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT receipt_items_revision_check CHECK (revision >= 1),

  CONSTRAINT receipt_items_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT receipt_items_ws_scope_doc_line_unique
    UNIQUE (workspace_id, scope_id, document_id, line_no),
  CONSTRAINT receipt_items_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT receipt_items_document_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, document_id)
    REFERENCES public.documents(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT receipt_items_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX receipt_items_scope_fk_idx
  ON public.receipt_items (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX receipt_items_ws_scope_doc_line_idx
  ON public.receipt_items (workspace_id, scope_id, document_id, line_no);

CREATE INDEX receipt_items_ws_scope_category_idx
  ON public.receipt_items (workspace_id, scope_id, category_id)
  WHERE category_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_receipt_item_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Receipt item id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_receipt_item_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER receipt_items_immutable_trg
  BEFORE UPDATE ON public.receipt_items
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_receipt_item_immutability();

SELECT app_rls.apply_domain_table_policies('public.receipt_items'::regclass);
REVOKE ALL ON TABLE public.receipt_items
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. public.document_warranty_alerts (M2-14 ready 30d/7d warranty & rękojmia alerts)
-- =============================================================================

CREATE TABLE public.document_warranty_alerts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT document_warranty_alerts_visibility_check CHECK (
      visibility IN ('private', 'shared')
    ),
  document_id uuid NOT NULL,
  warranty_kind text NOT NULL
    CONSTRAINT document_warranty_alerts_kind_check CHECK (
      warranty_kind IN ('warranty', 'statutory')
    ),
  due_on date NOT NULL,
  window_days integer NOT NULL
    CONSTRAINT document_warranty_alerts_window_days_check CHECK (
      window_days IN (30, 7)
    ),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT document_warranty_alerts_status_check CHECK (
      status IN ('active', 'acknowledged', 'cancelled')
    ),
  notified_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT document_warranty_alerts_revision_check CHECK (revision >= 1),

  CONSTRAINT document_warranty_alerts_cancelled_at_check CHECK (
    (status = 'cancelled') = (cancelled_at IS NOT NULL)
  ),
  CONSTRAINT document_warranty_alerts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT document_warranty_alerts_dedup_unique
    UNIQUE (workspace_id, scope_id, document_id, warranty_kind, due_on, window_days),
  CONSTRAINT document_warranty_alerts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT document_warranty_alerts_document_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, document_id)
    REFERENCES public.documents(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX document_warranty_alerts_scope_fk_idx
  ON public.document_warranty_alerts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX document_warranty_alerts_ws_scope_doc_idx
  ON public.document_warranty_alerts (workspace_id, scope_id, document_id);

CREATE INDEX document_warranty_alerts_ws_scope_active_due_idx
  ON public.document_warranty_alerts (workspace_id, scope_id, due_on ASC, id ASC)
  WHERE status = 'active';

CREATE FUNCTION app_rls.enforce_document_warranty_alert_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Document warranty alert id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_document_warranty_alert_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER document_warranty_alerts_immutable_trg
  BEFORE UPDATE ON public.document_warranty_alerts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_document_warranty_alert_immutability();

SELECT app_rls.apply_domain_table_policies('public.document_warranty_alerts'::regclass);
REVOKE ALL ON TABLE public.document_warranty_alerts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
