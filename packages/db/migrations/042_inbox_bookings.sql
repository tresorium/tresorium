-- 042_inbox_bookings.sql: Inbox bookings, private->shared unpredictable booking_ref,
-- and append-only booking_confirmations reconciliation extensions (M3v2-20).
--
-- Security & immutability invariants:
-- 1. public.inbox_events remains strictly private; booking_ref links to inbox_bookings
--    without any direct private->shared FK and never leaks notification fields to shared.
-- 2. public.inbox_bookings lives in the target transaction's scope (private OR shared):
--    - visibility = 'private' => event_id IS NOT NULL with same-scope composite FK to inbox_events.
--    - visibility = 'shared'  => event_id IS NULL (minimal copy with unpredictable random booking_ref,
--      modeled after 012_shares.sql, zero notification/webhook text, zero private->shared FK).
--    - Only references posted ordinary transactions (enforce_posted_tx_id_link + forbid_balance_adjustment_tx_link).
-- 3. public.booking_confirmations stays STRICTLY append-only (UPDATE/DELETE remain revoked -> 42501).
--    Adds booking_id (same-transaction checked), state, account_id, row_ref, page_ref (operational cursor
--    excluded from export), versioned minimal BankRow payload, and resolves_confirmation_id (at-most-once resolution).
--    transaction_id IS NULL is allowed ONLY when state = 'review_required'.
-- 4. public.bank_account_links (already excluded from export) adds nullable operational active_sync_pass_id
--    and active_sync_consumed_tx_ids columns so cross-page consumption is strictly scoped to an active traversal.

-- =============================================================================
-- 1. Extend public.inbox_events with private booking_ref correlation column
-- =============================================================================

ALTER TABLE public.inbox_events
  ADD COLUMN booking_ref uuid NULL;

ALTER TABLE public.inbox_events
  ADD CONSTRAINT inbox_events_booking_ref_state_check CHECK (
    state NOT IN ('pending', 'rejected', 'expired') OR booking_ref IS NULL
  ),
  ADD CONSTRAINT inbox_events_booking_ref_distinct_id_check CHECK (
    booking_ref IS NULL OR booking_ref <> id
  );

CREATE UNIQUE INDEX inbox_events_ws_scope_booking_ref_uidx
  ON public.inbox_events (workspace_id, scope_id, booking_ref)
  WHERE booking_ref IS NOT NULL;

CREATE FUNCTION app_rls.enforce_inbox_event_booking_ref_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.booking_ref IS NOT NULL AND NEW.booking_ref IS DISTINCT FROM OLD.booking_ref THEN
    RAISE EXCEPTION 'inbox_events.booking_ref is immutable once assigned'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_inbox_event_booking_ref_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER inbox_events_booking_ref_immutable_trg
  BEFORE UPDATE ON public.inbox_events
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_inbox_event_booking_ref_immutability();

-- =============================================================================
-- 2. public.inbox_bookings (target transaction scope: private OR shared)
-- =============================================================================

