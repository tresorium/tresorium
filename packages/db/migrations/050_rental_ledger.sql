-- 050_rental_ledger.sql: Rent dues, rent/utilities receipts, append-only refundable rental deposits,
-- and flow_occurrences rent_due_id FK (M3v2-31)
--
-- Changes:
--   1. public.rent_dues        - Scheduled rent dues strictly inside real_estate 'rent' usage periods
--   2. public.rent_receipts    - Ledger-linked rent / pass_through / owner_utilities receipts (whole tx or splits)
--   3. public.rental_deposits  - Append-only tenant deposit history (received / refunded / forfeited) with
--                                chronological & cumulative held-balance enforcement
--   4. public.flow_occurrences - Add nullable rent_due_id same-scope composite FK and extend source CHECK
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to scopes, properties, property_usage(workspace_id, scope_id, asset_id, id),
--   contracts, rent_dues, transactions, and splits(workspace_id, scope_id, transaction_id, id) (ON DELETE RESTRICT).
-- - FORCE RLS via app_rls.apply_domain_table_policies + REVOKE ALL from non-runtime roles.
-- - Append-only enforcement on rental_deposits (trigger + REVOKE UPDATE/DELETE + drop update/delete policies).
-- - Deterministic lock order: transactions FOR UPDATE -> properties FOR UPDATE -> FOR SHARE posted-tx check.
-- - Deferred constraint triggers re-read CURRENT rows from DB (never stale NEW snapshots).

-- =============================================================================
-- 1. public.rent_dues
-- =============================================================================

