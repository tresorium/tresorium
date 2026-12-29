-- 045_loan_settlements.sql: Personal debt settlements, offsets, write-offs,
-- overdue recoverability valuations, and net-worth integration (M3v2-24)
--
-- Tables & Changes:
--   1. public.personal_settlements - Bank/cash repayments, opposing claim offsets, and dated write-offs
--   2. public.claim_valuations     - Dated recoverability estimates for overdue receivables
--   3. public.wealth_days          - Add receivables_minor & payables_minor (DEFAULT 0),
--                                    update assets/liabilities CHECKs without touching total_balance_check
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes, personal_loans, transactions, fx_snapshots, and categories (ON DELETE RESTRICT).
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Zero PostgreSQL 3VL CHECK holes (every nullable branch explicitly checks IS NULL / IS NOT NULL).
-- - Deterministic ascending-UUID locking and alphabetical trigger chain:
--     a_personal_settlements_immutable_trg
--     b_personal_settlements_invariants_trg (locks personal_loans ASC FOR UPDATE, then transactions FOR UPDATE)
--     c_enforce_posted_tx_personal_settlements_trg (FOR SHARE; no lock-upgrade deadlock)
--     d_forbid_balance_adjustment_personal_settlements_trg
-- - Linked transaction protection remains unconditionally active even when personal_loans is disabled.

-- =============================================================================
-- 1. public.personal_settlements
-- =============================================================================

