-- 060_business_costs.sql: Conditional business vehicle & expense cost allocations
-- with document/expense sum checks, whole-vs-split exclusivity, FORCE RLS, restrictive
-- business workspace policy, and ledger/document mutation protection (M3v2-58).

CREATE TABLE public.business_cost_allocations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT business_cost_allocations_visibility_check CHECK (visibility IN ('private', 'shared')),
  document_id uuid NULL,
  transaction_id uuid NOT NULL,
  split_id uuid NULL,
  asset_id uuid NULL,
  profile_version text NOT NULL
    CONSTRAINT business_cost_allocations_profile_version_check CHECK (length(btrim(profile_version)) BETWEEN 1 AND 64),
  net_minor bigint NOT NULL
    CONSTRAINT business_cost_allocations_net_non_negative_check CHECK (net_minor >= 0),
  vat_minor bigint NOT NULL
    CONSTRAINT business_cost_allocations_vat_non_negative_check CHECK (vat_minor >= 0),
  deductible_vat_minor bigint NOT NULL
    CONSTRAINT business_cost_allocations_deductible_vat_check CHECK (
      deductible_vat_minor >= 0 AND deductible_vat_minor <= vat_minor
    ),
  kup_minor bigint NOT NULL
    CONSTRAINT business_cost_allocations_kup_check CHECK (
      kup_minor >= 0 AND kup_minor <= net_minor + (vat_minor - deductible_vat_minor)
    ),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT business_cost_allocations_revision_check CHECK (revision >= 1),
  CONSTRAINT business_cost_allocations_gross_positive_check CHECK (net_minor + vat_minor > 0),
  CONSTRAINT business_cost_allocations_ws_scope_id_unique UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT business_cost_allocations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT business_cost_allocations_document_fk
    FOREIGN KEY (workspace_id, scope_id, document_id)
    REFERENCES public.documents(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT business_cost_allocations_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT business_cost_allocations_split_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, transaction_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT business_cost_allocations_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX business_cost_allocations_scope_fk_idx
  ON public.business_cost_allocations (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX business_cost_allocations_ws_scope_tx_idx
  ON public.business_cost_allocations (workspace_id, scope_id, transaction_id);

CREATE INDEX business_cost_allocations_ws_scope_split_idx
  ON public.business_cost_allocations (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

CREATE INDEX business_cost_allocations_ws_scope_doc_idx
  ON public.business_cost_allocations (workspace_id, scope_id, document_id)
  WHERE document_id IS NOT NULL;

CREATE INDEX business_cost_allocations_ws_scope_asset_idx
  ON public.business_cost_allocations (workspace_id, scope_id, asset_id)
  WHERE asset_id IS NOT NULL;

SELECT app_rls.apply_domain_table_policies('public.business_cost_allocations'::regclass);

CREATE POLICY business_cost_allocations_business_kind_restrictive ON public.business_cost_allocations
  AS RESTRICTIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING ((SELECT app_rls.is_business_workspace()))
  WITH CHECK ((SELECT app_rls.is_business_workspace()));

-- Enforce document & expense sum caps, whole-vs-split exclusivity, and ready/posted/outflow invariants
CREATE FUNCTION app_rls.enforce_business_cost_allocation_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tx RECORD;
  v_split RECORD;
  v_doc RECORD;
  v_asset RECORD;
  v_tx_gross_other bigint;
  v_split_gross_other bigint;
  v_doc_gross_other bigint;
  v_doc_net_other bigint;
  v_doc_vat_other bigint;
  v_new_gross bigint;
  v_has_conflict boolean;
BEGIN
  v_new_gross := NEW.net_minor + NEW.vat_minor;

  -- Consistent lock order: transactions -> splits -> documents -> properties
  SELECT t.id, t.amount_minor, t.currency, t.status, t.voided_at, t.posting_kind, t.owner_transfer
    INTO v_tx
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business cost transaction not found in scope'
      USING ERRCODE = '23503';
  END IF;

  IF v_tx.status <> 'posted' OR v_tx.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Business cost allocation requires a posted, non-voided transaction'
      USING ERRCODE = '23P01';
  END IF;

  IF v_tx.posting_kind <> 'ordinary' OR v_tx.owner_transfer IS TRUE THEN
    RAISE EXCEPTION 'Business cost allocation requires an ordinary non-owner-transfer transaction'
      USING ERRCODE = '23P01';
  END IF;

  IF v_tx.amount_minor >= 0 THEN
    RAISE EXCEPTION 'Business cost allocation requires an outflow transaction (amount_minor < 0)'
      USING ERRCODE = '23P01';
  END IF;

  -- Prevent counting the same outflow toward both a business reserve payment and a business cost
  IF EXISTS (
    SELECT 1
    FROM public.reserve_payments AS rp
    WHERE rp.workspace_id = NEW.workspace_id
      AND rp.scope_id = NEW.scope_id
      AND rp.transaction_id = NEW.transaction_id
  ) THEN
    RAISE EXCEPTION 'Cannot allocate business cost on a transaction already used for a business reserve payment'
      USING ERRCODE = '23P01';
  END IF;

  -- Prevent allocating a confirmed internal transfer leg as a business cost
  IF EXISTS (
    SELECT 1
    FROM public.transfer_pairs AS tp
    WHERE tp.workspace_id = NEW.workspace_id
      AND tp.scope_id = NEW.scope_id
      AND tp.status = 'confirmed'
      AND (tp.left_transaction_id = NEW.transaction_id OR tp.right_transaction_id = NEW.transaction_id)
  ) THEN
    RAISE EXCEPTION 'Cannot allocate business cost on a confirmed internal transfer transaction'
      USING ERRCODE = '23P01';
  END IF;

  -- Enforce whole-transaction vs split-level exclusivity
  IF NEW.split_id IS NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.business_cost_allocations AS bca
      WHERE bca.workspace_id = NEW.workspace_id
        AND bca.scope_id = NEW.scope_id
        AND bca.transaction_id = NEW.transaction_id
        AND bca.split_id IS NOT NULL
        AND (TG_OP = 'INSERT' OR bca.id <> NEW.id)
    ) INTO v_has_conflict;
    IF v_has_conflict THEN
      RAISE EXCEPTION 'Cannot mix whole-transaction and split-level business cost allocations'
        USING ERRCODE = '23P01';
    END IF;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM public.business_cost_allocations AS bca
      WHERE bca.workspace_id = NEW.workspace_id
        AND bca.scope_id = NEW.scope_id
        AND bca.transaction_id = NEW.transaction_id
        AND bca.split_id IS NULL
        AND (TG_OP = 'INSERT' OR bca.id <> NEW.id)
    ) INTO v_has_conflict;
    IF v_has_conflict THEN
      RAISE EXCEPTION 'Cannot mix split-level and whole-transaction business cost allocations'
        USING ERRCODE = '23P01';
    END IF;

    SELECT s.id, s.amount_minor
      INTO v_split
    FROM public.splits AS s
    WHERE s.workspace_id = NEW.workspace_id
      AND s.scope_id = NEW.scope_id
      AND s.transaction_id = NEW.transaction_id
      AND s.id = NEW.split_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Business cost split not found for transaction'
        USING ERRCODE = '23503';
    END IF;

    IF v_split.amount_minor >= 0 THEN
      RAISE EXCEPTION 'Business cost split must be an outflow (amount_minor < 0)'
        USING ERRCODE = '23P01';
    END IF;

    SELECT COALESCE(SUM(bca.net_minor + bca.vat_minor), 0)
      INTO v_split_gross_other
    FROM public.business_cost_allocations AS bca
    WHERE bca.workspace_id = NEW.workspace_id
      AND bca.scope_id = NEW.scope_id
      AND bca.split_id = NEW.split_id
      AND (TG_OP = 'INSERT' OR bca.id <> NEW.id);

    IF v_split_gross_other + v_new_gross > (-v_split.amount_minor) THEN
      RAISE EXCEPTION 'Business cost allocation sum exceeds split outflow amount'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  -- Check total allocation sum against transaction outflow
  SELECT COALESCE(SUM(bca.net_minor + bca.vat_minor), 0)
    INTO v_tx_gross_other
  FROM public.business_cost_allocations AS bca
  WHERE bca.workspace_id = NEW.workspace_id
    AND bca.scope_id = NEW.scope_id
    AND bca.transaction_id = NEW.transaction_id
    AND (TG_OP = 'INSERT' OR bca.id <> NEW.id);

  IF v_tx_gross_other + v_new_gross > (-v_tx.amount_minor) THEN
    RAISE EXCEPTION 'Business cost allocation sum exceeds transaction outflow amount'
      USING ERRCODE = '23P01';
  END IF;

  -- Document invariants & sum caps when linked to an archive document
  IF NEW.document_id IS NOT NULL THEN
    SELECT d.id, d.status, d.doc_type, d.currency, d.net_minor, d.vat_minor, d.total_minor
      INTO v_doc
    FROM public.documents AS d
    WHERE d.workspace_id = NEW.workspace_id
      AND d.scope_id = NEW.scope_id
      AND d.id = NEW.document_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Business cost document not found in scope'
        USING ERRCODE = '23503';
    END IF;

    IF v_doc.status <> 'ready' THEN
      RAISE EXCEPTION 'Business cost allocation requires a ready document'
        USING ERRCODE = '23P01';
    END IF;

    IF v_doc.currency IS NOT NULL AND v_doc.currency <> v_tx.currency THEN
      RAISE EXCEPTION 'Business cost document currency must match transaction currency'
        USING ERRCODE = '23P01';
    END IF;

    -- Linked invoice documents MUST be confirmed purchase invoices in business_invoices.
    -- Lock the qualifying business_invoices row FOR SHARE so concurrent direct-SQL
    -- unconfirmation, direction flip, or deletion cannot race and commit alongside us.
    IF v_doc.doc_type = 'invoice' THEN
      PERFORM 1
      FROM public.business_invoices AS bi
      WHERE bi.workspace_id = NEW.workspace_id
        AND bi.scope_id = NEW.scope_id
        AND bi.document_id = NEW.document_id
        AND bi.direction = 'purchase'
        AND bi.confirmed_at IS NOT NULL
      FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Business cost allocation linked to an invoice requires a confirmed purchase invoice'
          USING ERRCODE = '23P01';
      END IF;
    END IF;

    SELECT
      COALESCE(SUM(bca.net_minor + bca.vat_minor), 0),
      COALESCE(SUM(bca.net_minor), 0),
      COALESCE(SUM(bca.vat_minor), 0)
      INTO v_doc_gross_other, v_doc_net_other, v_doc_vat_other
    FROM public.business_cost_allocations AS bca
    WHERE bca.workspace_id = NEW.workspace_id
      AND bca.scope_id = NEW.scope_id
      AND bca.document_id = NEW.document_id
      AND (TG_OP = 'INSERT' OR bca.id <> NEW.id);

    IF v_doc.total_minor IS NOT NULL AND v_doc_gross_other + v_new_gross > abs(v_doc.total_minor) THEN
      RAISE EXCEPTION 'Business cost allocation gross sum exceeds document total_minor'
        USING ERRCODE = '23P01';
    END IF;

    IF v_doc.net_minor IS NOT NULL AND v_doc_net_other + NEW.net_minor > abs(v_doc.net_minor) THEN
      RAISE EXCEPTION 'Business cost allocation net sum exceeds document net_minor'
        USING ERRCODE = '23P01';
    END IF;

    IF v_doc.vat_minor IS NOT NULL AND v_doc_vat_other + NEW.vat_minor > abs(v_doc.vat_minor) THEN
      RAISE EXCEPTION 'Business cost allocation VAT sum exceeds document vat_minor'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  IF NEW.asset_id IS NOT NULL THEN
    SELECT p.id, p.archived_at
      INTO v_asset
    FROM public.properties AS p
    WHERE p.workspace_id = NEW.workspace_id
      AND p.scope_id = NEW.scope_id
      AND p.id = NEW.asset_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Business cost asset not found in scope'
        USING ERRCODE = '23503';
    END IF;

    IF v_asset.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot allocate business cost to an archived asset'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_business_cost_allocation_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER business_cost_allocations_enforce_invariants_trg
  BEFORE INSERT OR UPDATE ON public.business_cost_allocations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_business_cost_allocation_invariants();

-- Guard transactions linked to business_cost_allocations against voiding, owner-transfer, or shrinking amount
CREATE FUNCTION app_rls.guard_transactions_business_cost_allocations()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_allocated bigint;
BEGIN
  SELECT COALESCE(SUM(bca.net_minor + bca.vat_minor), 0)
    INTO v_allocated
  FROM public.business_cost_allocations AS bca
  WHERE bca.workspace_id = OLD.workspace_id
    AND bca.scope_id = OLD.scope_id
    AND bca.transaction_id = OLD.id;

  IF v_allocated = 0 THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Cannot delete transaction linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.status <> 'posted' OR NEW.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot void transaction linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.posting_kind <> 'ordinary' OR NEW.owner_transfer IS TRUE THEN
    RAISE EXCEPTION 'Cannot convert business cost transaction to owner transfer or adjustment'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.currency IS DISTINCT FROM OLD.currency THEN
    RAISE EXCEPTION 'Cannot change currency of transaction linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF extract(year FROM NEW.booked_on) IS DISTINCT FROM extract(year FROM OLD.booked_on) THEN
    IF EXISTS (
      SELECT 1
      FROM public.business_cost_allocations AS bca
      WHERE bca.workspace_id = OLD.workspace_id
        AND bca.scope_id = OLD.scope_id
        AND bca.transaction_id = OLD.id
        AND bca.profile_version <> 'manual-v1'
    ) THEN
      RAISE EXCEPTION 'Cannot change booking year of transaction linked to a year-verified business cost profile'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  IF NEW.amount_minor >= 0 OR (-NEW.amount_minor) < v_allocated THEN
    RAISE EXCEPTION 'Transaction outflow cannot shrink below allocated business cost sum'
      USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_transactions_business_cost_allocations()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER transactions_guard_business_cost_allocations_trg
  BEFORE UPDATE OR DELETE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_transactions_business_cost_allocations();

-- Guard splits linked to business_cost_allocations against deletion or shrinking amount
CREATE FUNCTION app_rls.guard_splits_business_cost_allocations()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_allocated bigint;
BEGIN
  SELECT COALESCE(SUM(bca.net_minor + bca.vat_minor), 0)
    INTO v_allocated
  FROM public.business_cost_allocations AS bca
  WHERE bca.workspace_id = OLD.workspace_id
    AND bca.scope_id = OLD.scope_id
    AND bca.split_id = OLD.id;

  IF v_allocated = 0 THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Cannot delete split linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.amount_minor >= 0 OR (-NEW.amount_minor) < v_allocated THEN
    RAISE EXCEPTION 'Split outflow cannot shrink below allocated business cost sum'
      USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_splits_business_cost_allocations()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER splits_guard_business_cost_allocations_trg
  BEFORE UPDATE OR DELETE ON public.splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_splits_business_cost_allocations();

-- Guard documents linked to business_cost_allocations against shrinking totals or leaving ready status
CREATE FUNCTION app_rls.guard_documents_business_cost_allocations()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_gross bigint;
  v_net bigint;
  v_vat bigint;
BEGIN
  SELECT
    COALESCE(SUM(bca.net_minor + bca.vat_minor), 0),
    COALESCE(SUM(bca.net_minor), 0),
    COALESCE(SUM(bca.vat_minor), 0)
    INTO v_gross, v_net, v_vat
  FROM public.business_cost_allocations AS bca
  WHERE bca.workspace_id = OLD.workspace_id
    AND bca.scope_id = OLD.scope_id
    AND bca.document_id = OLD.id;

  IF v_gross = 0 THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Cannot delete document linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.status <> 'ready' OR NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot change status or delete document linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.doc_type = 'invoice' AND NOT EXISTS (
    SELECT 1
    FROM public.business_invoices AS bi
    WHERE bi.workspace_id = OLD.workspace_id
      AND bi.scope_id = OLD.scope_id
      AND bi.document_id = OLD.id
      AND bi.direction = 'purchase'
      AND bi.confirmed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Document linked to business cost allocations cannot be reclassified as an unconfirmed invoice'
      USING ERRCODE = '23P01';
  END IF;

  IF (OLD.total_minor IS NOT NULL AND NEW.total_minor IS NULL)
     OR (OLD.net_minor IS NOT NULL AND NEW.net_minor IS NULL)
     OR (OLD.vat_minor IS NOT NULL AND NEW.vat_minor IS NULL)
     OR (OLD.currency IS NOT NULL AND NEW.currency IS NULL) THEN
    RAISE EXCEPTION 'Cannot clear monetary totals or currency on a document linked to business cost allocations'
      USING ERRCODE = '23P01';
  END IF;

  IF (NEW.total_minor IS NOT NULL AND abs(NEW.total_minor) < v_gross)
     OR (NEW.net_minor IS NOT NULL AND abs(NEW.net_minor) < v_net)
     OR (NEW.vat_minor IS NOT NULL AND abs(NEW.vat_minor) < v_vat) THEN
    RAISE EXCEPTION 'Document amounts cannot shrink below allocated business cost totals'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.currency IS DISTINCT FROM OLD.currency AND NEW.currency IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.business_cost_allocations AS bca
      JOIN public.transactions AS t
        ON t.workspace_id = bca.workspace_id
       AND t.scope_id = bca.scope_id
       AND t.id = bca.transaction_id
      WHERE bca.workspace_id = OLD.workspace_id
        AND bca.scope_id = OLD.scope_id
        AND bca.document_id = OLD.id
        AND t.currency <> NEW.currency
    ) THEN
      RAISE EXCEPTION 'Document currency cannot diverge from linked business cost transaction currency'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_documents_business_cost_allocations()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER documents_guard_business_cost_allocations_trg
  BEFORE UPDATE OR DELETE ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_documents_business_cost_allocations();

-- Upgrade reserve_payments invariant trigger (from 059) to enforce bidirectional mutual exclusivity
-- with business_cost_allocations and confirmed internal transfer pairs under the same transaction FOR UPDATE lock.
CREATE OR REPLACE FUNCTION app_rls.enforce_reserve_payment_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tx RECORD;
  v_res RECORD;
  v_tx_other bigint;
  v_res_other bigint;
BEGIN
  -- Consistent lock order: transactions -> business_reserves
  SELECT t.id, t.amount_minor, t.currency, t.status, t.voided_at, t.posting_kind, t.owner_transfer
    INTO v_tx
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reserve payment transaction not found in scope'
      USING ERRCODE = '23503';
  END IF;

  IF v_tx.status <> 'posted' OR v_tx.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Reserve payment requires a posted, non-voided transaction'
      USING ERRCODE = '23P01';
  END IF;

  IF v_tx.posting_kind <> 'ordinary' OR v_tx.owner_transfer IS TRUE THEN
    RAISE EXCEPTION 'Reserve payment requires an ordinary non-owner-transfer transaction'
      USING ERRCODE = '23P01';
  END IF;

  IF v_tx.amount_minor >= 0 THEN
    RAISE EXCEPTION 'Reserve payment transaction must be an outflow (amount_minor < 0)'
      USING ERRCODE = '23P01';
  END IF;

  -- Prevent counting the same outflow toward both a business cost allocation and a reserve payment
  IF EXISTS (
    SELECT 1
    FROM public.business_cost_allocations AS bca
    WHERE bca.workspace_id = NEW.workspace_id
      AND bca.scope_id = NEW.scope_id
      AND bca.transaction_id = NEW.transaction_id
  ) THEN
    RAISE EXCEPTION 'Cannot allocate reserve payment on a transaction already used for a business cost allocation'
      USING ERRCODE = '23P01';
  END IF;

  -- Prevent allocating a confirmed internal transfer leg as a business reserve payment
  IF EXISTS (
    SELECT 1
    FROM public.transfer_pairs AS tp
    WHERE tp.workspace_id = NEW.workspace_id
      AND tp.scope_id = NEW.scope_id
      AND tp.status = 'confirmed'
      AND (tp.left_transaction_id = NEW.transaction_id OR tp.right_transaction_id = NEW.transaction_id)
  ) THEN
    RAISE EXCEPTION 'Cannot allocate reserve payment on a confirmed internal transfer transaction'
      USING ERRCODE = '23P01';
  END IF;

  SELECT br.id, br.amount_minor, br.currency
    INTO v_res
  FROM public.business_reserves AS br
  WHERE br.workspace_id = NEW.workspace_id
    AND br.scope_id = NEW.scope_id
    AND br.id = NEW.reserve_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business reserve not found in scope'
      USING ERRCODE = '23503';
  END IF;

  IF v_tx.currency <> v_res.currency THEN
    RAISE EXCEPTION 'Reserve payment currency must match business reserve currency'
      USING ERRCODE = '23P01';
  END IF;

  SELECT COALESCE(SUM(rp.allocated_minor), 0)
    INTO v_tx_other
  FROM public.reserve_payments AS rp
  WHERE rp.workspace_id = NEW.workspace_id
    AND rp.scope_id = NEW.scope_id
    AND rp.transaction_id = NEW.transaction_id
    AND (TG_OP = 'INSERT' OR rp.id <> NEW.id);

  IF v_tx_other + NEW.allocated_minor > (-v_tx.amount_minor) THEN
    RAISE EXCEPTION 'Reserve payment allocation exceeds transaction outflow amount'
      USING ERRCODE = '23P01';
  END IF;

  SELECT COALESCE(SUM(rp.allocated_minor), 0)
    INTO v_res_other
  FROM public.reserve_payments AS rp
  WHERE rp.workspace_id = NEW.workspace_id
    AND rp.scope_id = NEW.scope_id
    AND rp.reserve_id = NEW.reserve_id
    AND (TG_OP = 'INSERT' OR rp.id <> NEW.id);

  IF v_res_other + NEW.allocated_minor > v_res.amount_minor THEN
    RAISE EXCEPTION 'Reserve payment allocation exceeds business reserve amount'
      USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_reserve_payment_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Guard public.transfer_pairs against confirming any pair whose legs are owner transfers,
-- allocated to business reserve payments, or allocated to business cost allocations.
CREATE FUNCTION app_rls.guard_transfer_pairs_business_exclusivity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_leg_ids uuid[];
BEGIN
  IF NEW.status <> 'confirmed' THEN
    RETURN NEW;
  END IF;

  IF NEW.left_transaction_id <= NEW.right_transaction_id THEN
    v_leg_ids := ARRAY[NEW.left_transaction_id, NEW.right_transaction_id];
  ELSE
    v_leg_ids := ARRAY[NEW.right_transaction_id, NEW.left_transaction_id];
  END IF;

  -- Lock legs in deterministic UUID ASC order (compatible with global lock hierarchy)
  PERFORM 1
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = ANY(v_leg_ids)
  ORDER BY t.id ASC
  FOR SHARE;

  IF EXISTS (
    SELECT 1
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = ANY(v_leg_ids)
      AND t.owner_transfer IS TRUE
  ) THEN
    RAISE EXCEPTION 'Cannot confirm an internal transfer pair involving an owner_transfer transaction'
      USING ERRCODE = '23P01';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.reserve_payments AS rp
    WHERE rp.workspace_id = NEW.workspace_id
      AND rp.scope_id = NEW.scope_id
      AND rp.transaction_id = ANY(v_leg_ids)
  ) THEN
    RAISE EXCEPTION 'Cannot confirm an internal transfer pair involving a business reserve payment transaction'
      USING ERRCODE = '23P01';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.business_cost_allocations AS bca
    WHERE bca.workspace_id = NEW.workspace_id
      AND bca.scope_id = NEW.scope_id
      AND bca.transaction_id = ANY(v_leg_ids)
  ) THEN
    RAISE EXCEPTION 'Cannot confirm an internal transfer pair involving a business cost allocation transaction'
      USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_transfer_pairs_business_exclusivity()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER transfer_pairs_guard_business_exclusivity_trg
  BEFORE INSERT OR UPDATE OF status, left_transaction_id, right_transaction_id ON public.transfer_pairs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_transfer_pairs_business_exclusivity();

