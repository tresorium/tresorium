-- 032_balance_adjustments.sql: M3v2-06 accounting balance adjustments isolated from income, consumption, cashflow, budgets, rules, transfers, splits, and TWR/XIRR returns.

-- 1. Add posting_kind (default 'ordinary' preserving all M1..M3 ledger rows) and adjustment_reason.
ALTER TABLE public.transactions
  ADD COLUMN posting_kind text NOT NULL DEFAULT 'ordinary',
  ADD COLUMN adjustment_reason text NULL;

ALTER TABLE public.transactions
  ADD CONSTRAINT transactions_posting_kind_check
    CHECK (posting_kind IN ('ordinary', 'balance_adjustment')),
  ADD CONSTRAINT transactions_adjustment_invariants_check
    CHECK (
      (
        posting_kind = 'ordinary'
        AND adjustment_reason IS NULL
      )
      OR (
        posting_kind = 'balance_adjustment'
        AND adjustment_reason IS NOT NULL
        AND length(btrim(adjustment_reason)) BETWEEN 1 AND 500
        AND category_id IS NULL
        AND amount_minor <> 0
        AND source_id IS NULL
        AND payment_method_id IS NULL
        AND fingerprint IS NULL
        AND tax_deductible_pct_bps IS NULL
        AND cost_center IS NULL
      )
    );

CREATE INDEX transactions_ws_scope_adjustments_idx
  ON public.transactions (workspace_id, scope_id, account_id, booked_on, id)
  WHERE posting_kind = 'balance_adjustment';

-- 2. Enforce immutability of posting_kind and original balance_adjustment fields on UPDATE.
CREATE FUNCTION app_rls.enforce_transaction_posting_kind_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.posting_kind IS DISTINCT FROM OLD.posting_kind THEN
    RAISE EXCEPTION 'transactions.posting_kind is immutable once created'
      USING ERRCODE = '22023';
  END IF;

  IF OLD.posting_kind = 'balance_adjustment' AND (
    NEW.account_id IS DISTINCT FROM OLD.account_id OR
    NEW.booked_on IS DISTINCT FROM OLD.booked_on OR
    NEW.occurred_on IS DISTINCT FROM OLD.occurred_on OR
    NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR
    NEW.currency IS DISTINCT FROM OLD.currency OR
    NEW.base_amount_minor IS DISTINCT FROM OLD.base_amount_minor OR
    NEW.base_currency IS DISTINCT FROM OLD.base_currency OR
    NEW.fx_snapshot_id IS DISTINCT FROM OLD.fx_snapshot_id OR
    NEW.payee IS DISTINCT FROM OLD.payee OR
    NEW.title IS DISTINCT FROM OLD.title OR
    NEW.category_id IS DISTINCT FROM OLD.category_id OR
    NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id OR
    NEW.source IS DISTINCT FROM OLD.source OR
    NEW.source_id IS DISTINCT FROM OLD.source_id OR
    NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR
    NEW.tax_deductible_pct_bps IS DISTINCT FROM OLD.tax_deductible_pct_bps OR
    NEW.cost_center IS DISTINCT FROM OLD.cost_center OR
    NEW.adjustment_reason IS DISTINCT FROM OLD.adjustment_reason
  ) THEN
    RAISE EXCEPTION 'balance_adjustment transactions are immutable except for voiding'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_transaction_posting_kind_immutability() FROM PUBLIC;

CREATE TRIGGER enforce_transaction_posting_kind_immutability_trg
  BEFORE UPDATE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_transaction_posting_kind_immutability();

-- 3. Prevent splits, bank import matches, rule origins, or document links from attaching to a balance_adjustment.
CREATE FUNCTION app_rls.forbid_balance_adjustment_tx_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.transaction_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = NEW.transaction_id
      AND t.posting_kind = 'balance_adjustment'
  ) THEN
    RAISE EXCEPTION 'balance_adjustment transactions cannot be linked in %', TG_TABLE_NAME
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.forbid_balance_adjustment_tx_link() FROM PUBLIC;

CREATE TRIGGER forbid_balance_adjustment_splits_trg
  BEFORE INSERT OR UPDATE ON public.splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE TRIGGER forbid_balance_adjustment_import_rows_trg
  BEFORE INSERT OR UPDATE ON public.import_rows
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE TRIGGER forbid_balance_adjustment_category_origins_trg
  BEFORE INSERT OR UPDATE ON public.category_origins
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE TRIGGER forbid_balance_adjustment_document_links_trg
  BEFORE INSERT OR UPDATE ON public.document_transaction_links
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

-- 4. Prevent transfer pairs from referencing a balance_adjustment on either leg.
CREATE FUNCTION app_rls.forbid_balance_adjustment_transfer_pair()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id IN (NEW.left_transaction_id, NEW.right_transaction_id)
      AND t.posting_kind = 'balance_adjustment'
  ) THEN
    RAISE EXCEPTION 'balance_adjustment transactions cannot participate in transfer_pairs'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.forbid_balance_adjustment_transfer_pair() FROM PUBLIC;

CREATE TRIGGER forbid_balance_adjustment_transfer_pairs_trg
  BEFORE INSERT OR UPDATE ON public.transfer_pairs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_transfer_pair();