CREATE TABLE public.personal_settlements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT personal_settlements_visibility_check CHECK (visibility IN ('private', 'shared')),
  claim_id uuid NOT NULL,
  counter_claim_id uuid NULL,
  kind text NOT NULL
    CONSTRAINT personal_settlements_kind_check CHECK (kind IN ('bank', 'cash', 'offset', 'write_off')),
  settled_on date NOT NULL,
  amount_minor bigint NOT NULL
    CONSTRAINT personal_settlements_amount_minor_check CHECK (amount_minor > 0),
  currency text NOT NULL
    CONSTRAINT personal_settlements_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  settled_claim_minor bigint NOT NULL
    CONSTRAINT personal_settlements_settled_claim_minor_check CHECK (settled_claim_minor > 0),
  base_minor bigint NULL,
  fx_snapshot_id uuid NULL,
  fx_n numeric(78, 0) NULL,
  fx_d numeric(78, 0) NULL,
  fx_source text NULL,
  fx_as_of date NULL,
  transaction_id uuid NULL,
  category_id uuid NULL,
  surplus_action text NULL,
  note text NULL
    CONSTRAINT personal_settlements_note_check CHECK (
      note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT personal_settlements_revision_check CHECK (revision >= 1),

  CONSTRAINT personal_settlements_kind_links_check CHECK (
    (kind IN ('bank', 'cash') AND transaction_id IS NOT NULL AND counter_claim_id IS NULL)
    OR (kind = 'offset' AND counter_claim_id IS NOT NULL AND counter_claim_id <> claim_id AND transaction_id IS NULL)
    OR (kind = 'write_off' AND transaction_id IS NULL AND counter_claim_id IS NULL)
  ),
  CONSTRAINT personal_settlements_write_off_base_minor_check CHECK (
    (kind = 'write_off' AND base_minor IS NOT NULL AND base_minor > 0)
    OR (kind <> 'write_off' AND base_minor IS NULL)
  ),
  CONSTRAINT personal_settlements_fx_pair_check CHECK (
    (
      fx_snapshot_id IS NULL
      AND fx_n IS NULL
      AND fx_d IS NULL
      AND fx_source IS NULL
      AND fx_as_of IS NULL
    )
    OR (
      fx_n IS NOT NULL AND fx_n > 0
      AND fx_d IS NOT NULL AND fx_d > 0
      AND fx_source IS NOT NULL AND length(btrim(fx_source)) BETWEEN 1 AND 64
      AND fx_as_of IS NOT NULL
    )
  ),
  CONSTRAINT personal_settlements_category_kind_check CHECK (
    category_id IS NULL OR kind = 'write_off'
  ),
  CONSTRAINT personal_settlements_surplus_action_check CHECK (
    surplus_action IS NULL
    OR (kind IN ('bank', 'cash') AND surplus_action IN ('separate', 'return'))
  ),
  CONSTRAINT personal_settlements_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT personal_settlements_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT personal_settlements_claim_fk
    FOREIGN KEY (workspace_id, scope_id, claim_id)
    REFERENCES public.personal_loans(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT personal_settlements_counter_claim_fk
    FOREIGN KEY (workspace_id, scope_id, counter_claim_id)
    REFERENCES public.personal_loans(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT personal_settlements_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT personal_settlements_fx_snapshot_fk
    FOREIGN KEY (workspace_id, scope_id, fx_snapshot_id)
    REFERENCES public.fx_snapshots(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT personal_settlements_category_fk
    FOREIGN KEY (workspace_id, scope_id, category_id)
    REFERENCES public.categories(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX personal_settlements_scope_fk_idx
  ON public.personal_settlements (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX personal_settlements_ws_scope_claim_idx
  ON public.personal_settlements (workspace_id, scope_id, claim_id, settled_on ASC, id ASC);

CREATE INDEX personal_settlements_ws_scope_counter_claim_idx
  ON public.personal_settlements (workspace_id, scope_id, counter_claim_id, settled_on ASC, id ASC)
  WHERE counter_claim_id IS NOT NULL;

CREATE INDEX personal_settlements_ws_scope_tx_idx
  ON public.personal_settlements (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX personal_settlements_ws_scope_settled_idx
  ON public.personal_settlements (workspace_id, scope_id, settled_on DESC, id DESC);

CREATE FUNCTION app_rls.enforce_personal_settlement_immutability()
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
     OR NEW.claim_id IS DISTINCT FROM OLD.claim_id
     OR NEW.counter_claim_id IS DISTINCT FROM OLD.counter_claim_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.settled_on IS DISTINCT FROM OLD.settled_on
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.settled_claim_minor IS DISTINCT FROM OLD.settled_claim_minor
     OR NEW.base_minor IS DISTINCT FROM OLD.base_minor
     OR NEW.fx_snapshot_id IS DISTINCT FROM OLD.fx_snapshot_id
     OR NEW.fx_n IS DISTINCT FROM OLD.fx_n
     OR NEW.fx_d IS DISTINCT FROM OLD.fx_d
     OR NEW.fx_source IS DISTINCT FROM OLD.fx_source
     OR NEW.fx_as_of IS DISTINCT FROM OLD.fx_as_of
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
     OR NEW.category_id IS DISTINCT FROM OLD.category_id
     OR NEW.surplus_action IS DISTINCT FROM OLD.surplus_action
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Personal settlement financial fields, scope, links, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_personal_settlement_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_personal_settlement_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_lock_loan_ids uuid[];
  v_claim_party_id uuid;
  v_claim_kind text;
  v_claim_principal bigint;
  v_claim_currency text;
  v_claim_occurred_on date;
  v_counter_party_id uuid;
  v_counter_kind text;
  v_counter_principal bigint;
  v_counter_currency text;
  v_counter_occurred_on date;
  v_tx_booked_on date;
  v_tx_amount_minor bigint;
  v_tx_currency text;
  v_cat_kind text;
  v_ws_base_currency text;
  v_fx_from text;
  v_fx_to text;
  v_fx_snap_n numeric(78, 0);
  v_fx_snap_d numeric(78, 0);
  v_from_scale integer;
  v_to_scale integer;
  v_scale_delta integer;
  v_num numeric;
  v_den numeric;
  v_quot numeric;
  v_rem numeric;
  v_expected_claim_minor numeric;
  v_claim_is_receivable boolean;
  v_counter_is_receivable boolean;
  v_claim_settled numeric(78, 0);
  v_counter_settled numeric(78, 0);
  v_tx_settlements_sum numeric(78, 0);
  v_tx_loans_sum numeric(78, 0);
BEGIN
  -- 1. Lock parent personal_loans rows in deterministic ASC UUID order
  IF NEW.counter_claim_id IS NOT NULL THEN
    IF NEW.claim_id < NEW.counter_claim_id THEN
      v_lock_loan_ids := ARRAY[NEW.claim_id, NEW.counter_claim_id];
    ELSE
      v_lock_loan_ids := ARRAY[NEW.counter_claim_id, NEW.claim_id];
    END IF;
  ELSE
    v_lock_loan_ids := ARRAY[NEW.claim_id];
  END IF;

  PERFORM 1
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = NEW.workspace_id
    AND pl.scope_id = NEW.scope_id
    AND pl.id = ANY(v_lock_loan_ids)
  ORDER BY pl.id ASC
  FOR UPDATE;

  SELECT pl.party_id, pl.kind, pl.principal_minor, pl.currency, pl.occurred_on
    INTO v_claim_party_id, v_claim_kind, v_claim_principal, v_claim_currency, v_claim_occurred_on
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = NEW.workspace_id
    AND pl.scope_id = NEW.scope_id
    AND pl.id = NEW.claim_id;

  IF NOT FOUND THEN
    -- Let composite FK raise standard 23503 foreign_key_violation
    RETURN NEW;
  END IF;

  IF NEW.settled_on < v_claim_occurred_on THEN
    RAISE EXCEPTION 'Settlement date (%) cannot precede claim occurred_on (%)',
      NEW.settled_on, v_claim_occurred_on
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_chronology';
  END IF;

  v_claim_is_receivable := v_claim_kind IN ('expense', 'lent');

  IF NEW.counter_claim_id IS NOT NULL THEN
    SELECT pl.party_id, pl.kind, pl.principal_minor, pl.currency, pl.occurred_on
      INTO v_counter_party_id, v_counter_kind, v_counter_principal, v_counter_currency, v_counter_occurred_on
    FROM public.personal_loans AS pl
    WHERE pl.workspace_id = NEW.workspace_id
      AND pl.scope_id = NEW.scope_id
      AND pl.id = NEW.counter_claim_id;

    IF NOT FOUND THEN
      -- Let composite FK raise standard 23503 foreign_key_violation
      RETURN NEW;
    END IF;

    IF v_claim_party_id <> v_counter_party_id THEN
      RAISE EXCEPTION 'Offset claim and counter claim must belong to the same local party'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_offset_party_mismatch';
    END IF;

    IF NEW.settled_on < v_counter_occurred_on THEN
      RAISE EXCEPTION 'Offset settlement date (%) cannot precede counter claim occurred_on (%)',
        NEW.settled_on, v_counter_occurred_on
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_chronology';
    END IF;

    v_counter_is_receivable := v_counter_kind IN ('expense', 'lent');
    IF v_claim_is_receivable = v_counter_is_receivable THEN
      RAISE EXCEPTION 'Offset requires opposite claim directions (receivable vs payable)'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_offset_direction_mismatch';
    END IF;

    IF NEW.currency <> v_counter_currency THEN
      RAISE EXCEPTION 'Offset settlement currency (%) must match counter claim currency (%)',
        NEW.currency, v_counter_currency
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_currency_match';
    END IF;
  END IF;

  -- 2. Kind-specific currency / FX / category checks
  IF NEW.kind = 'write_off' THEN
    IF NOT v_claim_is_receivable THEN
      RAISE EXCEPTION 'Write-off is only valid for receivable claims (expense or lent)'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_write_off_receivable_only';
    END IF;

    IF NEW.currency <> v_claim_currency THEN
      RAISE EXCEPTION 'Write-off currency (%) must match claim currency (%)',
        NEW.currency, v_claim_currency
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_currency_match';
    END IF;

    IF NEW.amount_minor <> NEW.settled_claim_minor OR NEW.fx_n IS NOT NULL THEN
      RAISE EXCEPTION 'Write-off must use native claim currency without FX conversion'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
    END IF;

    SELECT w.base_currency
      INTO v_ws_base_currency
    FROM public.workspaces AS w
    WHERE w.id = NEW.workspace_id;

    IF FOUND AND NEW.currency = v_ws_base_currency AND NEW.base_minor <> NEW.settled_claim_minor THEN
      RAISE EXCEPTION 'Base-currency write-off requires base_minor = settled_claim_minor'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
    END IF;

    IF NEW.category_id IS NOT NULL THEN
      SELECT c.kind
        INTO v_cat_kind
      FROM public.categories AS c
      WHERE c.workspace_id = NEW.workspace_id
        AND c.scope_id = NEW.scope_id
        AND c.id = NEW.category_id;

      IF FOUND AND v_cat_kind <> 'expense' THEN
        RAISE EXCEPTION 'Write-off category must have kind = expense'
          USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_write_off_category_kind';
      END IF;
    END IF;
  ELSE
    IF NEW.currency = v_claim_currency THEN
      IF NEW.amount_minor <> NEW.settled_claim_minor THEN
        RAISE EXCEPTION 'Same-currency settlement requires amount_minor = settled_claim_minor'
          USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
      END IF;
      IF NEW.fx_n IS NOT NULL AND NEW.fx_n <> NEW.fx_d THEN
        RAISE EXCEPTION 'Same-currency settlement with FX requires 1:1 ratio'
          USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
      END IF;
    ELSE
      IF NEW.fx_n IS NULL OR NEW.fx_d IS NULL THEN
        RAISE EXCEPTION 'Cross-currency settlement requires rational FX rate (fx_n, fx_d)'
          USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
      END IF;

      -- Exact rational conversion matching @tresorium/core convertMoney (roundRatio half-up with minor-unit scale adjustment)
      v_from_scale := CASE
        WHEN NEW.currency IN ('HUF', 'JPY', 'KRW', 'ISK', 'VND', 'CLP') THEN 0
        WHEN NEW.currency IN ('KWD', 'BHD', 'OMR', 'JOD', 'TND') THEN 3
        ELSE 2
      END;
      v_to_scale := CASE
        WHEN v_claim_currency IN ('HUF', 'JPY', 'KRW', 'ISK', 'VND', 'CLP') THEN 0
        WHEN v_claim_currency IN ('KWD', 'BHD', 'OMR', 'JOD', 'TND') THEN 3
        ELSE 2
      END;
      v_scale_delta := v_to_scale - v_from_scale;

      v_num := NEW.amount_minor::numeric * NEW.fx_n::numeric;
      v_den := NEW.fx_d::numeric;
      IF v_scale_delta = 1 THEN
        v_num := v_num * 10;
      ELSIF v_scale_delta = 2 THEN
        v_num := v_num * 100;
      ELSIF v_scale_delta = 3 THEN
        v_num := v_num * 1000;
      ELSIF v_scale_delta = -1 THEN
        v_den := v_den * 10;
      ELSIF v_scale_delta = -2 THEN
        v_den := v_den * 100;
      ELSIF v_scale_delta = -3 THEN
        v_den := v_den * 1000;
      END IF;

      v_quot := div(v_num, v_den);
      v_rem := mod(v_num, v_den);
      v_expected_claim_minor := CASE WHEN v_rem * 2 >= v_den THEN v_quot + 1 ELSE v_quot END;

      IF NEW.settled_claim_minor::numeric <> v_expected_claim_minor THEN
        RAISE EXCEPTION 'Cross-currency settled_claim_minor (%) does not match exact FX conversion (%)',
          NEW.settled_claim_minor, v_expected_claim_minor
          USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
      END IF;
    END IF;
  END IF;

  IF NEW.fx_snapshot_id IS NOT NULL THEN
    SELECT fs.from_currency, fs.to_currency, fs.rate_n, fs.rate_d
      INTO v_fx_from, v_fx_to, v_fx_snap_n, v_fx_snap_d
    FROM public.fx_snapshots AS fs
    WHERE fs.workspace_id = NEW.workspace_id
      AND fs.scope_id = NEW.scope_id
      AND fs.id = NEW.fx_snapshot_id;

    IF FOUND AND (
      v_fx_from <> NEW.currency
      OR v_fx_to <> v_claim_currency
      OR (v_fx_snap_n::numeric * NEW.fx_d::numeric) <> (NEW.fx_n::numeric * v_fx_snap_d::numeric)
    ) THEN
      RAISE EXCEPTION 'FX snapshot pair/ratio (% -> %) does not match settlement (% -> %)',
        v_fx_from, v_fx_to, NEW.currency, v_claim_currency
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_fx_mismatch';
    END IF;
  END IF;

  -- 3. Lock and validate linked transaction (bank / cash)
  IF NEW.transaction_id IS NOT NULL THEN
    SELECT t.booked_on, t.amount_minor, t.currency
      INTO v_tx_booked_on, v_tx_amount_minor, v_tx_currency
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = NEW.transaction_id
    FOR UPDATE;

    IF NOT FOUND THEN
      -- Let composite FK raise standard 23503 foreign_key_violation
      RETURN NEW;
    END IF;

    IF NEW.settled_on <> v_tx_booked_on THEN
      RAISE EXCEPTION 'Settlement date (%) must match linked transaction booked_on (%)',
        NEW.settled_on, v_tx_booked_on
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_tx_date_mismatch';
    END IF;

    IF NEW.currency <> v_tx_currency THEN
      RAISE EXCEPTION 'Settlement currency (%) must match linked transaction currency (%)',
        NEW.currency, v_tx_currency
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_currency_match';
    END IF;

    IF (v_claim_is_receivable AND v_tx_amount_minor <= 0)
       OR (NOT v_claim_is_receivable AND v_tx_amount_minor >= 0) THEN
      RAISE EXCEPTION 'Settlement transaction sign is incompatible with claim direction'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_sign_compatibility';
    END IF;

    SELECT COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0)
      INTO v_tx_settlements_sum
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = NEW.workspace_id
      AND ps.scope_id = NEW.scope_id
      AND ps.transaction_id = NEW.transaction_id
      AND (TG_OP <> 'UPDATE' OR ps.id <> OLD.id);

    SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
      INTO v_tx_loans_sum
    FROM public.personal_loans AS pl
    WHERE pl.workspace_id = NEW.workspace_id
      AND pl.scope_id = NEW.scope_id
      AND pl.transaction_id = NEW.transaction_id;

    IF v_tx_settlements_sum + v_tx_loans_sum + NEW.amount_minor::numeric(78, 0)
       > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Total settlements allocated to transaction exceed transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_over_allocation';
    END IF;
  END IF;

  -- 4. Over-settlement check on claim_id (and counter_claim_id for offsets) using numeric(78,0)
  SELECT COALESCE(SUM(
    CASE
      WHEN ps.claim_id = NEW.claim_id THEN ps.settled_claim_minor::numeric(78, 0)
      WHEN ps.counter_claim_id = NEW.claim_id THEN ps.amount_minor::numeric(78, 0)
      ELSE 0
    END
  ), 0)
    INTO v_claim_settled
  FROM public.personal_settlements AS ps
  WHERE ps.workspace_id = NEW.workspace_id
    AND ps.scope_id = NEW.scope_id
    AND (ps.claim_id = NEW.claim_id OR ps.counter_claim_id = NEW.claim_id)
    AND (TG_OP <> 'UPDATE' OR ps.id <> OLD.id);

  IF v_claim_settled + NEW.settled_claim_minor::numeric(78, 0)
     > v_claim_principal::numeric(78, 0) THEN
    RAISE EXCEPTION 'Settlement exceeds remaining open balance on claim'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_over_settlement';
  END IF;

  IF NEW.counter_claim_id IS NOT NULL THEN
    SELECT COALESCE(SUM(
      CASE
        WHEN ps.claim_id = NEW.counter_claim_id THEN ps.settled_claim_minor::numeric(78, 0)
        WHEN ps.counter_claim_id = NEW.counter_claim_id THEN ps.amount_minor::numeric(78, 0)
        ELSE 0
      END
    ), 0)
      INTO v_counter_settled
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = NEW.workspace_id
      AND ps.scope_id = NEW.scope_id
      AND (ps.claim_id = NEW.counter_claim_id OR ps.counter_claim_id = NEW.counter_claim_id)
      AND (TG_OP <> 'UPDATE' OR ps.id <> OLD.id);

    IF v_counter_settled + NEW.amount_minor::numeric(78, 0)
       > v_counter_principal::numeric(78, 0) THEN
      RAISE EXCEPTION 'Offset exceeds remaining open balance on counter claim'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_over_settlement';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_personal_settlement_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_personal_settlements_immutable_trg
  BEFORE UPDATE ON public.personal_settlements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_personal_settlement_immutability();

CREATE TRIGGER b_personal_settlements_invariants_trg
  BEFORE INSERT OR UPDATE ON public.personal_settlements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_personal_settlement_invariants();

CREATE TRIGGER c_enforce_posted_tx_personal_settlements_trg
  BEFORE INSERT OR UPDATE ON public.personal_settlements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_personal_settlements_trg
  BEFORE INSERT OR UPDATE ON public.personal_settlements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.personal_settlements'::regclass);
REVOKE ALL ON TABLE public.personal_settlements
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.claim_valuations
-- =============================================================================

CREATE TABLE public.claim_valuations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT claim_valuations_visibility_check CHECK (visibility IN ('private', 'shared')),
  claim_id uuid NOT NULL,
  as_of date NOT NULL,
  recoverable_minor bigint NOT NULL
    CONSTRAINT claim_valuations_recoverable_minor_check CHECK (recoverable_minor >= 0),
  note text NULL
    CONSTRAINT claim_valuations_note_check CHECK (
      note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT claim_valuations_revision_check CHECK (revision >= 1),

  CONSTRAINT claim_valuations_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT claim_valuations_ws_scope_claim_as_of_unique
    UNIQUE (workspace_id, scope_id, claim_id, as_of),
  CONSTRAINT claim_valuations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT claim_valuations_claim_fk
    FOREIGN KEY (workspace_id, scope_id, claim_id)
    REFERENCES public.personal_loans(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX claim_valuations_scope_fk_idx
  ON public.claim_valuations (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX claim_valuations_ws_scope_claim_as_of_idx
  ON public.claim_valuations (workspace_id, scope_id, claim_id, as_of ASC, id ASC);

CREATE FUNCTION app_rls.enforce_claim_valuation_immutability()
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
     OR NEW.claim_id IS DISTINCT FROM OLD.claim_id
     OR NEW.as_of IS DISTINCT FROM OLD.as_of
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Claim valuation identity, scope, claim_id, as_of, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_claim_valuation_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_claim_valuation_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_claim_kind text;
  v_claim_principal bigint;
BEGIN
  SELECT pl.kind, pl.principal_minor
    INTO v_claim_kind, v_claim_principal
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = NEW.workspace_id
    AND pl.scope_id = NEW.scope_id
    AND pl.id = NEW.claim_id
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Let composite FK raise standard 23503 foreign_key_violation
    RETURN NEW;
  END IF;

  IF v_claim_kind NOT IN ('expense', 'lent') THEN
    RAISE EXCEPTION 'Recoverability valuation is only valid for receivable claims (expense or lent)'
      USING ERRCODE = '23514', CONSTRAINT = 'claim_valuations_receivable_only';
  END IF;

  IF NEW.recoverable_minor > v_claim_principal THEN
    RAISE EXCEPTION 'Claim valuation recoverable_minor (%) exceeds claim principal_minor (%)',
      NEW.recoverable_minor, v_claim_principal
      USING ERRCODE = '23514', CONSTRAINT = 'claim_valuations_exceeds_principal';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_claim_valuation_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_claim_valuations_immutable_trg
  BEFORE UPDATE ON public.claim_valuations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_claim_valuation_immutability();

CREATE TRIGGER b_claim_valuations_invariants_trg
  BEFORE INSERT OR UPDATE ON public.claim_valuations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_claim_valuation_invariants();

SELECT app_rls.apply_domain_table_policies('public.claim_valuations'::regclass);
REVOKE ALL ON TABLE public.claim_valuations
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. Unconditional protection on linked transactions & parent personal_loans
--    (always active even when personal_loans module is disabled)
-- =============================================================================

CREATE FUNCTION app_rls.protect_personal_settlements_tx_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_settlements boolean;
  v_settlements_sum numeric(78, 0);
  v_loans_sum numeric(78, 0);
  v_has_receivable boolean;
  v_has_payable boolean;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at
     AND NEW.currency IS NOT DISTINCT FROM OLD.currency
     AND NEW.amount_minor IS NOT DISTINCT FROM OLD.amount_minor
     AND NEW.booked_on IS NOT DISTINCT FROM OLD.booked_on THEN
    RETURN NEW;
  END IF;

  SELECT
    COUNT(*) > 0,
    COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0),
    COALESCE(BOOL_OR(pl.kind IN ('expense', 'lent')), false),
    COALESCE(BOOL_OR(pl.kind = 'borrowed'), false)
    INTO v_has_settlements, v_settlements_sum, v_has_receivable, v_has_payable
  FROM public.personal_settlements AS ps
  JOIN public.personal_loans AS pl
    ON pl.workspace_id = ps.workspace_id
   AND pl.scope_id = ps.scope_id
   AND pl.id = ps.claim_id
  WHERE ps.workspace_id = OLD.workspace_id
    AND ps.scope_id = OLD.scope_id
    AND ps.transaction_id = OLD.id;

  IF NOT v_has_settlements THEN
    RETURN NEW;
  END IF;

  IF NEW.status <> 'posted' OR NEW.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot void a transaction referenced by personal_settlements'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_linked_tx_void_forbidden';
  END IF;

  IF NEW.currency IS DISTINCT FROM OLD.currency THEN
    RAISE EXCEPTION 'Cannot change currency of a transaction referenced by personal_settlements'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_currency_match';
  END IF;

  IF NEW.booked_on IS DISTINCT FROM OLD.booked_on THEN
    RAISE EXCEPTION 'Cannot change booked_on of a transaction referenced by personal_settlements'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_tx_date_mismatch';
  END IF;

  IF (v_has_receivable AND NEW.amount_minor <= 0)
     OR (v_has_payable AND NEW.amount_minor >= 0) THEN
    RAISE EXCEPTION 'Cannot flip sign of a transaction referenced by personal_settlements'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_sign_compatibility';
  END IF;

  SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
    INTO v_loans_sum
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = OLD.workspace_id
    AND pl.scope_id = OLD.scope_id
    AND pl.transaction_id = OLD.id;

  IF v_settlements_sum + v_loans_sum > ABS(NEW.amount_minor::numeric(78, 0)) THEN
    RAISE EXCEPTION 'Cannot shrink transaction below allocated personal_settlements total'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_over_allocation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_personal_settlements_tx_update()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER protect_personal_settlements_tx_update_trg
  BEFORE UPDATE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_personal_settlements_tx_update();

CREATE FUNCTION app_rls.protect_personal_loans_settlement_bounds()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_settled numeric(78, 0);
  v_max_recoverable bigint;
  v_min_settled_on date;
  v_tx_amount_minor bigint;
  v_tx_settlements_sum numeric(78, 0);
  v_tx_loans_sum numeric(78, 0);
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.occurred_on IS DISTINCT FROM OLD.occurred_on THEN
    SELECT MIN(ps.settled_on)
      INTO v_min_settled_on
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = OLD.workspace_id
      AND ps.scope_id = OLD.scope_id
      AND (ps.claim_id = OLD.id OR ps.counter_claim_id = OLD.id);

    IF v_min_settled_on IS NOT NULL AND NEW.occurred_on > v_min_settled_on THEN
      RAISE EXCEPTION 'Cannot move personal_loans.occurred_on (%) after existing settlement date (%)',
        NEW.occurred_on, v_min_settled_on
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_chronology';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.principal_minor < OLD.principal_minor THEN
    SELECT COALESCE(SUM(
      CASE
        WHEN ps.claim_id = OLD.id THEN ps.settled_claim_minor::numeric(78, 0)
        WHEN ps.counter_claim_id = OLD.id THEN ps.amount_minor::numeric(78, 0)
        ELSE 0
      END
    ), 0)
      INTO v_settled
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = OLD.workspace_id
      AND ps.scope_id = OLD.scope_id
      AND (ps.claim_id = OLD.id OR ps.counter_claim_id = OLD.id);

    IF NEW.principal_minor::numeric(78, 0) < v_settled THEN
      RAISE EXCEPTION 'Cannot shrink personal_loans.principal_minor below settled total'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_over_settlement';
    END IF;

    SELECT MAX(cv.recoverable_minor)
      INTO v_max_recoverable
    FROM public.claim_valuations AS cv
    WHERE cv.workspace_id = OLD.workspace_id
      AND cv.scope_id = OLD.scope_id
      AND cv.claim_id = OLD.id;

    IF v_max_recoverable IS NOT NULL AND NEW.principal_minor < v_max_recoverable THEN
      RAISE EXCEPTION 'Cannot shrink personal_loans.principal_minor below claim_valuations.recoverable_minor'
        USING ERRCODE = '23514', CONSTRAINT = 'claim_valuations_exceeds_principal';
    END IF;
  END IF;

  IF NEW.transaction_id IS NOT NULL THEN
    SELECT COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0)
      INTO v_tx_settlements_sum
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = NEW.workspace_id
      AND ps.scope_id = NEW.scope_id
      AND ps.transaction_id = NEW.transaction_id;

    IF v_tx_settlements_sum > 0 THEN
      SELECT t.amount_minor
        INTO v_tx_amount_minor
      FROM public.transactions AS t
      WHERE t.workspace_id = NEW.workspace_id
        AND t.scope_id = NEW.scope_id
        AND t.id = NEW.transaction_id;

      IF FOUND THEN
        SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
          INTO v_tx_loans_sum
        FROM public.personal_loans AS pl
        WHERE pl.workspace_id = NEW.workspace_id
          AND pl.scope_id = NEW.scope_id
          AND pl.transaction_id = NEW.transaction_id
          AND (TG_OP <> 'UPDATE' OR pl.id <> OLD.id);

        IF v_tx_settlements_sum + v_tx_loans_sum + NEW.principal_minor::numeric(78, 0) + NEW.own_minor::numeric(78, 0)
           > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
          RAISE EXCEPTION 'Combined personal_loans and personal_settlements exceed source transaction amount'
            USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_over_allocation';
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_personal_loans_settlement_bounds()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER e_personal_loans_settlement_bounds_trg
  BEFORE INSERT OR UPDATE ON public.personal_loans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_personal_loans_settlement_bounds();

-- =============================================================================
-- 4. Extend public.wealth_days with receivables_minor & payables_minor (DEFAULT 0)
--    without modifying wealth_days_total_balance_check
-- =============================================================================

ALTER TABLE public.wealth_days
  ADD COLUMN receivables_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT wealth_days_receivables_minor_check CHECK (receivables_minor >= 0),
  ADD COLUMN payables_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT wealth_days_payables_minor_check CHECK (payables_minor >= 0);

ALTER TABLE public.wealth_days
  DROP CONSTRAINT wealth_days_assets_sum_check,
  ADD CONSTRAINT wealth_days_assets_sum_check CHECK (
    assets_minor = cash_minor + broker_minor + COALESCE(wallet_minor, 0) + manual_crypto_minor + metals_minor + property_minor + bonds_minor + receivables_minor
  );

ALTER TABLE public.wealth_days
  DROP CONSTRAINT wealth_days_liabilities_loans_check,
  ADD CONSTRAINT wealth_days_liabilities_loans_check CHECK (
    liabilities_minor = loans_minor + payables_minor
  );

-- =============================================================================
-- 5. Preserve partial/custom shared amount across M2 settlement republish
-- =============================================================================

ALTER TABLE public.settlement_source_links
  ADD COLUMN has_custom_amount boolean NOT NULL DEFAULT false;