CREATE TABLE public.inbox_bookings (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT inbox_bookings_visibility_check CHECK (visibility IN ('private', 'shared')),
  transaction_id uuid NOT NULL,
  event_id uuid NULL,
  booking_ref uuid NOT NULL,
  reconciliation_state text NOT NULL DEFAULT 'awaiting_bank'
    CONSTRAINT inbox_bookings_reconciliation_state_check CHECK (
      reconciliation_state IN ('awaiting_bank', 'matched', 'review_required')
    ),
  settled_on date NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT inbox_bookings_revision_check CHECK (revision >= 1),

  CONSTRAINT inbox_bookings_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT inbox_bookings_ws_scope_tx_unique
    UNIQUE (workspace_id, scope_id, transaction_id),
  CONSTRAINT inbox_bookings_ws_booking_ref_unique
    UNIQUE (workspace_id, booking_ref),
  CONSTRAINT inbox_bookings_visibility_event_check CHECK (
    (visibility = 'private' AND event_id IS NOT NULL)
    OR (visibility = 'shared' AND event_id IS NULL)
  ),
  CONSTRAINT inbox_bookings_ref_distinct_check CHECK (
    booking_ref <> id
    AND booking_ref <> transaction_id
    AND (event_id IS NULL OR booking_ref <> event_id)
  ),
  CONSTRAINT inbox_bookings_settled_on_state_check CHECK (
    reconciliation_state <> 'awaiting_bank' OR settled_on IS NULL
  ),
  CONSTRAINT inbox_bookings_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT inbox_bookings_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inbox_bookings_event_fk
    FOREIGN KEY (workspace_id, scope_id, event_id)
    REFERENCES public.inbox_events(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX inbox_bookings_scope_fk_idx
  ON public.inbox_bookings (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX inbox_bookings_ws_scope_event_uidx
  ON public.inbox_bookings (workspace_id, scope_id, event_id)
  WHERE event_id IS NOT NULL;

CREATE INDEX inbox_bookings_ws_scope_state_idx
  ON public.inbox_bookings (workspace_id, scope_id, reconciliation_state, created_at DESC, id DESC);

CREATE FUNCTION app_rls.enforce_inbox_booking_immutability()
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
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.booking_ref IS DISTINCT FROM OLD.booking_ref
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Inbox booking identity, scope, transaction_id, event_id, booking_ref, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_inbox_booking_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER inbox_bookings_immutable_trg
  BEFORE UPDATE ON public.inbox_bookings
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_inbox_booking_immutability();

CREATE TRIGGER enforce_posted_tx_inbox_bookings_trg
  BEFORE INSERT OR UPDATE ON public.inbox_bookings
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER forbid_balance_adjustment_inbox_bookings_trg
  BEFORE INSERT OR UPDATE ON public.inbox_bookings
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.inbox_bookings'::regclass);
REVOKE ALL ON TABLE public.inbox_bookings
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. Extend append-only public.booking_confirmations (preserving 42501 immutability)
-- =============================================================================

ALTER TABLE public.booking_confirmations
  ALTER COLUMN transaction_id DROP NOT NULL;

ALTER TABLE public.booking_confirmations
  ADD COLUMN booking_id uuid NULL,
  ADD COLUMN state text NOT NULL DEFAULT 'confirmed',
  ADD COLUMN account_id uuid NULL,
  ADD COLUMN row_ref text NULL,
  ADD COLUMN page_ref text NULL,
  ADD COLUMN bank_row_version integer NULL,
  ADD COLUMN bank_row_payload jsonb NULL,
  ADD COLUMN resolves_confirmation_id uuid NULL;

-- Backfill account_id for pre-existing rows while preserving permanent append-only immutability
ALTER TABLE public.booking_confirmations
  DISABLE TRIGGER booking_confirmations_append_only_trg;

UPDATE public.booking_confirmations AS bc
   SET account_id = t.account_id
  FROM public.transactions AS t
 WHERE t.workspace_id = bc.workspace_id
   AND t.scope_id = bc.scope_id
   AND t.id = bc.transaction_id
   AND bc.account_id IS NULL;

ALTER TABLE public.booking_confirmations
  ENABLE TRIGGER booking_confirmations_append_only_trg;

ALTER TABLE public.booking_confirmations
  ADD CONSTRAINT booking_confirmations_state_check CHECK (
    state IN ('confirmed', 'review_required', 'dismissed')
  ),
  ADD CONSTRAINT booking_confirmations_state_tx_check CHECK (
    (state = 'review_required' AND transaction_id IS NULL)
    OR (state <> 'review_required' AND transaction_id IS NOT NULL)
  ),
  ADD CONSTRAINT booking_confirmations_booking_tx_presence_check CHECK (
    booking_id IS NULL OR transaction_id IS NOT NULL
  ),
  ADD CONSTRAINT booking_confirmations_review_account_check CHECK (
    state <> 'review_required' OR account_id IS NOT NULL
  ),
  ADD CONSTRAINT booking_confirmations_row_ref_check CHECK (
    row_ref IS NULL OR (length(btrim(row_ref)) BETWEEN 1 AND 256 AND row_ref = btrim(row_ref))
  ),
  ADD CONSTRAINT booking_confirmations_review_row_ref_check CHECK (
    state <> 'review_required' OR row_ref IS NOT NULL
  ),
  ADD CONSTRAINT booking_confirmations_page_ref_check CHECK (
    page_ref IS NULL OR (length(btrim(page_ref)) BETWEEN 1 AND 512 AND page_ref = btrim(page_ref))
  ),
  ADD CONSTRAINT booking_confirmations_bank_row_pair_check CHECK (
    (bank_row_version IS NULL AND bank_row_payload IS NULL)
    OR (
      bank_row_version IS NOT NULL
      AND bank_row_version = 1
      AND bank_row_payload IS NOT NULL
      AND jsonb_typeof(bank_row_payload) = 'object'
    )
  ),
  ADD CONSTRAINT booking_confirmations_review_bank_row_check CHECK (
    state <> 'review_required'
    OR (bank_row_version IS NOT NULL AND bank_row_payload IS NOT NULL)
  ),
  ADD CONSTRAINT booking_confirmations_resolves_not_self_check CHECK (
    resolves_confirmation_id IS NULL OR resolves_confirmation_id <> id
  ),
  ADD CONSTRAINT booking_confirmations_review_no_resolves_check CHECK (
    state <> 'review_required' OR resolves_confirmation_id IS NULL
  ),
  ADD CONSTRAINT booking_confirmations_booking_fk
    FOREIGN KEY (workspace_id, scope_id, booking_id)
    REFERENCES public.inbox_bookings(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT booking_confirmations_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT booking_confirmations_resolves_fk
    FOREIGN KEY (workspace_id, scope_id, resolves_confirmation_id)
    REFERENCES public.booking_confirmations(workspace_id, scope_id, id)
    ON DELETE RESTRICT;

CREATE INDEX booking_confirmations_ws_scope_booking_idx
  ON public.booking_confirmations (workspace_id, scope_id, booking_id)
  WHERE booking_id IS NOT NULL;

CREATE INDEX booking_confirmations_ws_scope_account_source_ref_idx
  ON public.booking_confirmations (workspace_id, scope_id, account_id, source, source_ref, confirmed_at DESC, id);

CREATE UNIQUE INDEX booking_confirmations_ws_scope_resolves_uidx
  ON public.booking_confirmations (workspace_id, scope_id, resolves_confirmation_id)
  WHERE resolves_confirmation_id IS NOT NULL;

CREATE UNIQUE INDEX booking_confirmations_ws_scope_acc_source_review_uidx
  ON public.booking_confirmations (workspace_id, scope_id, account_id, source, source_ref, row_ref)
  WHERE state = 'review_required' AND batch_id IS NULL;

CREATE UNIQUE INDEX booking_confirmations_ws_scope_acc_batch_review_uidx
  ON public.booking_confirmations (workspace_id, scope_id, account_id, batch_id, source, source_ref, row_ref)
  WHERE state = 'review_required' AND batch_id IS NOT NULL;

-- =============================================================================
-- 4. Append-only public.booking_review_dismissals (supports 0-candidate / cross-scope dismiss)
-- =============================================================================

CREATE TABLE public.booking_review_dismissals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT booking_review_dismissals_visibility_check CHECK (visibility IN ('private', 'shared')),
  confirmation_id uuid NOT NULL,
  transaction_id uuid NULL,
  reason text NOT NULL DEFAULT 'user_dismissed'
    CONSTRAINT booking_review_dismissals_reason_check CHECK (
      length(btrim(reason)) BETWEEN 1 AND 128
      AND reason = btrim(reason)
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT booking_review_dismissals_revision_check CHECK (revision >= 1),

  CONSTRAINT booking_review_dismissals_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT booking_review_dismissals_ws_scope_confirmation_unique
    UNIQUE (workspace_id, scope_id, confirmation_id),
  CONSTRAINT booking_review_dismissals_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT booking_review_dismissals_confirmation_fk
    FOREIGN KEY (workspace_id, scope_id, confirmation_id)
    REFERENCES public.booking_confirmations(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT booking_review_dismissals_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX booking_review_dismissals_scope_fk_idx
  ON public.booking_review_dismissals (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX booking_review_dismissals_ws_scope_tx_idx
  ON public.booking_review_dismissals (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_booking_review_dismissals_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'booking_review_dismissals rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_booking_review_dismissals_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER booking_review_dismissals_append_only_trg
  BEFORE UPDATE OR DELETE ON public.booking_review_dismissals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_booking_review_dismissals_append_only();

CREATE FUNCTION app_rls.enforce_booking_review_dismissal_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_conf_state text;
  v_conf_account_id uuid;
  v_tx_account_id uuid;
  v_tx_status text;
  v_tx_posting_kind text;
BEGIN
  SELECT bc.state, bc.account_id
    INTO v_conf_state, v_conf_account_id
  FROM public.booking_confirmations AS bc
  WHERE bc.workspace_id = NEW.workspace_id
    AND bc.scope_id = NEW.scope_id
    AND bc.id = NEW.confirmation_id;

  IF FOUND THEN
    IF v_conf_state <> 'review_required' THEN
      RAISE EXCEPTION 'booking_review_dismissals.confirmation_id must target a review_required confirmation'
        USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM public.booking_confirmations AS res
      WHERE res.workspace_id = NEW.workspace_id
        AND res.scope_id = NEW.scope_id
        AND res.resolves_confirmation_id = NEW.confirmation_id
    ) THEN
      RAISE EXCEPTION 'Target review_required confirmation is already resolved in booking_confirmations'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.transaction_id IS NOT NULL THEN
    SELECT t.account_id, t.status, t.posting_kind
      INTO v_tx_account_id, v_tx_status, v_tx_posting_kind
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = NEW.transaction_id
    FOR SHARE;

    IF FOUND THEN
      IF v_tx_status <> 'posted' OR v_tx_posting_kind <> 'ordinary' THEN
        RAISE EXCEPTION 'booking_review_dismissals.transaction_id must reference a posted ordinary transaction'
          USING ERRCODE = '23514';
      END IF;
      IF v_conf_account_id IS NOT NULL AND v_tx_account_id IS DISTINCT FROM v_conf_account_id THEN
        RAISE EXCEPTION 'booking_review_dismissals.transaction_id must match review_required account_id'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_booking_review_dismissal_integrity()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER booking_review_dismissals_integrity_trg
  BEFORE INSERT ON public.booking_review_dismissals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_booking_review_dismissal_integrity();

SELECT app_rls.apply_domain_table_policies('public.booking_review_dismissals'::regclass);
REVOKE ALL ON TABLE public.booking_review_dismissals
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.booking_review_dismissals
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.booking_review_dismissals;
DROP POLICY rls_delete ON public.booking_review_dismissals;

CREATE FUNCTION app_rls.enforce_booking_confirmation_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tx_account_id uuid;
  v_booking_tx_id uuid;
  v_target_state text;
  v_target_account_id uuid;
  v_booked_text text;
  v_booked_date date;
  v_occurred_text text;
  v_occurred_date date;
  v_amount_text text;
  v_amount_bigint bigint;
  v_currency_text text;
  v_payee_text text;
  v_title_text text;
  v_source_id_text text;
  v_fp_text text;
BEGIN
  -- 1. Auto-populate or verify account_id against transaction.account_id
  IF NEW.transaction_id IS NOT NULL THEN
    SELECT t.account_id
      INTO v_tx_account_id
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = NEW.transaction_id
    FOR SHARE;

    IF FOUND THEN
      IF NEW.account_id IS NULL THEN
        NEW.account_id := v_tx_account_id;
      ELSIF NEW.account_id IS DISTINCT FROM v_tx_account_id THEN
        RAISE EXCEPTION 'booking_confirmations.account_id must match transaction.account_id'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- 2. Verify booking_id and transaction_id point to the exact same transaction
  IF NEW.booking_id IS NOT NULL THEN
    IF NEW.transaction_id IS NULL THEN
      RAISE EXCEPTION 'booking_confirmations.booking_id requires non-null transaction_id'
        USING ERRCODE = '23514';
    END IF;

    SELECT ib.transaction_id
      INTO v_booking_tx_id
    FROM public.inbox_bookings AS ib
    WHERE ib.workspace_id = NEW.workspace_id
      AND ib.scope_id = NEW.scope_id
      AND ib.id = NEW.booking_id
    FOR SHARE;

    IF FOUND AND v_booking_tx_id IS DISTINCT FROM NEW.transaction_id THEN
      RAISE EXCEPTION 'booking_confirmations.booking_id must reference the same transaction_id as inbox_bookings'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- 3. Verify append-only resolution targets an existing review_required row on the same account
  --    (plain SELECT without FOR SHARE: booking_confirmations is strictly append-only and UPDATE is revoked)
  IF NEW.resolves_confirmation_id IS NOT NULL THEN
    SELECT bc.state, bc.account_id
      INTO v_target_state, v_target_account_id
    FROM public.booking_confirmations AS bc
    WHERE bc.workspace_id = NEW.workspace_id
      AND bc.scope_id = NEW.scope_id
      AND bc.id = NEW.resolves_confirmation_id;

    IF FOUND THEN
      IF v_target_state <> 'review_required' THEN
        RAISE EXCEPTION 'booking_confirmations.resolves_confirmation_id must target a review_required confirmation'
          USING ERRCODE = '23514';
      END IF;
      IF NEW.account_id IS NOT NULL AND v_target_account_id IS DISTINCT FROM NEW.account_id THEN
        RAISE EXCEPTION 'booking_confirmations resolution account_id must match target review_required account_id'
          USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1
        FROM public.booking_review_dismissals AS brd
        WHERE brd.workspace_id = NEW.workspace_id
          AND brd.scope_id = NEW.scope_id
          AND brd.confirmation_id = NEW.resolves_confirmation_id
      ) THEN
        RAISE EXCEPTION 'Target review_required confirmation has already been dismissed'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- 4. Enforce strict minimal versioned BankRow keys and required typed fields
  --    (zero raw notification or secret keys; never accept malformed dates/amounts/types)
  IF NEW.bank_row_payload IS NOT NULL THEN
    IF NEW.bank_row_version IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_version must equal 1 when bank_row_payload is present'
        USING ERRCODE = '23514';
    END IF;

    IF jsonb_typeof(NEW.bank_row_payload) <> 'object' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload must be a JSON object'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_object_keys(NEW.bank_row_payload) AS k
      WHERE k NOT IN (
        'booked',
        'occurred',
        'amountMinor',
        'currency',
        'payee',
        'title',
        'sourceId',
        'fingerprint'
      )
    ) THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload contains disallowed keys'
        USING ERRCODE = '23514';
    END IF;

    -- booked: required valid YYYY-MM-DD calendar date string
    IF NOT (NEW.bank_row_payload ? 'booked')
       OR jsonb_typeof(NEW.bank_row_payload->'booked') <> 'string' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.booked must be a YYYY-MM-DD string'
        USING ERRCODE = '23514';
    END IF;
    v_booked_text := NEW.bank_row_payload->>'booked';
    IF v_booked_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.booked must match YYYY-MM-DD'
        USING ERRCODE = '23514';
    END IF;
    BEGIN
      v_booked_date := v_booked_text::date;
      IF pg_catalog.to_char(v_booked_date, 'YYYY-MM-DD') <> v_booked_text THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.booked is not a valid calendar date'
          USING ERRCODE = '23514';
      END IF;
    EXCEPTION
      WHEN datetime_field_overflow OR invalid_datetime_format THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.booked is not a valid calendar date'
          USING ERRCODE = '23514';
    END;

    -- occurred: optional null or valid YYYY-MM-DD calendar date string
    IF NEW.bank_row_payload ? 'occurred'
       AND jsonb_typeof(NEW.bank_row_payload->'occurred') <> 'null' THEN
      IF jsonb_typeof(NEW.bank_row_payload->'occurred') <> 'string' THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.occurred must be null or a YYYY-MM-DD string'
          USING ERRCODE = '23514';
      END IF;
      v_occurred_text := NEW.bank_row_payload->>'occurred';
      IF v_occurred_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.occurred must match YYYY-MM-DD'
          USING ERRCODE = '23514';
      END IF;
      BEGIN
        v_occurred_date := v_occurred_text::date;
        IF pg_catalog.to_char(v_occurred_date, 'YYYY-MM-DD') <> v_occurred_text THEN
          RAISE EXCEPTION 'booking_confirmations.bank_row_payload.occurred is not a valid calendar date'
            USING ERRCODE = '23514';
        END IF;
      EXCEPTION
        WHEN datetime_field_overflow OR invalid_datetime_format THEN
          RAISE EXCEPTION 'booking_confirmations.bank_row_payload.occurred is not a valid calendar date'
            USING ERRCODE = '23514';
      END;
    END IF;

    -- amountMinor: required canonical non-zero 64-bit integer string
    IF NOT (NEW.bank_row_payload ? 'amountMinor')
       OR jsonb_typeof(NEW.bank_row_payload->'amountMinor') <> 'string' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.amountMinor must be a canonical integer string'
        USING ERRCODE = '23514';
    END IF;
    v_amount_text := NEW.bank_row_payload->>'amountMinor';
    IF v_amount_text !~ '^-?[1-9][0-9]{0,18}$' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.amountMinor must be a canonical non-zero integer string'
        USING ERRCODE = '23514';
    END IF;
    BEGIN
      v_amount_bigint := v_amount_text::bigint;
      IF v_amount_bigint = 0 THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.amountMinor must be non-zero'
          USING ERRCODE = '23514';
      END IF;
    EXCEPTION
      WHEN numeric_value_out_of_range OR invalid_text_representation THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.amountMinor must fit in signed 64-bit bigint'
          USING ERRCODE = '23514';
    END;

    -- currency: required 3-letter uppercase ISO-4217 code in SUPPORTED_CURRENCIES
    IF NOT (NEW.bank_row_payload ? 'currency')
       OR jsonb_typeof(NEW.bank_row_payload->'currency') <> 'string' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.currency must be a 3-letter currency code'
        USING ERRCODE = '23514';
    END IF;
    v_currency_text := NEW.bank_row_payload->>'currency';
    IF v_currency_text !~ '^[A-Z]{3}$'
       OR NOT (v_currency_text = ANY(ARRAY[
         'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
         'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
         'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
         'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
       ])) THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.currency must be a supported ISO-4217 currency code'
        USING ERRCODE = '23514';
    END IF;

    -- payee: required string (<= 240 chars)
    IF NOT (NEW.bank_row_payload ? 'payee')
       OR jsonb_typeof(NEW.bank_row_payload->'payee') <> 'string' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.payee must be a string'
        USING ERRCODE = '23514';
    END IF;
    v_payee_text := NEW.bank_row_payload->>'payee';
    IF length(v_payee_text) > 240 THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.payee exceeds 240 characters'
        USING ERRCODE = '23514';
    END IF;

    -- title: required string (<= 512 chars)
    IF NOT (NEW.bank_row_payload ? 'title')
       OR jsonb_typeof(NEW.bank_row_payload->'title') <> 'string' THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.title must be a string'
        USING ERRCODE = '23514';
    END IF;
    v_title_text := NEW.bank_row_payload->>'title';
    IF length(v_title_text) > 512 THEN
      RAISE EXCEPTION 'booking_confirmations.bank_row_payload.title exceeds 512 characters'
        USING ERRCODE = '23514';
    END IF;

    -- sourceId: optional null or trimmed non-empty string (1..256)
    IF NEW.bank_row_payload ? 'sourceId'
       AND jsonb_typeof(NEW.bank_row_payload->'sourceId') <> 'null' THEN
      IF jsonb_typeof(NEW.bank_row_payload->'sourceId') <> 'string' THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.sourceId must be null or string'
          USING ERRCODE = '23514';
      END IF;
      v_source_id_text := NEW.bank_row_payload->>'sourceId';
      IF length(btrim(v_source_id_text)) NOT BETWEEN 1 AND 256
         OR v_source_id_text <> btrim(v_source_id_text) THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.sourceId must be 1..256 trimmed characters'
          USING ERRCODE = '23514';
      END IF;
    END IF;

    -- fingerprint: optional null or 64-hex SHA-256 string
    IF NEW.bank_row_payload ? 'fingerprint'
       AND jsonb_typeof(NEW.bank_row_payload->'fingerprint') <> 'null' THEN
      IF jsonb_typeof(NEW.bank_row_payload->'fingerprint') <> 'string' THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.fingerprint must be null or 64-hex string'
          USING ERRCODE = '23514';
      END IF;
      v_fp_text := NEW.bank_row_payload->>'fingerprint';
      IF v_fp_text !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'booking_confirmations.bank_row_payload.fingerprint must be a 64-char lowercase hex SHA-256'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_booking_confirmation_integrity()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER booking_confirmations_integrity_trg
  BEFORE INSERT ON public.booking_confirmations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_booking_confirmation_integrity();

-- =============================================================================
-- 5. Active pagination pass tracking on public.bank_account_links
-- =============================================================================

ALTER TABLE public.bank_account_links
  ADD COLUMN active_sync_pass_id uuid NULL,
  ADD COLUMN active_sync_consumed_tx_ids uuid[] NULL;