-- Guard public.business_invoices against inserting, unconfirming, deleting, or flipping direction
-- away from 'purchase' while linked to business_cost_allocations.
CREATE FUNCTION app_rls.guard_business_invoices_cost_allocations()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1
      FROM public.business_cost_allocations AS bca
      WHERE bca.workspace_id = OLD.workspace_id
        AND bca.scope_id = OLD.scope_id
        AND bca.document_id = OLD.document_id
    ) THEN
      RAISE EXCEPTION 'Cannot delete business invoice linked to business cost allocations'
        USING ERRCODE = '23P01';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.document_id IS DISTINCT FROM NEW.document_id THEN
    IF EXISTS (
      SELECT 1
      FROM public.business_cost_allocations AS bca
      WHERE bca.workspace_id = OLD.workspace_id
        AND bca.scope_id = OLD.scope_id
        AND bca.document_id = OLD.document_id
    ) THEN
      RAISE EXCEPTION 'Cannot detach business invoice linked to business cost allocations'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.business_cost_allocations AS bca
    WHERE bca.workspace_id = NEW.workspace_id
      AND bca.scope_id = NEW.scope_id
      AND bca.document_id = NEW.document_id
  ) THEN
    IF NEW.direction <> 'purchase' OR NEW.confirmed_at IS NULL THEN
      RAISE EXCEPTION 'Business invoice linked to business cost allocations must remain a confirmed purchase invoice'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_business_invoices_cost_allocations()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER business_invoices_guard_cost_allocations_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.business_invoices
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_business_invoices_cost_allocations();

