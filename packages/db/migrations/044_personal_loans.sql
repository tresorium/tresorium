-- 044_personal_loans.sql: Own share, expense reimbursement, and private loans (M3v2-23)
--
-- Tables:
--   1. public.local_parties   - Local pseudonyms without user accounts, emails, phones, or automated contact
--   2. public.personal_loans  - Shared expense receivables ('expense'), loans lent ('lent'), and loans borrowed ('borrowed')
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes, local_parties, transactions, and splits (ON DELETE RESTRICT).
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Zero PostgreSQL 3VL CHECK holes (every nullable branch explicitly checks IS NULL / IS NOT NULL).
-- - Deterministic trigger lock order:
--     a_personal_loans_immutable_trg
--     b_personal_loans_source_invariants_trg (acquires FOR UPDATE on public.transactions FIRST)
--     c_enforce_posted_tx_personal_loans_trg (acquires FOR SHARE; no lock-upgrade deadlock)
--     d_forbid_balance_adjustment_personal_loans_trg
-- - Multiple personal_loans rows may share one transaction or split (multi-person financing);
--   SUM(principal_minor) + SUM(own_minor) <= ABS(source_amount) is strictly enforced under FOR UPDATE lock,
--   keyed by flow direction so opposite-sign splits never falsely conflict, and mixing 'expense' with 'lent'
--   on the same source part is forbidden.
-- - Parent transaction & split protection triggers remain unconditionally active even when personal_loans is disabled.

-- =============================================================================
-- 1. public.local_parties
-- =============================================================================

