-- 059_business_reserves.sql: Business reserve profiles, manual/calculated reserves,
-- reserve payments with double-allocation & ledger-mutation protection, flow_occurrences link,
-- and business_invoices classification/corrections alongside documents.doc_type='invoice' (M3v2-56).

-- 1. Restrictive business-workspace RLS helper (verifies active workspace kind = 'business')
CREATE FUNCTION app_rls.is_business_workspace()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.workspaces AS w
    WHERE w.id = app_rls.ctx_workspace_id()
      AND w.kind = 'business'
  );
$$;

REVOKE ALL ON FUNCTION app_rls.is_business_workspace()
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.is_business_workspace()
  TO tresorium_app, tresorium_worker;

-- 2. public.business_profiles
CREATE TABLE public.business_profiles (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT business_profiles_visibility_check CHECK (visibility IN ('private', 'shared')),
  period_start date NOT NULL,
  period_end date NOT NULL,
  mode text NOT NULL DEFAULT 'manual'
    CONSTRAINT business_profiles_mode_check CHECK (mode IN ('manual', 'calculated')),
  form text NULL
    CONSTRAINT business_profiles_form_check CHECK (
      form IS NULL OR (length(btrim(form)) BETWEEN 1 AND 64)
    ),
  vat_status text NULL
    CONSTRAINT business_profiles_vat_status_check CHECK (
      vat_status IS NULL OR vat_status IN ('exempt', 'monthly', 'quarterly', 'unknown')
    ),
  parameters jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT business_profiles_parameters_object_check CHECK (jsonb_typeof(parameters) = 'object'),
  version text NOT NULL
    CONSTRAINT business_profiles_version_check CHECK (length(btrim(version)) BETWEEN 1 AND 64),
  confirmed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT business_profiles_revision_check CHECK (revision >= 1),
  CONSTRAINT business_profiles_period_order_check CHECK (period_start < period_end),
  CONSTRAINT business_profiles_ws_scope_id_unique UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT business_profiles_ws_scope_period_unique UNIQUE (workspace_id, scope_id, period_start, period_end),
  CONSTRAINT business_profiles_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX business_profiles_scope_fk_idx
  ON public.business_profiles (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX business_profiles_ws_scope_period_idx
  ON public.business_profiles (workspace_id, scope_id, period_start, period_end);

SELECT app_rls.apply_domain_table_policies('public.business_profiles'::regclass);

CREATE POLICY business_profiles_business_kind_restrictive ON public.business_profiles
  AS RESTRICTIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING ((SELECT app_rls.is_business_workspace()))
  WITH CHECK ((SELECT app_rls.is_business_workspace()));

-- 3. public.business_reserves
CREATE TABLE public.business_reserves (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT business_reserves_visibility_check CHECK (visibility IN ('private', 'shared')),
  profile_id uuid NOT NULL,
  kind text NOT NULL
    CONSTRAINT business_reserves_kind_check CHECK (kind IN ('zus', 'pit', 'vat')),
  due_on date NOT NULL,
  amount_minor bigint NOT NULL
    CONSTRAINT business_reserves_amount_non_negative_check CHECK (amount_minor >= 0),
  currency text NOT NULL
    CONSTRAINT business_reserves_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  source text NOT NULL DEFAULT 'manual'
    CONSTRAINT business_reserves_source_check CHECK (source IN ('manual', 'calculated')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT business_reserves_revision_check CHECK (revision >= 1),
  CONSTRAINT business_reserves_ws_scope_id_unique UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT business_reserves_profile_kind_due_unique UNIQUE (workspace_id, scope_id, profile_id, kind, due_on),
  CONSTRAINT business_reserves_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT business_reserves_profile_fk
    FOREIGN KEY (workspace_id, scope_id, profile_id)
    REFERENCES public.business_profiles(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX business_reserves_scope_fk_idx
  ON public.business_reserves (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX business_reserves_ws_scope_profile_due_idx
  ON public.business_reserves (workspace_id, scope_id, profile_id, due_on, kind);

SELECT app_rls.apply_domain_table_policies('public.business_reserves'::regclass);

CREATE POLICY business_reserves_business_kind_restrictive ON public.business_reserves
  AS RESTRICTIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING ((SELECT app_rls.is_business_workspace()))
  WITH CHECK ((SELECT app_rls.is_business_workspace()));

-- 4. Extend public.flow_occurrences with same-scope business_reserve_id FK (M3v2-56)
ALTER TABLE public.flow_occurrences
  ADD COLUMN business_reserve_id uuid NULL,
  ADD CONSTRAINT flow_occurrences_business_reserve_fk
    FOREIGN KEY (workspace_id, scope_id, business_reserve_id)
    REFERENCES public.business_reserves(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  DROP CONSTRAINT flow_occurrences_source_check,
  ADD CONSTRAINT flow_occurrences_source_check CHECK (
    scheduled_flow_id IS NOT NULL
    OR subscription_id IS NOT NULL
    OR loan_id IS NOT NULL
    OR oki_statement_id IS NOT NULL
    OR oki_tax_year IS NOT NULL
    OR contract_payment_id IS NOT NULL
    OR rent_due_id IS NOT NULL
    OR business_reserve_id IS NOT NULL
  );

CREATE UNIQUE INDEX flow_occurrences_ws_scope_business_reserve_uidx
  ON public.flow_occurrences (workspace_id, scope_id, business_reserve_id)
  WHERE business_reserve_id IS NOT NULL;

-- 5. public.reserve_payments
CREATE TABLE public.reserve_payments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT reserve_payments_visibility_check CHECK (visibility IN ('private', 'shared')),
  reserve_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  allocated_minor bigint NOT NULL
    CONSTRAINT reserve_payments_allocated_positive_check CHECK (allocated_minor > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT reserve_payments_revision_check CHECK (revision >= 1),
  CONSTRAINT reserve_payments_ws_scope_id_unique UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT reserve_payments_reserve_tx_unique UNIQUE (workspace_id, scope_id, reserve_id, transaction_id),
  CONSTRAINT reserve_payments_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT reserve_payments_reserve_fk
    FOREIGN KEY (workspace_id, scope_id, reserve_id)
    REFERENCES public.business_reserves(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT reserve_payments_tx_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX reserve_payments_scope_fk_idx
  ON public.reserve_payments (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX reserve_payments_ws_scope_reserve_idx
  ON public.reserve_payments (workspace_id, scope_id, reserve_id);

CREATE INDEX reserve_payments_ws_scope_tx_idx
  ON public.reserve_payments (workspace_id, scope_id, transaction_id);

SELECT app_rls.apply_domain_table_policies('public.reserve_payments'::regclass);

CREATE POLICY reserve_payments_business_kind_restrictive ON public.reserve_payments
  AS RESTRICTIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING ((SELECT app_rls.is_business_workspace()))
  WITH CHECK ((SELECT app_rls.is_business_workspace()));

-- Enforce reserve_payments invariants: posted ordinary non-owner-transfer outflow, matching currency,
-- total allocated <= abs(tx.amount_minor) and <= reserve.amount_minor (serialized via FOR UPDATE locks).
CREATE FUNCTION app_rls.enforce_reserve_payment_invariants()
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

CREATE TRIGGER reserve_payments_enforce_invariants_trg
  BEFORE INSERT OR UPDATE ON public.reserve_payments
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_reserve_payment_invariants();

-- Prevent shrinking a business reserve below its already-allocated payments or changing currency once paid
CREATE FUNCTION app_rls.guard_business_reserve_paid_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_paid bigint;
BEGIN
  SELECT COALESCE(SUM(rp.allocated_minor), 0)
    INTO v_paid
  FROM public.reserve_payments AS rp
  WHERE rp.workspace_id = NEW.workspace_id
    AND rp.scope_id = NEW.scope_id
    AND rp.reserve_id = NEW.id;

  IF v_paid > 0 THEN
    IF NEW.currency IS DISTINCT FROM OLD.currency THEN
      RAISE EXCEPTION 'Cannot change business reserve currency while payments are allocated'
        USING ERRCODE = '23P01';
    END IF;
    IF NEW.amount_minor < v_paid THEN
      RAISE EXCEPTION 'Cannot reduce business reserve amount below allocated payments'
        USING ERRCODE = '23P01';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_business_reserve_paid_update()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER business_reserves_guard_paid_update_trg
  BEFORE UPDATE OF amount_minor, currency ON public.business_reserves
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_business_reserve_paid_update();

-- Prevent voiding, reclassifying, or shrinking transactions allocated to reserve_payments
CREATE FUNCTION app_rls.guard_transaction_reserve_payments()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_allocated bigint;
BEGIN
  SELECT COALESCE(SUM(rp.allocated_minor), 0)
    INTO v_allocated
  FROM public.reserve_payments AS rp
  WHERE rp.workspace_id = NEW.workspace_id
    AND rp.scope_id = NEW.scope_id
    AND rp.transaction_id = NEW.id;

  IF v_allocated > 0 THEN
    IF NEW.status <> 'posted'
       OR NEW.voided_at IS NOT NULL
       OR NEW.posting_kind <> 'ordinary'
       OR NEW.owner_transfer IS TRUE
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.amount_minor >= 0
       OR (-NEW.amount_minor) < v_allocated THEN
      RAISE EXCEPTION 'Transaction is allocated to a business reserve payment'
        USING ERRCODE = '23P01';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_transaction_reserve_payments()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER transactions_guard_reserve_payments_trg
  AFTER UPDATE OF amount_minor, currency, status, voided_at, posting_kind, owner_transfer ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_transaction_reserve_payments();

-- 6. public.business_invoices (paired alongside documents.doc_type='invoice'; corrections never overwrite originals)
CREATE TABLE public.business_invoices (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT business_invoices_visibility_check CHECK (visibility IN ('private', 'shared')),
  document_id uuid NOT NULL,
  direction text NOT NULL
    CONSTRAINT business_invoices_direction_check CHECK (direction IN ('sale', 'purchase')),
  invoice_number text NULL
    CONSTRAINT business_invoices_number_check CHECK (
      invoice_number IS NULL OR (length(btrim(invoice_number)) BETWEEN 1 AND 120)
    ),
  issued_on date NULL,
  corrects_id uuid NULL,
  confirmed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT business_invoices_revision_check CHECK (revision >= 1),
  CONSTRAINT business_invoices_no_self_corrects_check CHECK (corrects_id IS NULL OR corrects_id <> id),
  CONSTRAINT business_invoices_ws_scope_id_unique UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT business_invoices_ws_scope_doc_unique UNIQUE (workspace_id, scope_id, document_id),
  CONSTRAINT business_invoices_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT business_invoices_document_fk
    FOREIGN KEY (workspace_id, scope_id, document_id)
    REFERENCES public.documents(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT business_invoices_corrects_fk
    FOREIGN KEY (workspace_id, scope_id, corrects_id)
    REFERENCES public.business_invoices(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX business_invoices_scope_fk_idx
  ON public.business_invoices (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX business_invoices_ws_scope_issued_idx
  ON public.business_invoices (workspace_id, scope_id, issued_on, direction, id);

CREATE INDEX business_invoices_ws_scope_corrects_idx
  ON public.business_invoices (workspace_id, scope_id, corrects_id)
  WHERE corrects_id IS NOT NULL;

SELECT app_rls.apply_domain_table_policies('public.business_invoices'::regclass);

CREATE POLICY business_invoices_business_kind_restrictive ON public.business_invoices
  AS RESTRICTIVE
  FOR ALL
  TO tresorium_app, tresorium_worker
  USING ((SELECT app_rls.is_business_workspace()))
  WITH CHECK ((SELECT app_rls.is_business_workspace()));

-- Enforce business_invoices invariants: linked document must be doc_type='invoice' and status='ready',
-- corrections preserve direction & avoid cycles, and original invoices referenced by a correction are immutable.
CREATE FUNCTION app_rls.enforce_business_invoice_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_doc RECORD;
  v_parent RECORD;
  v_cursor uuid;
  v_depth integer := 0;
BEGIN
  SELECT d.id, d.doc_type, d.status
    INTO v_doc
  FROM public.documents AS d
  WHERE d.workspace_id = NEW.workspace_id
    AND d.scope_id = NEW.scope_id
    AND d.id = NEW.document_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice document not found in scope'
      USING ERRCODE = '23503';
  END IF;

  IF v_doc.doc_type <> 'invoice' OR v_doc.status <> 'ready' THEN
    RAISE EXCEPTION 'Business invoice requires a ready document with doc_type = invoice'
      USING ERRCODE = '23P01';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.document_id IS DISTINCT FROM OLD.document_id THEN
      RAISE EXCEPTION 'business_invoices.document_id is immutable'
        USING ERRCODE = '22023';
    END IF;

    -- Original invoice already referenced by at least one correction must never be overwritten
    IF EXISTS (
      SELECT 1
      FROM public.business_invoices AS child
      WHERE child.workspace_id = OLD.workspace_id
        AND child.scope_id = OLD.scope_id
        AND child.corrects_id = OLD.id
    ) THEN
      IF NEW.direction IS DISTINCT FROM OLD.direction
         OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
         OR NEW.issued_on IS DISTINCT FROM OLD.issued_on
         OR NEW.corrects_id IS DISTINCT FROM OLD.corrects_id
         OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at THEN
        RAISE EXCEPTION 'Cannot overwrite an original invoice that already has a linked correction'
          USING ERRCODE = '23P01';
      END IF;
    END IF;
  END IF;

  IF NEW.corrects_id IS NOT NULL THEN
    SELECT bi.id, bi.direction, bi.corrects_id
      INTO v_parent
    FROM public.business_invoices AS bi
    WHERE bi.workspace_id = NEW.workspace_id
      AND bi.scope_id = NEW.scope_id
      AND bi.id = NEW.corrects_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Corrected invoice not found in scope'
        USING ERRCODE = '23503';
    END IF;

    IF v_parent.direction <> NEW.direction THEN
      RAISE EXCEPTION 'Correction invoice direction must match the corrected original invoice'
        USING ERRCODE = '23P01';
    END IF;

    -- Cycle check along corrects_id chain
    v_cursor := v_parent.corrects_id;
    WHILE v_cursor IS NOT NULL LOOP
      v_depth := v_depth + 1;
      IF v_cursor = NEW.id OR v_depth > 32 THEN
        RAISE EXCEPTION 'Circular or excessively deep invoice correction chain is forbidden'
          USING ERRCODE = '23P01';
      END IF;
      SELECT bi.corrects_id INTO v_cursor
      FROM public.business_invoices AS bi
      WHERE bi.workspace_id = NEW.workspace_id
        AND bi.scope_id = NEW.scope_id
        AND bi.id = v_cursor;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_business_invoice_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER business_invoices_enforce_invariants_trg
  BEFORE INSERT OR UPDATE ON public.business_invoices
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_business_invoice_invariants();

-- Prevent mutating a ready invoice document away from doc_type='invoice' / ready / non-deleted
-- while linked in business_invoices, and keep corrected original invoices financially immutable.
CREATE FUNCTION app_rls.guard_document_business_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_invoice boolean;
  v_has_correction boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM public.business_invoices AS bi
    WHERE bi.workspace_id = NEW.workspace_id
      AND bi.scope_id = NEW.scope_id
      AND bi.document_id = NEW.id
  ) INTO v_has_invoice;

  IF NOT v_has_invoice THEN
    RETURN NEW;
  END IF;

  IF NEW.doc_type <> 'invoice' OR NEW.status <> 'ready' OR NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot change doc_type, delete, or revoke a document linked to a business invoice'
      USING ERRCODE = '23P01';
  END IF;

  IF NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.net_minor IS DISTINCT FROM OLD.net_minor
     OR NEW.vat_minor IS DISTINCT FROM OLD.vat_minor
     OR NEW.vat_rate_bps IS DISTINCT FROM OLD.vat_rate_bps
     OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
     OR NEW.counterparty_tax_id IS DISTINCT FROM OLD.counterparty_tax_id
     OR NEW.captured_on IS DISTINCT FROM OLD.captured_on THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.business_invoices AS orig
      JOIN public.business_invoices AS corr
        ON corr.workspace_id = orig.workspace_id
       AND corr.scope_id = orig.scope_id
       AND corr.corrects_id = orig.id
      WHERE orig.workspace_id = NEW.workspace_id
        AND orig.scope_id = NEW.scope_id
        AND orig.document_id = NEW.id
    ) INTO v_has_correction;

    IF v_has_correction THEN
      RAISE EXCEPTION 'Cannot mutate monetary, tax, currency, or date fields of an original invoice referenced by a correction'
        USING ERRCODE = '23P01';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.guard_document_business_invoice()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER documents_guard_business_invoice_trg
  AFTER UPDATE OF doc_type, status, deleted_at, currency, net_minor, vat_minor, vat_rate_bps, total_minor, counterparty_tax_id, captured_on ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.guard_document_business_invoice();