CREATE TABLE public.rent_dues (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rent_dues_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  usage_id uuid NOT NULL,
  contract_id uuid NULL,
  due_on date NOT NULL,
  minor bigint NOT NULL
    CONSTRAINT rent_dues_minor_check CHECK (minor > 0),
  currency text NOT NULL
    CONSTRAINT rent_dues_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  notes text NULL
    CONSTRAINT rent_dues_notes_check CHECK (
      notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rent_dues_revision_check CHECK (revision >= 1),

  CONSTRAINT rent_dues_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rent_dues_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT rent_dues_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rent_dues_usage_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id, usage_id)
    REFERENCES public.property_usage(workspace_id, scope_id, asset_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rent_dues_contract_fk
    FOREIGN KEY (workspace_id, scope_id, contract_id)
    REFERENCES public.contracts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX rent_dues_scope_fk_idx
  ON public.rent_dues (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX rent_dues_ws_scope_asset_due_idx
  ON public.rent_dues (workspace_id, scope_id, asset_id, due_on ASC, id ASC);

CREATE INDEX rent_dues_ws_scope_usage_idx
  ON public.rent_dues (workspace_id, scope_id, asset_id, usage_id);

CREATE INDEX rent_dues_ws_scope_contract_idx
  ON public.rent_dues (workspace_id, scope_id, contract_id)
  WHERE contract_id IS NOT NULL;

-- =============================================================================
-- 2. public.rent_receipts
-- =============================================================================

CREATE TABLE public.rent_receipts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rent_receipts_visibility_check CHECK (visibility IN ('private', 'shared')),
  due_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  split_id uuid NULL,
  minor bigint NOT NULL
    CONSTRAINT rent_receipts_minor_check CHECK (minor > 0),
  classification text NOT NULL
    CONSTRAINT rent_receipts_classification_check CHECK (
      classification IN ('rent', 'pass_through', 'owner_utilities')
    ),
  confirmed boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rent_receipts_revision_check CHECK (revision >= 1),

  CONSTRAINT rent_receipts_rent_confirmed_check
    CHECK (classification <> 'rent' OR confirmed = true),
  CONSTRAINT rent_receipts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rent_receipts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT rent_receipts_due_fk
    FOREIGN KEY (workspace_id, scope_id, due_id)
    REFERENCES public.rent_dues(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rent_receipts_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rent_receipts_split_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, transaction_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX rent_receipts_scope_fk_idx
  ON public.rent_receipts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX rent_receipts_ws_scope_due_idx
  ON public.rent_receipts (workspace_id, scope_id, due_id, created_at ASC, id ASC);

CREATE INDEX rent_receipts_ws_scope_tx_idx
  ON public.rent_receipts (workspace_id, scope_id, transaction_id, split_id);

CREATE INDEX rent_receipts_ws_scope_split_idx
  ON public.rent_receipts (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

-- =============================================================================
-- 3. public.rental_deposits (append-only)
-- =============================================================================

CREATE TABLE public.rental_deposits (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT rental_deposits_visibility_check CHECK (visibility IN ('private', 'shared')),
  asset_id uuid NOT NULL,
  transaction_id uuid NULL,
  day date NOT NULL,
  kind text NOT NULL
    CONSTRAINT rental_deposits_kind_check CHECK (kind IN ('received', 'refunded', 'forfeited')),
  minor bigint NOT NULL
    CONSTRAINT rental_deposits_minor_check CHECK (minor > 0),
  currency text NOT NULL
    CONSTRAINT rental_deposits_currency_check CHECK (
      currency IN (
        'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF',
        'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR',
        'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR',
        'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH'
      )
    ),
  notes text NULL
    CONSTRAINT rental_deposits_notes_check CHECK (
      notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT rental_deposits_revision_check CHECK (revision >= 1),

  CONSTRAINT rental_deposits_kind_tx_check CHECK (
    (kind IN ('received', 'refunded') AND transaction_id IS NOT NULL)
    OR (kind = 'forfeited' AND transaction_id IS NULL)
  ),
  CONSTRAINT rental_deposits_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT rental_deposits_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT rental_deposits_asset_fk
    FOREIGN KEY (workspace_id, scope_id, asset_id)
    REFERENCES public.properties(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rental_deposits_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX rental_deposits_scope_fk_idx
  ON public.rental_deposits (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX rental_deposits_ws_scope_asset_day_idx
  ON public.rental_deposits (workspace_id, scope_id, asset_id, currency, day ASC, created_at ASC, id ASC);

CREATE INDEX rental_deposits_ws_scope_tx_idx
  ON public.rental_deposits (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

-- =============================================================================
-- 4. Immutability, append-only, locking, and deferred invariant triggers
-- =============================================================================

CREATE FUNCTION app_rls.enforce_rent_dues_immutability()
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
     OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'rent_dues identity, scope, asset_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rent_dues_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_rent_receipts_immutability()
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
     OR NEW.due_id IS DISTINCT FROM OLD.due_id
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'rent_receipts identity, scope, due_id, transaction_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rent_receipts_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE FUNCTION app_rls.enforce_rental_deposits_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'rental_deposits rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_deposits_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deterministic lock helper: transactions FOR UPDATE, then properties FOR UPDATE
CREATE FUNCTION app_rls.lock_rental_parents()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_asset_id uuid;
  v_due_id uuid;
  v_transaction_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'rent_dues' THEN
    IF TG_OP = 'DELETE' THEN
      v_workspace_id := OLD.workspace_id;
      v_scope_id := OLD.scope_id;
      v_asset_id := OLD.asset_id;
    ELSE
      v_workspace_id := NEW.workspace_id;
      v_scope_id := NEW.scope_id;
      v_asset_id := NEW.asset_id;
    END IF;

    PERFORM 1
    FROM public.properties AS p
    WHERE p.workspace_id = v_workspace_id
      AND p.scope_id = v_scope_id
      AND p.id = v_asset_id
    FOR UPDATE;
  ELSIF TG_TABLE_NAME = 'rent_receipts' THEN
    IF TG_OP = 'DELETE' THEN
      v_workspace_id := OLD.workspace_id;
      v_scope_id := OLD.scope_id;
      v_due_id := OLD.due_id;
      v_transaction_id := OLD.transaction_id;
    ELSE
      v_workspace_id := NEW.workspace_id;
      v_scope_id := NEW.scope_id;
      v_due_id := NEW.due_id;
      v_transaction_id := NEW.transaction_id;
    END IF;

    IF v_transaction_id IS NOT NULL THEN
      PERFORM 1
      FROM public.transactions AS t
      WHERE t.workspace_id = v_workspace_id
        AND t.scope_id = v_scope_id
        AND t.id = v_transaction_id
      FOR UPDATE;
    END IF;

    SELECT rd.asset_id
      INTO v_asset_id
    FROM public.rent_dues AS rd
    WHERE rd.workspace_id = v_workspace_id
      AND rd.scope_id = v_scope_id
      AND rd.id = v_due_id;

    IF v_asset_id IS NOT NULL THEN
      PERFORM 1
      FROM public.properties AS p
      WHERE p.workspace_id = v_workspace_id
        AND p.scope_id = v_scope_id
        AND p.id = v_asset_id
      FOR UPDATE;
    END IF;
  ELSIF TG_TABLE_NAME = 'rental_deposits' THEN
    v_workspace_id := NEW.workspace_id;
    v_scope_id := NEW.scope_id;
    v_asset_id := NEW.asset_id;
    v_transaction_id := NEW.transaction_id;

    IF v_transaction_id IS NOT NULL THEN
      PERFORM 1
      FROM public.transactions AS t
      WHERE t.workspace_id = v_workspace_id
        AND t.scope_id = v_scope_id
        AND t.id = v_transaction_id
      FOR UPDATE;
    END IF;

    PERFORM 1
    FROM public.properties AS p
    WHERE p.workspace_id = v_workspace_id
      AND p.scope_id = v_scope_id
      AND p.id = v_asset_id
    FOR UPDATE;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_rental_parents()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deferred cross-row & parent invariants for rent_dues, property_usage, and properties
CREATE FUNCTION app_rls.enforce_rent_dues_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_due record;
  v_prop record;
  v_usage record;
  v_contract_asset_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'rent_dues' THEN
    SELECT rd.id, rd.workspace_id, rd.scope_id, rd.asset_id, rd.usage_id,
           rd.contract_id, rd.due_on, rd.currency
      INTO v_due
    FROM public.rent_dues AS rd
    WHERE rd.workspace_id = NEW.workspace_id
      AND rd.scope_id = NEW.scope_id
      AND rd.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT p.asset_kind, p.currency
      INTO v_prop
    FROM public.properties AS p
    WHERE p.workspace_id = v_due.workspace_id
      AND p.scope_id = v_due.scope_id
      AND p.id = v_due.asset_id;

    IF NOT FOUND OR v_prop.asset_kind <> 'real_estate' THEN
      RAISE EXCEPTION 'rent_dues entries are only allowed for real_estate properties'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_real_estate_only';
    END IF;

    IF v_due.currency <> v_prop.currency THEN
      RAISE EXCEPTION 'rent_dues currency (%) must match property currency (%)',
        v_due.currency, v_prop.currency
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_currency_match';
    END IF;

    SELECT pu.kind, pu.from_day, pu.to_day
      INTO v_usage
    FROM public.property_usage AS pu
    WHERE pu.workspace_id = v_due.workspace_id
      AND pu.scope_id = v_due.scope_id
      AND pu.asset_id = v_due.asset_id
      AND pu.id = v_due.usage_id;

    IF NOT FOUND OR v_usage.kind <> 'rent' THEN
      RAISE EXCEPTION 'rent_dues requires a property_usage period with kind = rent'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_rent_usage_only';
    END IF;

    IF v_due.due_on < v_usage.from_day
       OR (v_usage.to_day IS NOT NULL AND v_due.due_on >= v_usage.to_day) THEN
      RAISE EXCEPTION 'rent_dues due_on (%) falls outside rent usage window [%, %)',
        v_due.due_on, v_usage.from_day, COALESCE(v_usage.to_day::text, 'open')
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_usage_window';
    END IF;

    IF v_due.contract_id IS NOT NULL THEN
      SELECT c.asset_id
        INTO v_contract_asset_id
      FROM public.contracts AS c
      WHERE c.workspace_id = v_due.workspace_id
        AND c.scope_id = v_due.scope_id
        AND c.id = v_due.contract_id;

      IF FOUND AND v_contract_asset_id IS NOT NULL AND v_contract_asset_id <> v_due.asset_id THEN
        RAISE EXCEPTION 'rent_dues contract_id is linked to a different property'
          USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_contract_asset_match';
      END IF;
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'property_usage' THEN
    SELECT pu.id, pu.workspace_id, pu.scope_id, pu.asset_id, pu.kind, pu.from_day, pu.to_day
      INTO v_usage
    FROM public.property_usage AS pu
    WHERE pu.workspace_id = NEW.workspace_id
      AND pu.scope_id = NEW.scope_id
      AND pu.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.rent_dues AS rd
      WHERE rd.workspace_id = v_usage.workspace_id
        AND rd.scope_id = v_usage.scope_id
        AND rd.asset_id = v_usage.asset_id
        AND rd.usage_id = v_usage.id
        AND (
          v_usage.kind <> 'rent'
          OR rd.due_on < v_usage.from_day
          OR (v_usage.to_day IS NOT NULL AND rd.due_on >= v_usage.to_day)
        )
    ) THEN
      RAISE EXCEPTION 'Cannot change property_usage kind away from rent or shrink window across existing rent_dues'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_usage_window';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'properties' THEN
    SELECT p.asset_kind, p.currency
      INTO v_prop
    FROM public.properties AS p
    WHERE p.workspace_id = NEW.workspace_id
      AND p.scope_id = NEW.scope_id
      AND p.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF v_prop.asset_kind <> 'real_estate' THEN
      IF EXISTS (
        SELECT 1 FROM public.rent_dues AS rd
        WHERE rd.workspace_id = NEW.workspace_id AND rd.scope_id = NEW.scope_id AND rd.asset_id = NEW.id
      ) OR EXISTS (
        SELECT 1 FROM public.rental_deposits AS dep
        WHERE dep.workspace_id = NEW.workspace_id AND dep.scope_id = NEW.scope_id AND dep.asset_id = NEW.id
      ) THEN
        RAISE EXCEPTION 'Cannot change property asset_kind from real_estate while rent_dues or rental_deposits exist'
          USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_real_estate_only';
      END IF;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.rent_dues AS rd
      WHERE rd.workspace_id = NEW.workspace_id
        AND rd.scope_id = NEW.scope_id
        AND rd.asset_id = NEW.id
        AND rd.currency <> v_prop.currency
    ) THEN
      RAISE EXCEPTION 'Cannot change property currency while rent_dues in prior currency exist'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_currency_match';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'contracts' THEN
    SELECT c.asset_id
      INTO v_contract_asset_id
    FROM public.contracts AS c
    WHERE c.workspace_id = NEW.workspace_id
      AND c.scope_id = NEW.scope_id
      AND c.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF v_contract_asset_id IS NOT NULL AND EXISTS (
      SELECT 1
      FROM public.rent_dues AS rd
      WHERE rd.workspace_id = NEW.workspace_id
        AND rd.scope_id = NEW.scope_id
        AND rd.contract_id = NEW.id
        AND rd.asset_id <> v_contract_asset_id
    ) THEN
      RAISE EXCEPTION 'Cannot reassign contract asset_id away from a property referenced by rent_dues'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_dues_contract_asset_match';
    END IF;

    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rent_dues_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deferred cross-row invariants for rent_receipts, transactions, splits, and rent_dues.currency
CREATE FUNCTION app_rls.enforce_rent_receipts_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_transaction_id uuid;
  v_tx_amount_minor bigint;
  v_tx_currency text;
  v_tx_status text;
  v_tx_voided_at timestamptz;
  v_tx_posting_kind text;
  v_whole_count bigint;
  v_split_count bigint;
  v_receipts_total numeric(78, 0);
  v_deposits_total numeric(78, 0);
  v_loans_total numeric(78, 0);
  v_settlements_total numeric(78, 0);
  v_bad_currency boolean;
  v_bad_split_sign boolean;
  v_bad_split_sum boolean;
BEGIN
  IF TG_TABLE_NAME = 'rent_dues' THEN
    IF EXISTS (
      SELECT 1
      FROM public.rent_receipts AS rr
      JOIN public.transactions AS t
        ON t.workspace_id = rr.workspace_id
       AND t.scope_id = rr.scope_id
       AND t.id = rr.transaction_id
      JOIN public.rent_dues AS rd
        ON rd.workspace_id = rr.workspace_id
       AND rd.scope_id = rr.scope_id
       AND rd.id = rr.due_id
      WHERE rr.workspace_id = NEW.workspace_id
        AND rr.scope_id = NEW.scope_id
        AND rr.due_id = NEW.id
        AND t.currency <> rd.currency
    ) THEN
      RAISE EXCEPTION 'rent_receipts transaction currency must match rent_dues currency'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_currency_match';
    END IF;
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'transactions' THEN
    v_workspace_id := NEW.workspace_id;
    v_scope_id := NEW.scope_id;
    v_transaction_id := NEW.id;
  ELSE
    v_workspace_id := COALESCE(NEW.workspace_id, OLD.workspace_id);
    v_scope_id := COALESCE(NEW.scope_id, OLD.scope_id);
    v_transaction_id := COALESCE(NEW.transaction_id, OLD.transaction_id);
  END IF;

  IF v_transaction_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE rr.split_id IS NULL),
    COUNT(*) FILTER (WHERE rr.split_id IS NOT NULL),
    COALESCE(SUM(rr.minor::numeric(78, 0)), 0)
    INTO v_whole_count, v_split_count, v_receipts_total
  FROM public.rent_receipts AS rr
  WHERE rr.workspace_id = v_workspace_id
    AND rr.scope_id = v_scope_id
    AND rr.transaction_id = v_transaction_id;

  IF v_whole_count = 0 AND v_split_count = 0 THEN
    RETURN NULL;
  END IF;

  SELECT t.amount_minor, t.currency, t.status, t.voided_at, t.posting_kind
    INTO v_tx_amount_minor, v_tx_currency, v_tx_status, v_tx_voided_at, v_tx_posting_kind
  FROM public.transactions AS t
  WHERE t.workspace_id = v_workspace_id
    AND t.scope_id = v_scope_id
    AND t.id = v_transaction_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_tx_status <> 'posted' OR v_tx_voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot allocate or void a transaction referenced by rent_receipts'
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_linked_tx_void_forbidden';
  END IF;

  IF v_tx_posting_kind <> 'ordinary' THEN
    RAISE EXCEPTION 'Balance adjustment transactions cannot be allocated in rent_receipts'
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_balance_adjustment_forbidden';
  END IF;

  IF v_tx_amount_minor <= 0 THEN
    RAISE EXCEPTION 'rent_receipts requires a positive (inflow) transaction amount'
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_sign_compatibility';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.transfer_pairs AS tp
    WHERE tp.workspace_id = v_workspace_id
      AND tp.scope_id = v_scope_id
      AND tp.status = 'confirmed'
      AND (tp.left_transaction_id = v_transaction_id OR tp.right_transaction_id = v_transaction_id)
  ) THEN
    RAISE EXCEPTION 'Confirmed internal transfer transactions cannot be allocated in rent_receipts'
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_confirmed_transfer_forbidden';
  END IF;

  IF v_whole_count > 0 AND v_split_count > 0 THEN
    RAISE EXCEPTION 'Cannot mix whole-transaction and split rent_receipts on the same transaction'
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_disjointness';
  END IF;

  SELECT COALESCE(SUM(dep.minor::numeric(78, 0)), 0)
    INTO v_deposits_total
  FROM public.rental_deposits AS dep
  WHERE dep.workspace_id = v_workspace_id
    AND dep.scope_id = v_scope_id
    AND dep.transaction_id = v_transaction_id;

  SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
    INTO v_loans_total
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = v_workspace_id
    AND pl.scope_id = v_scope_id
    AND pl.transaction_id = v_transaction_id;

  SELECT COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0)
    INTO v_settlements_total
  FROM public.personal_settlements AS ps
  WHERE ps.workspace_id = v_workspace_id
    AND ps.scope_id = v_scope_id
    AND ps.transaction_id = v_transaction_id;

  IF v_receipts_total + v_deposits_total + v_loans_total + v_settlements_total > v_tx_amount_minor::numeric(78, 0) THEN
    RAISE EXCEPTION 'Allocated rent_receipts, rental_deposits, personal_loans, and personal_settlements total (%) exceeds transaction amount (%)',
      (v_receipts_total + v_deposits_total + v_loans_total + v_settlements_total), v_tx_amount_minor
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_over_allocation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.rent_receipts AS rr
    JOIN public.rent_dues AS rd
      ON rd.workspace_id = rr.workspace_id
     AND rd.scope_id = rr.scope_id
     AND rd.id = rr.due_id
    WHERE rr.workspace_id = v_workspace_id
      AND rr.scope_id = v_scope_id
      AND rr.transaction_id = v_transaction_id
      AND rd.currency <> v_tx_currency
  ) INTO v_bad_currency;

  IF v_bad_currency THEN
    RAISE EXCEPTION 'rent_receipts transaction currency (%) must match rent_dues currency',
      v_tx_currency
      USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_currency_match';
  END IF;

  IF v_split_count > 0 THEN
    SELECT
      COALESCE(BOOL_OR(s.amount_minor <= 0), false),
      COALESCE(BOOL_OR(
        grp.split_sum + COALESCE((
          SELECT SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0))
          FROM public.personal_loans AS pl
          WHERE pl.workspace_id = v_workspace_id
            AND pl.scope_id = v_scope_id
            AND pl.transaction_id = v_transaction_id
            AND pl.split_id = grp.split_id
        ), 0) > s.amount_minor::numeric(78, 0)
      ), false)
      INTO v_bad_split_sign, v_bad_split_sum
    FROM (
      SELECT
        rr.split_id,
        SUM(rr.minor::numeric(78, 0)) AS split_sum
      FROM public.rent_receipts AS rr
      WHERE rr.workspace_id = v_workspace_id
        AND rr.scope_id = v_scope_id
        AND rr.transaction_id = v_transaction_id
        AND rr.split_id IS NOT NULL
      GROUP BY rr.split_id
    ) AS grp
    JOIN public.splits AS s
      ON s.workspace_id = v_workspace_id
     AND s.scope_id = v_scope_id
     AND s.transaction_id = v_transaction_id
     AND s.id = grp.split_id;

    IF v_bad_split_sign THEN
      RAISE EXCEPTION 'rent_receipts on splits require positive (inflow) split amounts'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_sign_compatibility';
    END IF;

    IF v_bad_split_sum THEN
      RAISE EXCEPTION 'Allocated rent_receipts sum exceeds source split amount'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_over_allocation';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rent_receipts_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deferred cross-row & chronological balance invariants for rental_deposits and transactions
CREATE FUNCTION app_rls.enforce_rental_deposits_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_dep record;
  v_prop_kind text;
  v_min_running numeric(78, 0);
  v_tx record;
  v_deposits_total numeric(78, 0);
  v_receipts_total numeric(78, 0);
  v_loans_total numeric(78, 0);
  v_settlements_total numeric(78, 0);
  v_has_received boolean;
  v_has_refunded boolean;
  v_bad_date boolean;
  v_bad_currency boolean;
BEGIN
  IF TG_TABLE_NAME = 'transactions' THEN
    SELECT
      COALESCE(SUM(dep.minor::numeric(78, 0)), 0),
      COALESCE(BOOL_OR(dep.kind = 'received'), false),
      COALESCE(BOOL_OR(dep.kind = 'refunded'), false),
      COALESCE(BOOL_OR(dep.day <> t.booked_on), false),
      COALESCE(BOOL_OR(dep.currency <> t.currency), false)
      INTO v_deposits_total, v_has_received, v_has_refunded, v_bad_date, v_bad_currency
    FROM public.rental_deposits AS dep
    JOIN public.transactions AS t
      ON t.workspace_id = dep.workspace_id
     AND t.scope_id = dep.scope_id
     AND t.id = dep.transaction_id
    WHERE dep.workspace_id = NEW.workspace_id
      AND dep.scope_id = NEW.scope_id
      AND dep.transaction_id = NEW.id;

    IF NOT v_has_received AND NOT v_has_refunded THEN
      RETURN NULL;
    END IF;

    SELECT t.amount_minor, t.currency, t.booked_on, t.status, t.voided_at, t.posting_kind
      INTO v_tx
    FROM public.transactions AS t
    WHERE t.workspace_id = NEW.workspace_id
      AND t.scope_id = NEW.scope_id
      AND t.id = NEW.id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF v_tx.status <> 'posted' OR v_tx.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot void a transaction referenced by rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_linked_tx_void_forbidden';
    END IF;

    IF v_tx.posting_kind <> 'ordinary' THEN
      RAISE EXCEPTION 'Balance adjustment transactions cannot be referenced by rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_balance_adjustment_forbidden';
    END IF;

    IF v_bad_date THEN
      RAISE EXCEPTION 'Cannot change booked_on of a transaction referenced by rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_tx_date_mismatch';
    END IF;

    IF v_bad_currency THEN
      RAISE EXCEPTION 'Cannot change currency of a transaction referenced by rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_currency_match';
    END IF;

    IF (v_has_received AND v_tx.amount_minor <= 0)
       OR (v_has_refunded AND v_tx.amount_minor >= 0) THEN
      RAISE EXCEPTION 'Transaction sign is incompatible with linked rental_deposits kind'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_sign_compatibility';
    END IF;

    SELECT COALESCE(SUM(rr.minor::numeric(78, 0)), 0)
      INTO v_receipts_total
    FROM public.rent_receipts AS rr
    WHERE rr.workspace_id = NEW.workspace_id
      AND rr.scope_id = NEW.scope_id
      AND rr.transaction_id = NEW.id;

    SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
      INTO v_loans_total
    FROM public.personal_loans AS pl
    WHERE pl.workspace_id = NEW.workspace_id
      AND pl.scope_id = NEW.scope_id
      AND pl.transaction_id = NEW.id;

    SELECT COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0)
      INTO v_settlements_total
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = NEW.workspace_id
      AND ps.scope_id = NEW.scope_id
      AND ps.transaction_id = NEW.id;

    IF v_deposits_total + v_receipts_total + v_loans_total + v_settlements_total > ABS(v_tx.amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Cannot shrink transaction below linked rental_deposits and liability allocations total'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_over_allocation';
    END IF;

    RETURN NULL;
  END IF;

  -- TG_TABLE_NAME = 'rental_deposits'
  SELECT dep.id, dep.workspace_id, dep.scope_id, dep.asset_id, dep.transaction_id,
         dep.day, dep.kind, dep.minor, dep.currency
    INTO v_dep
  FROM public.rental_deposits AS dep
  WHERE dep.workspace_id = NEW.workspace_id
    AND dep.scope_id = NEW.scope_id
    AND dep.id = NEW.id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.asset_kind
    INTO v_prop_kind
  FROM public.properties AS p
  WHERE p.workspace_id = v_dep.workspace_id
    AND p.scope_id = v_dep.scope_id
    AND p.id = v_dep.asset_id;

  IF NOT FOUND OR v_prop_kind <> 'real_estate' THEN
    RAISE EXCEPTION 'rental_deposits entries are only allowed for real_estate properties'
      USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_real_estate_only';
  END IF;

  -- Enforce chronological AND cumulative held-deposit balance >= 0 per (asset_id, currency)
  SELECT MIN(daily.running_balance)
    INTO v_min_running
  FROM (
    SELECT
      by_day.day,
      SUM(by_day.day_delta) OVER (ORDER BY by_day.day ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_balance
    FROM (
      SELECT
        d.day,
        SUM(
          CASE
            WHEN d.kind = 'received' THEN d.minor::numeric(78, 0)
            ELSE -(d.minor::numeric(78, 0))
          END
        ) AS day_delta
      FROM public.rental_deposits AS d
      WHERE d.workspace_id = v_dep.workspace_id
        AND d.scope_id = v_dep.scope_id
        AND d.asset_id = v_dep.asset_id
        AND d.currency = v_dep.currency
      GROUP BY d.day
    ) AS by_day
  ) AS daily;

  IF COALESCE(v_min_running, 0) < 0 THEN
    RAISE EXCEPTION 'Rental deposit refund or forfeiture exceeds held deposit balance'
      USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_insufficient_balance';
  END IF;

  IF v_dep.transaction_id IS NOT NULL THEN
    SELECT t.amount_minor, t.currency, t.booked_on, t.status, t.voided_at, t.posting_kind
      INTO v_tx
    FROM public.transactions AS t
    WHERE t.workspace_id = v_dep.workspace_id
      AND t.scope_id = v_dep.scope_id
      AND t.id = v_dep.transaction_id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    IF v_tx.status <> 'posted' OR v_tx.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'rental_deposits requires a posted, non-voided transaction'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_linked_tx_void_forbidden';
    END IF;

    IF v_tx.posting_kind <> 'ordinary' THEN
      RAISE EXCEPTION 'Balance adjustment transactions cannot be linked in rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_balance_adjustment_forbidden';
    END IF;

    IF v_dep.day <> v_tx.booked_on THEN
      RAISE EXCEPTION 'rental_deposits day (%) must match linked transaction booked_on (%)',
        v_dep.day, v_tx.booked_on
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_tx_date_mismatch';
    END IF;

    IF v_dep.currency <> v_tx.currency THEN
      RAISE EXCEPTION 'rental_deposits currency (%) must match linked transaction currency (%)',
        v_dep.currency, v_tx.currency
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_currency_match';
    END IF;

    IF (v_dep.kind = 'received' AND v_tx.amount_minor <= 0)
       OR (v_dep.kind = 'refunded' AND v_tx.amount_minor >= 0) THEN
      RAISE EXCEPTION 'Transaction sign is incompatible with rental_deposits kind (%)' ,
        v_dep.kind
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_sign_compatibility';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.transfer_pairs AS tp
      WHERE tp.workspace_id = v_dep.workspace_id
        AND tp.scope_id = v_dep.scope_id
        AND tp.status = 'confirmed'
        AND (tp.left_transaction_id = v_dep.transaction_id OR tp.right_transaction_id = v_dep.transaction_id)
    ) THEN
      RAISE EXCEPTION 'Confirmed internal transfer transactions cannot be linked in rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_confirmed_transfer_forbidden';
    END IF;

    SELECT COALESCE(SUM(d.minor::numeric(78, 0)), 0)
      INTO v_deposits_total
    FROM public.rental_deposits AS d
    WHERE d.workspace_id = v_dep.workspace_id
      AND d.scope_id = v_dep.scope_id
      AND d.transaction_id = v_dep.transaction_id;

    SELECT COALESCE(SUM(rr.minor::numeric(78, 0)), 0)
      INTO v_receipts_total
    FROM public.rent_receipts AS rr
    WHERE rr.workspace_id = v_dep.workspace_id
      AND rr.scope_id = v_dep.scope_id
      AND rr.transaction_id = v_dep.transaction_id;

    SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
      INTO v_loans_total
    FROM public.personal_loans AS pl
    WHERE pl.workspace_id = v_dep.workspace_id
      AND pl.scope_id = v_dep.scope_id
      AND pl.transaction_id = v_dep.transaction_id;

    SELECT COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0)
      INTO v_settlements_total
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = v_dep.workspace_id
      AND ps.scope_id = v_dep.scope_id
      AND ps.transaction_id = v_dep.transaction_id;

    IF v_deposits_total + v_receipts_total + v_loans_total + v_settlements_total > ABS(v_tx.amount_minor::numeric(78, 0)) THEN
      RAISE EXCEPTION 'Total rental_deposits, rent_receipts, personal_loans, and personal_settlements allocated to transaction exceed transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_over_allocation';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_deposits_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Deferred cross-table allocation ceiling and confirmed-transfer guards on personal_loans,
-- personal_settlements, and transfer_pairs (re-reads CURRENT rows from DB).
CREATE FUNCTION app_rls.enforce_rental_cross_table_invariants_deferred()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_workspace_id uuid;
  v_scope_id uuid;
  v_transaction_id uuid;
  v_split_id uuid;
  v_tx_amount_minor bigint;
  v_split_amount_minor bigint;
  v_receipts_total numeric(78, 0);
  v_deposits_total numeric(78, 0);
  v_loans_total numeric(78, 0);
  v_settlements_total numeric(78, 0);
  v_split_receipts numeric(78, 0);
  v_split_loans numeric(78, 0);
  v_tp record;
BEGIN
  IF TG_TABLE_NAME = 'transfer_pairs' THEN
    SELECT tp.workspace_id, tp.scope_id, tp.left_transaction_id, tp.right_transaction_id, tp.status
      INTO v_tp
    FROM public.transfer_pairs AS tp
    WHERE tp.workspace_id = NEW.workspace_id
      AND tp.scope_id = NEW.scope_id
      AND tp.id = NEW.id;

    IF NOT FOUND OR v_tp.status <> 'confirmed' THEN
      RETURN NULL;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.rent_receipts AS rr
      WHERE rr.workspace_id = v_tp.workspace_id
        AND rr.scope_id = v_tp.scope_id
        AND rr.transaction_id IN (v_tp.left_transaction_id, v_tp.right_transaction_id)
    ) THEN
      RAISE EXCEPTION 'Cannot confirm transfer pair while a transaction leg is referenced by rent_receipts'
        USING ERRCODE = '23514', CONSTRAINT = 'rent_receipts_confirmed_transfer_forbidden';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.rental_deposits AS dep
      WHERE dep.workspace_id = v_tp.workspace_id
        AND dep.scope_id = v_tp.scope_id
        AND dep.transaction_id IN (v_tp.left_transaction_id, v_tp.right_transaction_id)
    ) THEN
      RAISE EXCEPTION 'Cannot confirm transfer pair while a transaction leg is referenced by rental_deposits'
        USING ERRCODE = '23514', CONSTRAINT = 'rental_deposits_confirmed_transfer_forbidden';
    END IF;

    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'personal_loans' THEN
    SELECT pl.workspace_id, pl.scope_id, pl.transaction_id, pl.split_id
      INTO v_workspace_id, v_scope_id, v_transaction_id, v_split_id
    FROM public.personal_loans AS pl
    WHERE pl.workspace_id = NEW.workspace_id
      AND pl.scope_id = NEW.scope_id
      AND pl.id = NEW.id;

    IF NOT FOUND OR v_transaction_id IS NULL THEN
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'personal_settlements' THEN
    SELECT ps.workspace_id, ps.scope_id, ps.transaction_id
      INTO v_workspace_id, v_scope_id, v_transaction_id
    FROM public.personal_settlements AS ps
    WHERE ps.workspace_id = NEW.workspace_id
      AND ps.scope_id = NEW.scope_id
      AND ps.id = NEW.id;

    v_split_id := NULL;
    IF NOT FOUND OR v_transaction_id IS NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  SELECT COALESCE(SUM(rr.minor::numeric(78, 0)), 0)
    INTO v_receipts_total
  FROM public.rent_receipts AS rr
  WHERE rr.workspace_id = v_workspace_id
    AND rr.scope_id = v_scope_id
    AND rr.transaction_id = v_transaction_id;

  SELECT COALESCE(SUM(dep.minor::numeric(78, 0)), 0)
    INTO v_deposits_total
  FROM public.rental_deposits AS dep
  WHERE dep.workspace_id = v_workspace_id
    AND dep.scope_id = v_scope_id
    AND dep.transaction_id = v_transaction_id;

  IF v_receipts_total = 0 AND v_deposits_total = 0 THEN
    RETURN NULL;
  END IF;

  SELECT t.amount_minor
    INTO v_tx_amount_minor
  FROM public.transactions AS t
  WHERE t.workspace_id = v_workspace_id
    AND t.scope_id = v_scope_id
    AND t.id = v_transaction_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
    INTO v_loans_total
  FROM public.personal_loans AS pl
  WHERE pl.workspace_id = v_workspace_id
    AND pl.scope_id = v_scope_id
    AND pl.transaction_id = v_transaction_id;

  SELECT COALESCE(SUM(ps.amount_minor::numeric(78, 0)), 0)
    INTO v_settlements_total
  FROM public.personal_settlements AS ps
  WHERE ps.workspace_id = v_workspace_id
    AND ps.scope_id = v_scope_id
    AND ps.transaction_id = v_transaction_id;

  IF v_receipts_total + v_deposits_total + v_loans_total + v_settlements_total > ABS(v_tx_amount_minor::numeric(78, 0)) THEN
    IF TG_TABLE_NAME = 'personal_loans' THEN
      RAISE EXCEPTION 'Combined personal_loans, personal_settlements, rent_receipts, and rental_deposits exceed transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_rental_over_allocation';
    ELSE
      RAISE EXCEPTION 'Combined personal_settlements, personal_loans, rent_receipts, and rental_deposits exceed transaction amount'
        USING ERRCODE = '23514', CONSTRAINT = 'personal_settlements_rental_over_allocation';
    END IF;
  END IF;

  IF v_split_id IS NOT NULL THEN
    SELECT s.amount_minor
      INTO v_split_amount_minor
    FROM public.splits AS s
    WHERE s.workspace_id = v_workspace_id
      AND s.scope_id = v_scope_id
      AND s.transaction_id = v_transaction_id
      AND s.id = v_split_id;

    IF FOUND THEN
      SELECT COALESCE(SUM(rr.minor::numeric(78, 0)), 0)
        INTO v_split_receipts
      FROM public.rent_receipts AS rr
      WHERE rr.workspace_id = v_workspace_id
        AND rr.scope_id = v_scope_id
        AND rr.transaction_id = v_transaction_id
        AND rr.split_id = v_split_id;

      SELECT COALESCE(SUM(pl.principal_minor::numeric(78, 0) + pl.own_minor::numeric(78, 0)), 0)
        INTO v_split_loans
      FROM public.personal_loans AS pl
      WHERE pl.workspace_id = v_workspace_id
        AND pl.scope_id = v_scope_id
        AND pl.transaction_id = v_transaction_id
        AND pl.split_id = v_split_id;

      IF v_split_receipts > 0 AND v_split_receipts + v_split_loans > ABS(v_split_amount_minor::numeric(78, 0)) THEN
        RAISE EXCEPTION 'Combined personal_loans and rent_receipts exceed split amount'
          USING ERRCODE = '23514', CONSTRAINT = 'personal_loans_rental_over_allocation';
      END IF;
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_rental_cross_table_invariants_deferred()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- rent_dues triggers
CREATE TRIGGER a_rent_dues_immutable_trg
  BEFORE UPDATE ON public.rent_dues
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_dues_immutability();