CREATE TABLE public.local_parties (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT local_parties_visibility_check CHECK (visibility IN ('private', 'shared')),
  alias text NOT NULL
    CONSTRAINT local_parties_alias_check CHECK (length(btrim(alias)) BETWEEN 1 AND 120),
  note text NULL
    CONSTRAINT local_parties_note_check CHECK (
      note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT local_parties_revision_check CHECK (revision >= 1),

  CONSTRAINT local_parties_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT local_parties_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX local_parties_scope_fk_idx
  ON public.local_parties (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX local_parties_ws_scope_alias_uidx
  ON public.local_parties (workspace_id, scope_id, lower(btrim(alias)));

CREATE FUNCTION app_rls.enforce_local_party_immutability()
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
    RAISE EXCEPTION 'Local party identity, scope, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_local_party_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER local_parties_immutable_trg
  BEFORE UPDATE ON public.local_parties
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_local_party_immutability();

SELECT app_rls.apply_domain_table_policies('public.local_parties'::regclass);
REVOKE ALL ON TABLE public.local_parties
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.personal_loans
-- =============================================================================

CREATE TABLE public.personal_loans (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT personal_loans_visibility_check CHECK (visibility IN ('private', 'shared')),
  party_id uuid NOT NULL,
  kind text NOT NULL
    CONSTRAINT personal_loans_kind_check CHECK (kind IN ('expense', 'lent', 'borrowed')),
  principal_minor bigint NOT NULL
    CONSTRAINT personal_loans_principal_minor_check CHECK (principal_minor > 0),
  currency text NOT NULL
    CONSTRAINT personal_loans_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  due_on date NULL,
  transaction_id uuid NULL,
  split_id uuid NULL,
  own_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT personal_loans_own_minor_check CHECK (own_minor >= 0),
  occurred_on date NOT NULL,
  note text NULL
    CONSTRAINT personal_loans_note_check CHECK (
      note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT personal_loans_revision_check CHECK (revision >= 1),

  CONSTRAINT personal_loans_own_minor_kind_check CHECK (
    (kind = 'expense' AND own_minor >= 0)
    OR (kind IN ('lent', 'borrowed') AND own_minor = 0)
  ),
  CONSTRAINT personal_loans_split_requires_tx_check CHECK (
    split_id IS NULL OR transaction_id IS NOT NULL
  ),
  CONSTRAINT personal_loans_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT personal_loans_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT personal_loans_party_fk
    FOREIGN KEY (workspace_id, scope_id, party_id)
    REFERENCES public.local_parties(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT personal_loans_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT personal_loans_split_fk
    FOREIGN KEY (workspace_id, scope_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX personal_loans_scope_fk_idx
  ON public.personal_loans (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX personal_loans_ws_scope_party_idx
  ON public.personal_loans (workspace_id, scope_id, party_id, occurred_on DESC, id DESC);

CREATE INDEX personal_loans_ws_scope_tx_idx
  ON public.personal_loans (workspace_id, scope_id, transaction_id, split_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX personal_loans_ws_scope_split_idx
  ON public.personal_loans (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

CREATE INDEX personal_loans_ws_scope_due_idx
  ON public.personal_loans (workspace_id, scope_id, due_on, id)
  WHERE due_on IS NOT NULL;

CREATE FUNCTION app_rls.enforce_personal_loan_immutability()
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
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
     OR NEW.split_id IS DISTINCT FROM OLD.split_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Personal loan identity, scope, party_id, kind, currency, source links, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_personal_loan_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_personal_loan_source_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tx_amount_minor bigint;
  v_tx_currency text;
  v_split_tx_id uuid;
  v_split_amount_minor bigint;
  v_is_outflow boolean;
  v_new_allocated numeric(78, 0);
  v_allocated_split numeric(78, 0);
  v_whole_tx_same_dir numeric(78, 0);
  v_all_same_dir numeric(78, 0);
BEGIN
  IF NEW.transaction_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Lock parent transaction FOR UPDATE first (before FOR SHARE posted-tx trigger)
  -- to serialize concurrent allocations across parties and prevent lock-upgrade deadlocks.
  SELECT t.amount_minor, t.currency
    INTO v_tx_amount_minor, v_tx_currency
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Let composite FK raise standard 23503 foreign_key_violation
    RETURN NEW;
  END IF;

  IF NEW.currency <> v_tx_currency THEN
    RAISE EXCEPTION 'personal_loans.currency (%) must match transaction currency (%)',
      NEW.currency, v_tx_currency
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_currency_match';
  END IF;

  v_is_outflow := NEW.kind IN ('expense', 'lent');
  v_new_allocated := NEW.principal_minor::numeric(78, 0) + NEW.own_minor::numeric(78, 0);

  SELECT
    COALESCE(SUM(CASE
      WHEN pl.split_id IS NULL AND (pl.kind IN ('expense', 'lent')) = v_is_outflow
      THEN pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)
      ELSE 0
    END), 0),
    COALESCE(SUM(CASE
      WHEN (pl.kind IN ('expense', 'lent')) = v_is_outflow
      THEN pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)
      ELSE 0
    END), 0)
    INTO v_whole_tx_same_dir, v_all_same_dir
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = NEW.workspace_id
    AND pl.scope_id = NEW.scope_id
    AND pl.transaction_id = NEW.transaction_id
    AND (TG_OP <> 'UPDATE' OR pl.id <> OLD.id);

  IF NEW.split_id IS NOT NULL THEN
    SELECT s.transaction_id, s.amount_minor
      INTO v_split_tx_id, v_split_amount_minor
    FROM public.splits AS s
    WHERE s.workspace_id = NEW.workspace_id
      AND s.scope_id = NEW.scope_id
      AND s.id = NEW.split_id;

    IF NOT FOUND THEN
      -- Let composite FK raise standard 23503 foreign_key_violation
      RETURN NEW;
    END IF;

    IF v_split_tx_id <> NEW.transaction_id THEN
      RAISE EXCEPTION 'personal_loans.split_id does not belong to transaction_id'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_split_tx_match';
    END IF;

    IF (v_is_outflow AND v_split_amount_minor >= 0)
       OR (NOT v_is_outflow AND v_split_amount_minor <= 0) THEN
      RAISE EXCEPTION 'personal_loans.kind (%) is incompatible with split sign', NEW.kind
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_sign_compatibility';
    END IF;

    IF v_is_outflow AND EXISTS (
      SELECT 1
      FROM public.personal_loans AS pl
      WHERE pl.workspace_id = NEW.workspace_id
        AND pl.scope_id = NEW.scope_id
        AND pl.transaction_id = NEW.transaction_id
        AND (pl.split_id = NEW.split_id OR pl.split_id IS NULL)
        AND pl.kind IN ('expense', 'lent')
        AND pl.kind <> NEW.kind
        AND (TG_OP <> 'UPDATE' OR pl.id <> OLD.id)
    ) THEN
      RAISE EXCEPTION 'Cannot mix expense and lent personal_loans on the same source part'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_mixed_kind';
    END IF;

    SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
      INTO v_allocated_split
    FROM public.personal_loans AS pl
    WHERE pl.workspace_id = NEW.workspace_id
      AND pl.scope_id = NEW.scope_id
      AND pl.transaction_id = NEW.transaction_id
      AND pl.split_id = NEW.split_id
      AND (TG_OP <> 'UPDATE' OR pl.id <> OLD.id);

    IF v_allocated_split + v_new_allocated > ABS(v_split_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Allocated personal_loans exceed source split amount'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_over_allocation';
    END IF;

    IF v_whole_tx_same_dir > 0
       AND v_all_same_dir + v_new_allocated > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Combined whole-transaction and split personal_loans exceed transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_over_allocation';
    END IF;
  ELSE
    IF (v_is_outflow AND v_tx_amount_minor >= 0)
       OR (NOT v_is_outflow AND v_tx_amount_minor <= 0) THEN
      RAISE EXCEPTION 'personal_loans.kind (%) is incompatible with transaction sign', NEW.kind
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_sign_compatibility';
    END IF;

    IF v_is_outflow AND EXISTS (
      SELECT 1
      FROM public.personal_loans AS pl
      WHERE pl.workspace_id = NEW.workspace_id
        AND pl.scope_id = NEW.scope_id
        AND pl.transaction_id = NEW.transaction_id
        AND pl.kind IN ('expense', 'lent')
        AND pl.kind <> NEW.kind
        AND (TG_OP <> 'UPDATE' OR pl.id <> OLD.id)
    ) THEN
      RAISE EXCEPTION 'Cannot mix expense and lent personal_loans on the same source transaction'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_mixed_kind';
    END IF;

    IF v_all_same_dir + v_new_allocated > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Allocated personal_loans exceed source transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_over_allocation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_personal_loan_source_invariants()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER a_personal_loans_immutable_trg
  BEFORE UPDATE ON public.personal_loans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_personal_loan_immutability();

CREATE TRIGGER b_personal_loans_source_invariants_trg
  BEFORE INSERT OR UPDATE ON public.personal_loans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_personal_loan_source_invariants();

CREATE TRIGGER c_enforce_posted_tx_personal_loans_trg
  BEFORE INSERT OR UPDATE ON public.personal_loans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_personal_loans_trg
  BEFORE INSERT OR UPDATE ON public.personal_loans
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.personal_loans'::regclass);
REVOKE ALL ON TABLE public.personal_loans
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. Unconditional protection on linked transactions & splits
--    (always active even when personal_loans module is disabled)
-- =============================================================================

CREATE FUNCTION app_rls.protect_personal_loans_tx_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_loans boolean;
  v_outflow_allocated numeric(78, 0);
  v_borrowed_allocated numeric(78, 0);
  v_has_whole_outflow boolean;
  v_has_whole_borrowed boolean;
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
    COALESCE(SUM(CASE
      WHEN pl.kind IN ('expense', 'lent')
      THEN pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)
      ELSE 0
    END), 0),
    COALESCE(SUM(CASE
      WHEN pl.kind = 'borrowed'
      THEN pl.principal_minor::numeric(78, 0)
      ELSE 0
    END), 0),
    BOOL_OR(pl.kind IN ('expense', 'lent') AND pl.split_id IS NULL),
    BOOL_OR(pl.kind = 'borrowed' AND pl.split_id IS NULL)
    INTO v_has_loans, v_outflow_allocated, v_borrowed_allocated, v_has_whole_outflow, v_has_whole_borrowed
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = OLD.workspace_id
    AND pl.scope_id = OLD.scope_id
    AND pl.transaction_id = OLD.id;

  IF NOT v_has_loans THEN
    RETURN NEW;
  END IF;

  IF NEW.status <> 'posted' OR NEW.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot void a transaction referenced by personal_loans'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_linked_tx_void_forbidden';
  END IF;

  IF NEW.currency IS DISTINCT FROM OLD.currency THEN
    RAISE EXCEPTION 'Cannot change currency of a transaction referenced by personal_loans'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_currency_match';
  END IF;

  IF NEW.booked_on IS DISTINCT FROM OLD.booked_on THEN
    RAISE EXCEPTION 'Cannot change booked_on of a transaction referenced by personal_loans'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_linked_tx_date_immutable';
  END IF;

  IF (COALESCE(v_has_whole_outflow, false) AND NEW.amount_minor >= 0)
     OR (COALESCE(v_has_whole_borrowed, false) AND NEW.amount_minor <= 0) THEN
    RAISE EXCEPTION 'Cannot flip sign of a transaction referenced by personal_loans'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_sign_compatibility';
  END IF;

  IF (COALESCE(v_has_whole_outflow, false) AND v_outflow_allocated > ABS(NEW.amount_minor::numeric(78, 0)))
     OR (COALESCE(v_has_whole_borrowed, false) AND v_borrowed_allocated > ABS(NEW.amount_minor::numeric(78, 0))) THEN
    RAISE EXCEPTION 'Cannot shrink transaction below allocated personal_loans total'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_over_allocation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_personal_loans_tx_update()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER protect_personal_loans_tx_update_trg
  BEFORE UPDATE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_personal_loans_tx_update();

CREATE FUNCTION app_rls.protect_personal_loans_split_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_allocated numeric(78, 0);
  v_has_outflow boolean;
  v_has_borrowed boolean;
BEGIN
  IF NEW.amount_minor IS NOT DISTINCT FROM OLD.amount_minor
     AND NEW.transaction_id IS NOT DISTINCT FROM OLD.transaction_id THEN
    RETURN NEW;
  END IF;

  SELECT
    COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0),
    BOOL_OR(pl.kind IN ('expense', 'lent')),
    BOOL_OR(pl.kind = 'borrowed')
    INTO v_allocated, v_has_outflow, v_has_borrowed
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = OLD.workspace_id
    AND pl.scope_id = OLD.scope_id
    AND pl.split_id = OLD.id;

  IF v_allocated = 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.transaction_id IS DISTINCT FROM OLD.transaction_id THEN
    RAISE EXCEPTION 'Cannot reassign transaction_id of a split referenced by personal_loans'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_split_tx_match';
  END IF;

  IF (COALESCE(v_has_outflow, false) AND NEW.amount_minor >= 0)
     OR (COALESCE(v_has_borrowed, false) AND NEW.amount_minor <= 0) THEN
    RAISE EXCEPTION 'Cannot flip sign of a split referenced by personal_loans'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_sign_compatibility';
  END IF;

  IF v_allocated > ABS(NEW.amount_minor::numeric(78, 0)) THEN
    RAISE EXCEPTION 'Cannot shrink split below allocated personal_loans total'
      USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_over_allocation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_personal_loans_split_update()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER protect_personal_loans_split_update_trg
  BEFORE UPDATE ON public.splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_personal_loans_split_update();