-- Workspace-scoped Accountant Pack release barrier:
-- Every writer mutating Accountant Pack contributing tables acquires a shared transaction-scoped
-- advisory lock on the workspace key; Accountant Pack release verification acquires the exclusive
-- transaction-scoped advisory lock on the same workspace key and holds it through HTTP handoff
-- (without taking conflicting table row locks during release verification -> deadlock-free).
CREATE FUNCTION app_rls.sync_accountant_pack_writer()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ws_old uuid;
  v_ws_new uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || OLD.workspace_id::text, 0)
    );
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || NEW.workspace_id::text, 0)
    );
    RETURN NEW;
  END IF;

  v_ws_old := OLD.workspace_id;
  v_ws_new := NEW.workspace_id;
  IF v_ws_old = v_ws_new THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || v_ws_new::text, 0)
    );
  ELSIF v_ws_old < v_ws_new THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || v_ws_old::text, 0)
    );
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || v_ws_new::text, 0)
    );
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || v_ws_new::text, 0)
    );
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || v_ws_old::text, 0)
    );
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.sync_accountant_pack_writer()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a00_accountant_pack_writer_sync_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.sync_accountant_pack_writer();

CREATE TRIGGER a00_accountant_pack_writer_sync_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.sync_accountant_pack_writer();

CREATE TRIGGER a00_accountant_pack_writer_sync_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.business_invoices
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.sync_accountant_pack_writer();

CREATE TRIGGER a00_accountant_pack_writer_sync_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.business_cost_allocations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.sync_accountant_pack_writer();

CREATE TRIGGER a00_accountant_pack_writer_sync_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.document_transaction_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.sync_accountant_pack_writer();

CREATE FUNCTION app_rls.acquire_accountant_pack_release_lock()
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ws_id uuid;
BEGIN
  v_ws_id := app_rls.ctx_workspace_id();
  IF v_ws_id IS NULL OR NOT app_rls.is_business_workspace() THEN
    RAISE EXCEPTION 'Accountant Pack release lock requires an active business workspace context'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('tresorium:accountant_pack_release:' || v_ws_id::text, 0)
  );
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.acquire_accountant_pack_release_lock()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.acquire_accountant_pack_release_lock()
  TO tresorium_app;