CREATE TRIGGER b_rent_dues_lock_parent_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.rent_dues
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_rental_parents();

CREATE CONSTRAINT TRIGGER rent_dues_deferred_invariants_trg
  AFTER INSERT OR UPDATE ON public.rent_dues
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_dues_deferred();

CREATE CONSTRAINT TRIGGER property_usage_rent_dues_deferred_trg
  AFTER UPDATE OF kind, from_day, to_day ON public.property_usage
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_dues_deferred();

CREATE CONSTRAINT TRIGGER properties_rental_deferred_trg
  AFTER UPDATE OF asset_kind, currency ON public.properties
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_dues_deferred();

CREATE CONSTRAINT TRIGGER contracts_rent_dues_deferred_trg
  AFTER UPDATE OF asset_id ON public.contracts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_dues_deferred();

-- rent_receipts triggers
CREATE TRIGGER a_rent_receipts_immutable_trg
  BEFORE UPDATE ON public.rent_receipts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_receipts_immutability();

CREATE TRIGGER b_rent_receipts_lock_tx_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.rent_receipts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_rental_parents();

CREATE TRIGGER c_enforce_posted_tx_rent_receipts_trg
  BEFORE INSERT OR UPDATE ON public.rent_receipts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_rent_receipts_trg
  BEFORE INSERT OR UPDATE ON public.rent_receipts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE CONSTRAINT TRIGGER rent_receipts_deferred_invariants_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.rent_receipts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_receipts_deferred();

CREATE CONSTRAINT TRIGGER transactions_rent_receipts_deferred_trg
  AFTER UPDATE OF amount_minor, currency, status, voided_at, posting_kind ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_receipts_deferred();

CREATE CONSTRAINT TRIGGER splits_rent_receipts_deferred_trg
  AFTER UPDATE OF amount_minor, transaction_id ON public.splits
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_receipts_deferred();

CREATE CONSTRAINT TRIGGER rent_dues_receipts_currency_deferred_trg
  AFTER UPDATE OF currency ON public.rent_dues
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rent_receipts_deferred();

-- rental_deposits triggers
CREATE TRIGGER a_rental_deposits_append_only_trg
  BEFORE UPDATE OR DELETE ON public.rental_deposits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_deposits_append_only();

CREATE TRIGGER b_rental_deposits_lock_parent_trg
  BEFORE INSERT ON public.rental_deposits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.lock_rental_parents();

CREATE TRIGGER c_enforce_posted_tx_rental_deposits_trg
  BEFORE INSERT ON public.rental_deposits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER d_forbid_balance_adjustment_rental_deposits_trg
  BEFORE INSERT ON public.rental_deposits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

CREATE CONSTRAINT TRIGGER rental_deposits_deferred_invariants_trg
  AFTER INSERT ON public.rental_deposits
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_deposits_deferred();

CREATE CONSTRAINT TRIGGER transactions_rental_deposits_deferred_trg
  AFTER UPDATE OF booked_on, amount_minor, currency, status, voided_at, posting_kind ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_deposits_deferred();

-- Cross-table liability allocation ceiling & confirmed transfer protection triggers
CREATE CONSTRAINT TRIGGER personal_loans_rental_ceiling_deferred_trg
  AFTER INSERT OR UPDATE ON public.personal_loans
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_cross_table_invariants_deferred();

CREATE CONSTRAINT TRIGGER personal_settlements_rental_ceiling_deferred_trg
  AFTER INSERT OR UPDATE ON public.personal_settlements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_cross_table_invariants_deferred();

CREATE CONSTRAINT TRIGGER transfer_pairs_rental_deferred_trg
  AFTER INSERT OR UPDATE OF status, left_transaction_id, right_transaction_id ON public.transfer_pairs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_rental_cross_table_invariants_deferred();

-- =============================================================================
-- 5. FORCE RLS and strict role privileges
-- =============================================================================

SELECT app_rls.apply_domain_table_policies('public.rent_dues'::regclass);
REVOKE ALL ON TABLE public.rent_dues
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

SELECT app_rls.apply_domain_table_policies('public.rent_receipts'::regclass);
REVOKE ALL ON TABLE public.rent_receipts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

SELECT app_rls.apply_domain_table_policies('public.rental_deposits'::regclass);
REVOKE ALL ON TABLE public.rental_deposits
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.rental_deposits
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.rental_deposits;
DROP POLICY rls_delete ON public.rental_deposits;

-- =============================================================================
-- 6. Extend public.flow_occurrences with same-scope rent_due_id FK
-- =============================================================================

ALTER TABLE public.flow_occurrences
  ADD COLUMN rent_due_id uuid NULL,
  ADD CONSTRAINT flow_occurrences_rent_due_fk
    FOREIGN KEY (workspace_id, scope_id, rent_due_id)
    REFERENCES public.rent_dues(workspace_id, scope_id, id)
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
  );

CREATE UNIQUE INDEX flow_occurrences_ws_scope_rent_due_uidx
  ON public.flow_occurrences (workspace_id, scope_id, rent_due_id)
  WHERE rent_due_id IS NOT NULL;
